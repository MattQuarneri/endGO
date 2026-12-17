/**
 * Enriched ServerContext factory (Unified Event Model §4).
 *
 * Wraps the existing tripartite `server` pillar with the unified model's
 * logical state scopes — conn, session, cache, sideChannel, kv, secrets,
 * invoke, telemetry — with zero-dependency in-memory defaults and pluggable
 * stores. Physical sockets, affinity tables, and store URIs stay opaque:
 * hosts inject durable/distributed implementations behind these interfaces.
 */
import type {
  CacheCapability,
  ConnCapability,
  DefaultEnv,
  EmitTarget,
  EnrichedServerContext,
  InvokeOptions,
  KvCapability,
  SecretsCapability,
  ServerContext,
  SessionCapability,
  SideChannelCapability,
  TelemetryCapability,
} from './types.js';

/** Shared in-memory stores a host can reuse across events/connections. */
export interface UnifiedStores {
  /** Connection-local state, keyed by connection id. */
  readonly conn: Map<string, Map<string, unknown>>;
  /** Durable session state, keyed by session id. */
  readonly session: Map<string, Record<string, unknown>>;
  /** Cache entries with optional expiry and tags. */
  readonly cache: Map<
    string,
    { value: unknown; expiresAt?: number; tags: readonly string[] }
  >;
  /** Environment-scoped KV, keyed by `${env}:${key}`. */
  readonly kv: Map<string, { value: unknown; expiresAt?: number }>;
  /** Topic subscribers for side-channel publish / emit fan-out. */
  readonly topics: Map<string, Set<(msg: unknown) => void>>;
}

/** Creates fresh in-memory unified stores. */
export function createUnifiedStores(): UnifiedStores {
  return {
    conn: new Map(),
    session: new Map(),
    cache: new Map(),
    kv: new Map(),
    topics: new Map(),
  };
}

const defaultStores = createUnifiedStores();

/** Options for {@link createEnrichedServerContext}. */
export interface EnrichedContextOptions {
  readonly connId?: string;
  readonly sessionId?: string;
  readonly traceId?: string;
  /** Serving revision (e.g. SDEP `@timestamp`); telemetry.version(). */
  readonly version?: string;
  /** Environment name (e.g. STAGE/LIVE); telemetry.env() and kv scope. */
  readonly environment?: string;
  readonly stores?: UnifiedStores;
  /** Secret lookup; defaults to string values in `server.env`. */
  readonly secrets?: SecretsCapability;
  /** Internal invocation dispatcher; without one, `invoke` throws clearly. */
  readonly invoke?: (
    routeKey: string,
    payload: unknown,
    opts?: InvokeOptions
  ) => Promise<unknown>;
  /** Sink for side-channel send/publish when no topic subscriber exists. */
  readonly onEmit?: (target: EmitTarget, payload: unknown) => void;
  /** Clock injection for TTL expiry (tests). */
  readonly now?: () => number;
}

let idCounter = 0;
function mintId(prefix: string): string {
  idCounter += 1;
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${idCounter}`;
  return `${prefix}-${rand}`;
}

/**
 * Builds an {@link EnrichedServerContext} over an existing ServerContext.
 * The legacy raw `server.cache` Map remains untouched for existing handlers;
 * the capability cache is a separate TTL/tag-aware store (seed it via
 * `stores` to share across events).
 */
export function createEnrichedServerContext<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
>(
  server: ServerContext<TEnv, TServices>,
  opts: EnrichedContextOptions = {}
): EnrichedServerContext<TEnv, TServices> {
  const stores = opts.stores ?? defaultStores;
  const now = opts.now ?? (() => Date.now());
  const connId = opts.connId ?? mintId('conn');
  const sessionId = opts.sessionId ?? mintId('session');
  const traceId = opts.traceId ?? mintId('trace');
  const environment = opts.environment ?? 'LIVE';
  const version = opts.version ?? 'unversioned';

  if (!stores.conn.has(connId)) stores.conn.set(connId, new Map());
  if (!stores.session.has(sessionId)) stores.session.set(sessionId, {});
  const connStore = stores.conn.get(connId)!;

  const conn: ConnCapability = {
    id: () => connId,
    get: (key) => connStore.get(key),
    set: (key, value) => void connStore.set(key, value),
    del: (key) => void connStore.delete(key),
  };

  const session: SessionCapability = {
    id: () => sessionId,
    // Read-only view; mutation happens via setSession effects (applySetSession).
    get: (key) => stores.session.get(sessionId)?.[key],
  };

  const cache: CacheCapability = {
    get: (key) => {
      const entry = stores.cache.get(key);
      if (!entry) return undefined;
      if (entry.expiresAt !== undefined && entry.expiresAt <= now()) {
        stores.cache.delete(key);
        return undefined;
      }
      return entry.value;
    },
    set: (key, value, ttlMs, tags = []) => {
      stores.cache.set(key, {
        value,
        expiresAt: ttlMs !== undefined ? now() + ttlMs : undefined,
        tags,
      });
    },
    del: (key) => void stores.cache.delete(key),
    invalidate: (tag) => {
      for (const [key, entry] of stores.cache) {
        if (entry.tags.includes(tag)) stores.cache.delete(key);
      }
    },
  };

  const sideChannel: SideChannelCapability = {
    publish: (topic, msg) => {
      const subscribers = stores.topics.get(topic);
      if (subscribers && subscribers.size > 0) {
        for (const fn of [...subscribers]) fn(msg);
      } else {
        opts.onEmit?.({ type: 'topic', name: topic }, msg);
      }
    },
    send: (target, msg) => {
      if (target.type === 'topic') {
        sideChannel.publish(target.name, msg);
        return;
      }
      opts.onEmit?.(target, msg);
    },
    rpc: async (target, req) => {
      if (!opts.invoke) {
        throw new Error(
          `sideChannel.rpc("${target}") requires an invoke dispatcher in this host`
        );
      }
      return opts.invoke(target, req);
    },
  };

  const kv: KvCapability = {
    get: (key) => {
      const entry = stores.kv.get(`${environment}:${key}`);
      if (!entry) return undefined;
      if (entry.expiresAt !== undefined && entry.expiresAt <= now()) {
        stores.kv.delete(`${environment}:${key}`);
        return undefined;
      }
      return entry.value;
    },
    set: (key, value, ttlMs) => {
      stores.kv.set(`${environment}:${key}`, {
        value,
        expiresAt: ttlMs !== undefined ? now() + ttlMs : undefined,
      });
    },
    del: (key) => void stores.kv.delete(`${environment}:${key}`),
  };

  const secrets: SecretsCapability = opts.secrets ?? {
    get: (key) => {
      const env = server.env as Record<string, unknown> | undefined;
      const value = env?.[key];
      return typeof value === 'string' ? value : undefined;
    },
  };

  const telemetry: TelemetryCapability = {
    log: (level, msg, fields) => {
      const line = fields ? `${msg} ${JSON.stringify(fields)}` : msg;
      const logger = server.logger as unknown as Record<
        string,
        ((m: string) => void) | undefined
      >;
      (logger[level] ?? logger.info)?.(line);
    },
    version: () => version,
    env: () => environment,
    traceId: () => traceId,
  };

  const { cache: _legacyCache, ...rest } = server;
  return {
    ...rest,
    conn,
    session,
    cache,
    sideChannel,
    kv,
    secrets,
    telemetry,
    invoke: async <TOut = unknown>(
      routeKey: string,
      payload: unknown,
      invokeOpts?: InvokeOptions
    ): Promise<TOut> => {
      if (!opts.invoke) {
        throw new Error(
          `ctx.invoke("${routeKey}") requires an invoke dispatcher in this host`
        );
      }
      return opts.invoke(routeKey, payload, invokeOpts) as Promise<TOut>;
    },
  } as EnrichedServerContext<TEnv, TServices>;
}

/** Applies a `setSession` effect patch to the durable session store. */
export function applySetSession(
  stores: UnifiedStores,
  sessionId: string,
  patch: Readonly<Record<string, unknown>>
): void {
  const current = stores.session.get(sessionId) ?? {};
  stores.session.set(sessionId, { ...current, ...patch });
}

/** Discards connection-local state (call on conn.close). */
export function disposeConnection(stores: UnifiedStores, connId: string): void {
  stores.conn.delete(connId);
}

/** Subscribes to a side-channel topic; returns an unsubscribe function. */
export function subscribeTopic(
  stores: UnifiedStores,
  topic: string,
  fn: (msg: unknown) => void
): () => void {
  let bucket = stores.topics.get(topic);
  if (!bucket) {
    bucket = new Set();
    stores.topics.set(topic, bucket);
  }
  bucket.add(fn);
  return () => {
    bucket.delete(fn);
    if (bucket.size === 0) stores.topics.delete(topic);
  };
}

/** SDEP v0.2 `META CAPABILITIES` descriptor (Unified Event Model §5.2). */
export interface SdepCapabilities {
  readonly status: 'OK';
  readonly command: 'META';
  readonly sdep_version: '0.2';
  readonly vendor: string;
  readonly runtimes: readonly string[];
  readonly signatures: readonly string[];
  readonly context_extensions: readonly string[];
  readonly shapes: {
    readonly default: string;
    readonly supported: readonly string[];
  };
  readonly actor_policies: readonly string[];
  readonly payload_encodings: readonly string[];
  readonly host_interface_versions: readonly string[];
}

/**
 * Builds the META CAPABILITIES descriptor advertising the unified model:
 * five signatures, all eight context capabilities, and the four shapes.
 * Capability lists are host-configurable; defaults match the v0.2 example.
 */
export function sdepMetaCapabilities(
  overrides: Partial<Omit<SdepCapabilities, 'status' | 'command' | 'sdep_version'>> = {}
): SdepCapabilities {
  return {
    status: 'OK',
    command: 'META',
    sdep_version: '0.2',
    vendor: overrides.vendor ?? 'endgo',
    runtimes: overrides.runtimes ?? ['wasm', 'go1.23', 'node22', 'python3.12'],
    signatures: overrides.signatures ?? [
      'REQ_RES',
      'REQ_CTX_RES',
      'ACTOR_PAY_SRV',
      'ACTOR_EVT_SRV',
      'ACTOR_STREAM_BIDI',
    ],
    context_extensions: overrides.context_extensions ?? [
      'conn',
      'session',
      'cache',
      'side_channel',
      'kv',
      'secrets',
      'invoke',
      'telemetry',
    ],
    shapes: overrides.shapes ?? {
      default: 'vendor:endgo-v1',
      supported: [
        'vendor:endgo-v1',
        'std:http-v1',
        'std:json-rpc',
        'std:cloudevents',
      ],
    },
    actor_policies: overrides.actor_policies ?? [
      'verified-profile',
      'service',
      'public',
    ],
    payload_encodings: overrides.payload_encodings ?? ['json', 'bytes'],
    host_interface_versions: overrides.host_interface_versions ?? ['endgo-v1'],
  };
}

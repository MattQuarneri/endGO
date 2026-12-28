/**
 * `endgo/connections` — TCP/UDP shells over the Unified Event Model.
 *
 * Explicit subpath export; never imported by the root `endgo` entry, so
 * importing endGO on Workers/Fastly never pulls in a socket module.
 * Contract: docs/connection-adapters.design.md §2/§4. In short:
 *
 * - Declaration before listen: defineConnectionEndpoint declares
 *   transport, framing, finite caps, policy, and requirements;
 *   serveTcp/serveUdp reconcile against the capability manifest
 *   before binding and fail closed where no host seam exists.
 * - One complete logical message (framed TCP message / UDP datagram)
 *   is one EndGOEvent; handlers return effects, validated as a whole
 *   batch before any is applied, then applied in order. At most one
 *   reply; close must be last (TCP only).
 * - Ordering: per TCP connection and per UDP socket, messages dispatch
 *   sequentially in arrival order and replies go out in that order.
 * - Oversize input, policy deny, handler throw, and invalid effects
 *   close the TCP connection / drop the UDP datagram with telemetry.
 *   No error payload is reflected to the peer (UDP amplification and
 *   stack/secret leakage discipline); nothing is silently truncated.
 * - The actor is a frozen snapshot (visitor by default, no roles);
 *   host/peer info is never forwarded as env or identity.
 */
import {
  probeRuntime,
  reconcileCapabilities,
  type CapabilityManifest,
  type OperatorConfig,
} from '../capabilities.js';
import {
  applySetSession,
  createEnrichedServerContext,
  createUnifiedStores,
  disposeConnection,
  type UnifiedStores,
} from '../context.js';
import { normalizeEffects } from '../effects.js';
import {
  validateTcpConnection,
  validateTcpHost,
  validateUdpHost,
  validateUdpSender,
  type ConnectionAddress,
  type TcpConnectionLike,
  type TcpHostLike,
  type TcpListenerLike,
  type UdpHostLike,
  type UdpSenderLike,
  type UdpSocketLike,
} from '../platform/seams.js';
import { createReply } from '../reply.js';
import { TrieRouter } from '../routers/trie.js';
import type {
  DefaultEnv,
  Effect,
  EmitTarget,
  EndGOEvent,
  EventKind,
  Requestor,
  ServerContext,
  StreamMessage,
} from '../types.js';
import { createEvent } from '../unified.js';
import {
  CONNECTION_DEFAULTS,
  ConnectionEffectError,
  encodeConnectionPayload,
  frameConnectionPayload,
  freezeActorSnapshot,
  isConnectionEndpoint,
  planConnectionEffects,
  visitorActor,
  type ConnectionEndpoint,
  type PlannedEffect,
} from './endpoint.js';
import { resolveTcpHost, resolveUdpHost } from './hosts.js';

export {
  CONNECTION_DEFAULTS,
  MAX_UDP_PAYLOAD_BYTES,
  ConnectionEffectError,
  defineConnectionEndpoint,
  isConnectionEndpoint,
  type ConnectionActorInfo,
  type ConnectionEndpoint,
  type ConnectionEndpointDefinition,
  type ConnectionTransport,
  type TcpFraming,
} from './endpoint.js';
export {
  bunTcpHost,
  bunUdpHost,
  denoTcpHost,
  denoUdpHost,
  nodeTcpHost,
  nodeUdpHost,
  type ConnectionPlatform,
} from './hosts.js';
export type {
  ConnectionAddress,
  TcpConnectionLike,
  TcpHostLike,
  TcpListenerLike,
  UdpHostLike,
  UdpSenderLike,
  UdpSocketLike,
} from '../platform/seams.js';

/** One shell telemetry record. Never carries payloads, secrets, or peer addresses. */
export interface ConnectionTelemetryRecord {
  readonly transport: 'tcp' | 'udp';
  readonly endpointId: string;
  readonly routeKey: string;
  readonly outcome: string;
  readonly code?: string;
  readonly connectionId?: string;
  readonly bytes?: number;
}

export interface ConnectionStats {
  readonly accepted: number;
  readonly rejected: number;
  readonly messages: number;
  readonly datagrams: number;
  readonly replies: number;
  readonly emitted: number;
  readonly emitUndelivered: number;
  readonly denied: number;
  readonly oversize: number;
  readonly dropped: number;
  readonly handlerErrors: number;
  readonly invalidEffects: number;
  readonly partialDiscarded: number;
  readonly closed: number;
}

export interface ServeConnectionOptions<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
> {
  /** Port to bind; 0 asks the host for an ephemeral port. Required. */
  readonly port: number;
  /**
   * Interface to bind. Default is the host default (all interfaces,
   * like serveBun/serveDeno/serveNode); pass '127.0.0.1' for loopback.
   */
  readonly hostname?: string;
  /** Server context for handler ctx; default is a minimal shell context. */
  readonly server?: ServerContext<TEnv, TServices>;
  /**
   * Operator env for the default shell context (frozen shallow copy).
   * Only ever this explicit value — host/peer info is never added.
   * Mutually exclusive with `server`.
   */
  readonly env?: TEnv;
  /** Shared unified stores; default is fresh per serve call. */
  readonly stores?: UnifiedStores;
  /**
   * Capability manifest to reconcile the declaration against before
   * binding. Without it (and without an explicit host), the runtime is
   * probed; with an explicit host and no manifest, the composition
   * root asserts the seam and only the transport itself is proven by
   * binding (extra `require` capabilities then need a manifest).
   */
  readonly manifest?: CapabilityManifest;
  /** Operator config (ENDGO_* parsed at the composition root). */
  readonly operator?: OperatorConfig;
  readonly onTelemetry?: (record: ConnectionTelemetryRecord) => void;
  /** Drain budget for close(); overrides streamPolicy.drainTimeoutMs. */
  readonly drainTimeoutMs?: number;
}

export interface ServeTcpOptions<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
> extends ServeConnectionOptions<TEnv, TServices> {
  /** Explicit structural TCP host seam; default resolves the runtime. */
  readonly host?: TcpHostLike;
}

export interface ServeUdpOptions<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
> extends ServeConnectionOptions<TEnv, TServices> {
  /** Explicit structural UDP host seam; default resolves the runtime. */
  readonly host?: UdpHostLike;
}

export interface ConnectionHandle {
  readonly endpointId: string;
  readonly transport: 'tcp' | 'udp';
  readonly address: ConnectionAddress;
  readonly port: number;
  readonly hostname?: string;
  /** Capability reconciliation decisions (e.g. beta satisfaction). */
  readonly decisions: readonly string[];
  stats(): ConnectionStats;
  /** Live TCP connections; for UDP, retained sender-affinity sessions. */
  connectionCount(): number;
  /** Idempotent: drains in-flight work within the drain budget, then releases the socket. */
  close(): Promise<void>;
}

const activeEndpoints = new Set<object>();
let connectionCounter = 0;

function mintId(prefix: string): string {
  connectionCounter += 1;
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${connectionCounter}`;
  return `${prefix}-${rand}`;
}

class ShellTelemetry {
  readonly stats: { -readonly [K in keyof ConnectionStats]: number } = {
    accepted: 0,
    rejected: 0,
    messages: 0,
    datagrams: 0,
    replies: 0,
    emitted: 0,
    emitUndelivered: 0,
    denied: 0,
    oversize: 0,
    dropped: 0,
    handlerErrors: 0,
    invalidEffects: 0,
    partialDiscarded: 0,
    closed: 0,
  };
  constructor(
    private readonly endpoint: ConnectionEndpoint<any, any>,
    private readonly onTelemetry?: (record: ConnectionTelemetryRecord) => void,
  ) {}
  record(
    outcome: string,
    opts: { code?: string; connectionId?: string; bytes?: number } = {},
  ): void {
    if (!this.onTelemetry) return;
    try {
      this.onTelemetry(
        Object.freeze({
          transport: this.endpoint.transport,
          endpointId: this.endpoint.id,
          routeKey: this.endpoint.routeKey,
          outcome,
          ...opts,
        }),
      );
    } catch {
      // A telemetry sink must not break the shell it observes.
    }
  }
  snapshot(): ConnectionStats {
    return Object.freeze({ ...this.stats });
  }
}

class DispatchError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'DispatchError';
    this.code = code;
  }
}

function minimalServer<TEnv, TServices>(
  env: TEnv | undefined,
  endpointId: string,
): ServerContext<TEnv, TServices> {
  let frozenEnv: unknown = {};
  if (env !== undefined) {
    if (!env || typeof env !== 'object') {
      throw new TypeError('serve options env must be an object');
    }
    const proto = Object.getPrototypeOf(env);
    frozenEnv =
      proto === Object.prototype || proto === null
        ? Object.freeze({ ...(env as Record<string, unknown>) })
        : env;
  }
  const listeners = new Map<string, Array<(payload?: unknown) => void | Promise<void>>>();
  const guidance =
    'this is the minimal connections shell context; pass { server } to serveTcp/serveUdp ' +
    'to register endpoints/middleware on an endGO app';
  return {
    env: frozenEnv as TEnv,
    config: Object.freeze({}),
    logger: {
      info: (msg, ...meta) => console.info(msg, ...meta),
      error: (msg, ...meta) => console.error(msg, ...meta),
      warn: (msg, ...meta) => console.warn(msg, ...meta),
      debug: (msg, ...meta) => console.debug(msg, ...meta),
    },
    router: new TrieRouter(),
    modules: {},
    services: {} as TServices,
    cache: new Map(),
    endpoints: [endpointId],
    middleware: [],
    end: () => {
      throw new Error(`server.end() is unavailable here: ${guidance}`);
    },
    mid: () => {
      throw new Error(`server.mid() is unavailable here: ${guidance}`);
    },
    silence: () => false,
    listen: () => {
      throw new Error(`server.listen() is unavailable here: ${guidance}`);
    },
    on: (event, callback) => {
      const list = listeners.get(event) ?? [];
      list.push(callback);
      listeners.set(event, list);
    },
    emit: async (event, payload) => {
      for (const listener of listeners.get(event) ?? []) await listener(payload);
    },
    reply: createReply({}),
  } as ServerContext<TEnv, TServices>;
}

interface PreparedServe<TEnv, TServices> {
  readonly endpoint: ConnectionEndpoint<TEnv, TServices>;
  readonly port: number;
  readonly hostname?: string;
  readonly server: ServerContext<TEnv, TServices>;
  readonly stores: UnifiedStores;
  readonly telemetry: ShellTelemetry;
  readonly drainTimeoutMs: number;
  readonly decisions: readonly string[];
}

function validateServeOptions(
  endpoint: unknown,
  options: unknown,
  transport: 'tcp' | 'udp',
): {
  endpoint: ConnectionEndpoint;
  options: ServeConnectionOptions;
} {
  const label = transport === 'tcp' ? 'serveTcp' : 'serveUdp';
  if (!isConnectionEndpoint(endpoint)) {
    throw new TypeError(
      `${label}: endpoint must come from defineConnectionEndpoint()`,
    );
  }
  if (endpoint.transport !== transport) {
    throw new TypeError(
      `${label}: endpoint "${endpoint.id}" declares transport '${endpoint.transport}'`,
    );
  }
  if (!options || typeof options !== 'object') {
    throw new TypeError(`${label}: an options object with { port } is required`);
  }
  const opts = options as ServeConnectionOptions;
  if (
    typeof opts.port !== 'number' ||
    !Number.isInteger(opts.port) ||
    opts.port < 0 ||
    opts.port > 65535
  ) {
    throw new TypeError(`${label}: port must be an integer 0-65535 (0 = ephemeral)`);
  }
  if (
    opts.hostname !== undefined &&
    (typeof opts.hostname !== 'string' || opts.hostname.length === 0)
  ) {
    throw new TypeError(`${label}: hostname must be a non-empty string`);
  }
  if (opts.server !== undefined && opts.env !== undefined) {
    throw new TypeError(`${label}: pass either server or env, not both`);
  }
  if (opts.server !== undefined) {
    const server = opts.server as unknown as Record<string, unknown>;
    const logger = server.logger as Record<string, unknown> | undefined;
    if (
      !server ||
      typeof server !== 'object' ||
      !logger ||
      typeof logger.info !== 'function' ||
      typeof logger.error !== 'function' ||
      typeof server.reply !== 'function'
    ) {
      throw new TypeError(`${label}: server must be a ServerContext (logger, reply, env, ...)`);
    }
  }
  if (opts.stores !== undefined) {
    const stores = opts.stores as unknown as Record<string, unknown>;
    for (const key of ['conn', 'session', 'cache', 'kv', 'topics']) {
      if (!(stores?.[key] instanceof Map)) {
        throw new TypeError(`${label}: stores.${key} must be a Map (see createUnifiedStores)`);
      }
    }
  }
  if (
    opts.drainTimeoutMs !== undefined &&
    (typeof opts.drainTimeoutMs !== 'number' ||
      !Number.isFinite(opts.drainTimeoutMs) ||
      opts.drainTimeoutMs < 0)
  ) {
    throw new TypeError(`${label}: drainTimeoutMs must be a finite number >= 0`);
  }
  if (opts.onTelemetry !== undefined && typeof opts.onTelemetry !== 'function') {
    throw new TypeError(`${label}: onTelemetry must be a function`);
  }
  return { endpoint, options: opts };
}

function reconcileBeforeBind(
  endpoint: ConnectionEndpoint,
  options: ServeConnectionOptions,
  hasExplicitHost: boolean,
): readonly string[] {
  const label = endpoint.transport === 'tcp' ? 'serveTcp' : 'serveUdp';
  const require = [...new Set([endpoint.transport, ...endpoint.require])];
  if (options.manifest) {
    const reconciled = reconcileCapabilities(
      [{ endpoint: endpoint.id, require }],
      options.manifest,
      options.operator ?? {},
    );
    return reconciled.decisions;
  }
  if (hasExplicitHost) {
    if (options.operator) {
      throw new TypeError(
        `${label}: operator config needs a manifest to reconcile against; ` +
          'pass { manifest } or drop { operator } (env is never silently ignored)',
      );
    }
    if (endpoint.require.length > 0) {
      throw new TypeError(
        `${label}: endpoint "${endpoint.id}" declares extra capability requirements ` +
          `[${endpoint.require.join(', ')}] but no manifest was supplied to reconcile them`,
      );
    }
    return [];
  }
  try {
    const manifest = probeRuntime();
    const reconciled = reconcileCapabilities(
      [{ endpoint: endpoint.id, require }],
      manifest,
      options.operator ?? {},
    );
    return reconciled.decisions;
  } catch (e) {
    // CapabilityError from reconcile is a boot error. A probe failure
    // (unrecognized runtime) falls through to host resolution, which
    // fails closed with platform guidance.
    if (e instanceof Error && e.name === 'CapabilityError' && options.operator) throw e;
    if (e instanceof Error && e.name === 'CapabilityError') {
      const layer = (e as { layer?: string }).layer;
      if (layer !== 'manifest' || !/could not identify/.test(e.message)) throw e;
    } else {
      throw e;
    }
    return [];
  }
}

function prepare<TEnv, TServices>(
  endpoint: ConnectionEndpoint<TEnv, TServices>,
  options: ServeConnectionOptions<TEnv, TServices>,
  decisions: readonly string[],
): PreparedServe<TEnv, TServices> {
  return {
    endpoint,
    port: options.port,
    hostname: options.hostname,
    server: options.server ?? minimalServer(options.env, endpoint.id),
    stores: options.stores ?? createUnifiedStores(),
    telemetry: new ShellTelemetry(endpoint, options.onTelemetry),
    drainTimeoutMs:
      options.drainTimeoutMs ??
      endpoint.streamPolicy?.drainTimeoutMs ??
      CONNECTION_DEFAULTS.drainTimeoutMs,
    decisions,
  };
}

function checkBoundPort(
  requestedPort: number,
  address: ConnectionAddress,
  label: string,
): void {
  if (address.port === 0) {
    throw new Error(
      `${label}: host bound a socket but reported port 0; refusing to serve on an unreported address`,
    );
  }
  if (requestedPort !== 0 && address.port !== requestedPort) {
    throw new Error(
      `${label}: host reported bound port ${address.port}, not the requested ${requestedPort}; refusing a lying host`,
    );
  }
}

async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
): Promise<{ done: true; value: T } | { done: false }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise.then((value) => ({ done: true as const, value })),
      new Promise<{ done: false }>((resolve) => {
        timer = setTimeout(() => resolve({ done: false }), timeoutMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

// ---------------------------------------------------------------------------
// Shared dispatch: authorize -> handler -> plan (validate all) -> apply
// in order. Delivery differs per transport and is injected.
// ---------------------------------------------------------------------------

interface DispatchTarget {
  readonly connectionId: string;
  readonly sessionId: string;
  /** Deliver the reply bytes; capture mode returns the payload instead. */
  readonly reply: (bytes: Uint8Array) => Promise<void>;
  readonly replyMode: 'wire' | 'capture' | 'undeliverable';
  /** Preflight a direct emit target; throws when undeliverable. */
  readonly preflightEmit: (target: EmitTarget, framedBytes: number) => void;
  readonly emit: (target: EmitTarget, bytes: Uint8Array) => Promise<void>;
  readonly close: (code: number, reason?: string) => Promise<void>;
}

interface ShellCore<TEnv, TServices> {
  readonly prepared: PreparedServe<TEnv, TServices>;
  makeEvent(
    kind: EventKind,
    payload: Uint8Array,
    signal: AbortSignal,
  ): EndGOEvent;
  resolveActor(connectionId: string | null): Promise<Requestor>;
  runHandler(
    actor: Requestor,
    event: EndGOEvent,
    target: DispatchTarget,
    opts: { authorize: boolean; invokeDepth: number },
  ): Promise<{ replyPayload?: unknown }>;
}

function createShellCore<TEnv, TServices>(
  prepared: PreparedServe<TEnv, TServices>,
): ShellCore<TEnv, TServices> {
  const { endpoint, server, stores, telemetry } = prepared;

  const makeEvent = (
    kind: EventKind,
    payload: Uint8Array,
    signal: AbortSignal,
  ): EndGOEvent => {
    const base = createEvent({
      kind,
      transport: endpoint.transport,
      shape: endpoint.shape,
      routeKey: endpoint.routeKey,
      payload,
      input: payload,
      signal,
    });
    const event: EndGOEvent = Object.freeze({
      ...base,
      params: Object.freeze({}),
      query: Object.freeze({}),
    });
    if (kind === 'msg.received' && endpoint.decodeInput) {
      let input: unknown;
      try {
        input = endpoint.decodeInput(payload, event);
      } catch (e) {
        throw new DispatchError(
          'DECODE_ERROR',
          `decodeInput threw: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      return Object.freeze({ ...event, input });
    }
    return event;
  };

  const resolveActor = async (connectionId: string | null): Promise<Requestor> => {
    if (endpoint.actor) return endpoint.actor;
    if (!endpoint.actorFor) return visitorActor();
    let actor: Requestor;
    try {
      actor = await endpoint.actorFor({
        transport: endpoint.transport,
        endpointId: endpoint.id,
        connectionId,
      });
    } catch (e) {
      throw new DispatchError(
        'ACTOR_ERROR',
        `actorFor threw: ${e instanceof Error ? e.message : String(e)}`,
      );
    }
    try {
      return freezeActorSnapshot(actor, 'actorFor result');
    } catch (e) {
      throw new DispatchError(
        'ACTOR_ERROR',
        e instanceof Error ? e.message : String(e),
      );
    }
  };

  const runHandler: ShellCore<TEnv, TServices>['runHandler'] = async (
    actor,
    event,
    target,
    opts,
  ) => {
    if (opts.authorize && endpoint.authorize) {
      let allowed: boolean;
      try {
        allowed = await endpoint.authorize(actor, event);
      } catch {
        telemetry.stats.denied += 1;
        telemetry.record('denied', { code: 'AUTHORIZE_ERROR', connectionId: target.connectionId });
        throw new DispatchError('AUTHORIZE_ERROR', 'authorize threw; denying');
      }
      if (!allowed) {
        telemetry.stats.denied += 1;
        telemetry.record('denied', { code: 'FORBIDDEN', connectionId: target.connectionId });
        throw new DispatchError('FORBIDDEN', 'policy denied');
      }
    }
    const handler = endpoint.eventHandler;
    if (!handler) {
      throw new DispatchError('NO_HANDLER', 'endpoint has no eventHandler');
    }
    const ctx = createEnrichedServerContext(server, {
      stores,
      connId: target.connectionId,
      sessionId: target.sessionId,
      onEmit: (emitTarget, msg) => {
        const bytes = encodeConnectionPayload(msg, 'emit');
        if (bytes.length > endpoint.maxReplyBytes) {
          throw new ConnectionEffectError(
            'REPLY_TOO_LARGE',
            `emit payload ${bytes.length} bytes exceeds maxReplyBytes ${endpoint.maxReplyBytes}`,
          );
        }
        frameConnectionPayload(endpoint.framing, bytes);
        target.preflightEmit(emitTarget, frameConnectionPayload(endpoint.framing, bytes).length);
        void target.emit(emitTarget, bytes).catch((e) => {
          telemetry.stats.emitUndelivered += 1;
          telemetry.record('emit-undelivered', {
            code: e instanceof Error ? e.name : 'EMIT_FAILED',
            connectionId: target.connectionId,
          });
        });
      },
      invoke: async (routeKey, payload) => {
        if (routeKey !== endpoint.routeKey) {
          throw new Error(
            `ctx.invoke("${routeKey}"): this connection shell serves only "${endpoint.routeKey}"`,
          );
        }
        if (opts.invokeDepth >= 16) {
          throw new Error('ctx.invoke recursion depth exceeded (16)');
        }
        const bytes = encodeConnectionPayload(payload, 'invoke');
        if (bytes.length > (endpoint.transport === 'tcp' ? endpoint.maxMessageBytes : endpoint.maxDatagramBytes)) {
          throw new Error('ctx.invoke payload exceeds the endpoint inbound cap');
        }
        const innerEvent = makeEvent('msg.received', bytes, event.signal);
        const result = await runHandler(
          actor,
          innerEvent,
          { ...target, replyMode: 'capture', reply: async () => {} },
          { authorize: true, invokeDepth: opts.invokeDepth + 1 },
        );
        return result.replyPayload;
      },
    });
    let out: Effect | readonly Effect[] | void;
    try {
      out = await handler(actor, event, ctx);
    } catch (e) {
      telemetry.stats.handlerErrors += 1;
      telemetry.record('handler-error', {
        code: e instanceof Error ? e.name : 'HANDLER_ERROR',
        connectionId: target.connectionId,
      });
      server.logger.error(
        `endgo/connections ${endpoint.id} handler error (${e instanceof Error ? e.name : 'unknown'})`,
      );
      throw new DispatchError('HANDLER_ERROR', 'handler threw');
    }
    let planned: readonly PlannedEffect[];
    try {
      planned = planConnectionEffects(normalizeEffects(out), {
        maxReplyBytes: endpoint.maxReplyBytes,
        framing: endpoint.framing,
        transport: endpoint.transport,
      });
      // Preflight direct emit targets before applying anything, so an
      // undeliverable emit fails the whole batch atomically.
      for (const effect of planned) {
        if (effect.kind === 'emit') {
          target.preflightEmit(
            effect.target,
            frameConnectionPayload(endpoint.framing, effect.bytes).length,
          );
        }
      }
    } catch (e) {
      const code = e instanceof ConnectionEffectError ? e.code : 'INVALID_EFFECTS';
      telemetry.stats.invalidEffects += 1;
      if (code === 'REPLY_TOO_LARGE') telemetry.stats.oversize += 1;
      telemetry.record('invalid-effects', { code, connectionId: target.connectionId });
      throw new DispatchError(code, e instanceof Error ? e.message : String(e));
    }
    const replyEffect = normalizeEffects(out).find((e) => e.kind === 'reply');
    for (const effect of planned) {
      switch (effect.kind) {
        case 'reply':
          if (target.replyMode === 'wire') {
            await target.reply(effect.bytes);
            telemetry.stats.replies += 1;
            telemetry.record('reply', {
              connectionId: target.connectionId,
              bytes: effect.bytes.length,
            });
          } else if (target.replyMode === 'undeliverable') {
            telemetry.stats.emitUndelivered += 1;
            telemetry.record('reply-undeliverable', {
              connectionId: target.connectionId,
              bytes: effect.bytes.length,
            });
          }
          break;
        case 'emit':
          await target.emit(effect.target, effect.bytes);
          break;
        case 'setSession':
          applySetSession(stores, target.sessionId, effect.patch);
          break;
        case 'close':
          await target.close(effect.code, effect.reason);
          break;
      }
    }
    return {
      replyPayload:
        replyEffect && replyEffect.kind === 'reply' ? replyEffect.payload : undefined,
    };
  };

  return { prepared, makeEvent, resolveActor, runHandler };
}

// ---------------------------------------------------------------------------
// TCP shell
// ---------------------------------------------------------------------------

class ByteQueue {
  private chunks: Uint8Array[] = [];
  private headOffset = 0;
  length = 0;
  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
  }
  peek(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let written = 0;
    for (let i = 0; i < this.chunks.length && written < n; i++) {
      const chunk = this.chunks[i];
      const start = i === 0 ? this.headOffset : 0;
      const take = Math.min(chunk.length - start, n - written);
      out.set(chunk.subarray(start, start + take), written);
      written += take;
    }
    return out;
  }
  consume(n: number): void {
    let remaining = n;
    while (remaining > 0 && this.chunks.length > 0) {
      const chunk = this.chunks[0];
      const available = chunk.length - this.headOffset;
      if (available <= remaining) {
        remaining -= available;
        this.length -= available;
        this.chunks.shift();
        this.headOffset = 0;
      } else {
        this.headOffset += remaining;
        this.length -= remaining;
        remaining = 0;
      }
    }
  }
  read(n: number): Uint8Array {
    const out = this.peek(n);
    this.consume(n);
    return out;
  }
  indexOfNewline(): number {
    let index = 0;
    for (let i = 0; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      const start = i === 0 ? this.headOffset : 0;
      for (let j = start; j < chunk.length; j++) {
        if (chunk[j] === 0x0a) return index + (j - start);
      }
      index += chunk.length - start;
    }
    return -1;
  }
  clear(): void {
    this.chunks = [];
    this.headOffset = 0;
    this.length = 0;
  }
}

interface TcpConn {
  readonly id: string;
  readonly sessionId: string;
  readonly socket: TcpConnectionLike;
  readonly buffer: ByteQueue;
  readonly abort: AbortController;
  actor: Requestor | null;
  opened: boolean;
  peerEnded: boolean;
  peerClosed: boolean;
  writable: boolean;
  closeRequested: boolean;
  failed: boolean;
  finalized: boolean;
  stopAfterDrain: boolean;
  outbound: Promise<void>;
  outboundQueuedBytes: number;
  drainWaiters: Array<() => void>;
  dataWaiter: (() => void) | null;
  processing: Promise<void>;
  streamInput?: {
    controller: ReadableStreamDefaultController<StreamMessage>;
    demandWaiter: (() => void) | null;
    outputDone: Promise<void>;
  };
}

export async function serveTcp<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
>(
  endpoint: ConnectionEndpoint<TEnv, TServices>,
  options: ServeTcpOptions<TEnv, TServices>,
): Promise<ConnectionHandle> {
  const { endpoint: ep, options: opts } = validateServeOptions(endpoint, options, 'tcp');
  const typedEndpoint = ep as ConnectionEndpoint<TEnv, TServices>;
  if (activeEndpoints.has(ep)) {
    throw new Error(
      `serveTcp: endpoint "${ep.id}" is already being served; double-binding is refused (close the handle first)`,
    );
  }
  activeEndpoints.add(ep);
  try {
    const explicitHost = (options as ServeTcpOptions).host;
    const host = explicitHost
      ? validateTcpHost(explicitHost)
      : validateTcpHost((await resolveTcpHost()).host);
    const decisions = reconcileBeforeBind(ep, opts, explicitHost !== undefined);
    const prepared = prepare(typedEndpoint, opts as ServeConnectionOptions<TEnv, TServices>, decisions);
    const core = createShellCore(prepared);
    const { telemetry, stores } = prepared;
    const connections = new Map<string, TcpConn>();
    let closing = false;
    let closePromise: Promise<void> | null = null;

    const wake = (conn: TcpConn): void => {
      conn.dataWaiter?.();
      conn.dataWaiter = null;
    };

    const enqueueWrite = (conn: TcpConn, framed: Uint8Array): Promise<void> => {
      if (conn.finalized || !conn.writable) {
        return Promise.reject(new Error('connection is not writable'));
      }
      if (conn.outboundQueuedBytes + framed.length > ep.maxQueuedOutboundBytes) {
        return Promise.reject(
          new ConnectionEffectError(
            'EMIT_UNDELIVERABLE',
            `outbound queue for connection ${conn.id} is full`,
          ),
        );
      }
      conn.outboundQueuedBytes += framed.length;
      const result = conn.outbound.then(async () => {
        try {
          const writeResult = await conn.socket.write(framed);
          if (writeResult === false) {
            if (!conn.socket.onDrain) {
              throw new Error(
                'tcp host write() returned false but the host provides no onDrain; refusing unbounded host buffering',
              );
            }
            await new Promise<void>((resolve) => {
              conn.drainWaiters.push(resolve);
            });
          }
        } finally {
          conn.outboundQueuedBytes -= framed.length;
        }
      });
      conn.outbound = result.catch(() => {});
      return result;
    };

    const findBySession = (sessionId: string): TcpConn | undefined => {
      for (const conn of connections.values()) {
        if (conn.sessionId === sessionId && !conn.finalized) return conn;
      }
      return undefined;
    };

    const preflightEmit = (target: EmitTarget, framedBytes: number): void => {
      if (target.type === 'topic') return;
      const conn =
        target.type === 'connection' ? connections.get(target.id) : findBySession(target.id);
      if (!conn || conn.finalized || !conn.writable) {
        throw new ConnectionEffectError(
          'EMIT_UNDELIVERABLE',
          `emit target ${target.type} "${target.id}" has no live connection`,
        );
      }
      if (conn.outboundQueuedBytes + framedBytes > ep.maxQueuedOutboundBytes) {
        throw new ConnectionEffectError(
          'EMIT_UNDELIVERABLE',
          `emit target connection ${conn.id} outbound queue is full`,
        );
      }
    };

    const deliverEmit = async (target: EmitTarget, bytes: Uint8Array): Promise<void> => {
      const framed = frameConnectionPayload(ep.framing, bytes);
      if (target.type === 'topic') {
        for (const conn of [...connections.values()]) {
          if (conn.finalized || !conn.writable) continue;
          if (conn.outboundQueuedBytes + framed.length > ep.maxQueuedOutboundBytes) {
            // Shed the slow subscriber explicitly; other subscribers
            // still receive the fan-out.
            telemetry.stats.emitUndelivered += 1;
            telemetry.record('emit-undelivered', {
              code: 'OUTBOUND_QUEUE_FULL',
              connectionId: conn.id,
            });
            failConnection(conn, 'OUTBOUND_QUEUE_FULL');
            continue;
          }
          try {
            await enqueueWrite(conn, framed);
            telemetry.stats.emitted += 1;
          } catch {
            telemetry.stats.emitUndelivered += 1;
            telemetry.record('emit-undelivered', {
              code: 'WRITE_FAILED',
              connectionId: conn.id,
            });
          }
        }
        return;
      }
      const conn =
        target.type === 'connection' ? connections.get(target.id) : findBySession(target.id);
      if (!conn) {
        throw new ConnectionEffectError(
          'EMIT_UNDELIVERABLE',
          'emit target vanished during delivery',
        );
      }
      await enqueueWrite(conn, framed);
      telemetry.stats.emitted += 1;
      telemetry.record('emit', { connectionId: conn.id, bytes: bytes.length });
    };

    const makeTarget = (conn: TcpConn, replyMode: DispatchTarget['replyMode']): DispatchTarget => ({
      connectionId: conn.id,
      sessionId: conn.sessionId,
      replyMode,
      reply: async (bytes) => {
        await enqueueWrite(conn, frameConnectionPayload(ep.framing, bytes));
      },
      preflightEmit,
      emit: deliverEmit,
      close: async () => {
        conn.closeRequested = true;
      },
    });

    const failConnection = (conn: TcpConn, code: string): void => {
      if (conn.finalized || conn.failed) return;
      conn.failed = true;
      conn.writable = false;
      telemetry.record('connection-failed', { code, connectionId: conn.id });
      try {
        if (conn.socket.destroy) conn.socket.destroy();
        else void Promise.resolve(conn.socket.end()).catch(() => {});
      } catch {
        /* host already gone */
      }
      wake(conn);
      for (const waiter of conn.drainWaiters.splice(0)) waiter();
    };

    const finalizeConnection = async (conn: TcpConn): Promise<void> => {
      if (conn.finalized) return;
      conn.finalized = true;
      conn.abort.abort();
      if (conn.opened && ep.eventHandler && conn.actor) {
        try {
          const event = core.makeEvent('conn.close', new Uint8Array(), conn.abort.signal);
          await core.runHandler(
            conn.actor,
            event,
            makeTarget(conn, conn.writable && !conn.failed ? 'wire' : 'undeliverable'),
            { authorize: false, invokeDepth: 0 },
          );
        } catch {
          // Close-event handler failures are already telemetered; the
          // connection is ending either way.
        }
      }
      if (conn.streamInput) {
        try {
          conn.streamInput.controller.close();
        } catch {
          /* already closed */
        }
        await withTimeout(conn.streamInput.outputDone, prepared.drainTimeoutMs);
      }
      if (conn.writable && !conn.failed && !conn.peerClosed) {
        await withTimeout(conn.outbound, prepared.drainTimeoutMs);
        try {
          await conn.socket.end();
        } catch {
          /* peer already gone */
        }
      }
      connections.delete(conn.id);
      disposeConnection(stores, conn.id);
      stores.session.delete(conn.sessionId);
      telemetry.stats.closed += 1;
      telemetry.record('closed', { connectionId: conn.id });
    };

    const extractMessage = (
      conn: TcpConn,
    ): { message: Uint8Array } | { needMore: true } | { oversize: true } => {
      if (ep.framing === 'line-delimited') {
        const newline = conn.buffer.indexOfNewline();
        if (newline === -1) {
          const len = conn.buffer.length;
          if (len > ep.maxMessageBytes + 1) return { oversize: true };
          if (len === ep.maxMessageBytes + 1) {
            const last = conn.buffer.peek(len)[len - 1];
            if (last !== 0x0d) return { oversize: true };
          }
          return { needMore: true };
        }
        let lineLength = newline;
        const raw = conn.buffer.read(newline + 1);
        if (lineLength > 0 && raw[lineLength - 1] === 0x0d) lineLength -= 1;
        if (lineLength > ep.maxMessageBytes) return { oversize: true };
        return { message: raw.subarray(0, lineLength) };
      }
      if (conn.buffer.length < 4) return { needMore: true };
      const header = conn.buffer.peek(4);
      const length = new DataView(header.buffer, header.byteOffset, 4).getUint32(0, false);
      if (length > ep.maxMessageBytes) return { oversize: true };
      if (conn.buffer.length < 4 + length) return { needMore: true };
      conn.buffer.consume(4);
      return { message: conn.buffer.read(length) };
    };

    const startStreamHandler = async (conn: TcpConn, actor: Requestor): Promise<void> => {
      let controller!: ReadableStreamDefaultController<StreamMessage>;
      const input = new ReadableStream<StreamMessage>(
        {
          start(c) {
            controller = c;
          },
          pull() {
            const waiter = conn.streamInput?.demandWaiter;
            if (conn.streamInput) conn.streamInput.demandWaiter = null;
            waiter?.();
          },
        },
        { highWaterMark: 1 },
      );
      const ctx = createEnrichedServerContext(prepared.server, {
        stores,
        connId: conn.id,
        sessionId: conn.sessionId,
        onEmit: (target, msg) => {
          const bytes = encodeConnectionPayload(msg, 'emit');
          if (bytes.length > ep.maxReplyBytes) {
            throw new ConnectionEffectError('REPLY_TOO_LARGE', 'emit payload exceeds maxReplyBytes');
          }
          frameConnectionPayload(ep.framing, bytes);
          preflightEmit(target, frameConnectionPayload(ep.framing, bytes).length);
          void deliverEmit(target, bytes).catch(() => {
            telemetry.stats.emitUndelivered += 1;
          });
        },
        invoke: async () => {
          throw new Error('ctx.invoke is not available inside a stream handler');
        },
      });
      const outputDone = (async () => {
        const output = await ep.streamHandler!(actor, input, ctx as never);
        const iterable: AsyncIterable<StreamMessage> =
          Symbol.asyncIterator in Object(output)
            ? (output as AsyncIterable<StreamMessage>)
            : (async function* () {
                const reader = (output as ReadableStream<StreamMessage>).getReader();
                try {
                  for (;;) {
                    const { done, value } = await reader.read();
                    if (done) return;
                    yield value;
                  }
                } finally {
                  reader.releaseLock();
                }
              })();
        for await (const message of iterable) {
          if (conn.finalized || conn.failed) return;
          const bytes =
            message.payload && message.payload.length > 0
              ? new Uint8Array(message.payload)
              : encodeConnectionPayload(message.data, 'stream output');
          if (bytes.length > ep.maxReplyBytes) {
            telemetry.stats.oversize += 1;
            telemetry.record('oversize', { code: 'REPLY_TOO_LARGE', connectionId: conn.id });
            failConnection(conn, 'REPLY_TOO_LARGE');
            return;
          }
          await enqueueWrite(conn, frameConnectionPayload(ep.framing, bytes));
          telemetry.stats.replies += 1;
        }
        conn.closeRequested = true;
        wake(conn);
      })().catch((e) => {
        if (!conn.finalized && !conn.failed) {
          telemetry.stats.handlerErrors += 1;
          telemetry.record('handler-error', {
            code: e instanceof Error ? e.name : 'STREAM_ERROR',
            connectionId: conn.id,
          });
          failConnection(conn, 'STREAM_ERROR');
        }
      });
      conn.streamInput = { controller, demandWaiter: null, outputDone };
    };

    const processConnection = async (conn: TcpConn): Promise<void> => {
      try {
        conn.actor = await core.resolveActor(conn.id);
        const openEvent = core.makeEvent('conn.open', new Uint8Array(), conn.abort.signal);
        if (ep.streamHandler) {
          if (ep.authorize) {
            let allowed = false;
            try {
              allowed = await ep.authorize(conn.actor, openEvent);
            } catch {
              allowed = false;
            }
            if (!allowed) {
              telemetry.stats.denied += 1;
              telemetry.record('denied', { code: 'FORBIDDEN', connectionId: conn.id });
              failConnection(conn, 'FORBIDDEN');
              return;
            }
          }
          conn.opened = true;
          await startStreamHandler(conn, conn.actor);
        } else {
          await core.runHandler(conn.actor, openEvent, makeTarget(conn, 'wire'), {
            authorize: true,
            invokeDepth: 0,
          });
          conn.opened = true;
        }
      } catch (e) {
        if (!conn.failed) {
          failConnection(conn, e instanceof DispatchError ? e.code : 'OPEN_FAILED');
        }
        return;
      }
      if (conn.closeRequested) {
        if (conn.buffer.length > 0) {
          telemetry.stats.dropped += 1;
          telemetry.record('dropped', { code: 'CLOSE_REQUESTED', connectionId: conn.id, bytes: conn.buffer.length });
          conn.buffer.clear();
        }
        return;
      }
      for (;;) {
        if (conn.failed || conn.finalized) return;
        const extracted = extractMessage(conn);
        if ('oversize' in extracted) {
          telemetry.stats.oversize += 1;
          telemetry.record('oversize', { code: 'MESSAGE_TOO_LARGE', connectionId: conn.id });
          failConnection(conn, 'MESSAGE_TOO_LARGE');
          return;
        }
        if ('needMore' in extracted) {
          if (conn.peerEnded || conn.peerClosed || conn.closeRequested || conn.stopAfterDrain) {
            if (conn.buffer.length > 0) {
              telemetry.stats.partialDiscarded += 1;
              telemetry.record('partial-discarded', {
                connectionId: conn.id,
                bytes: conn.buffer.length,
              });
              conn.buffer.clear();
            }
            return;
          }
          await new Promise<void>((resolve) => {
            conn.dataWaiter = resolve;
          });
          continue;
        }
        const payload = extracted.message;
        telemetry.stats.messages += 1;
        telemetry.record('message', { connectionId: conn.id, bytes: payload.length });
        try {
          const event = core.makeEvent('msg.received', payload, conn.abort.signal);
          if (ep.streamHandler && conn.streamInput) {
            if (ep.authorize && conn.actor) {
              let allowed = false;
              try {
                allowed = await ep.authorize(conn.actor, event);
              } catch {
                allowed = false;
              }
              if (!allowed) {
                telemetry.stats.denied += 1;
                telemetry.record('denied', { code: 'FORBIDDEN', connectionId: conn.id });
                failConnection(conn, 'FORBIDDEN');
                return;
              }
            }
            while (
              conn.streamInput.controller.desiredSize !== null &&
              conn.streamInput.controller.desiredSize <= 0 &&
              !conn.failed &&
              !conn.finalized
            ) {
              await new Promise<void>((resolve) => {
                if (conn.streamInput) conn.streamInput.demandWaiter = resolve;
              });
            }
            if (conn.failed || conn.finalized) return;
            conn.streamInput.controller.enqueue({
              id: event.id,
              routeKey: ep.routeKey,
              payload,
              data: event.input,
            });
          } else if (conn.actor) {
            await core.runHandler(conn.actor, event, makeTarget(conn, 'wire'), {
              authorize: true,
              invokeDepth: 0,
            });
          }
        } catch (e) {
          failConnection(conn, e instanceof DispatchError ? e.code : 'DISPATCH_FAILED');
          return;
        }
        if (conn.socket.resume && conn.buffer.length < ep.maxBufferedBytes / 2) {
          try {
            conn.socket.resume();
          } catch {
            /* host gone */
          }
        }
        if (conn.closeRequested) {
          if (conn.buffer.length > 0) {
            telemetry.stats.dropped += 1;
            telemetry.record('dropped', {
              code: 'CLOSE_REQUESTED',
              connectionId: conn.id,
              bytes: conn.buffer.length,
            });
            conn.buffer.clear();
          }
          return;
        }
      }
    };

    const onConnection = (rawConnection: TcpConnectionLike): void => {
      if (closing || connections.size >= ep.maxConnections) {
        telemetry.stats.rejected += 1;
        telemetry.record('rejected', {
          code: closing ? 'SHUTTING_DOWN' : 'MAX_CONNECTIONS',
        });
        try {
          const destroy = (rawConnection as { destroy?: unknown }).destroy;
          const end = (rawConnection as { end?: unknown }).end;
          if (typeof destroy === 'function') destroy.call(rawConnection);
          else if (typeof end === 'function') end.call(rawConnection);
        } catch {
          /* host already gone */
        }
        return;
      }
      let socket: TcpConnectionLike;
      try {
        socket = validateTcpConnection(rawConnection);
      } catch {
        telemetry.stats.rejected += 1;
        telemetry.record('rejected', { code: 'INVALID_HOST_CONNECTION' });
        try {
          const destroy = (rawConnection as { destroy?: unknown }).destroy;
          if (typeof destroy === 'function') destroy.call(rawConnection);
        } catch {
          /* host already gone */
        }
        return;
      }
      const id = mintId('tcp');
      const conn: TcpConn = {
        id,
        sessionId: id,
        socket,
        buffer: new ByteQueue(),
        abort: new AbortController(),
        actor: null,
        opened: false,
        peerEnded: false,
        peerClosed: false,
        writable: true,
        closeRequested: false,
        failed: false,
        finalized: false,
        stopAfterDrain: false,
        outbound: Promise.resolve(),
        outboundQueuedBytes: 0,
        drainWaiters: [],
        dataWaiter: null,
        processing: Promise.resolve(),
      };
      connections.set(id, conn);
      telemetry.stats.accepted += 1;
      telemetry.record('accepted', { connectionId: id });
      socket.onData((chunk) => {
        if (conn.finalized || conn.failed) return;
        if (!(chunk instanceof Uint8Array)) {
          telemetry.stats.rejected += 1;
          telemetry.record('rejected', { code: 'INVALID_HOST_CHUNK', connectionId: id });
          failConnection(conn, 'INVALID_HOST_CHUNK');
          return;
        }
        if (chunk.length === 0) return;
        if (conn.buffer.length + chunk.length > ep.maxBufferedBytes) {
          telemetry.stats.oversize += 1;
          telemetry.record('oversize', { code: 'BUFFER_LIMIT', connectionId: id });
          failConnection(conn, 'BUFFER_LIMIT');
          return;
        }
        conn.buffer.push(new Uint8Array(chunk));
        if (socket.pause && conn.buffer.length > ep.maxBufferedBytes / 2) {
          try {
            socket.pause();
          } catch {
            /* host gone */
          }
        }
        wake(conn);
      });
      socket.onEnd?.(() => {
        conn.peerEnded = true;
        wake(conn);
      });
      socket.onClose(() => {
        conn.peerClosed = true;
        conn.peerEnded = true;
        conn.writable = false;
        conn.abort.abort();
        for (const waiter of conn.drainWaiters.splice(0)) waiter();
        wake(conn);
      });
      socket.onError?.(() => {
        telemetry.record('connection-error', { connectionId: id });
        conn.writable = false;
        conn.abort.abort();
        for (const waiter of conn.drainWaiters.splice(0)) waiter();
        wake(conn);
      });
      socket.onDrain?.(() => {
        for (const waiter of conn.drainWaiters.splice(0)) waiter();
      });
      conn.processing = (async () => {
        await processConnection(conn);
        await finalizeConnection(conn);
      })().catch(() => {
        // process/finalize handle their own telemetry; never let a
        // connection task reject into the host.
      });
    };

    let listener: TcpListenerLike;
    try {
      listener = await host.listen(
        { port: prepared.port, hostname: prepared.hostname },
        onConnection,
      );
      checkBoundPort(prepared.port, listener.address, 'serveTcp');
    } catch (e) {
      throw e;
    }
    listener.onError?.((err) => {
      telemetry.record('listener-error', {
        code: err instanceof Error ? err.name : 'LISTENER_ERROR',
      });
      prepared.server.logger.error('endgo/connections tcp listener error');
    });
    telemetry.record('listening', { bytes: listener.address.port });

    const handle: ConnectionHandle = {
      endpointId: ep.id,
      transport: 'tcp',
      address: listener.address,
      port: listener.address.port,
      hostname: listener.address.hostname,
      decisions: prepared.decisions,
      stats: () => telemetry.snapshot(),
      connectionCount: () => connections.size,
      close: () => {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          closing = true;
          let listenerError: unknown;
          try {
            await listener.close();
          } catch (e) {
            listenerError = e;
          }
          const live = [...connections.values()];
          for (const conn of live) {
            conn.stopAfterDrain = true;
            wake(conn);
          }
          const drained = await withTimeout(
            Promise.all(live.map((conn) => conn.processing)),
            prepared.drainTimeoutMs,
          );
          if (!drained.done) {
            telemetry.record('drain-timeout', { code: 'DRAIN_TIMEOUT' });
            for (const conn of [...connections.values()]) {
              failConnection(conn, 'DRAIN_TIMEOUT');
            }
            await withTimeout(
              Promise.all(live.map((conn) => conn.processing)),
              prepared.drainTimeoutMs,
            );
          }
          activeEndpoints.delete(ep);
          telemetry.record('shutdown');
          if (listenerError) throw listenerError;
        })();
        return closePromise;
      },
    };
    return handle;
  } catch (e) {
    activeEndpoints.delete(ep);
    throw e;
  }
}

// ---------------------------------------------------------------------------
// UDP shell
// ---------------------------------------------------------------------------

interface UdpDatagram {
  readonly data: Uint8Array;
  readonly sender: UdpSenderLike;
}

export async function serveUdp<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
>(
  endpoint: ConnectionEndpoint<TEnv, TServices>,
  options: ServeUdpOptions<TEnv, TServices>,
): Promise<ConnectionHandle> {
  const { endpoint: ep, options: opts } = validateServeOptions(endpoint, options, 'udp');
  const typedEndpoint = ep as ConnectionEndpoint<TEnv, TServices>;
  if (activeEndpoints.has(ep)) {
    throw new Error(
      `serveUdp: endpoint "${ep.id}" is already being served; double-binding is refused (close the handle first)`,
    );
  }
  activeEndpoints.add(ep);
  try {
    const explicitHost = (options as ServeUdpOptions).host;
    const host = explicitHost
      ? validateUdpHost(explicitHost)
      : validateUdpHost((await resolveUdpHost()).host);
    const decisions = reconcileBeforeBind(ep, opts, explicitHost !== undefined);
    const prepared = prepare(typedEndpoint, opts as ServeConnectionOptions<TEnv, TServices>, decisions);
    const core = createShellCore(prepared);
    const { telemetry, stores } = prepared;
    const queue: UdpDatagram[] = [];
    let queuedBytes = 0;
    let processing: Promise<void> | null = null;
    let closing = false;
    let closePromise: Promise<void> | null = null;
    const queueCapCount = ep.streamPolicy?.maxInFlight ?? 64;
    const queueCapBytes = ep.maxDatagramBytes * queueCapCount;
    /** Sender-affinity sessions: sessionId -> sender (insertion-ordered LRU). */
    const sessions = new Map<string, UdpSenderLike>();
    const activeAborts = new Set<AbortController>();
    let socket: UdpSocketLike;

    const sessionIdFor = async (sender: UdpSenderLike): Promise<string> => {
      const key = `${sender.hostname}:${sender.port}`;
      try {
        const digest = await crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(key),
        );
        const hex = [...new Uint8Array(digest)]
          .map((b) => b.toString(16).padStart(2, '0'))
          .join('');
        return `udp-${hex.slice(0, 32)}`;
      } catch {
        let hash = 0x811c9dc5;
        for (let i = 0; i < key.length; i++) {
          hash ^= key.charCodeAt(i);
          hash = Math.imul(hash, 0x01000193);
        }
        return `udp-${(hash >>> 0).toString(16)}`;
      }
    };

    const preflightEmit = (target: EmitTarget): void => {
      if (target.type === 'topic') return;
      if (!sessions.has(target.id)) {
        throw new ConnectionEffectError(
          'EMIT_UNDELIVERABLE',
          `emit target ${target.type} "${target.id}" has no known sender session ` +
            '(UDP emit needs sessionAffinity: "sender")',
        );
      }
    };

    const deliverEmit = async (target: EmitTarget, bytes: Uint8Array): Promise<void> => {
      if (target.type === 'topic') {
        for (const sender of [...sessions.values()]) {
          try {
            await socket.send(bytes, sender);
            telemetry.stats.emitted += 1;
          } catch {
            telemetry.stats.emitUndelivered += 1;
            telemetry.record('emit-undelivered', { code: 'SEND_FAILED' });
          }
        }
        return;
      }
      const sender = sessions.get(target.id);
      if (!sender) {
        throw new ConnectionEffectError('EMIT_UNDELIVERABLE', 'emit target vanished during delivery');
      }
      await socket.send(bytes, sender);
      telemetry.stats.emitted += 1;
    };

    const dispatchDatagram = async (datagram: UdpDatagram): Promise<void> => {
      const abort = new AbortController();
      activeAborts.add(abort);
      let sessionId: string;
      let ephemeral = false;
      if (ep.sessionAffinity === 'sender') {
        sessionId = await sessionIdFor(datagram.sender);
        const existing = sessions.get(sessionId);
        if (existing) sessions.delete(sessionId);
        sessions.set(sessionId, datagram.sender);
        while (sessions.size > ep.maxSessions) {
          const oldest = sessions.keys().next().value as string;
          sessions.delete(oldest);
          stores.session.delete(oldest);
          telemetry.stats.dropped += 1;
          telemetry.record('session-evicted', { code: 'MAX_SESSIONS' });
        }
      } else {
        sessionId = mintId('udp');
        ephemeral = true;
      }
      try {
        const actor = await core.resolveActor(null);
        const event = core.makeEvent('msg.received', datagram.data, abort.signal);
        const target: DispatchTarget = {
          connectionId: sessionId,
          sessionId,
          replyMode: 'wire',
          reply: async (bytes) => {
            await socket.send(bytes, datagram.sender);
          },
          preflightEmit: (emitTarget) => preflightEmit(emitTarget),
          emit: deliverEmit,
          close: async () => {
            throw new ConnectionEffectError(
              'INVALID_EFFECTS',
              'close effect is not expressible on UDP',
            );
          },
        };
        await core.runHandler(actor, event, target, {
          authorize: true,
          invokeDepth: 0,
        });
      } catch (e) {
        // Deny / handler error / invalid effects / decode error: drop
        // with telemetry, never reflect an error to the sender.
        telemetry.stats.dropped += 1;
        telemetry.record('dropped', {
          code: e instanceof DispatchError ? e.code : 'DISPATCH_FAILED',
          bytes: datagram.data.length,
        });
      } finally {
        activeAborts.delete(abort);
        if (ephemeral) {
          disposeConnection(stores, sessionId);
          stores.session.delete(sessionId);
        }
      }
    };

    const kickProcessing = (): void => {
      if (processing) return;
      processing = (async () => {
        while (queue.length > 0) {
          const datagram = queue.shift()!;
          queuedBytes -= datagram.data.length;
          await dispatchDatagram(datagram);
        }
      })()
        .catch(() => {})
        .finally(() => {
          processing = null;
          if (queue.length > 0 && !closing) kickProcessing();
        });
    };

    const onMessage = (
      data: Uint8Array,
      sender: UdpSenderLike,
      meta?: { truncated?: boolean },
    ): void => {
      telemetry.stats.datagrams += 1;
      if (closing) {
        telemetry.stats.dropped += 1;
        telemetry.record('dropped', { code: 'SHUTTING_DOWN' });
        return;
      }
      let validSender: UdpSenderLike;
      try {
        validSender = validateUdpSender(sender);
      } catch {
        telemetry.stats.dropped += 1;
        telemetry.record('dropped', { code: 'INVALID_SENDER' });
        return;
      }
      if (!(data instanceof Uint8Array)) {
        telemetry.stats.dropped += 1;
        telemetry.record('dropped', { code: 'INVALID_HOST_DATAGRAM' });
        return;
      }
      if (meta?.truncated || data.length > ep.maxDatagramBytes) {
        telemetry.stats.oversize += 1;
        telemetry.stats.dropped += 1;
        telemetry.record('oversize', {
          code: meta?.truncated ? 'DATAGRAM_TRUNCATED' : 'DATAGRAM_TOO_LARGE',
          bytes: data.length,
        });
        return;
      }
      if (queue.length >= queueCapCount || queuedBytes + data.length > queueCapBytes) {
        telemetry.stats.dropped += 1;
        telemetry.record('dropped', { code: 'QUEUE_FULL', bytes: data.length });
        return;
      }
      const copy = new Uint8Array(data);
      queue.push({ data: copy, sender: validSender });
      queuedBytes += copy.length;
      telemetry.stats.messages += 1;
      telemetry.record('message', { bytes: copy.length });
      kickProcessing();
    };

    try {
      socket = await host.bind(
        { port: prepared.port, hostname: prepared.hostname },
        onMessage,
      );
      checkBoundPort(prepared.port, socket.address, 'serveUdp');
    } catch (e) {
      throw e;
    }
    socket.onError?.((err) => {
      telemetry.record('socket-error', {
        code: err instanceof Error ? err.name : 'SOCKET_ERROR',
      });
      prepared.server.logger.error('endgo/connections udp socket error');
    });
    telemetry.record('listening', { bytes: socket.address.port });

    const handle: ConnectionHandle = {
      endpointId: ep.id,
      transport: 'udp',
      address: socket.address,
      port: socket.address.port,
      hostname: socket.address.hostname,
      decisions: prepared.decisions,
      stats: () => telemetry.snapshot(),
      connectionCount: () => sessions.size,
      close: () => {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          closing = true;
          const drained = await withTimeout(
            (async () => {
              while (processing || queue.length > 0) {
                if (processing) await processing;
                else kickProcessing();
              }
            })(),
            prepared.drainTimeoutMs,
          );
          if (!drained.done) {
            telemetry.record('drain-timeout', { code: 'DRAIN_TIMEOUT' });
            for (const abort of activeAborts) abort.abort();
            queue.length = 0;
            queuedBytes = 0;
          }
          let socketError: unknown;
          try {
            await socket.close();
          } catch (e) {
            socketError = e;
          }
          for (const sessionId of sessions.keys()) {
            stores.session.delete(sessionId);
            disposeConnection(stores, sessionId);
          }
          sessions.clear();
          activeEndpoints.delete(ep);
          telemetry.record('shutdown');
          if (socketError) throw socketError;
        })();
        return closePromise;
      },
    };
    return handle;
  } catch (e) {
    activeEndpoints.delete(ep);
    throw e;
  }
}

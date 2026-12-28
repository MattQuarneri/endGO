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
  StreamPolicy,
} from '../types.js';
import { createEvent } from '../unified.js';
import {
  CONNECTION_DEFAULTS,
  ConnectionEffectError,
  deepFreezeSnapshot,
  encodeConnectionPayload,
  frameConnectionPayload,
  freezeActorSnapshot,
  isConnectionEndpoint,
  planConnectionEffects,
  snapshotEmitTarget,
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
  /** Stable shell code (never an error class name or message). */
  readonly code?: string;
  readonly connectionId?: string;
  readonly bytes?: number;
  /** Bound port, on the 'listening' record only. */
  readonly port?: number;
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
  /** Planned effects that failed during apply (partial batch, recorded). */
  readonly applyFailures: number;
  /** TCP open-gate and idle timeouts. */
  readonly timeouts: number;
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
   * Operator env for the default shell context. Plain-object env is
   * deep-cloned and deep-frozen (nested plain data included), and
   * each dispatched event receives a fresh copy, so later mutation
   * (including of Date/Uint8Array values, which freezing cannot
   * seal) cannot leak across connections. Class-instance env is
   * passed by reference and not frozen — the operator owns it and its
   * mutations are visible (copying would break private fields).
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
    applyFailures: 0,
    timeouts: 0,
  };
  constructor(
    private readonly endpoint: ConnectionEndpoint<any, any>,
    private readonly onTelemetry?: (record: ConnectionTelemetryRecord) => void,
  ) {}
  record(
    outcome: string,
    opts: { code?: string; connectionId?: string; bytes?: number; port?: number } = {},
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
): { server: ServerContext<TEnv, TServices>; envSnapshot: unknown } {
  let frozenEnv: unknown = {};
  if (env !== undefined) {
    if (!env || typeof env !== 'object') {
      throw new TypeError('serve options env must be an object');
    }
    const proto = Object.getPrototypeOf(env);
    frozenEnv =
      proto === Object.prototype || proto === null
        ? deepFreezeSnapshot({ ...(env as Record<string, unknown>) })
        : env;
  }
  const listeners = new Map<string, Array<(payload?: unknown) => void | Promise<void>>>();
  const guidance =
    'this is the minimal connections shell context; pass { server } to serveTcp/serveUdp ' +
    'to register endpoints/middleware on an endGO app';
  const server = {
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
  // Plain-object env: the snapshot is re-copied per dispatched event
  // (see serverForEvent) so Date/Uint8Array mutation by one
  // handler cannot reach the next connection. Class-instance env
  // stays by reference (operator-owned), so no snapshot is kept.
  const plainEnv =
    env !== undefined &&
    (Object.getPrototypeOf(env) === Object.prototype ||
      Object.getPrototypeOf(env) === null);
  return { server, envSnapshot: plainEnv ? frozenEnv : undefined };
}

interface PreparedServe<TEnv, TServices> {
  readonly endpoint: ConnectionEndpoint<TEnv, TServices>;
  readonly port: number;
  readonly hostname?: string;
  readonly server: ServerContext<TEnv, TServices>;
  /** Plain-object env snapshot to re-copy per event; undefined for
   * operator-supplied server or class-instance env. */
  readonly envSnapshot?: unknown;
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
    return hasExplicitHost
      ? [
          ...reconciled.decisions,
          `endpoint ${endpoint.id}: explicit host seam supplied by the composition root; ` +
            'the seam is operator-asserted, the manifest claim above still had to reconcile',
        ]
      : reconciled.decisions;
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
    return [
      `endpoint ${endpoint.id}: explicit host seam supplied by the composition root; ` +
        `${endpoint.transport} is proven by binding, not by a manifest claim`,
    ];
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

function drainBudgetFor(
  endpoint: { readonly streamPolicy?: StreamPolicy },
  options: { readonly drainTimeoutMs?: number },
): number {
  return (
    options.drainTimeoutMs ??
    endpoint.streamPolicy?.drainTimeoutMs ??
    CONNECTION_DEFAULTS.drainTimeoutMs
  );
}

function prepare<TEnv, TServices>(
  endpoint: ConnectionEndpoint<TEnv, TServices>,
  options: ServeConnectionOptions<TEnv, TServices>,
  decisions: readonly string[],
): PreparedServe<TEnv, TServices> {
  const minimal = options.server
    ? undefined
    : minimalServer<TEnv, TServices>(options.env, endpoint.id);
  return {
    endpoint,
    port: options.port,
    hostname: options.hostname,
    server: options.server ?? minimal!.server,
    envSnapshot: minimal?.envSnapshot,
    stores: options.stores ?? createUnifiedStores(),
    telemetry: new ShellTelemetry(endpoint, options.onTelemetry),
    drainTimeoutMs: drainBudgetFor(endpoint, options),
    decisions,
  };
}

function normalizeHostname(hostname: string): string {
  let host = hostname.trim().toLowerCase();
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1);
  const zone = host.indexOf('%');
  if (zone !== -1) host = host.slice(0, zone);
  if (host.startsWith('::ffff:')) host = host.slice('::ffff:'.length);
  return host;
}

function isWildcardHost(host: string): boolean {
  return host === '0.0.0.0' || host === '::' || host === '*';
}

function isLoopbackHost(host: string): boolean {
  return host === 'localhost' || host === '::1' || /^127\.\d+\.\d+\.\d+$/.test(host);
}

/**
 * Refuse a lying host's bound address: wrong port, or a bind scope
 * other than the one requested (asked for loopback, bound to all
 * interfaces is the dangerous direction and is refused). Equivalence
 * is deliberately narrow: exact match, IPv4-mapped IPv6, wildcard
 * for wildcard, loopback for 'localhost'. A requested name other
 * than localhost must be reported back verbatim — pass an IP literal
 * for a verifiable scope. No hostname requested means the host
 * default, whatever family/scope that is (documented per platform).
 */
function checkBoundAddress(
  requestedPort: number,
  requestedHostname: string | undefined,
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
  if (requestedHostname === undefined) return;
  if (address.hostname === undefined) {
    throw new Error(
      `${label}: hostname "${requestedHostname}" was requested but the host reported ` +
        'no bound hostname; refusing to serve on an unproven bind scope',
    );
  }
  const requested = normalizeHostname(requestedHostname);
  const reported = normalizeHostname(address.hostname);
  const matches =
    requested === reported ||
    (isWildcardHost(requested) && isWildcardHost(reported)) ||
    (requested === 'localhost' && isLoopbackHost(reported));
  if (!matches) {
    throw new Error(
      `${label}: host reported bound hostname "${address.hostname}", not the requested ` +
        `"${requestedHostname}"; refusing a lying host (bind scope is not what was asked for)`,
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

/**
 * Await a host close() that may never resolve (lying host, Node
 * server.close waiting on a live connection). Bounded by the drain
 * budget; a timeout is telemetered and reported as no error — the
 * shell has already drained/destroyed what it owns, and hanging
 * handle.close() forever helps no one. A real close error is
 * returned for the caller to throw after cleanup.
 */
async function closeBounded(
  closePromise: Promise<void>,
  timeoutMs: number,
  telemetry: ShellTelemetry,
  code: string,
): Promise<unknown> {
  const settled = closePromise.then(
    () => ({ error: undefined as unknown }),
    (error: unknown) => ({ error }),
  );
  const result = await withTimeout(settled, timeoutMs);
  if (!result.done) {
    telemetry.record('host-close-timeout', { code });
    return undefined;
  }
  return result.value.error;
}

// ---------------------------------------------------------------------------
// Shared dispatch: authorize -> handler -> plan (validate all) -> apply
// in order. Delivery differs per transport and is injected.
// ---------------------------------------------------------------------------

interface DispatchTarget {
  readonly connectionId: string;
  /**
   * Id safe for telemetry. TCP: the connection id. UDP: a per-datagram
   * id — never the sender-session id, which is derived from the
   * sender address and must not leak into telemetry.
   */
  readonly telemetryConnectionId?: string;
  readonly sessionId: string;
  /**
   * Called once authorize passes (or no authorize is declared),
   * before the handler runs: register/flag the connection or sender
   * session as authorized for emit fan-out only here, never before.
   */
  readonly onAuthorized?: () => void;
  /**
   * Called when authorize denies (false or throw), before the
   * dispatch fails: revoke any earlier authorization state (UDP
   * sender session) so authorization is never sticky past a denial.
   */
  readonly onDenied?: () => void;
  /**
   * True when this dispatch's effects must no longer apply: the
   * connection failed, the shell finished closing, or the datagram
   * was aborted after a drain timeout. Checked after the handler
   * returns, so effects never land after close() resolves.
   */
  readonly cancelled?: () => boolean;
  /** Deliver the reply bytes; capture mode returns the payload instead. */
  readonly reply: (bytes: Uint8Array) => Promise<void>;
  readonly replyMode: 'wire' | 'capture' | 'undeliverable';
  /** Preflight a direct emit target; throws when undeliverable. */
  readonly preflightEmit: (target: EmitTarget, framedBytes: number) => void;
  readonly emit: (target: EmitTarget, bytes: Uint8Array) => Promise<void>;
  readonly close: (code: number, reason?: string) => Promise<void>;
}

/**
 * Per-event emit budget, shared across the whole ctx.invoke tree
 * rooted at the outer event: side-channel emits reserve against it
 * when queued, returned emit effects when their batch validates.
 * Without sharing, each nested invoke would mint a fresh budget and
 * the per-event cap (the UDP amplification bound) would be void.
 */
interface EmitBudget {
  emits: number;
  emitBytes: number;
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
    opts: { authorize: boolean; invokeDepth: number; budget?: EmitBudget },
  ): Promise<{ replyPayload?: unknown }>;
}

function createShellCore<TEnv, TServices>(
  prepared: PreparedServe<TEnv, TServices>,
): ShellCore<TEnv, TServices> {
  const { endpoint, server, stores, telemetry } = prepared;

  // Plain-object operator env is re-copied per dispatched event so a
  // handler mutating a Date/Uint8Array in ctx.env cannot leak into
  // the next connection/event (freezing cannot seal those types).
  const serverForEvent = (): ServerContext<TEnv, TServices> =>
    prepared.envSnapshot === undefined
      ? server
      : { ...server, env: deepFreezeSnapshot(prepared.envSnapshot) as TEnv };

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
    // Fresh snapshot per connection/datagram: the fixed actor's
    // Date/Uint8Array values are copied, never shared mutable.
    if (endpoint.actor) return freezeActorSnapshot(endpoint.actor, 'actor');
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
    const telemetryId = target.telemetryConnectionId ?? target.connectionId;
    if (opts.authorize && endpoint.authorize) {
      let allowed: boolean;
      try {
        allowed = await endpoint.authorize(actor, event);
      } catch {
        telemetry.stats.denied += 1;
        telemetry.record('denied', { code: 'AUTHORIZE_ERROR', connectionId: telemetryId });
        target.onDenied?.();
        throw new DispatchError('AUTHORIZE_ERROR', 'authorize threw; denying');
      }
      if (!allowed) {
        telemetry.stats.denied += 1;
        telemetry.record('denied', { code: 'FORBIDDEN', connectionId: telemetryId });
        target.onDenied?.();
        throw new DispatchError('FORBIDDEN', 'policy denied');
      }
    }
    // Authorized (or public): only now may the connection/session
    // join emit fan-out. A denied sender/connection is never
    // registered, receives no topic emits, and evicts nobody.
    target.onAuthorized?.();
    const handler = endpoint.eventHandler;
    if (!handler) {
      throw new DispatchError('NO_HANDLER', 'endpoint has no eventHandler');
    }
    // Side-channel emits are queued into this event's effect batch,
    // not delivered during the handler: they validate with the batch
    // (size, framing, target preflight, per-event emit budget) and
    // apply in call order ahead of the returned effects. A handler
    // throw or an invalid returned batch discards them too — the
    // batch is atomic across both surfaces. (ctx.invoke is a nested
    // dispatch with its own batch; it commits on its own validation,
    // but draws on this event's shared emit budget.)
    const budget: EmitBudget = opts.budget ?? { emits: 0, emitBytes: 0 };
    const sideQueue: Array<Extract<PlannedEffect, { kind: 'emit' }>> = [];
    const ctx = createEnrichedServerContext(serverForEvent(), {
      stores,
      connId: target.connectionId,
      sessionId: target.sessionId,
      onEmit: (emitTarget, msg) => {
        if (target.cancelled?.()) {
          throw new ConnectionEffectError(
            'EMIT_UNDELIVERABLE',
            'connection/shell is closed; side-channel emit discarded',
          );
        }
        const bytes = encodeConnectionPayload(msg, 'emit');
        if (bytes.length > endpoint.maxReplyBytes) {
          throw new ConnectionEffectError(
            'REPLY_TOO_LARGE',
            `emit payload ${bytes.length} bytes exceeds maxReplyBytes ${endpoint.maxReplyBytes}`,
          );
        }
        if (
          budget.emits + 1 > endpoint.maxEmitsPerEvent ||
          budget.emitBytes + bytes.length > endpoint.maxEmitBytesPerEvent
        ) {
          throw new ConnectionEffectError(
            'EMIT_BUDGET_EXCEEDED',
            'per-event emit budget exceeded (maxEmitsPerEvent / maxEmitBytesPerEvent)',
          );
        }
        const framed = frameConnectionPayload(endpoint.framing, bytes);
        const snapshot = snapshotEmitTarget(emitTarget);
        target.preflightEmit(snapshot, framed.length);
        sideQueue.push({ kind: 'emit', target: snapshot, bytes });
        budget.emits += 1;
        budget.emitBytes += bytes.length;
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
          { authorize: true, invokeDepth: opts.invokeDepth + 1, budget },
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
        code: 'HANDLER_ERROR',
        connectionId: telemetryId,
      });
      server.logger.error(
        `endgo/connections ${endpoint.id} handler error (queued side-channel emits discarded)`,
      );
      throw new DispatchError('HANDLER_ERROR', 'handler threw');
    }
    if (target.cancelled?.()) {
      // The connection failed / shell finished closing while the
      // handler ran (drain timeout, open timeout). Nothing applies,
      // including queued side-channel emits — counted, never silent.
      telemetry.stats.dropped += 1;
      telemetry.record('effects-discarded', {
        code: 'CONNECTION_CLOSED',
        connectionId: telemetryId,
      });
      throw new DispatchError('CONNECTION_CLOSED', 'effects discarded: connection/shell closed');
    }
    let planned: readonly PlannedEffect[];
    try {
      planned = planConnectionEffects(normalizeEffects(out), {
        maxReplyBytes: endpoint.maxReplyBytes,
        framing: endpoint.framing,
        transport: endpoint.transport,
        maxEmits: endpoint.maxEmitsPerEvent - budget.emits,
        maxEmitBytes: endpoint.maxEmitBytesPerEvent - budget.emitBytes,
      });
      // Preflight direct emit targets (side-channel included, again:
      // a target may have vanished during the handler) before
      // applying anything, so an undeliverable emit fails the whole
      // batch atomically.
      for (const effect of [...sideQueue, ...planned]) {
        if (effect.kind === 'emit') {
          target.preflightEmit(
            effect.target,
            frameConnectionPayload(endpoint.framing, effect.bytes).length,
          );
        }
      }
      // Reserve the validated batch's emits against the shared
      // budget synchronously (no await since planning), so a later
      // or parallel invoke in this tree sees them spent.
      for (const effect of planned) {
        if (effect.kind === 'emit') {
          budget.emits += 1;
          budget.emitBytes += effect.bytes.length;
        }
      }
    } catch (e) {
      const code = e instanceof ConnectionEffectError ? e.code : 'INVALID_EFFECTS';
      telemetry.stats.invalidEffects += 1;
      if (code === 'REPLY_TOO_LARGE') telemetry.stats.oversize += 1;
      telemetry.record('invalid-effects', { code, connectionId: telemetryId });
      throw new DispatchError(code, e instanceof Error ? e.message : String(e));
    }
    const replyEffect = normalizeEffects(out).find((e) => e.kind === 'reply');
    const batch = [...sideQueue, ...planned];
    for (let i = 0; i < batch.length; i++) {
      const effect = batch[i];
      // Re-check before every effect, not just before the batch: a
      // blocked send can span handle.close() resolving, and effects
      // after that point must not land. Remaining effects are
      // discarded and counted, never applied silently late.
      if (target.cancelled?.()) {
        telemetry.stats.dropped += batch.length - i;
        telemetry.record('effects-discarded', {
          code: 'CONNECTION_CLOSED',
          connectionId: telemetryId,
        });
        throw new DispatchError(
          'CONNECTION_CLOSED',
          'remaining effects discarded: connection/shell closed during apply',
        );
      }
      try {
        switch (effect.kind) {
          case 'reply':
            if (target.replyMode === 'wire') {
              await target.reply(effect.bytes);
              telemetry.stats.replies += 1;
              telemetry.record('reply', {
                connectionId: telemetryId,
                bytes: effect.bytes.length,
              });
            } else if (target.replyMode === 'undeliverable') {
              telemetry.stats.emitUndelivered += 1;
              telemetry.record('reply-undeliverable', {
                connectionId: telemetryId,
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
      } catch (e) {
        // Apply-time failure: earlier effects in the batch already
        // landed (that is recorded, not hidden), later ones do not
        // run. The failure is counted with a stable code.
        const code =
          e instanceof ConnectionEffectError ? e.code : 'APPLY_FAILED';
        telemetry.stats.applyFailures += 1;
        if (effect.kind === 'emit' || effect.kind === 'reply') {
          telemetry.stats.emitUndelivered += 1;
        }
        telemetry.record('apply-failed', { code, connectionId: telemetryId });
        throw new DispatchError(
          'APPLY_FAILED',
          `effect ${effect.kind} failed during apply (${code})`,
        );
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
  /** Index of the first live chunk (avoids O(n) shift per consume). */
  private headIndex = 0;
  private headOffset = 0;
  /**
   * Bytes from the queue head already known to contain no newline.
   * Line framing resumes scanning here instead of rescanning the
   * whole partial line on every chunk (quadratic on trickle input).
   */
  private scannedNoNewline = 0;
  length = 0;
  push(chunk: Uint8Array): void {
    if (chunk.length === 0) return;
    this.chunks.push(chunk);
    this.length += chunk.length;
  }
  peek(n: number): Uint8Array {
    const out = new Uint8Array(n);
    let written = 0;
    for (let i = this.headIndex; i < this.chunks.length && written < n; i++) {
      const chunk = this.chunks[i];
      const start = i === this.headIndex ? this.headOffset : 0;
      const take = Math.min(chunk.length - start, n - written);
      out.set(chunk.subarray(start, start + take), written);
      written += take;
    }
    return out;
  }
  consume(n: number): void {
    this.scannedNoNewline = Math.max(0, this.scannedNoNewline - n);
    let remaining = n;
    while (remaining > 0 && this.headIndex < this.chunks.length) {
      const chunk = this.chunks[this.headIndex];
      const available = chunk.length - this.headOffset;
      if (available <= remaining) {
        remaining -= available;
        this.length -= available;
        this.headIndex += 1;
        this.headOffset = 0;
      } else {
        this.headOffset += remaining;
        this.length -= remaining;
        remaining = 0;
      }
    }
    if (this.headIndex === this.chunks.length) {
      this.chunks = [];
      this.headIndex = 0;
      this.headOffset = 0;
    } else if (this.headIndex > 64 && this.headIndex * 2 > this.chunks.length) {
      this.chunks = this.chunks.slice(this.headIndex);
      this.headIndex = 0;
    }
  }
  read(n: number): Uint8Array {
    const out = this.peek(n);
    this.consume(n);
    return out;
  }
  indexOfNewline(): number {
    let index = 0;
    for (let i = this.headIndex; i < this.chunks.length; i++) {
      const chunk = this.chunks[i];
      const start = i === this.headIndex ? this.headOffset : 0;
      const available = chunk.length - start;
      if (index + available <= this.scannedNoNewline) {
        index += available;
        continue;
      }
      const scanFrom = start + Math.max(0, this.scannedNoNewline - index);
      for (let j = scanFrom; j < chunk.length; j++) {
        if (chunk[j] === 0x0a) return index + (j - start);
      }
      index += available;
    }
    this.scannedNoNewline = this.length;
    return -1;
  }
  clear(): void {
    this.chunks = [];
    this.headIndex = 0;
    this.headOffset = 0;
    this.scannedNoNewline = 0;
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
  /** True only after the conn.open authorize gate passes. */
  authorized: boolean;
  /** Writes still allowed while finalize runs conn.close handling. */
  finalizeWrites: boolean;
  /** Last complete inbound message (or open); idle deadline anchor. */
  lastActivityAt: number;
  peerEnded: boolean;
  peerClosed: boolean;
  writable: boolean;
  closeRequested: boolean;
  failed: boolean;
  /** conn.close handler timed out: its late effects are discarded. */
  closeEffectsCancelled: boolean;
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
    const refusedCloseTimeoutMs = drainBudgetFor(ep, opts);
    const host = explicitHost
      ? validateTcpHost(explicitHost, { refusedCloseTimeoutMs })
      : validateTcpHost((await resolveTcpHost()).host, { refusedCloseTimeoutMs });
    const decisions = reconcileBeforeBind(ep, opts, explicitHost !== undefined);
    const prepared = prepare(typedEndpoint, opts as ServeConnectionOptions<TEnv, TServices>, decisions);
    const core = createShellCore(prepared);
    const { telemetry, stores } = prepared;
    const connections = new Map<string, TcpConn>();
    let closing = false;
    /** True once handle.close() has finished; no effects apply after. */
    let shellClosed = false;
    let closePromise: Promise<void> | null = null;

    const wake = (conn: TcpConn): void => {
      conn.dataWaiter?.();
      conn.dataWaiter = null;
    };

    const enqueueWrite = (conn: TcpConn, framed: Uint8Array): Promise<void> => {
      if ((conn.finalized && !conn.finalizeWrites) || !conn.writable) {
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
        if (
          conn.sessionId === sessionId &&
          (!conn.finalized || conn.finalizeWrites)
        ) {
          return conn;
        }
      }
      return undefined;
    };

    /** Live, authorized, writable: eligible for emit delivery. */
    const emitEligible = (conn: TcpConn): boolean =>
      conn.authorized &&
      conn.writable &&
      !conn.failed &&
      (!conn.finalized || conn.finalizeWrites);

    const preflightEmit = (target: EmitTarget, framedBytes: number): void => {
      if (target.type === 'topic') return;
      const conn =
        target.type === 'connection' ? connections.get(target.id) : findBySession(target.id);
      if (!conn || !emitEligible(conn)) {
        throw new ConnectionEffectError(
          'EMIT_UNDELIVERABLE',
          `emit target ${target.type} "${target.id}" has no live authorized connection`,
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
        let delivered = 0;
        for (const conn of [...connections.values()]) {
          // Pending-authorize connections are not subscribers yet.
          if (!emitEligible(conn)) continue;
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
            delivered += 1;
          } catch {
            telemetry.stats.emitUndelivered += 1;
            telemetry.record('emit-undelivered', {
              code: 'WRITE_FAILED',
              connectionId: conn.id,
            });
          }
        }
        if (delivered === 0) {
          // Broadcast to nobody is counted, never silent.
          telemetry.stats.emitUndelivered += 1;
          telemetry.record('emit-undelivered', { code: 'NO_SUBSCRIBERS' });
        }
        return;
      }
      const conn =
        target.type === 'connection' ? connections.get(target.id) : findBySession(target.id);
      if (!conn || !emitEligible(conn)) {
        throw new ConnectionEffectError(
          'EMIT_UNDELIVERABLE',
          'emit target vanished or lost authorization during delivery',
        );
      }
      await enqueueWrite(conn, framed);
      telemetry.stats.emitted += 1;
      telemetry.record('emit', { connectionId: conn.id, bytes: bytes.length });
    };

    const makeTarget = (
      conn: TcpConn,
      replyMode: DispatchTarget['replyMode'],
      opts: { failedAtStart?: boolean } = {},
    ): DispatchTarget => ({
      connectionId: conn.id,
      sessionId: conn.sessionId,
      replyMode,
      onAuthorized: () => {
        if (!conn.failed && (!conn.finalized || conn.finalizeWrites)) {
          conn.authorized = true;
        }
      },
      onDenied: () => {
        conn.authorized = false;
      },
      // A conn.close handler for an already-failed connection may
      // still emit to others (its reply is counted undeliverable);
      // failing during the handler, or the shell finishing close,
      // discards the batch.
      cancelled: () =>
        shellClosed ||
        conn.closeEffectsCancelled ||
        (conn.failed && !opts.failedAtStart),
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
      if ((conn.finalized && !conn.finalizeWrites) || conn.failed) return;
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
      // Writes stay open while conn.close handling and stream output
      // drain, so a close-handler reply actually reaches the wire;
      // they close before the outbound drain completes. A reply that
      // still cannot go out is counted undeliverable by runHandler.
      conn.finalizeWrites = true;
      conn.abort.abort();
      if (conn.opened && ep.eventHandler && conn.actor) {
        try {
          const event = core.makeEvent('conn.close', new Uint8Array(), conn.abort.signal);
          const closeHandling = core.runHandler(
            conn.actor,
            event,
            makeTarget(
              conn,
              conn.writable && !conn.failed ? 'wire' : 'undeliverable',
              { failedAtStart: conn.failed },
            ),
            { authorize: false, invokeDepth: 0 },
          );
          if (ep.closeTimeoutMs > 0) {
            const settled = await withTimeout(closeHandling, ep.closeTimeoutMs);
            if (!settled.done) {
              // A hanging conn.close handler must not hold the
              // connection slot: finalize proceeds, and the
              // handler's late effects are discarded (cancelled
              // check) and counted when it eventually returns.
              telemetry.stats.timeouts += 1;
              telemetry.record('close-timeout', {
                code: 'CLOSE_TIMEOUT',
                connectionId: conn.id,
              });
              conn.closeEffectsCancelled = true;
              closeHandling.catch(() => {});
            }
          } else {
            await closeHandling;
          }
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
      conn.finalizeWrites = false;
      if (conn.writable && !conn.failed && !conn.peerClosed) {
        await withTimeout(conn.outbound, prepared.drainTimeoutMs);
        try {
          await withTimeout(
            Promise.resolve(conn.socket.end()),
            prepared.drainTimeoutMs,
          );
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
      const ctx = createEnrichedServerContext(
        prepared.envSnapshot === undefined
          ? prepared.server
          : {
              ...prepared.server,
              env: deepFreezeSnapshot(prepared.envSnapshot) as typeof prepared.server.env,
            },
        {
        stores,
        connId: conn.id,
        sessionId: conn.sessionId,
        onEmit: (target, msg) => {
          // Stream handlers have no effect batch to be atomic with;
          // side-channel delivery is immediate but still validated,
          // preflighted, recipient-queue-bounded, and refused once
          // the connection/shell has closed.
          if (shellClosed || conn.failed) {
            throw new ConnectionEffectError(
              'EMIT_UNDELIVERABLE',
              'connection/shell is closed; side-channel emit discarded',
            );
          }
          const bytes = encodeConnectionPayload(msg, 'emit');
          if (bytes.length > ep.maxReplyBytes) {
            throw new ConnectionEffectError('REPLY_TOO_LARGE', 'emit payload exceeds maxReplyBytes');
          }
          const framed = frameConnectionPayload(ep.framing, bytes);
          const snapshot = snapshotEmitTarget(target);
          preflightEmit(snapshot, framed.length);
          void deliverEmit(snapshot, bytes).catch(() => {
            telemetry.stats.emitUndelivered += 1;
            telemetry.record('emit-undelivered', {
              code: 'EMIT_FAILED',
              connectionId: conn.id,
            });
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
          if ((conn.finalized && !conn.finalizeWrites) || conn.failed) return;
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
            code: 'STREAM_ERROR',
            connectionId: conn.id,
          });
          failConnection(conn, 'STREAM_ERROR');
        }
      });
      conn.streamInput = { controller, demandWaiter: null, outputDone };
    };

    const processConnection = async (conn: TcpConn): Promise<void> => {
      // Handshake gate: actor resolution, authorize, and the
      // conn.open handler must complete within openTimeoutMs, or
      // the connection is destroyed and its slot freed even if the
      // gate promise never settles (its late effects are discarded
      // by the cancelled check in runHandler).
      const openGate = (async (): Promise<boolean> => {
        try {
          conn.actor = await core.resolveActor(conn.id);
          if (conn.failed) return false;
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
                return false;
              }
            }
            if (conn.failed) return false;
            conn.authorized = true;
            conn.opened = true;
            await startStreamHandler(conn, conn.actor);
          } else {
            await core.runHandler(conn.actor, openEvent, makeTarget(conn, 'wire'), {
              authorize: true,
              invokeDepth: 0,
            });
            if (conn.failed) return false;
            conn.opened = true;
          }
          conn.lastActivityAt = Date.now();
          return true;
        } catch (e) {
          if (!conn.failed) {
            failConnection(conn, e instanceof DispatchError ? e.code : 'OPEN_FAILED');
          }
          return false;
        }
      })();
      if (ep.openTimeoutMs > 0) {
        const gate = await withTimeout(openGate, ep.openTimeoutMs);
        if (!gate.done) {
          telemetry.stats.timeouts += 1;
          telemetry.record('open-timeout', { code: 'OPEN_TIMEOUT', connectionId: conn.id });
          failConnection(conn, 'OPEN_TIMEOUT');
          return;
        }
        if (!gate.value) return;
      } else if (!(await openGate)) {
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
          // Idle deadline anchored at the last complete message (or
          // open): partial-frame trickle wakes the wait but does not
          // extend the deadline.
          let idleExpired = false;
          await new Promise<void>((resolve) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            conn.dataWaiter = () => {
              if (timer !== undefined) clearTimeout(timer);
              resolve();
            };
            if (ep.idleTimeoutMs > 0) {
              const remaining =
                conn.lastActivityAt + ep.idleTimeoutMs - Date.now();
              if (remaining <= 0) {
                idleExpired = true;
                conn.dataWaiter = null;
                resolve();
                return;
              }
              timer = setTimeout(() => {
                idleExpired = true;
                conn.dataWaiter = null;
                resolve();
              }, remaining);
            }
          });
          if (
            idleExpired &&
            !conn.peerEnded &&
            !conn.peerClosed &&
            !conn.closeRequested &&
            !conn.stopAfterDrain &&
            !conn.failed
          ) {
            telemetry.stats.timeouts += 1;
            telemetry.record('idle-timeout', {
              code: 'IDLE_TIMEOUT',
              connectionId: conn.id,
            });
            if (conn.buffer.length > 0) {
              telemetry.stats.partialDiscarded += 1;
              telemetry.record('partial-discarded', {
                connectionId: conn.id,
                bytes: conn.buffer.length,
              });
              conn.buffer.clear();
            }
            return; // graceful finalize: conn.close handler + end()
          }
          continue;
        }
        const payload = extracted.message;
        conn.lastActivityAt = Date.now();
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

    // Gate dispatch until the bound address is validated (below):
    // connections delivered during listen() are registered and
    // their bytes buffered within the normal caps, but no actor /
    // authorize / handler runs before the lying-host check passes.
    let validated = false;
    const heldConnections: TcpConn[] = [];
    const startProcessing = (conn: TcpConn): void => {
      conn.processing = (async () => {
        await processConnection(conn);
        await finalizeConnection(conn);
      })().catch(() => {
        // process/finalize handle their own telemetry; never let a
        // connection task reject into the host.
      });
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
        authorized: false,
        finalizeWrites: false,
        lastActivityAt: Date.now(),
        peerEnded: false,
        peerClosed: false,
        writable: true,
        closeRequested: false,
        failed: false,
        closeEffectsCancelled: false,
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
      if (validated) startProcessing(conn);
      else heldConnections.push(conn);
    };

    let listener: TcpListenerLike | undefined;
    try {
      listener = await host.listen(
        { port: prepared.port, hostname: prepared.hostname },
        onConnection,
      );
      checkBoundAddress(prepared.port, prepared.hostname, listener.address, 'serveTcp');
    } catch (e) {
      // Refused host: held connections are destroyed undispatched
      // and the listener closed — no live dispatching socket leaks.
      for (const conn of heldConnections.splice(0)) {
        telemetry.stats.rejected += 1;
        telemetry.record('rejected', {
          code: 'PRE_VALIDATION_REFUSED',
          connectionId: conn.id,
        });
        conn.failed = true;
        try {
          if (conn.socket.destroy) conn.socket.destroy();
          else void Promise.resolve(conn.socket.end()).catch(() => {});
        } catch {
          /* host already gone */
        }
        connections.delete(conn.id);
        disposeConnection(stores, conn.id);
        stores.session.delete(conn.sessionId);
      }
      if (listener !== undefined) {
        const boundListener = listener;
        await closeBounded(
          Promise.resolve().then(() => boundListener.close()),
          prepared.drainTimeoutMs,
          telemetry,
          'LISTENER_CLOSE_TIMEOUT',
        );
      }
      throw e;
    }
    validated = true;
    for (const conn of heldConnections.splice(0)) startProcessing(conn);
    const boundListener = listener;
    boundListener.onError?.(() => {
      telemetry.record('listener-error', { code: 'LISTENER_ERROR' });
      prepared.server.logger.error('endgo/connections tcp listener error');
    });
    telemetry.record('listening', { port: boundListener.address.port });

    const handle: ConnectionHandle = {
      endpointId: ep.id,
      transport: 'tcp',
      address: boundListener.address,
      port: boundListener.address.port,
      hostname: boundListener.address.hostname,
      decisions: prepared.decisions,
      stats: () => telemetry.snapshot(),
      connectionCount: () => connections.size,
      close: () => {
        if (closePromise) return closePromise;
        closePromise = (async () => {
          closing = true;
          // Start listener close without awaiting it: Node's
          // server.close() callback waits for live connections, so
          // awaiting it before draining deadlocks against an idle
          // client. Drain/destroy first, then await it bounded.
          const listenerClose = Promise.resolve().then(() => boundListener.close());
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
          const listenerError = await closeBounded(
            listenerClose,
            prepared.drainTimeoutMs,
            telemetry,
            'LISTENER_CLOSE_TIMEOUT',
          );
          shellClosed = true;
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
    const refusedCloseTimeoutMs = drainBudgetFor(ep, opts);
    const host = explicitHost
      ? validateUdpHost(explicitHost, { refusedCloseTimeoutMs })
      : validateUdpHost((await resolveUdpHost()).host, { refusedCloseTimeoutMs });
    const decisions = reconcileBeforeBind(ep, opts, explicitHost !== undefined);
    const prepared = prepare(typedEndpoint, opts as ServeConnectionOptions<TEnv, TServices>, decisions);
    const core = createShellCore(prepared);
    const { telemetry, stores } = prepared;
    const queue: UdpDatagram[] = [];
    let queuedBytes = 0;
    let processing: Promise<void> | null = null;
    let closing = false;
    /** True once handle.close() has finished; no effects apply after. */
    let shellClosed = false;
    let closePromise: Promise<void> | null = null;
    const queueCapCount = ep.streamPolicy?.maxInFlight ?? 64;
    const queueCapBytes = ep.maxDatagramBytes * queueCapCount;
    /**
     * Authorized sender-affinity sessions: sessionId -> sender
     * (insertion-ordered LRU). A sender is inserted only after
     * authorize passes for one of its datagrams, and removed
     * immediately when a later datagram from it is denied — there
     * is no time-based expiry; a session otherwise lives until LRU
     * eviction (maxSessions) or shell close. A later authorized
     * datagram re-registers it (with fresh session state).
     */
    const sessions = new Map<string, UdpSenderLike>();
    const activeAborts = new Set<AbortController>();
    let socket: UdpSocketLike;

    // Session ids are HMACs of the sender address under a per-serve
    // random salt: an unsalted hash of ip:port is dictionary-
    // reversible, and a weak fallback hash is collision-feasible.
    // No WebCrypto means no sender affinity — fail closed at serve
    // time instead of degrading the id. Ids therefore change across
    // restarts and are kept out of telemetry entirely.
    let sessionKey: Promise<CryptoKey> | null = null;
    if (ep.sessionAffinity === 'sender') {
      if (
        typeof crypto === 'undefined' ||
        typeof crypto.getRandomValues !== 'function' ||
        !crypto.subtle ||
        typeof crypto.subtle.importKey !== 'function' ||
        typeof crypto.subtle.sign !== 'function'
      ) {
        throw new Error(
          'serveUdp: sessionAffinity "sender" requires WebCrypto ' +
            '(crypto.getRandomValues + crypto.subtle) for salted session ids; ' +
            'refusing a reversible or weak-hash fallback',
        );
      }
      const salt = crypto.getRandomValues(new Uint8Array(32));
      sessionKey = crypto.subtle.importKey(
        'raw',
        salt,
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      );
      // Surface a broken WebCrypto at bind time, not first datagram.
      await sessionKey;
    }

    const sessionIdFor = async (sender: UdpSenderLike): Promise<string> => {
      const key = await sessionKey!;
      const mac = await crypto.subtle.sign(
        'HMAC',
        key,
        new TextEncoder().encode(`${sender.hostname}:${sender.port}`),
      );
      const hex = [...new Uint8Array(mac)]
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return `udp-${hex.slice(0, 32)}`;
    };

    const registerSession = (sessionId: string, sender: UdpSenderLike): void => {
      if (sessions.has(sessionId)) sessions.delete(sessionId);
      sessions.set(sessionId, sender);
      while (sessions.size > ep.maxSessions) {
        const oldest = sessions.keys().next().value as string;
        sessions.delete(oldest);
        stores.session.delete(oldest);
        telemetry.stats.dropped += 1;
        telemetry.record('session-evicted', { code: 'MAX_SESSIONS' });
      }
    };

    const deregisterSession = (sessionId: string): void => {
      if (sessions.delete(sessionId)) {
        stores.session.delete(sessionId);
        disposeConnection(stores, sessionId);
        telemetry.record('session-deregistered', { code: 'AUTHORIZE_DENIED' });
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
        // Only authorized sender sessions are in the map. With
        // sessionAffinity 'none' there are none: the emit goes
        // nowhere and is counted undelivered, never silent.
        let delivered = 0;
        for (const sender of [...sessions.values()]) {
          try {
            await socket.send(bytes, sender);
            telemetry.stats.emitted += 1;
            delivered += 1;
          } catch {
            telemetry.stats.emitUndelivered += 1;
            telemetry.record('emit-undelivered', { code: 'SEND_FAILED' });
          }
        }
        if (delivered === 0) {
          telemetry.stats.emitUndelivered += 1;
          telemetry.record('emit-undelivered', { code: 'NO_SUBSCRIBERS' });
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
      let sessionId = '';
      let ephemeral = ep.sessionAffinity !== 'sender';
      try {
        if (ephemeral) {
          sessionId = mintId('udp');
        } else {
          // Id computed now (ctx.session.id), registration deferred
          // to onAuthorized: a denied sender gets no session, no
          // topic emits, and evicts nobody.
          sessionId = await sessionIdFor(datagram.sender);
        }
        const actor = await core.resolveActor(null);
        const event = core.makeEvent('msg.received', datagram.data, abort.signal);
        const target: DispatchTarget = {
          connectionId: sessionId,
          telemetryConnectionId: mintId('udp-datagram'),
          sessionId,
          replyMode: 'wire',
          onAuthorized: () => {
            if (!ephemeral) registerSession(sessionId, datagram.sender);
          },
          onDenied: () => {
            if (!ephemeral) deregisterSession(sessionId);
          },
          cancelled: () => shellClosed || abort.signal.aborted,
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

    // Gate datagrams until the bound address is validated, as with
    // TCP: held datagrams are bounded by the queue caps and replayed
    // on success; on failure they drop counted and the socket is
    // closed, so a refused host leaks no live dispatching socket.
    let validated = false;
    const heldDatagrams: Array<{
      data: Uint8Array;
      sender: UdpSenderLike;
      meta?: { truncated?: boolean };
    }> = [];
    let heldBytes = 0;
    const gatedOnMessage = (
      data: Uint8Array,
      sender: UdpSenderLike,
      meta?: { truncated?: boolean },
    ): void => {
      if (validated) {
        onMessage(data, sender, meta);
        return;
      }
      const size = data instanceof Uint8Array ? data.length : 0;
      if (
        heldDatagrams.length >= queueCapCount ||
        heldBytes + size > queueCapBytes
      ) {
        telemetry.stats.datagrams += 1;
        telemetry.stats.dropped += 1;
        telemetry.record('dropped', { code: 'PRE_VALIDATION_LIMIT' });
        return;
      }
      // Copy on hold: the host may reuse/mutate its buffers and
      // sender object after delivering during bind; what replays
      // after validation must be what arrived, not what the host
      // later wrote into the same objects. An invalid sender is
      // held as an invalid sentinel so replay still drops it.
      let heldSender: UdpSenderLike;
      try {
        heldSender = validateUdpSender(sender);
      } catch {
        heldSender = { hostname: '', port: 0 };
      }
      heldDatagrams.push({
        data: data instanceof Uint8Array ? new Uint8Array(data) : data,
        sender: heldSender,
        meta: meta ? { truncated: meta.truncated } : undefined,
      });
      heldBytes += size;
    };
    let boundSocket: UdpSocketLike | undefined;
    try {
      boundSocket = await host.bind(
        { port: prepared.port, hostname: prepared.hostname },
        gatedOnMessage,
      );
      socket = boundSocket;
      checkBoundAddress(prepared.port, prepared.hostname, socket.address, 'serveUdp');
    } catch (e) {
      for (const held of heldDatagrams.splice(0)) {
        void held;
        telemetry.stats.datagrams += 1;
        telemetry.stats.dropped += 1;
        telemetry.record('dropped', { code: 'PRE_VALIDATION_REFUSED' });
      }
      if (boundSocket !== undefined) {
        const refused = boundSocket;
        await closeBounded(
          Promise.resolve().then(() => refused.close()),
          prepared.drainTimeoutMs,
          telemetry,
          'SOCKET_CLOSE_TIMEOUT',
        );
      }
      throw e;
    }
    validated = true;
    for (const held of heldDatagrams.splice(0)) {
      onMessage(held.data, held.sender, held.meta);
    }
    socket.onError?.(() => {
      telemetry.record('socket-error', { code: 'SOCKET_ERROR' });
      prepared.server.logger.error('endgo/connections udp socket error');
    });
    telemetry.record('listening', { port: socket.address.port });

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
          // Bounded: a host close() that never resolves must not
          // hang handle.close() (drain already had its budget).
          const socketError = await closeBounded(
            Promise.resolve().then(() => socket.close()),
            prepared.drainTimeoutMs,
            telemetry,
            'SOCKET_CLOSE_TIMEOUT',
          );
          for (const sessionId of sessions.keys()) {
            stores.session.delete(sessionId);
            disposeConnection(stores, sessionId);
          }
          sessions.clear();
          shellClosed = true;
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

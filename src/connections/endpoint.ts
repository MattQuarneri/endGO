/**
 * Connection endpoint declarations for the TCP/UDP shells
 * (`endgo/connections`, docs/connection-adapters.design.md §4).
 *
 * Declaration before listen: transport, framing, finite size caps,
 * credential/access policy hooks, stream policy, and capability
 * requirements are declared here and reconciled at serve time, before
 * any socket binds. Every cap is finite; there is no unbounded mode.
 */
import type { CapabilityName } from '../capabilities.js';
import { isEffect } from '../effects.js';
import type {
  BidiStreamHandler,
  DefaultEnv,
  Effect,
  EmitTarget,
  EndGOEvent,
  EnvelopeShape,
  EventHandler,
  Requestor,
  StreamPolicy,
} from '../types.js';

export type ConnectionTransport = 'tcp' | 'udp';

/** TCP message framing. UDP is datagram-framed and takes no framing. */
export type TcpFraming = 'length-prefixed' | 'line-delimited';

/**
 * Shell defaults for the finite caps. These are shell defaults, not
 * product parameters: every one is overridable per endpoint, and the
 * resolved values are on the frozen endpoint object for inspection.
 */
export const CONNECTION_DEFAULTS = Object.freeze({
  /** TCP: max bytes per framed message. */
  maxMessageBytes: 64 * 1024,
  /** UDP: max bytes per datagram (larger datagrams drop + telemetry). */
  maxDatagramBytes: 8 * 1024,
  /** Max bytes retained for incomplete/pipelined inbound TCP data. */
  maxBufferedBytes: 1024 * 1024,
  /** Max bytes queued outbound to one TCP connection before it is shed. */
  maxQueuedOutboundBytes: 1024 * 1024,
  /** Max concurrent TCP connections; excess accepts are shed explicitly. */
  maxConnections: 1024,
  /** Max UDP sender-affinity sessions retained (oldest evicted). */
  maxSessions: 1024,
  /** Drain budget on handle.close() when no StreamPolicy value is set. */
  drainTimeoutMs: 5000,
  /**
   * TCP: budget for actor resolution + authorize + conn.open handler
   * (the handshake gate). A connection that does not open within it is
   * destroyed, so slow-loris handshakes cannot hold slots forever.
   */
  openTimeoutMs: 10_000,
  /**
   * TCP: max time without a complete inbound message (partial-frame
   * trickle does not extend it) before the shell closes gracefully.
   */
  idleTimeoutMs: 300_000,
  /**
   * TCP: budget for the conn.close handler during finalize. A close
   * handler that does not finish within it is abandoned (its late
   * effects discarded) so it cannot hold the connection slot.
   */
  closeTimeoutMs: 10_000,
  /** Max emit operations (effects + side-channel) per dispatched event. */
  maxEmitsPerEvent: 64,
  /**
   * Per-event emit payload byte budget as a multiple of maxReplyBytes
   * when maxEmitBytesPerEvent is not declared explicitly. This is the
   * UDP amplification bound: one datagram cannot fan out unboundedly.
   */
  emitByteBudgetMultiple: 16,
});

/** Largest UDP payload that fits one IPv4 datagram (65535 - IP/UDP headers). */
export const MAX_UDP_PAYLOAD_BYTES = 65507;

/** What an actor resolver may see. Deliberately no peer address. */
export interface ConnectionActorInfo {
  readonly transport: ConnectionTransport;
  readonly endpointId: string;
  /** TCP connection id; null for UDP (there is no connection). */
  readonly connectionId: string | null;
}

export interface ConnectionEndpointDefinition<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
> {
  readonly id: string;
  readonly transport: ConnectionTransport;
  /** TCP only; default 'length-prefixed' (4-byte big-endian length). */
  readonly framing?: TcpFraming;
  /** Event routeKey; default `/<id>`. */
  readonly routeKey?: string;
  /** Envelope shape label; default 'vendor:endgo-v1'. Payload stays raw. */
  readonly shape?: EnvelopeShape;
  /** TCP finite cap per framed message (default 64 KiB). */
  readonly maxMessageBytes?: number;
  /** UDP finite cap per datagram (default 8 KiB, max 65507). */
  readonly maxDatagramBytes?: number;
  /**
   * Finite cap per reply/emit payload. Default: the inbound cap
   * (maxMessageBytes / maxDatagramBytes). For UDP this is the
   * amplification discipline: replies are never larger than declared.
   */
  readonly maxReplyBytes?: number;
  /** TCP finite cap on retained inbound bytes (incomplete + pipelined). */
  readonly maxBufferedBytes?: number;
  /** TCP finite cap on queued outbound bytes per connection. */
  readonly maxQueuedOutboundBytes?: number;
  /** TCP finite cap on concurrent connections. */
  readonly maxConnections?: number;
  /**
   * UDP session affinity. 'none' (default): each datagram gets an
   * ephemeral session. 'sender': setSession state keys on the sender
   * endpoint the host reports — an untrusted claim, never an identity;
   * credential policy (authorize) still decides what the actor may do.
   */
  readonly sessionAffinity?: 'none' | 'sender';
  /** UDP sender-affinity session bound (oldest evicted, with telemetry). */
  readonly maxSessions?: number;
  /**
   * TCP handshake-gate budget (actor + authorize + conn.open handler),
   * default 10 s. 0 disables it — an explicit operator choice, never
   * the default. Destroyed on expiry, with telemetry.
   */
  readonly openTimeoutMs?: number;
  /**
   * TCP idle budget without a complete inbound message, default
   * 300 s. Partial-frame trickle does not extend it. 0 disables it —
   * an explicit operator choice, never the default.
   */
  readonly idleTimeoutMs?: number;
  /**
   * TCP conn.close handler budget during finalize, default 10 s
   * (matching the open gate). 0 disables it — an explicit operator
   * choice, never the default. On expiry the connection is
   * finalized anyway, the slot freed, and the handler's late
   * effects discarded and counted.
   */
  readonly closeTimeoutMs?: number;
  /**
   * Finite cap on emit operations per dispatched event, counting both
   * returned emit effects and ctx.sideChannel send/publish calls
   * (default 64). One budget is shared across the whole ctx.invoke
   * tree rooted at the outer event, so nested invokes cannot mint a
   * fresh budget. Exceeding it invalidates the batch: nothing applies.
   */
  readonly maxEmitsPerEvent?: number;
  /**
   * Finite cap on total emit payload bytes per dispatched event
   * (default 16 × maxReplyBytes), shared across the ctx.invoke tree
   * like maxEmitsPerEvent. For UDP this bounds amplification
   * from a single datagram, topic fan-out included at the payload
   * level (recipients are separately bounded by maxSessions).
   */
  readonly maxEmitBytesPerEvent?: number;
  readonly streamPolicy?: StreamPolicy;
  /** Extra capability requirements, reconciled before bind. */
  readonly require?: readonly CapabilityName[];
  /**
   * Fixed actor for every connection/datagram. Each connection (TCP)
   * or datagram (UDP) receives a fresh snapshot copy, so a handler
   * mutating a Date/Uint8Array inside it cannot leak into the next
   * connection.
   */
  readonly actor?: Requestor;
  /**
   * Resolve the actor per connection (TCP) or datagram (UDP). There is
   * no credential handshake in the shell framing, so this is for
   * composition-root identity (e.g. a service principal); per-message
   * credentials are handler/authorize concerns. Mutually exclusive
   * with `actor`.
   */
  readonly actorFor?: (
    info: ConnectionActorInfo,
  ) => Requestor | Promise<Requestor>;
  /**
   * Policy gate, run before the handler on conn.open and every
   * msg.received. False (or a throw) denies: TCP closes, UDP drops,
   * the handler never runs. Undeclared means the endpoint is public
   * to visitor actors — declare authorize for anything else.
   */
  readonly authorize?: (
    actor: Requestor,
    event: EndGOEvent,
  ) => boolean | Promise<boolean>;
  /** Decode event.input from payload; default input is the payload bytes. */
  readonly decodeInput?: (payload: Uint8Array, event: EndGOEvent) => unknown;
  /** ACTOR_EVT_SRV handler (the default binding). */
  readonly eventHandler?: EventHandler<TEnv, any, any, any, any, TServices>;
  /**
   * ACTOR_STREAM_BIDI handler, TCP only, pinned per connection with
   * pull-based backpressure. Mutually exclusive with eventHandler;
   * conn.open/conn.close are not dispatched to it (authorize still
   * gates the connection).
   */
  readonly streamHandler?: BidiStreamHandler<TEnv, any, any, TServices>;
}

/** A validated, frozen connection endpoint declaration. */
export interface ConnectionEndpoint<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
> {
  readonly id: string;
  readonly transport: ConnectionTransport;
  readonly framing: TcpFraming | null;
  readonly routeKey: string;
  readonly shape: EnvelopeShape;
  readonly maxMessageBytes: number;
  readonly maxDatagramBytes: number;
  readonly maxReplyBytes: number;
  readonly maxBufferedBytes: number;
  readonly maxQueuedOutboundBytes: number;
  readonly maxConnections: number;
  readonly sessionAffinity: 'none' | 'sender';
  readonly maxSessions: number;
  readonly openTimeoutMs: number;
  readonly idleTimeoutMs: number;
  readonly closeTimeoutMs: number;
  readonly maxEmitsPerEvent: number;
  readonly maxEmitBytesPerEvent: number;
  readonly streamPolicy?: StreamPolicy;
  readonly require: readonly CapabilityName[];
  readonly actor?: Requestor;
  readonly actorFor?: ConnectionEndpointDefinition<TEnv, TServices>['actorFor'];
  readonly authorize?: ConnectionEndpointDefinition<TEnv, TServices>['authorize'];
  readonly decodeInput?: ConnectionEndpointDefinition<TEnv, TServices>['decodeInput'];
  readonly eventHandler?: EventHandler<TEnv, any, any, any, any, TServices>;
  readonly streamHandler?: BidiStreamHandler<TEnv, any, any, TServices>;
}

const definedEndpoints = new WeakSet<object>();

export function isConnectionEndpoint(value: unknown): value is ConnectionEndpoint {
  return typeof value === 'object' && value !== null && definedEndpoints.has(value);
}

function fail(message: string): never {
  throw new TypeError(`defineConnectionEndpoint: ${message}`);
}

function positiveInt(value: unknown, label: string, max?: number): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    fail(`${label} must be a positive integer, got ${String(value)}`);
  }
  if (max !== undefined && (value as number) > max) {
    fail(`${label} must be at most ${max}, got ${value}`);
  }
  return value as number;
}

function validateStreamPolicy(policy: StreamPolicy | undefined): void {
  if (policy === undefined) return;
  if (!policy || typeof policy !== 'object') fail('streamPolicy must be an object');
  if (!['multiplex', 'dedicated', 'auto'].includes(policy.mode)) {
    fail(`streamPolicy.mode must be multiplex|dedicated|auto, got ${String(policy.mode)}`);
  }
  if (policy.maxInFlight !== undefined) {
    positiveInt(policy.maxInFlight, 'streamPolicy.maxInFlight');
  }
  if (
    policy.drainTimeoutMs !== undefined &&
    (typeof policy.drainTimeoutMs !== 'number' ||
      !Number.isFinite(policy.drainTimeoutMs) ||
      policy.drainTimeoutMs < 0)
  ) {
    fail('streamPolicy.drainTimeoutMs must be a finite number >= 0');
  }
  for (const key of ['maxMultiplexRatePerSec', 'maxMultiplexPayloadBytes'] as const) {
    const value = policy[key];
    if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
      fail(`streamPolicy.${key} must be a finite number >= 0`);
    }
  }
}

/**
 * Validate and freeze a connection endpoint declaration. Invalid
 * declarations throw here, at declaration time — not at first traffic.
 */
export function defineConnectionEndpoint<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
>(
  definition: ConnectionEndpointDefinition<TEnv, TServices>,
): ConnectionEndpoint<TEnv, TServices> {
  if (!definition || typeof definition !== 'object') {
    fail('a definition object is required');
  }
  const def = definition;
  if (typeof def.id !== 'string' || def.id.length === 0) {
    fail('id must be a non-empty string');
  }
  if (def.transport !== 'tcp' && def.transport !== 'udp') {
    fail(`transport must be 'tcp' or 'udp', got ${String(def.transport)}`);
  }
  const isTcp = def.transport === 'tcp';
  if (!isTcp && def.framing !== undefined) {
    fail('framing is TCP only; UDP is datagram-framed');
  }
  const framing: TcpFraming | null = isTcp ? (def.framing ?? 'length-prefixed') : null;
  if (framing !== null && framing !== 'length-prefixed' && framing !== 'line-delimited') {
    fail(`framing must be 'length-prefixed' or 'line-delimited', got ${String(def.framing)}`);
  }
  if (def.routeKey !== undefined && (typeof def.routeKey !== 'string' || def.routeKey.length === 0)) {
    fail('routeKey must be a non-empty string');
  }
  const shapes: readonly string[] = [
    'vendor:endgo-v1',
    'std:http-v1',
    'std:json-rpc',
    'std:cloudevents',
  ];
  if (def.shape !== undefined && !shapes.includes(def.shape)) {
    fail(`shape must be one of ${shapes.join(', ')}`);
  }
  if (isTcp && def.maxDatagramBytes !== undefined) {
    fail('maxDatagramBytes is UDP only; use maxMessageBytes for TCP');
  }
  if (!isTcp && def.maxMessageBytes !== undefined) {
    fail('maxMessageBytes is TCP only; use maxDatagramBytes for UDP');
  }
  if (!isTcp && def.maxBufferedBytes !== undefined) {
    fail('maxBufferedBytes is TCP only');
  }
  if (!isTcp && def.maxQueuedOutboundBytes !== undefined) {
    fail('maxQueuedOutboundBytes is TCP only');
  }
  if (!isTcp && def.maxConnections !== undefined) {
    fail('maxConnections is TCP only; UDP has no connections');
  }
  if (isTcp && def.sessionAffinity !== undefined) {
    fail('sessionAffinity is UDP only; TCP sessions are per-connection');
  }
  if (isTcp && def.maxSessions !== undefined) {
    fail('maxSessions is UDP only');
  }
  if (!isTcp && def.openTimeoutMs !== undefined) {
    fail('openTimeoutMs is TCP only; UDP has no handshake gate');
  }
  if (!isTcp && def.idleTimeoutMs !== undefined) {
    fail('idleTimeoutMs is TCP only; UDP has no connection to idle out');
  }
  if (!isTcp && def.closeTimeoutMs !== undefined) {
    fail('closeTimeoutMs is TCP only; UDP has no conn.close handler');
  }
  for (const key of ['openTimeoutMs', 'idleTimeoutMs', 'closeTimeoutMs'] as const) {
    const value = def[key];
    if (
      value !== undefined &&
      (typeof value !== 'number' || !Number.isFinite(value) || value < 0)
    ) {
      fail(`${key} must be a finite number >= 0 (0 disables, explicitly)`);
    }
  }
  const maxMessageBytes =
    def.maxMessageBytes === undefined
      ? CONNECTION_DEFAULTS.maxMessageBytes
      : positiveInt(def.maxMessageBytes, 'maxMessageBytes', 0x7fffffff);
  const maxDatagramBytes =
    def.maxDatagramBytes === undefined
      ? CONNECTION_DEFAULTS.maxDatagramBytes
      : positiveInt(def.maxDatagramBytes, 'maxDatagramBytes', MAX_UDP_PAYLOAD_BYTES);
  const inboundCap = isTcp ? maxMessageBytes : maxDatagramBytes;
  const maxReplyBytes =
    def.maxReplyBytes === undefined
      ? inboundCap
      : positiveInt(
          def.maxReplyBytes,
          'maxReplyBytes',
          isTcp ? 0x7fffffff : MAX_UDP_PAYLOAD_BYTES,
        );
  const frameOverhead = framing === 'length-prefixed' ? 4 : 1;
  const maxBufferedBytes =
    def.maxBufferedBytes === undefined
      ? Math.max(CONNECTION_DEFAULTS.maxBufferedBytes, maxMessageBytes + frameOverhead)
      : positiveInt(def.maxBufferedBytes, 'maxBufferedBytes');
  if (isTcp && maxBufferedBytes < maxMessageBytes + frameOverhead) {
    fail(
      `maxBufferedBytes (${maxBufferedBytes}) must hold one max-size framed message ` +
        `(${maxMessageBytes + frameOverhead})`,
    );
  }
  const maxQueuedOutboundBytes =
    def.maxQueuedOutboundBytes === undefined
      ? Math.max(CONNECTION_DEFAULTS.maxQueuedOutboundBytes, maxReplyBytes + frameOverhead)
      : positiveInt(def.maxQueuedOutboundBytes, 'maxQueuedOutboundBytes');
  if (isTcp && maxQueuedOutboundBytes < maxReplyBytes + frameOverhead) {
    fail(
      `maxQueuedOutboundBytes (${maxQueuedOutboundBytes}) must hold one max-size framed reply ` +
        `(${maxReplyBytes + frameOverhead})`,
    );
  }
  const maxConnections =
    def.maxConnections === undefined
      ? CONNECTION_DEFAULTS.maxConnections
      : positiveInt(def.maxConnections, 'maxConnections');
  const sessionAffinity = def.sessionAffinity ?? 'none';
  if (sessionAffinity !== 'none' && sessionAffinity !== 'sender') {
    fail(`sessionAffinity must be 'none' or 'sender', got ${String(def.sessionAffinity)}`);
  }
  const maxSessions =
    def.maxSessions === undefined
      ? CONNECTION_DEFAULTS.maxSessions
      : positiveInt(def.maxSessions, 'maxSessions');
  const openTimeoutMs = def.openTimeoutMs ?? CONNECTION_DEFAULTS.openTimeoutMs;
  const idleTimeoutMs = def.idleTimeoutMs ?? CONNECTION_DEFAULTS.idleTimeoutMs;
  const closeTimeoutMs = def.closeTimeoutMs ?? CONNECTION_DEFAULTS.closeTimeoutMs;
  const maxEmitsPerEvent =
    def.maxEmitsPerEvent === undefined
      ? CONNECTION_DEFAULTS.maxEmitsPerEvent
      : positiveInt(def.maxEmitsPerEvent, 'maxEmitsPerEvent');
  const maxEmitBytesPerEvent =
    def.maxEmitBytesPerEvent === undefined
      ? maxReplyBytes * CONNECTION_DEFAULTS.emitByteBudgetMultiple
      : positiveInt(def.maxEmitBytesPerEvent, 'maxEmitBytesPerEvent');
  validateStreamPolicy(def.streamPolicy);
  if (def.require !== undefined && !Array.isArray(def.require)) {
    fail('require must be an array of capability names');
  }
  if (def.actor !== undefined && def.actorFor !== undefined) {
    fail('actor and actorFor are mutually exclusive');
  }
  if (def.actor !== undefined) freezeActorSnapshot(def.actor, 'actor');
  for (const key of ['actorFor', 'authorize', 'decodeInput'] as const) {
    if (def[key] !== undefined && typeof def[key] !== 'function') {
      fail(`${key} must be a function`);
    }
  }
  const hasEvent = def.eventHandler !== undefined;
  const hasStream = def.streamHandler !== undefined;
  if (hasEvent === hasStream) {
    fail('exactly one of eventHandler / streamHandler is required');
  }
  if (hasStream && !isTcp) {
    fail('streamHandler (ACTOR_STREAM_BIDI) is TCP only; UDP has no connection to pin');
  }
  if (hasEvent && typeof def.eventHandler !== 'function') fail('eventHandler must be a function');
  if (hasStream && typeof def.streamHandler !== 'function') fail('streamHandler must be a function');

  const endpoint: ConnectionEndpoint<TEnv, TServices> = Object.freeze({
    id: def.id,
    transport: def.transport,
    framing,
    routeKey: def.routeKey ?? `/${def.id}`,
    shape: def.shape ?? 'vendor:endgo-v1',
    maxMessageBytes,
    maxDatagramBytes,
    maxReplyBytes,
    maxBufferedBytes,
    maxQueuedOutboundBytes,
    maxConnections,
    sessionAffinity,
    maxSessions,
    openTimeoutMs,
    idleTimeoutMs,
    closeTimeoutMs,
    maxEmitsPerEvent,
    maxEmitBytesPerEvent,
    streamPolicy: def.streamPolicy ? Object.freeze({ ...def.streamPolicy }) : undefined,
    require: Object.freeze([...(def.require ?? [])]),
    actor: def.actor ? freezeActorSnapshot(def.actor, 'actor') : undefined,
    actorFor: def.actorFor,
    authorize: def.authorize,
    decodeInput: def.decodeInput,
    eventHandler: def.eventHandler,
    streamHandler: def.streamHandler,
  });
  definedEndpoints.add(endpoint);
  return endpoint;
}

/** The default visitor actor: no identity, no roles, no permissions. */
export function visitorActor(): Requestor {
  return Object.freeze({
    user: null,
    tenant: null,
    session: null,
    token: null,
    roles: Object.freeze([]),
    permissions: Object.freeze([]),
    device: Object.freeze({}),
    locale: 'en-US',
    timezone: 'UTC',
    authProvider: null,
  });
}

/**
 * Deep snapshot of plain data: plain objects and arrays are cloned
 * and frozen recursively (cycles preserved), Date and Uint8Array are
 * copied, primitives pass through. Class instances (and Map/Set and
 * other non-plain objects) are passed by reference and deliberately
 * NOT frozen or copied: copying would break private-field invariants
 * and freezing would break the owner's own mutation. The owner keeps
 * ownership of class-instance values; a mutation the owner makes is
 * visible to handlers, so treat such values as shared, read-only-by-
 * convention state — put anything that must be snapshot-isolated in
 * plain data. Used for actor snapshots and operator env.
 */
export function deepFreezeSnapshot<T>(value: T, seen = new WeakMap<object, unknown>()): T {
  if (value === null || typeof value !== 'object') return value;
  if (value instanceof Date) return new Date(value.getTime()) as T;
  if (value instanceof Uint8Array) return new Uint8Array(value) as T;
  const prior = seen.get(value);
  if (prior !== undefined) return prior as T;
  if (Array.isArray(value)) {
    const copy: unknown[] = [];
    seen.set(value, copy);
    for (const entry of value) copy.push(deepFreezeSnapshot(entry, seen));
    return Object.freeze(copy) as T;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto === Object.prototype || proto === null) {
    const copy: Record<string, unknown> = {};
    seen.set(value, copy);
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      copy[key] = deepFreezeSnapshot(entry, seen);
    }
    return Object.freeze(copy) as T;
  }
  return value;
}

/**
 * Validate an actor and return a frozen snapshot copy, so later
 * mutation of the supplied object (or its roles/device, including
 * nested plain data in user/tenant/session/device) cannot change
 * what handlers see. Class-instance values follow
 * {@link deepFreezeSnapshot} semantics (by reference, owner-owned).
 * A pure visitor (no user/tenant/session/token) may not carry roles
 * or permissions.
 */
export function freezeActorSnapshot(actor: unknown, label: string): Requestor {
  if (!actor || typeof actor !== 'object') {
    throw new TypeError(`${label}: actor must be a Requestor object`);
  }
  const a = actor as Record<string, unknown>;
  for (const key of ['roles', 'permissions'] as const) {
    const value = a[key];
    if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
      throw new TypeError(`${label}: actor.${key} must be an array of strings`);
    }
  }
  for (const key of ['token', 'authProvider'] as const) {
    if (a[key] !== null && a[key] !== undefined && typeof a[key] !== 'string') {
      throw new TypeError(`${label}: actor.${key} must be a string or null`);
    }
  }
  for (const key of ['locale', 'timezone'] as const) {
    if (typeof a[key] !== 'string' || (a[key] as string).length === 0) {
      throw new TypeError(`${label}: actor.${key} must be a non-empty string`);
    }
  }
  if (!a.device || typeof a.device !== 'object' || Array.isArray(a.device)) {
    throw new TypeError(`${label}: actor.device must be an object`);
  }
  const isVisitor =
    (a.user === null || a.user === undefined) &&
    (a.tenant === null || a.tenant === undefined) &&
    (a.session === null || a.session === undefined) &&
    (a.token === null || a.token === undefined);
  if (
    isVisitor &&
    ((a.roles as string[]).length > 0 || (a.permissions as string[]).length > 0)
  ) {
    throw new TypeError(
      `${label}: a visitor actor (no user/tenant/session/token) cannot carry roles or permissions`,
    );
  }
  return Object.freeze({
    user: deepFreezeSnapshot(a.user ?? null),
    tenant: deepFreezeSnapshot(a.tenant ?? null),
    session: deepFreezeSnapshot(a.session ?? null),
    token: (a.token as string | null | undefined) ?? null,
    roles: Object.freeze([...(a.roles as string[])]),
    permissions: Object.freeze([...(a.permissions as string[])]),
    device: deepFreezeSnapshot({ ...(a.device as Record<string, unknown>) }),
    locale: a.locale as string,
    timezone: a.timezone as string,
    authProvider: (a.authProvider as string | null | undefined) ?? null,
  }) as Requestor;
}

// ---------------------------------------------------------------------------
// Effect planning: validate the whole batch (including payload encoding
// and size caps) before the shell applies any of it. Atomicity is
// plan-then-apply; an invalid batch applies nothing.
// ---------------------------------------------------------------------------

export type PlannedEffect =
  | { readonly kind: 'reply'; readonly bytes: Uint8Array }
  | { readonly kind: 'emit'; readonly target: EmitTarget; readonly bytes: Uint8Array }
  | { readonly kind: 'setSession'; readonly patch: Readonly<Record<string, unknown>> }
  | { readonly kind: 'close'; readonly code: number; readonly reason?: string };

export class ConnectionEffectError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'ConnectionEffectError';
    this.code = code;
  }
}

/**
 * Encode a reply/emit payload to wire bytes: Uint8Array as-is (copied),
 * string as UTF-8, null/undefined as empty, anything else as JSON.
 * Response/Blob/stream payloads are not expressible on a raw
 * connection and fail the batch instead of being mangled.
 */
export function encodeConnectionPayload(payload: unknown, label: string): Uint8Array {
  if (payload === undefined || payload === null) return new Uint8Array();
  if (payload instanceof Uint8Array) return new Uint8Array(payload);
  if (typeof payload === 'string') return new TextEncoder().encode(payload);
  if (
    payload instanceof ArrayBuffer ||
    ArrayBuffer.isView(payload) ||
    (typeof Blob !== 'undefined' && payload instanceof Blob) ||
    (typeof Response !== 'undefined' && payload instanceof Response) ||
    payload instanceof ReadableStream
  ) {
    throw new ConnectionEffectError(
      'INVALID_EFFECTS',
      `${label} payload type is not expressible on a raw connection; use Uint8Array, string, or JSON-able data`,
    );
  }
  let json: string | undefined;
  try {
    json = JSON.stringify(payload);
  } catch {
    json = undefined;
  }
  if (json === undefined) {
    throw new ConnectionEffectError(
      'INVALID_EFFECTS',
      `${label} payload is not JSON-serializable`,
    );
  }
  return new TextEncoder().encode(json);
}

/** Snapshot an emit target so later mutation cannot redirect delivery. */
export function snapshotEmitTarget(target: EmitTarget): EmitTarget {
  return Object.freeze(
    target.type === 'topic'
      ? { type: 'topic' as const, name: target.name }
      : { type: target.type, id: target.id },
  ) as EmitTarget;
}

export function planConnectionEffects(
  effects: readonly Effect[],
  limits: {
    maxReplyBytes: number;
    framing: TcpFraming | null;
    transport: ConnectionTransport;
    /** Remaining per-event emit budget after side-channel emits. */
    maxEmits?: number;
    maxEmitBytes?: number;
  },
): readonly PlannedEffect[] {
  const planned: PlannedEffect[] = [];
  let replies = 0;
  let closes = 0;
  let emits = 0;
  let emitBytes = 0;
  for (let i = 0; i < effects.length; i++) {
    const effect = effects[i];
    if (!isEffect(effect)) {
      throw new ConnectionEffectError(
        'INVALID_EFFECTS',
        `effect ${i} is not a reply/emit/setSession/close effect`,
      );
    }
    if (closes > 0) {
      throw new ConnectionEffectError(
        'INVALID_EFFECTS',
        'close must be the last effect; effects after close cannot be delivered',
      );
    }
    switch (effect.kind) {
      case 'reply': {
        replies += 1;
        if (replies > 1) {
          throw new ConnectionEffectError(
            'INVALID_EFFECTS',
            'at most one reply effect per event (first-reply-wins is not silently applied here)',
          );
        }
        if (effect.status !== undefined || effect.headers !== undefined) {
          throw new ConnectionEffectError(
            'INVALID_EFFECTS',
            'reply status/headers are HTTP concepts and are not expressible on tcp/udp',
          );
        }
        const bytes = encodeConnectionPayload(effect.payload, 'reply');
        if (bytes.length > limits.maxReplyBytes) {
          throw new ConnectionEffectError(
            'REPLY_TOO_LARGE',
            `reply payload ${bytes.length} bytes exceeds maxReplyBytes ${limits.maxReplyBytes}`,
          );
        }
        frameConnectionPayload(limits.framing, bytes);
        planned.push({ kind: 'reply', bytes });
        break;
      }
      case 'emit': {
        const target = effect.target;
        if (
          !target ||
          (target.type !== 'connection' && target.type !== 'session' && target.type !== 'topic')
        ) {
          throw new ConnectionEffectError(
            'INVALID_EFFECTS',
            'emit target must be connection, session, or topic',
          );
        }
        const key = target.type === 'topic' ? target.name : target.id;
        if (typeof key !== 'string' || key.length === 0) {
          throw new ConnectionEffectError(
            'INVALID_EFFECTS',
            'emit target requires a non-empty id/name',
          );
        }
        const bytes = encodeConnectionPayload(effect.payload, 'emit');
        if (bytes.length > limits.maxReplyBytes) {
          throw new ConnectionEffectError(
            'REPLY_TOO_LARGE',
            `emit payload ${bytes.length} bytes exceeds maxReplyBytes ${limits.maxReplyBytes}`,
          );
        }
        emits += 1;
        emitBytes += bytes.length;
        if (
          (limits.maxEmits !== undefined && emits > limits.maxEmits) ||
          (limits.maxEmitBytes !== undefined && emitBytes > limits.maxEmitBytes)
        ) {
          throw new ConnectionEffectError(
            'EMIT_BUDGET_EXCEEDED',
            'per-event emit budget exceeded (maxEmitsPerEvent / maxEmitBytesPerEvent); ' +
              'the whole batch is invalid and nothing applies',
          );
        }
        frameConnectionPayload(limits.framing, bytes);
        planned.push({ kind: 'emit', target: snapshotEmitTarget(target), bytes });
        break;
      }
      case 'setSession': {
        if (!effect.patch || typeof effect.patch !== 'object' || Array.isArray(effect.patch)) {
          throw new ConnectionEffectError(
            'INVALID_EFFECTS',
            'setSession patch must be a plain object',
          );
        }
        planned.push({
          kind: 'setSession',
          patch: deepFreezeSnapshot({ ...effect.patch }),
        });
        break;
      }
      case 'close': {
        if (limits.transport === 'udp') {
          throw new ConnectionEffectError(
            'INVALID_EFFECTS',
            'close effect is not expressible on UDP; there is no connection to close',
          );
        }
        closes += 1;
        if (!Number.isInteger(effect.code)) {
          throw new ConnectionEffectError(
            'INVALID_EFFECTS',
            'close code must be an integer',
          );
        }
        if (effect.reason !== undefined && typeof effect.reason !== 'string') {
          throw new ConnectionEffectError(
            'INVALID_EFFECTS',
            'close reason must be a string',
          );
        }
        planned.push({ kind: 'close', code: effect.code, reason: effect.reason });
        break;
      }
    }
  }
  return planned;
}

/** Frame one payload for the wire (TCP framing; UDP is identity). */
export function frameConnectionPayload(
  framing: TcpFraming | null,
  payload: Uint8Array,
): Uint8Array {
  if (framing === null) return payload;
  if (framing === 'line-delimited') {
    if (payload.includes(0x0a)) {
      throw new ConnectionEffectError(
        'INVALID_EFFECTS',
        'line-delimited payload must not contain a newline byte',
      );
    }
    const out = new Uint8Array(payload.length + 1);
    out.set(payload, 0);
    out[payload.length] = 0x0a;
    return out;
  }
  const out = new Uint8Array(payload.length + 4);
  new DataView(out.buffer).setUint32(0, payload.length, false);
  out.set(payload, 4);
  return out;
}

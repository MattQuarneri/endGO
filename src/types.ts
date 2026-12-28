/**
 * Minimal Cloudflare Workers / WinterCG execution context interface.
 */
export interface ExecutionContext {
  /** Schedules asynchronous work to outlive the response lifecycle. */
  waitUntil(promise: Promise<unknown>): void;
  /** Optional Cloudflare Workers hook to fall back to origin on unhandled exceptions. */
  passThroughOnException?(): void;
}

/**
 * Callback invoked with a lazily parsed request body value.
 */
export type BodyCallback<T, R> = (value: T) => R | Promise<R>;

/**
 * Lazy-evaluated request body accessors.
 */
export interface ResolvedBody<TJson = unknown, TForm = FormData> {
  /** Reads the body as raw UTF-8 text. */
  literal<R = string | null>(fn?: BodyCallback<string | null, R>): Promise<R>;
  /** Parses the body as JSON. */
  json<T = TJson, R = T | null>(fn?: BodyCallback<T | null, R>): Promise<R>;
  /** Alias for {@link json} returning a parsed object. */
  object<T = TJson, R = T | null>(fn?: BodyCallback<T | null, R>): Promise<R>;
  /** Parses the body as URL-encoded or multipart FormData. */
  form<R = TForm | null>(fn?: BodyCallback<TForm | null, R>): Promise<R>;
  /** Extracts uploaded files from multipart FormData. */
  files<R = Record<string, File | File[]> | null>(
    fn?: BodyCallback<Record<string, File | File[]> | null, R>
  ): Promise<R>;
  /** Reads the body as a binary Blob. */
  blob<R = Blob | null>(fn?: BodyCallback<Blob | null, R>): Promise<R>;
  /** Raw ReadableStream for unbuffered binary consumption. */
  readonly stream: ReadableStream<Uint8Array> | null;
}

/**
 * Lazily resolved metadata and body accessors derived from the native Request.
 */
export interface Resolved<
  TParams = Record<string, string>,
  TQuery = Record<string, string>
> {
  /** Native Web Standard URL instance. */
  readonly url: URL;
  /** Parsed request cookies. */
  readonly cookies: Readonly<Record<string, string>>;
  /** Whether conditional cache headers indicate the client copy is fresh. */
  readonly fresh: boolean;
  /** Best-effort client IP address resolved from forwarding headers. */
  readonly ip: string;
  /** Request protocol (e.g., 'http' or 'https'). */
  readonly protocol: string;
  /** Native Web Standard Headers instance. */
  readonly headers: Headers;
  /** Uppercase HTTP method. */
  readonly method: string;
  /** Route parameters extracted by the active router. */
  readonly params: Readonly<TParams>;
  /** Query string parameters parsed from the URL. */
  readonly query: Readonly<TQuery>;
  /** Accepted media types parsed from the Accept header. */
  readonly accepts: readonly string[];
  /** Convenience accessor for uploaded files from multipart FormData. */
  files<R = Record<string, File | File[]> | null>(
    fn?: BodyCallback<Record<string, File | File[]> | null, R>
  ): Promise<R>;
  /** Lazy body parser interface, or null when no body is present. */
  readonly body: ResolvedBody | null;
}

/**
 * The "What" pillar of the tripartite context: wraps the native Request and lazy resolvers.
 */
export interface endGORequest<
  TParams = Record<string, string>,
  TQuery = Record<string, string>
> {
  /** Unadulterated Web Standard Request object. */
  readonly raw: Request;
  /** Lazily evaluated request metadata and payload accessors. */
  readonly resolved: Resolved<TParams, TQuery>;
}

/**
 * Client device metadata derived from request headers.
 */
export interface DeviceInfo {
  readonly browser?: string;
  readonly os?: string;
  readonly isMobile?: boolean;
  readonly userAgent?: string;
  readonly [key: string]: unknown;
}

/**
 * The "Who" pillar of the tripartite context: immutable snapshot of identity and localization.
 */
export interface Requestor<TUser = unknown, TTenant = unknown, TSession = unknown> {
  readonly user: TUser | null;
  readonly tenant: TTenant | null;
  readonly session: TSession | null;
  readonly token: string | null;
  readonly roles: readonly string[];
  readonly permissions: readonly string[];
  readonly device: Readonly<DeviceInfo>;
  readonly locale: string;
  readonly timezone: string;
  readonly authProvider: string | null;
}

/**
 * Default environment dictionary type.
 */
export type DefaultEnv = Record<string, unknown>;

/**
 * Structured logger contract injected into ServerContext.
 */
export interface endGOLogger {
  info(msg: string, ...meta: unknown[]): void;
  error(msg: string, ...meta: unknown[]): void;
  warn(msg: string, ...meta: unknown[]): void;
  debug(msg: string, ...meta: unknown[]): void;
}

/**
 * CORS configuration applied by {@link ServerContext.reply} and preflight handling.
 */
export interface endGOCorsConfig {
  origin?: string | string[];
  methods?: string[];
  headers?: string[];
  credentials?: boolean;
  maxAge?: number;
}

/**
 * Framework configuration container.
 */
export interface endGOConfig {
  cors?: endGOCorsConfig;
  [key: string]: unknown;
}

/**
 * Supported framework lifecycle event names.
 */
export type endGOEventName = 'startup' | 'shutdown' | 'error';

/**
 * Callback registered for framework lifecycle events.
 */
export type endGOEventListener = (payload?: unknown) => void | Promise<void>;

/**
 * Extracts `:param` segment names from a literal route path string.
 */
type ExtractParamNames<Path extends string> = string extends Path
  ? never
  : Path extends `${string}:${infer Param}/${infer Rest}`
    ? Param | ExtractParamNames<Rest>
    : Path extends `${string}:${infer Param}`
      ? Param
      : never;

/**
 * Checks whether a literal route path contains a `*` wildcard segment.
 */
type HasWildcard<Path extends string> = string extends Path
  ? false
  : Path extends `${string}*${string}`
    ? true
    : false;

/**
 * Infers a typed route parameter record from a literal path pattern
 * (e.g. `'/users/:id/posts/:postId'` -> `{ id: string; postId: string }`),
 * falling back to `Record<string, string>` when `Path` is a non-literal `string`.
 */
export type ExtractParams<Path extends string> = string extends Path
  ? Record<string, string>
  : {
      [K in ExtractParamNames<Path> | (HasWildcard<Path> extends true ? '*' : never)]: string;
    };

/**
 * Headers accepted by {@link ServerContext.reply} and `createReply`,
 * supporting repeated header values (such as multiple `Set-Cookie` headers).
 */
export type ReplyHeaders = Record<string, string | string[]> | Headers;

/**
 * Execution context passed to middleware.
 * Exposes a mutable `requestor` reference so trusted middleware can swap in a new immutable snapshot.
 */
export interface MiddlewareContext<
  TEnv = DefaultEnv,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
  TServices = Record<string, unknown>,
  TRouter = IRouter<any>,
  TResolver = PathResolver
> {
  readonly request: endGORequest<TParams, TQuery>;
  requestor: Requestor<TUser, TTenant, TSession>;
  readonly server: ServerContext<TEnv, TServices, TRouter, TResolver>;
}

/**
 * Execution context passed to terminal endpoint handlers.
 */
export interface HandlerContext<
  TEnv = DefaultEnv,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
  TServices = Record<string, unknown>,
  TRouter = IRouter<any>,
  TResolver = PathResolver
> {
  readonly request: endGORequest<TParams, TQuery>;
  readonly requestor: Requestor<TUser, TTenant, TSession>;
  readonly server: ServerContext<TEnv, TServices, TRouter, TResolver>;
}

/**
 * Continuation function invoking the next middleware or terminal handler in the pipeline.
 */
export type NextFunction = () => Promise<Response>;

/**
 * Middleware signature intercepting requests before the terminal handler.
 */
export type endGOMiddleware<
  TEnv = DefaultEnv,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
  TServices = Record<string, unknown>,
  TRouter = IRouter<any>,
  TResolver = PathResolver
> = (
  context: MiddlewareContext<
    TEnv,
    TParams,
    TQuery,
    TUser,
    TTenant,
    TSession,
    TServices,
    TRouter,
    TResolver
  >,
  next: NextFunction
) => Response | Promise<Response>;

/**
 * Terminal endpoint handler signature.
 */
export type endGOHandler<
  TEnv = DefaultEnv,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
  TServices = Record<string, unknown>,
  TRouter = IRouter<any>,
  TResolver = PathResolver
> = (
  context: HandlerContext<
    TEnv,
    TParams,
    TQuery,
    TUser,
    TTenant,
    TSession,
    TServices,
    TRouter,
    TResolver
  >
) => Response | Promise<Response>;

/**
 * Custom 404 Not Found handler signature.
 */
export type NotFoundHandler<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
  TRouter = IRouter<any>,
  TResolver = PathResolver
> = endGOHandler<
  TEnv,
  Record<string, string>,
  Record<string, string>,
  TUser,
  TTenant,
  TSession,
  TServices,
  TRouter,
  TResolver
>;

/**
 * Custom error handler signature invoked when middleware or handlers throw.
 */
export type ErrorHandler<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
  TRouter = IRouter<any>,
  TResolver = PathResolver
> = (
  error: unknown,
  context: HandlerContext<
    TEnv,
    Record<string, string>,
    Record<string, string>,
    TUser,
    TTenant,
    TSession,
    TServices,
    TRouter,
    TResolver
  >
) => Response | Promise<Response>;

/**
 * Sub-application or Web Standard fetch handler accepted by `app.mount()`.
 */
export type MountHandler =
  | ((req: Request, env?: any, ctx?: any) => Response | Promise<Response>)
  | {
      fetch: (req: Request, env?: any, ctx?: any) => Response | Promise<Response>;
    };

/**
 * Standard HTTP verbs plus `ANY` catch-all verb key.
 */
export type HttpVerb =
  | 'GET'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'OPTIONS'
  | 'HEAD'
  | 'ANY';

/**
 * Verb-keyed dictionary of endpoint handlers.
 */
export type endGOActionMap<
  TEnv = DefaultEnv,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
  TServices = Record<string, unknown>,
  TRouter = IRouter<any>,
  TResolver = PathResolver
> = Partial<
  Record<
    HttpVerb,
    endGOHandler<
      TEnv,
      TParams,
      TQuery,
      TUser,
      TTenant,
      TSession,
      TServices,
      TRouter,
      TResolver
    >
  >
> &
  Record<
    string,
    | endGOHandler<
        TEnv,
        TParams,
        TQuery,
        TUser,
        TTenant,
        TSession,
        TServices,
        TRouter,
        TResolver
      >
    | undefined
  >;

/**
 * Payload accepted by `end()` and `router.listen()`.
 */
export type RoutePayload<
  TEnv = DefaultEnv,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
  TServices = Record<string, unknown>,
  TRouter = IRouter<any>,
  TResolver = PathResolver
> =
  | endGOHandler<
      TEnv,
      TParams,
      TQuery,
      TUser,
      TTenant,
      TSession,
      TServices,
      TRouter,
      TResolver
    >
  | endGOActionMap<
      TEnv,
      TParams,
      TQuery,
      TUser,
      TTenant,
      TSession,
      TServices,
      TRouter,
      TResolver
    >;

/**
 * Result returned by {@link IRouter.match}.
 * When `handler` is `null`, the path matched but the HTTP method is disallowed (405).
 */
export interface RouteMatch<THandler = endGOHandler<any>> {
  handler: THandler | null;
  params: Record<string, string>;
  allowedMethods: string[];
}

/**
 * Dependency-injected router contract.
 */
export interface IRouter<THandler = endGOHandler<any>> {
  /** Registers a path pattern with a catch-all handler or verb map. */
  listen(path: string, payload: THandler | Record<string, THandler | undefined>): void;
  /** Matches an incoming pathname and HTTP method against registered routes. */
  match(path: string, method: string): RouteMatch<THandler> | null;
  /** Removes a registered route path; returns true if it existed. */
  silence(path: string): boolean;
  /** Lists all currently registered normalized route paths. */
  routes(): string[];
}

/**
 * Custom URL pathname transformation hook executed before router matching.
 */
export type PathResolver = (path: string, request: Request) => string;

/**
 * Registered middleware entry paired with its target path pattern.
 */
export interface MiddlewareEntry<
  TEnv = DefaultEnv,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
  TServices = Record<string, unknown>,
  TRouter = IRouter<any>,
  TResolver = PathResolver
> {
  pattern: string;
  middleware: endGOMiddleware<
    TEnv,
    TParams,
    TQuery,
    TUser,
    TTenant,
    TSession,
    TServices,
    TRouter,
    TResolver
  >;
}

/**
 * The "Where / How" pillar of the tripartite context: DI container, lifecycle, and helpers.
 */
export interface ServerContext<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
  TRouter = IRouter<any>,
  TResolver = PathResolver
> {
  readonly env: TEnv;
  readonly ctx?: ExecutionContext;
  readonly config: Readonly<endGOConfig>;
  readonly logger: endGOLogger;
  readonly router: TRouter;
  readonly resolver?: TResolver;
  readonly modules: Record<string, unknown>;
  readonly services: TServices;
  readonly cache: Map<string, unknown>;
  readonly endpoints: readonly string[];
  readonly middleware: readonly MiddlewareEntry<
    TEnv,
    any,
    any,
    any,
    any,
    any,
    TServices,
    TRouter,
    TResolver
  >[];

  /** Registers an endpoint with a single handler or verb map. */
  end<TPath extends string>(
    path: TPath,
    handler: RoutePayload<
      TEnv,
      ExtractParams<TPath>,
      Record<string, string>,
      any,
      any,
      any,
      TServices,
      TRouter,
      TResolver
    >
  ): void;

  /** Registers global or pattern-scoped middleware functions. */
  mid(
    patternOrMiddleware:
      | string
      | endGOMiddleware<TEnv, any, any, any, any, any, TServices, TRouter, TResolver>,
    ...middlewares: endGOMiddleware<
      TEnv,
      any,
      any,
      any,
      any,
      any,
      TServices,
      TRouter,
      TResolver
    >[]
  ): void;

  /** Dynamically unregisters an endpoint path. */
  silence(endpoint: string): boolean;

  /** Binds the server using the active runtime adapter. */
  listen(
    portOrOptions: number | string | Record<string, unknown>,
    callback?: () => void
  ): unknown;

  /** Subscribes a listener to a framework lifecycle event. */
  on(event: endGOEventName, callback: endGOEventListener): void;

  /** Emits a framework lifecycle event to registered listeners. */
  emit(event: endGOEventName, payload?: unknown): Promise<void>;

  /** Builds a standardized Web Response with JSON serialization and CORS headers. */
  reply(status: number, payload?: unknown, headers?: ReplyHeaders): Response;
}

/**
 * IoC initialization options for the endGO application instance.
 */
export interface endGOOptions<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
  TRouter extends IRouter<any> = IRouter<any>,
  TResolver extends PathResolver = PathResolver
> {
  Environment?: TEnv;
  Router?: TRouter;
  Resolver?: TResolver;
  config?: endGOConfig;
  logger?: endGOLogger;
  modules?: Record<string, unknown>;
  services?: TServices;
  onNotFound?: NotFoundHandler<
    TEnv,
    TServices,
    TUser,
    TTenant,
    TSession,
    TRouter,
    TResolver
  >;
  onError?: ErrorHandler<
    TEnv,
    TServices,
    TUser,
    TTenant,
    TSession,
    TRouter,
    TResolver
  >;
}

// ---------------------------------------------------------------------------
// Unified Event Model (SDEP v0.2) — canonical core signatures
//
// The Unified Event Model is endGO's functional core: every transport
// (HTTP/1.1, WebSockets, typed RPC, MCP, later gRPC/QUIC) is an imperative
// shell feeding the same envelope router, policy evaluator, and handler
// contract. The five SDEP signatures are execution bindings onto this core:
// REQ_RES / REQ_CTX_RES / ACTOR_PAY_SRV are unary adapters, ACTOR_EVT_SRV is
// the stateless event default, ACTOR_STREAM_BIDI is the stream-pinned opt-in.
// See docs/SDEP_Unified_Event_model_implemented_by_endGO.md and
// docs/unified-sdep-event-plan.md.
// ---------------------------------------------------------------------------

/** The five SDEP handler signatures (execution bindings onto the unified core). */
export type HandlerSignature =
  | 'REQ_RES'
  | 'REQ_CTX_RES'
  | 'ACTOR_PAY_SRV'
  | 'ACTOR_EVT_SRV'
  | 'ACTOR_STREAM_BIDI';

/** Affinity mode declared for a service/endpoint (SDEP `AFFINITY`). */
export type AffinityMode = 'NONE' | 'SESSION' | 'REQUESTOR';

/** Logical event kinds normalized by transport shells. */
export type EventKind =
  | 'http.request'
  | 'conn.open'
  | 'msg.received'
  | 'conn.close';

/** Transport that produced an event. */
export type TransportKind =
  | 'http1'
  | 'http2'
  | 'ws'
  | 'grpc'
  | 'http3'
  | 'tcp'
  | 'udp'
  | 'stdio'
  | 'internal';

/** Envelope shape (SDEP `SHAPE`) used to extract the routing key. */
export type EnvelopeShape =
  | 'vendor:endgo-v1'
  | 'std:http-v1'
  | 'std:json-rpc'
  | 'std:cloudevents';

/**
 * The unified event envelope. Wire-level frames never leak into handlers;
 * shells reassemble complete logical messages into this record.
 */
export interface EndGOEvent<
  TInput = unknown,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
> {
  readonly id: string;
  readonly kind: EventKind;
  readonly transport: TransportKind;
  readonly shape: EnvelopeShape;
  /** Routing key extracted per SHAPE (e.g. `/chat/send`), before resolution. */
  readonly routeKey: string;
  readonly method?: string;
  readonly params: Readonly<TParams>;
  readonly query: Readonly<TQuery>;
  readonly headers: Headers;
  /** Complete, reassembled logical message body. */
  readonly payload: Uint8Array;
  /** Lazily decoded & schema-validated logical input (RPC / MCP / validated HTTP). */
  readonly input: TInput;
  readonly signal: AbortSignal;
  /** Raw HTTP Request when transport is http1/http2 (kept out of pure event code). */
  readonly rawRequest?: Request;
}

/** Destination for an `emit` effect / side-channel send. */
export type EmitTarget =
  | { readonly type: 'connection'; readonly id: string }
  | { readonly type: 'session'; readonly id: string }
  | { readonly type: 'topic'; readonly name: string };

/**
 * Declarative effect intents returned by ACTOR_EVT_SRV handlers and executed
 * atomically by the shell: validate all, then apply in order. The first
 * `reply` fulfills a unary (HTTP/RPC) response; `close` terminates the
 * connection/stream after any preceding reply is delivered.
 */
export type Effect<TOutput = unknown> =
  | {
      readonly kind: 'reply';
      readonly payload: TOutput;
      readonly status?: number;
      readonly headers?: ReplyHeaders;
    }
  | { readonly kind: 'emit'; readonly target: EmitTarget; readonly payload: unknown }
  | { readonly kind: 'setSession'; readonly patch: Readonly<Record<string, unknown>> }
  | { readonly kind: 'close'; readonly code: number; readonly reason?: string };

/** One message on a dedicated ACTOR_STREAM_BIDI stream. */
export interface StreamMessage<T = unknown> {
  readonly id?: string;
  readonly routeKey: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly payload: Uint8Array;
  readonly data?: T;
}

/** Connection-local state capability (node-affine, discarded on conn.close). */
export interface ConnCapability {
  id(): string;
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  del(key: string): void;
}

/** Reconnect-safe session read view; mutated only via `setSession` effects. */
export interface SessionCapability {
  id(): string;
  get(key: string): unknown;
}

/** Standardized cache capability with TTL and tag invalidation. */
export interface CacheCapability {
  get(key: string): unknown;
  set(key: string, value: unknown, ttlMs?: number, tags?: readonly string[]): void;
  del(key: string): void;
  invalidate(tag: string): void;
}

/** Out-of-band mesh/broker capability (cross-node emit forwarding). */
export interface SideChannelCapability {
  publish(topic: string, msg: unknown): void;
  send(target: EmitTarget, msg: unknown): void;
  rpc(target: string, req: unknown): Promise<unknown>;
}

/** Environment-scoped key-value capability. */
export interface KvCapability {
  get(key: string): unknown;
  set(key: string, value: unknown, ttlMs?: number): void;
  del(key: string): void;
}

/** Environment-scoped secret lookup (never leaks raw env maps). */
export interface SecretsCapability {
  get(key: string): string | undefined;
}

/** Structured telemetry + runtime introspection capability. */
export interface TelemetryCapability {
  log(level: string, msg: string, fields?: Record<string, unknown>): void;
  version(): string;
  env(): string;
  traceId(): string;
}

/** Options for an internal unified-event invocation (`ctx.invoke`). */
export interface InvokeOptions {
  readonly environment?: string;
  readonly deadlineMs?: number;
  readonly signal?: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
}

/**
 * Enriched server context: the existing tripartite `server` pillar plus the
 * Unified Event Model's logical state scopes and host capabilities.
 * `cache` is the capability object (not the legacy raw Map); physical
 * sockets, affinity tables, and store URIs stay opaque inside the runtime.
 */
export type EnrichedServerContext<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
  TRouter = IRouter<any>,
  TResolver = PathResolver,
> = Omit<ServerContext<TEnv, TServices, TRouter, TResolver>, 'cache'> & {
  readonly conn: ConnCapability;
  readonly session: SessionCapability;
  readonly cache: CacheCapability;
  readonly sideChannel: SideChannelCapability;
  readonly kv: KvCapability;
  readonly secrets: SecretsCapability;
  /** Internal unified-event RPC preserving actor, trace, deadline, and policy. */
  invoke<TOut = unknown>(
    routeKey: string,
    payload: unknown,
    opts?: InvokeOptions
  ): Promise<TOut>;
  readonly telemetry: TelemetryCapability;
};

/**
 * ACTOR_EVT_SRV — stateless event mode (the unified default).
 * Used for HTTP/1.1, WebSockets, typed RPC, MCP operations, and lazy FaaS.
 */
export type EventHandler<
  TEnv = DefaultEnv,
  TInput = unknown,
  TOutput = unknown,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  TServices = Record<string, unknown>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
> = (
  actor: Requestor<TUser, TTenant, TSession>,
  event: EndGOEvent<TInput, TParams, TQuery>,
  ctx: EnrichedServerContext<TEnv, TServices>
) =>
  | Effect<TOutput>
  | readonly Effect<TOutput>[]
  | void
  | Promise<Effect<TOutput> | readonly Effect<TOutput>[] | void>;

/**
 * ACTOR_STREAM_BIDI — stream-pinned mode (opt-in) for high-frequency streams
 * requiring native backpressure and connection-pinned revisions.
 */
export type BidiStreamHandler<
  TEnv = DefaultEnv,
  TIn = unknown,
  TOut = unknown,
  TServices = Record<string, unknown>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
> = (
  actor: Requestor<TUser, TTenant, TSession>,
  input: ReadableStream<StreamMessage<TIn>>,
  ctx: EnrichedServerContext<TEnv, TServices>
) =>
  | ReadableStream<StreamMessage<TOut>>
  | AsyncIterable<StreamMessage<TOut>>
  | Promise<ReadableStream<StreamMessage<TOut>> | AsyncIterable<StreamMessage<TOut>>>;

/** Stream allocation mode declared by a {@link StreamPolicy}. */
export type StreamAllocationMode = 'multiplex' | 'dedicated' | 'auto';

/**
 * StreamPolicy: declared per-endpoint (or app-level default) so transport
 * allocation stays out of business logic. Thresholds are host-configured;
 * the runtime invents no defaults — `auto` promotes only past configured
 * thresholds.
 */
export interface StreamPolicy {
  readonly mode: StreamAllocationMode;
  /** Promote to dedicated stream when sustained rate exceeds this (msg/sec). */
  readonly maxMultiplexRatePerSec?: number;
  /** Promote to dedicated stream when a message payload exceeds this (bytes). */
  readonly maxMultiplexPayloadBytes?: number;
  /** Require a dedicated stream for strict backpressure / head-of-line isolation. */
  readonly requiresBackpressure?: boolean;
  /** Pin revision for the stream lifetime vs. hot-swap per event. */
  readonly affinity?: AffinityMode;
  /** Maximum concurrent in-flight multiplexed events per connection. */
  readonly maxInFlight?: number;
  /** Drain timeout (ms) for dedicated streams during rollout/rollback. */
  readonly drainTimeoutMs?: number;
}

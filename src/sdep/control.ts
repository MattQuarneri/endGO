/**
 * SDEP canonical control endpoint (docs/sdep-canonical.design.md §3):
 * the control plane built from endGO's own composable parts —
 * `defineEndpoint` + real `endGOMiddleware` factories — instead of a
 * hand-rolled wire handler.
 *
 * Pipeline order preserves the wire semantics SDEP shipped with:
 * error envelope → parse (method/content-type/body) → auth+scopes →
 * user middleware → idempotency (auth strictly before replay) →
 * terminal execute. The terminal is an ANY verb handler so non-POST
 * requests reach the pipeline and stay 400 SYNTAX_ERROR, never the
 * router's 405. The error envelope is outermost so `app.fetch` never
 * flattens an SDEP error into a generic 500.
 *
 * No import of the `endGO` app class: mounting is structural.
 */
import { defineEndpoint, type EndpointModule } from '../endpoint.js';
import { composePipeline } from '../middleware.js';
import { createReply } from '../reply.js';
import { createendGORequest } from '../request.js';
import { createInitialRequestor } from '../requestor.js';
import type { endGOMiddleware, HandlerContext, MiddlewareContext } from '../types.js';
import {
  MUTATING_COMMANDS,
  parseSdepStatement,
  SdepError,
  type MetaStatement,
  type SdepActor,
  type SdepStatement,
} from './parser.js';
import {
  checkSdepScopes,
  SdepControlPlane,
  sdepErrorResponse,
  type SdepOptions,
} from './engine.js';
import { resolveSdepPolicy, type SdepPolicy } from './policy.js';
import { InMemorySdepStore, type SdepStore } from './store.js';

/** Per-request SDEP locals, keyed by the raw Request (body read once). */
export interface SdepRequestLocals {
  body?: string;
  statement?: SdepStatement;
  actor?: SdepActor;
}

const localsByRequest = new WeakMap<Request, SdepRequestLocals>();

/** Locals the SDEP middleware recorded for this request, if any. */
export function sdepLocals(request: Request): SdepRequestLocals | undefined {
  return localsByRequest.get(request);
}

function localsFor(request: Request): SdepRequestLocals {
  let locals = localsByRequest.get(request);
  if (!locals) {
    locals = {};
    localsByRequest.set(request, locals);
  }
  return locals;
}

interface ControlRuntime {
  readonly plane?: SdepControlPlane;
  readonly opts: SdepOptions;
  readonly policy: SdepPolicy;
  readonly store: SdepStore;
  readonly nowMs: () => number;
}

const runtimeByOptions = new WeakMap<SdepOptions, ControlRuntime>();
const runtimeByPlane = new WeakMap<SdepControlPlane, ControlRuntime>();

function runtimeFrom(source: SdepControlPlane | SdepOptions): ControlRuntime {
  if (source instanceof SdepControlPlane) {
    let runtime = runtimeByPlane.get(source);
    if (!runtime) {
      runtime = {
        plane: source,
        opts: source.opts,
        policy: source.policy,
        store: source.store,
        nowMs: () => (source.opts.now ? source.opts.now() : Date.now()),
      };
      runtimeByPlane.set(source, runtime);
    }
    return runtime;
  }
  let runtime = runtimeByOptions.get(source);
  if (!runtime) {
    runtime = {
      opts: source,
      policy: resolveSdepPolicy(source.policy),
      store: source.store ?? new InMemorySdepStore(),
      nowMs: () => (source.now ? source.now() : Date.now()),
    };
    runtimeByOptions.set(source, runtime);
  }
  return runtime;
}

function isoOf(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
}

/**
 * Outermost middleware: SDEP errors (and unknown throws) become the
 * SDEP error envelope instead of escaping to the app's error handler.
 */
export function sdepErrorEnvelope(options: { now?: () => number } = {}): endGOMiddleware {
  return async (ctx, next) => {
    try {
      return await next();
    } catch (err) {
      const sdepErr =
        err instanceof SdepError
          ? err
          : new SdepError('INTERNAL_ERROR', err instanceof Error ? err.message : 'internal error');
      const stmt = sdepLocals(ctx.request.raw)?.statement;
      return sdepErrorResponse(
        sdepErr,
        stmt?.command,
        stmt?.service,
        stmt?.environment,
        isoOf(options.now ? options.now() : Date.now()),
      );
    }
  };
}

async function ensureParsed(request: Request): Promise<SdepRequestLocals> {
  const locals = localsFor(request);
  if (locals.statement) return locals;
  if (request.method !== 'POST') {
    throw new SdepError('SYNTAX_ERROR', 'SDEP control plane accepts POST /v1/sdep only');
  }
  const contentType = request.headers.get('content-type') ?? '';
  const mediaType = contentType.split(';')[0].trim().toLowerCase();
  if (mediaType !== 'application/sdep') {
    throw new SdepError(
      'SYNTAX_ERROR',
      `Content-Type must be application/sdep, got ${contentType || '(none)'}`,
    );
  }
  locals.body = await request.text();
  locals.statement = parseSdepStatement(locals.body);
  return locals;
}

/**
 * Method/content-type checks, the single body read, and statement
 * parsing. A second sdepParse() in one pipeline is a no-op.
 */
export function sdepParse(): endGOMiddleware {
  return async (ctx, next) => {
    await ensureParsed(ctx.request.raw);
    return next();
  };
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

/**
 * Authenticated actors, keyed by request AND runtime. The public
 * sdepLocals().actor is informational only: trusting it would let a
 * Request object first authenticated against one plane (or mutated
 * by user middleware) carry that actor into another plane's pipeline.
 */
const actorByRequest = new WeakMap<Request, Map<ControlRuntime, SdepActor>>();

function validatedActor(actor: SdepActor): SdepActor {
  if (
    typeof actor.subject !== 'string' ||
    actor.subject.length === 0 ||
    !Array.isArray(actor.scopes) ||
    actor.scopes.some((scope) => typeof scope !== 'string')
  ) {
    throw new SdepError('UNAUTHORIZED', 'authorize() returned a malformed actor');
  }
  // Copy + freeze: later mutation of the host's object/array must not
  // widen the actor this request was authenticated as.
  return Object.freeze({
    subject: actor.subject,
    scopes: Object.freeze([...actor.scopes]),
  });
}

async function ensureActor(
  runtime: ControlRuntime,
  request: Request,
  locals: SdepRequestLocals,
): Promise<SdepActor> {
  const cached = actorByRequest.get(request)?.get(runtime);
  if (cached) return cached;
  const stmt = locals.statement!;
  const header = request.headers.get('authorization') ?? '';
  const token = /^Bearer\s+(.+)$/i.exec(header)?.[1] ?? null;
  const opts = runtime.opts;
  let actor: SdepActor | null | false;
  if (opts.authorize) {
    const maybeActor = opts.authorize(token, stmt);
    // Validate/copy a synchronously-returned actor before yielding,
    // so same-tick mutation of the host's object cannot widen it.
    actor =
      maybeActor instanceof Promise
        ? await maybeActor
        : maybeActor && validatedActor(maybeActor);
  } else if (opts.authToken !== undefined) {
    actor =
      token !== null && constantTimeEqual(token, opts.authToken)
        ? { subject: 'sdep-operator', scopes: ['sdep:admin'] }
        : null;
  } else if (opts.allowUnauthenticated) actor = { subject: 'anonymous', scopes: [] };
  else actor = null;
  if (!actor) throw new SdepError('UNAUTHORIZED', 'missing or invalid bearer token');
  actor = validatedActor(actor);
  try {
    checkSdepScopes(actor, stmt);
  } catch (err) {
    if (err instanceof SdepError && runtime.plane) {
      await runtime.plane.noteRefusal(stmt, actor, err).catch(() => undefined);
    }
    throw err;
  }
  let byRuntime = actorByRequest.get(request);
  if (!byRuntime) {
    byRuntime = new Map();
    actorByRequest.set(request, byRuntime);
  }
  byRuntime.set(runtime, actor);
  locals.actor = actor;
  return actor;
}

/** Bearer verification + scope checks. Runs before idempotent replay. */
export function sdepAuth(source: SdepControlPlane | SdepOptions): endGOMiddleware {
  const runtime = runtimeFrom(source);
  return async (ctx, next) => {
    const locals = await ensureParsed(ctx.request.raw);
    await ensureActor(runtime, ctx.request.raw, locals);
    return next();
  };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Idempotency-Key handling for mutating verbs: actor-scoped keys,
 * replay with `X-SDEP-Idempotent-Replay`, mismatch and in-flight
 * detection, policy TTL with expired-record eviction. Failed
 * mutations release the key so they can be retried.
 */
/**
 * In-process in-flight claims, shared by every middleware instance
 * backed by the same store (two mounted endpoints, hand-composed
 * pipelines): set synchronously after fingerprinting so a concurrent
 * duplicate cannot slip between the store check and the store write
 * (the store seam may be async). Cross-process duplicates still rely
 * on the store's pending record.
 */
const inflightByStore = new WeakMap<SdepStore, Map<string, string>>();

function inflightFor(store: SdepStore): Map<string, string> {
  let inflight = inflightByStore.get(store);
  if (!inflight) {
    inflight = new Map();
    inflightByStore.set(store, inflight);
  }
  return inflight;
}

/** Collapse whitespace runs outside quoted strings only. */
function normalizeStatementBody(body: string): string {
  let out = '';
  let quote: string | undefined;
  let pendingSpace = false;
  for (const ch of body.trim()) {
    if (quote) {
      out += ch;
      if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") {
      if (pendingSpace && out) out += ' ';
      pendingSpace = false;
      quote = ch;
      out += ch;
    } else if (/\s/.test(ch)) {
      pendingSpace = true;
    } else {
      if (pendingSpace && out) out += ' ';
      pendingSpace = false;
      out += ch;
    }
  }
  return out;
}

export function sdepIdempotency(source: SdepControlPlane | SdepOptions): endGOMiddleware {
  const runtime = runtimeFrom(source);
  const inflight = inflightFor(runtime.store);
  return async (ctx, next) => {
    const request = ctx.request.raw;
    const locals = await ensureParsed(request);
    const stmt = locals.statement!;
    if (!MUTATING_COMMANDS.has(stmt.command)) return next();
    const actor = await ensureActor(runtime, request, locals);
    const key = request.headers.get('idempotency-key');
    if (!key) {
      throw new SdepError(
        'SYNTAX_ERROR',
        `Idempotency-Key header is required on mutating verb ${stmt.command}`,
      );
    }
    const storeKey = JSON.stringify([actor.subject, key]);
    const fingerprint = await sha256Hex(normalizeStatementBody(locals.body ?? ''));
    const claimed = inflight.get(storeKey);
    if (claimed !== undefined) {
      if (claimed !== fingerprint) {
        throw new SdepError(
          'IDEMPOTENCY_MISMATCH',
          'Idempotency-Key reused with a different statement body',
        );
      }
      throw new SdepError(
        'REQUEST_IN_FLIGHT',
        'a request with the same Idempotency-Key is still executing',
      );
    }
    inflight.set(storeKey, fingerprint);
    try {
      return await executeIdempotent(runtime, storeKey, fingerprint, next);
    } finally {
      inflight.delete(storeKey);
    }
  };
}

async function executeIdempotent(
  runtime: ControlRuntime,
  storeKey: string,
  fingerprint: string,
  next: () => Promise<Response>,
): Promise<Response> {
    const nowMs = runtime.nowMs();
    const existing = await runtime.store.getIdempotency(storeKey);
    if (existing) {
      if (existing.expiresMs <= nowMs) {
        await runtime.store.deleteIdempotency(storeKey);
      } else {
        if (existing.fingerprint !== fingerprint) {
          throw new SdepError(
            'IDEMPOTENCY_MISMATCH',
            'Idempotency-Key reused with a different statement body',
          );
        }
        if (existing.done) {
          const headers: Record<string, string> = {
            'content-type': 'application/json',
            'x-sdep-idempotent-replay': 'true',
          };
          if (existing.done.etag) headers.etag = existing.done.etag;
          return new Response(existing.done.body, { status: existing.done.status, headers });
        }
        if (existing.pending) {
          throw new SdepError(
            'REQUEST_IN_FLIGHT',
            'a request with the same Idempotency-Key is still executing',
          );
        }
      }
    }
    // Claim the key in the store BEFORE executing: if the claim write
    // fails, nothing has mutated and the client may safely retry.
    let resolvePending!: (captured: { status: number; body: string; etag?: string }) => void;
    let rejectPending!: (err: unknown) => void;
    const pending = new Promise<{ status: number; body: string; etag?: string }>(
      (resolve, reject) => {
        resolvePending = resolve;
        rejectPending = reject;
      },
    );
    pending.catch(() => undefined);
    await runtime.store.putIdempotency(storeKey, {
      fingerprint,
      expiresMs: nowMs + runtime.policy.idempotency.ttlMs,
      pending,
    });
    try {
      const response = await next();
      const body = await response.clone().text();
      const captured = {
        status: response.status,
        body,
        etag: response.headers.get('etag') ?? undefined,
      };
      resolvePending(captured);
      try {
        if (captured.status >= 400) {
          await runtime.store.deleteIdempotency(storeKey);
        } else {
          await runtime.store.putIdempotency(storeKey, {
            fingerprint,
            expiresMs: nowMs + runtime.policy.idempotency.ttlMs,
            done: captured,
          });
        }
      } catch (err) {
        // The mutation already happened; failing the response would
        // invite a duplicate retry. Keep the pending record (retries
        // see REQUEST_IN_FLIGHT until expiry) and log.
        runtime.opts.logger?.error('[sdep] idempotency record write failed', err);
      }
      return response;
    } catch (err) {
      rejectPending(err);
      await Promise.resolve(runtime.store.deleteIdempotency(storeKey)).catch(() => undefined);
      throw err;
    }
}

function terminalHandler(plane: SdepControlPlane) {
  return async (ctx: HandlerContext): Promise<Response> => {
    const request = ctx.request.raw;
    const locals = await ensureParsed(request);
    const stmt = locals.statement!;
    const actor = actorByRequest.get(request)?.get(runtimeFrom(plane));
    if (!actor) {
      throw new SdepError('UNAUTHORIZED', 'SDEP control endpoint requires sdepAuth before the terminal');
    }
    if (stmt.command === 'META' && (stmt as MetaStatement).capabilities) {
      return new Response(JSON.stringify(plane.capabilities()), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    const result = await plane.execute(stmt, actor, {
      ifMatch: request.headers.get('if-match') ?? undefined,
    });
    const { etag, ...envelope } = result;
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (etag) headers.etag = etag;
    return new Response(JSON.stringify(envelope), { status: 200, headers });
  };
}

export interface SdepControlEndpointOptions {
  /** Route path. Default '/v1/sdep'. */
  readonly path?: string;
  /**
   * User middleware, run inside the error envelope after parse+auth
   * and before idempotency: it sees the statement and actor via
   * sdepLocals(), runs on replay attempts, and its errors are
   * enveloped.
   */
  readonly middleware?: readonly endGOMiddleware[];
}

export type SdepControlEndpoint = EndpointModule & { readonly plane: SdepControlPlane };

/**
 * The SDEP control plane as a composable endGO endpoint module.
 * Register it on an app (`app.register(...)`), mount it with
 * mountSdep(), or compose its middleware by hand.
 */
export function defineSdepControlEndpoint(
  source: SdepControlPlane | SdepOptions = {},
  options: SdepControlEndpointOptions = {},
): SdepControlEndpoint {
  const plane = source instanceof SdepControlPlane ? source : new SdepControlPlane(source);
  const path = options.path ?? '/v1/sdep';
  const module = defineEndpoint({
    id: `sdep-control:${path}`,
    path,
    middleware: [
      sdepErrorEnvelope({ now: plane.opts.now }),
      sdepParse(),
      sdepAuth(plane),
      ...(options.middleware ?? []),
      sdepIdempotency(plane),
    ],
    actions: { ANY: terminalHandler(plane) },
  });
  return Object.freeze({ ...module, plane });
}

/** Structural app shape mountSdep needs (no endGO app-class import). */
export interface SdepMountableApp {
  register?: (endpoint: EndpointModule) => unknown;
  end?: (
    path: string,
    handler: Record<string, (ctx: { request: { raw: Request } }) => Promise<Response>>,
  ) => unknown;
}

function standaloneContext(request: Request, plane: SdepControlPlane): MiddlewareContext {
  const logger = plane.opts.logger;
  const unavailable = (what: string) => () => {
    throw new Error(
      `server.${what} is not available in the standalone SDEP pipeline; mount on an endGO app`,
    );
  };
  return {
    request: createendGORequest(request),
    requestor: createInitialRequestor(request),
    server: {
      env: {},
      config: {},
      logger: {
        info: (msg: string, ...meta: unknown[]) => logger?.info(msg, ...meta),
        error: (msg: string, ...meta: unknown[]) => logger?.error(msg, ...meta),
        warn: (msg: string, ...meta: unknown[]) => logger?.info(msg, ...meta),
        debug: (msg: string, ...meta: unknown[]) => logger?.info(msg, ...meta),
      },
      modules: {},
      services: {},
      cache: new Map(),
      endpoints: [],
      middleware: [],
      reply: createReply(),
      end: unavailable('end'),
      mid: unavailable('mid'),
      silence: unavailable('silence'),
      listen: unavailable('listen'),
      on: unavailable('on'),
      emit: unavailable('emit'),
    },
  } as unknown as MiddlewareContext;
}

async function runControlPipeline(
  request: Request,
  endpoint: SdepControlEndpoint,
): Promise<Response> {
  const context = standaloneContext(request, endpoint.plane);
  const payload = endpoint.payload as Record<
    string,
    (ctx: HandlerContext) => Promise<Response>
  >;
  return composePipeline([...endpoint.middleware], context, () =>
    payload.ANY(context as unknown as HandlerContext),
  );
}

/**
 * Mount the SDEP control endpoint on an app: `register(endpoint)` when
 * the app supports endpoint modules, otherwise the same pipeline run
 * manually behind an ANY handler registered via `end(path, ...)`.
 */
export function mountSdep(
  app: SdepMountableApp,
  source: SdepControlPlane | SdepOptions = {},
  options: SdepControlEndpointOptions = {},
): { endpoint: SdepControlEndpoint; plane: SdepControlPlane } {
  const endpoint = defineSdepControlEndpoint(source, options);
  if (typeof app.register === 'function') {
    app.register(endpoint);
  } else if (typeof app.end === 'function') {
    app.end(endpoint.path, {
      ANY: (ctx) => runControlPipeline(ctx.request.raw, endpoint),
    });
  } else {
    throw new TypeError('mountSdep: app must provide register(endpoint) or end(path, handler)');
  }
  return { endpoint, plane: endpoint.plane };
}

export interface SdepFetch {
  /** Combined handler: POST /v1/sdep control plane, everything else dispatch. */
  fetch: (request: Request) => Promise<Response>;
  /** Control plane only (mount at /v1/sdep). */
  control: (request: Request) => Promise<Response>;
  dispatch: SdepControlPlane['dispatch'];
  plane: SdepControlPlane;
}

/**
 * The standalone facade, rebuilt on the composed pipeline
 * (composePipeline over the canonical middleware + terminal) with the
 * same return shape and behavior as before.
 */
export function createSdep(opts: SdepOptions = {}): SdepFetch {
  const plane = new SdepControlPlane(opts);
  const endpoint = defineSdepControlEndpoint(plane);
  const control = (request: Request) => runControlPipeline(request, endpoint);
  const fetchHandler = async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);
    if (pathname === '/v1/sdep') return control(request);
    return plane.dispatch(request);
  };
  return { fetch: fetchHandler, control, dispatch: plane.dispatch.bind(plane), plane };
}

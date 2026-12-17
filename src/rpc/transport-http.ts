/**
 * Typed RPC server handler + HTTP transport (`endgo/rpc`).
 *
 * Unary calls POST a JSON envelope `{id, routeKey, input, params}` to the
 * RPC base URL (or directly to the route key path); the server validates
 * input/output against the route's Standard Schemas, dispatches through
 * the unified pipeline (envelope router → policy → ACTOR_EVT_SRV handler →
 * effects), and returns `{id, result}` or a structured `{id, error}`.
 */
import type { Requestor, ServerContext } from '../types.js';
import { createEvent, UnifiedDispatcher } from '../unified.js';
import {
  RpcError,
  type RpcCallOptions,
  type RpcEnvelope,
  type RpcManifest,
  type RpcResponseEnvelope,
  type RpcTransport,
} from './types.js';

let rpcCounter = 0;
export function mintRpcId(): string {
  rpcCounter += 1;
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${rpcCounter}`;
  return `rpc-${rand}`;
}

/**
 * Registers manifest routes on a dispatcher with schema validation.
 * Input validation failure ⇒ `INVALID_PARAMS`; output validation failure
 * ⇒ `OUTPUT_VALIDATION_FAILED`; handler throws ⇒ `INTERNAL_ERROR` (masked).
 */
export function registerRpcRoutes(
  dispatcher: UnifiedDispatcher,
  routes: RpcManifest
): UnifiedDispatcher {
  for (const definition of Object.values(routes)) {
    dispatcher.register(definition.path, {
      signature: 'ACTOR_EVT_SRV',
      handler: async (actor, event, ctx) => {
        let input = event.input;
        if (definition.input) {
          const result = await definition.input['~standard'].validate(input);
          if (result.issues) {
            throw new RpcError(
              'INVALID_PARAMS',
              result.issues.map((i) => i.message).join('; ')
            );
          }
          input = result.value;
        }
        const out = await definition.handler(
          actor,
          { ...event, input },
          ctx
        );
        const effects = Array.isArray(out) ? out : out ? [out] : [];
        const replyEffect = effects.find((e) => e.kind === 'reply');
        if (definition.output && replyEffect && replyEffect.kind === 'reply') {
          const result = await definition.output['~standard'].validate(
            replyEffect.payload
          );
          if (result.issues) {
            throw new RpcError(
              'OUTPUT_VALIDATION_FAILED',
              result.issues.map((i) => i.message).join('; ')
            );
          }
          return effects.map((e) =>
            e === replyEffect ? { ...e, payload: result.value } : e
          );
        }
        return effects;
      },
    });
  }
  return dispatcher;
}

/** Options for {@link createRpcHandler}. */
export interface RpcHandlerOptions {
  readonly routes: RpcManifest;
  /** Resolves the verified actor per request (auth lives with the host). */
  readonly actorFor: (request: Request) => Requestor | Promise<Requestor>;
  /** Optional policy gate per route (e.g. accessControl evaluator). */
  readonly authorize?: (
    actor: Requestor,
    routeKey: string
  ) => boolean | Promise<boolean>;
}

/**
 * Builds the RPC fetch handler. Mount it (e.g. `app.mount('/rpc', handler)`)
 * or serve it directly; route keys come from the envelope, falling back to
 * the request path for direct-path calls.
 */
export function createRpcHandler(
  server: ServerContext<any, any>,
  opts: RpcHandlerOptions
): (request: Request) => Promise<Response> {
  const dispatcher = registerRpcRoutes(new UnifiedDispatcher(server), opts.routes);
  return async (request) => {
    if (request.method !== 'POST') {
      return jsonResponse(
        { id: '', error: { code: 'METHOD_NOT_ALLOWED', message: 'RPC requires POST' } },
        405
      );
    }
    let envelope: RpcEnvelope;
    try {
      envelope = (await request.json()) as RpcEnvelope;
    } catch {
      return jsonResponse(
        { id: '', error: { code: 'SYNTAX_ERROR', message: 'Body must be a JSON RPC envelope' } },
        400
      );
    }
    const id = envelope.id ?? mintRpcId();
    const routeKey =
      envelope.routeKey ?? new URL(request.url).pathname;
    try {
      const actor = await opts.actorFor(request);
      if (opts.authorize && !(await opts.authorize(actor, routeKey))) {
        return jsonResponse(
          { id, error: { code: 'FORBIDDEN', message: 'Policy denied' } },
          403
        );
      }
      const event = createEvent({
        id,
        kind: 'msg.received',
        transport: 'http1',
        shape: 'vendor:endgo-v1',
        routeKey,
        method: 'POST',
        params: envelope.params ?? {},
        headers: request.headers,
        payload: new TextEncoder().encode(JSON.stringify(envelope.input ?? null)),
        input: envelope.input,
        signal: request.signal,
        rawRequest: request,
      });
      const result = await dispatcher.dispatch(actor, event);
      if (!result.matched) {
        return jsonResponse(
          { id, error: { code: 'VERSION_NOT_FOUND', message: `No RPC route ${routeKey}` } },
          404
        );
      }
      if (result.denied) {
        return jsonResponse(
          { id, error: { code: 'FORBIDDEN', message: 'Policy denied' } },
          403
        );
      }
      const replyEffect = result.effects.find((e) => e.kind === 'reply');
      return jsonResponse({
        id,
        result:
          replyEffect && replyEffect.kind === 'reply'
            ? replyEffect.payload
            : null,
      });
    } catch (err) {
      if (err instanceof RpcError) {
        return jsonResponse(
          { id, error: { code: err.code, message: err.message } },
          err.code === 'INVALID_PARAMS' ? 400 : 500
        );
      }
      return jsonResponse(
        { id, error: { code: 'INTERNAL_ERROR', message: 'RPC handler failed' } },
        500
      );
    }
  };
}

function jsonResponse(body: RpcResponseEnvelope, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** HTTP unary transport: POST envelope to `${url}` (RPC base). */
export function httpRpcTransport(opts: {
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
}): RpcTransport {
  const fetchFn = opts.fetch ?? fetch;
  return {
    async call(envelope, callOpts) {
      const timeout = callOpts?.timeoutMs;
      const signal = timeout
        ? AbortSignal.any([
            ...(callOpts?.signal ? [callOpts.signal] : []),
            AbortSignal.timeout(timeout),
          ])
        : callOpts?.signal;
      const response = await fetchFn(opts.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-endgo-rpc': '1',
          ...opts.headers,
          ...callOpts?.headers,
        },
        body: JSON.stringify(envelope),
        signal,
      });
      const body = (await response.json()) as RpcResponseEnvelope;
      if (body.error) {
        throw new RpcError(body.error.code, body.error.message);
      }
      return body.result;
    },
  };
}

/** In-process transport over a dispatcher (internal invoke, tests). */
export function internalRpcTransport(opts: {
  readonly dispatcher: UnifiedDispatcher;
  readonly actor: Requestor;
}): RpcTransport {
  return {
    async call(envelope, callOpts) {
      if (callOpts?.signal?.aborted) {
        throw new RpcError('ABORTED', 'RPC call aborted');
      }
      const event = createEvent({
        id: envelope.id,
        kind: 'msg.received',
        transport: 'internal',
        routeKey: envelope.routeKey,
        params: envelope.params ?? {},
        payload: new TextEncoder().encode(JSON.stringify(envelope.input ?? null)),
        input: envelope.input,
        signal: callOpts?.signal,
      });
      const result = await opts.dispatcher.dispatch(opts.actor, event);
      if (!result.matched) {
        throw new RpcError('VERSION_NOT_FOUND', `No RPC route ${envelope.routeKey}`);
      }
      if (result.denied) throw new RpcError('FORBIDDEN', 'Policy denied');
      const replyEffect = result.effects.find((e) => e.kind === 'reply');
      return replyEffect && replyEffect.kind === 'reply'
        ? replyEffect.payload
        : null;
    },
  };
}

export type { RpcCallOptions };

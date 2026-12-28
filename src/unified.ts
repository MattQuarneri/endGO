/**
 * Unified Event Model adapters and dispatch pipeline.
 *
 * Legacy HTTP handlers (REQ_CTX_RES binding: `({request, requestor, server})
 * => Response`) and the other unary signatures are adapters onto the
 * unified core; ACTOR_EVT_SRV event handlers adapt back to HTTP for unary
 * shells. Existing `app.end()` / verb-map behavior is untouched — these
 * bridges are how old and new handlers share one router, policy evaluator,
 * and effect runtime.
 */
import {
  applySetSession,
  createEnrichedServerContext,
  createUnifiedStores,
  type EnrichedContextOptions,
  type UnifiedStores,
} from './context.js';
import {
  effectReplyToResponse,
  executeEffects,
  normalizeEffects,
  reply,
  type EffectSink,
} from './effects.js';
import { EnvelopeRouter } from './routers/envelope.js';
import { requestTransport } from './transport-label.js';
import type {
  BidiStreamHandler,
  DefaultEnv,
  Effect,
  EndGOEvent,
  EnvelopeShape,
  EventHandler,
  EventKind,
  HandlerContext,
  Requestor,
  ServerContext,
  StreamMessage,
  TransportKind,
  endGOHandler,
} from './types.js';

let eventCounter = 0;
function mintEventId(): string {
  eventCounter += 1;
  const rand =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${eventCounter}`;
  return `evt-${rand}`;
}

/** Builds a unified event with defaults filled in. */
export function createEvent<TInput = unknown>(
  init: Partial<EndGOEvent<TInput>> & { routeKey: string }
): EndGOEvent<TInput> {
  return {
    id: init.id ?? mintEventId(),
    kind: init.kind ?? 'msg.received',
    transport: init.transport ?? 'internal',
    shape: init.shape ?? 'vendor:endgo-v1',
    routeKey: init.routeKey,
    method: init.method,
    params: init.params ?? {},
    query: init.query ?? {},
    headers: init.headers ?? new Headers(),
    payload: init.payload ?? new Uint8Array(),
    input: init.input as TInput,
    signal: init.signal ?? new AbortController().signal,
    rawRequest: init.rawRequest,
  };
}

/**
 * REQ_CTX_RES → ACTOR_EVT_SRV bridge: wraps a legacy tripartite HTTP handler
 * as an event handler. The HTTP Response becomes the `reply` effect.
 * Requires the event to carry `rawRequest` (http1 shell) or reconstructs a
 * Request from routeKey/method/headers/payload.
 */
export function fromHttpHandler<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
>(
  handler: endGOHandler<TEnv, any, any, any, any, any, TServices>,
  opts: {
    /** Builds the legacy HandlerContext request/server pillars for an event. */
    buildContext: (
      actor: Requestor,
      event: EndGOEvent,
      ctx: ReturnType<typeof createEnrichedServerContext<TEnv, TServices>>
    ) =>
      | HandlerContext<TEnv, any, any, any, any, any, TServices>
      | Promise<HandlerContext<TEnv, any, any, any, any, any, TServices>>;
  }
): EventHandler<TEnv, unknown, Response, any, any, TServices> {
  return async (actor, event, ctx) => {
    const context = await opts.buildContext(actor, event, ctx);
    const response = await handler(context);
    return reply(response);
  };
}

/** Options for {@link toHttpHandler} / {@link dispatchEvent}. */
export interface EventDispatchOptions extends EnrichedContextOptions {
  readonly stores?: UnifiedStores;
  readonly sink?: EffectSink;
  /** Decodes logical input from the payload (e.g. JSON body) when present. */
  readonly decodeInput?: (payload: Uint8Array, event: EndGOEvent) => unknown;
}

/**
 * ACTOR_EVT_SRV → HTTP bridge: adapts an event handler to a legacy
 * tripartite handler so it can register through `app.end()` /
 * `defineEndpoint()` today. Effects execute through the sink; the first
 * reply becomes the HTTP Response (204 when the handler returns none).
 */
export function toHttpHandler<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
>(
  handler: EventHandler<TEnv, any, any, any, any, TServices>,
  opts: EventDispatchOptions = {}
): endGOHandler<TEnv, any, any, any, any, any, TServices> {
  const stores = opts.stores ?? createUnifiedStores();
  return async (context) => {
    const { request, requestor, server } = context;
    const payload = new Uint8Array(
      await request.raw.clone().arrayBuffer().catch(() => new ArrayBuffer(0))
    );
    const event = createEvent({
      kind: 'http.request',
      // Shell-asserted wire truth (Node http2 option); default http1.
      transport: requestTransport(request.raw) ?? 'http1',
      shape: 'std:http-v1',
      routeKey: request.resolved.url.pathname,
      method: request.resolved.method,
      params: request.resolved.params,
      query: request.resolved.query,
      headers: request.resolved.headers,
      payload,
      signal: request.raw.signal,
      rawRequest: request.raw,
    });
    const withInput = opts.decodeInput
      ? { ...event, input: opts.decodeInput(payload, event) }
      : event;
    const ctx = createEnrichedServerContext(server, { ...opts, stores });
    const out = await handler(requestor, withInput, ctx);
    const execution = await executeEffects(normalizeEffects(out), {
      emit: opts.sink?.emit,
      close: opts.sink?.close,
      setSession: async (patch) => {
        applySetSession(stores, ctx.session.id(), patch);
        await opts.sink?.setSession?.(patch);
      },
    });
    return effectReplyToResponse(execution.reply, execution.close);
  };
}

/**
 * ACTOR_STREAM_BIDI → HTTP bridge: feeds the request body as a single
 * StreamMessage (or the raw byte stream when present) and streams output
 * message payloads back as the response body — no full buffering.
 */
export function bidiToHttpHandler<
  TEnv = DefaultEnv,
  TServices = Record<string, unknown>,
>(
  handler: BidiStreamHandler<TEnv, any, any, TServices>,
  opts: EventDispatchOptions = {}
): endGOHandler<TEnv, any, any, any, any, any, TServices> {
  const stores = opts.stores ?? createUnifiedStores();
  return async (context) => {
    const { request, requestor, server } = context;
    const routeKey = request.resolved.url.pathname;
    const input = new ReadableStream<StreamMessage>({
      async start(controller) {
        const payload = new Uint8Array(
          await request.raw.clone().arrayBuffer().catch(() => new ArrayBuffer(0))
        );
        controller.enqueue({ routeKey, payload });
        controller.close();
      },
    });
    const ctx = createEnrichedServerContext(server, { ...opts, stores });
    const output = await handler(requestor, input, ctx);
    const body = streamMessagesToBytes(output);
    return new Response(body, {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    });
  };
}

/** Converts a stream of StreamMessages to a byte stream (payloads, in order). */
export function streamMessagesToBytes(
  output: ReadableStream<StreamMessage> | AsyncIterable<StreamMessage>
): ReadableStream<Uint8Array> {
  const iterable: AsyncIterable<StreamMessage> =
    Symbol.asyncIterator in Object(output)
      ? (output as AsyncIterable<StreamMessage>)
      : readableToAsyncIterable(output as ReadableStream<StreamMessage>);
  const iterator = iterable[Symbol.asyncIterator]();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { done, value } = await iterator.next();
      if (done) {
        controller.close();
        return;
      }
      controller.enqueue(
        value.data !== undefined && value.payload.length === 0
          ? new TextEncoder().encode(JSON.stringify(value.data))
          : value.payload
      );
    },
    async cancel() {
      await iterator.return?.();
    },
  });
}

async function* readableToAsyncIterable<T>(
  stream: ReadableStream<T>
): AsyncIterable<T> {
  const reader = stream.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return;
      yield value;
    }
  } finally {
    reader.releaseLock();
  }
}

/** A registered unified operation: event handler plus optional policy gate. */
export interface UnifiedOperation {
  readonly handler: EventHandler<any, any, any, any, any, any>;
  readonly signature?: 'ACTOR_EVT_SRV' | 'ACTOR_STREAM_BIDI';
  readonly streamHandler?: BidiStreamHandler<any, any, any, any>;
  /** Policy gate (e.g. accessControl evaluator); false ⇒ denied, handler not run. */
  readonly authorize?: (
    actor: Requestor,
    event: EndGOEvent
  ) => boolean | Promise<boolean>;
}

/** Result of dispatching one event through the unified pipeline. */
export interface DispatchResult {
  readonly matched?: string;
  readonly via?: 'fine' | 'lifecycle' | 'wildcard';
  readonly effects: readonly Effect[];
  readonly denied?: boolean;
}

/**
 * The unified dispatch pipeline: envelope-router resolution → policy gate →
 * ACTOR_EVT_SRV handler → atomic effect execution. Transport shells
 * (HTTP/WS/RPC/MCP/SDEP) feed events in and frame effects out.
 */
export class UnifiedDispatcher {
  readonly router = new EnvelopeRouter<UnifiedOperation>();
  readonly stores: UnifiedStores;
  private readonly server: ServerContext<any, any>;
  private readonly opts: EventDispatchOptions;

  constructor(
    server: ServerContext<any, any>,
    opts: EventDispatchOptions = {}
  ) {
    this.server = server;
    this.opts = opts;
    this.stores = opts.stores ?? createUnifiedStores();
  }

  register(route: string, operation: UnifiedOperation): this {
    this.router.register(route, operation);
    return this;
  }

  /** ctx.invoke implementation bound to an actor (internal unified RPC). */
  invokeFor(actor: Requestor) {
    return async (
      routeKey: string,
      payload: unknown,
      invokeOpts?: { environment?: string; deadlineMs?: number; signal?: AbortSignal }
    ): Promise<unknown> => {
      const event = createEvent({
        kind: 'msg.received',
        transport: 'internal',
        routeKey,
        payload:
          payload instanceof Uint8Array
            ? payload
            : new TextEncoder().encode(JSON.stringify(payload ?? null)),
        input: payload,
        signal: invokeOpts?.signal,
      });
      const result = await this.dispatch(actor, event);
      if (result.denied) {
        throw new Error(`invoke("${routeKey}") denied by policy`);
      }
      if (!result.matched) {
        throw new Error(`invoke("${routeKey}"): no operation registered`);
      }
      const replyEffect = result.effects.find((e) => e.kind === 'reply');
      return replyEffect && replyEffect.kind === 'reply'
        ? replyEffect.payload
        : undefined;
    };
  }

  async dispatch(actor: Requestor, event: EndGOEvent): Promise<DispatchResult> {
    const resolution = this.router.resolve(event.routeKey, event.kind);
    if (!resolution) return { effects: [] };
    const { handler: operation, matched, via } = resolution;
    if (operation.authorize && !(await operation.authorize(actor, event))) {
      return { matched, via, effects: [], denied: true };
    }
    const ctx = createEnrichedServerContext(this.server, {
      ...this.opts,
      stores: this.stores,
      invoke: this.invokeFor(actor),
    });
    const out = await operation.handler(actor, event, ctx);
    const effects = normalizeEffects(out);
    await executeEffects(effects, {
      emit: this.opts.sink?.emit,
      close: this.opts.sink?.close,
      setSession: async (patch) => {
        applySetSession(this.stores, ctx.session.id(), patch);
        await this.opts.sink?.setSession?.(patch);
      },
    });
    return { matched, via, effects };
  }
}

export type { EffectSink, EnvelopeShape, EventKind, TransportKind };

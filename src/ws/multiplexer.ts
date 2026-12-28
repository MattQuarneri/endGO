/**
 * StreamMultiplexer: portable WebSocket shell over the unified core.
 *
 * One connection carries multiplexed frames tagged `{id, routeKey, shape,
 * payload}`; the multiplexer demuxes, resolves via the Thin Envelope Rule,
 * runs the policy gate, invokes ACTOR_EVT_SRV handlers, and executes
 * effects atomically (reply → frame, emit → fan-out, setSession → durable
 * session store, close → socket close). Dedicated ACTOR_STREAM_BIDI routes
 * pin a stream per connection. Runtime adapters (Bun upgrade, Cloudflare
 * WebSocketPair) only hand sockets to {@link StreamMultiplexer.attach}.
 */
import {
  applySetSession,
  createEnrichedServerContext,
  disposeConnection,
  subscribeTopic,
  type UnifiedStores,
} from '../context.js';
import { executeEffects, normalizeEffects } from '../effects.js';
import { extractRouteKey } from '../routers/envelope.js';
import type {
  Effect,
  EmitTarget,
  EndGOEvent,
  EnvelopeShape,
  Requestor,
  ServerContext,
  StreamMessage,
  StreamPolicy,
} from '../types.js';
import {
  createEvent,
  UnifiedDispatcher,
  type UnifiedOperation,
} from '../unified.js';
import {
  errorFrame,
  framePayloadBytes,
  replyFrame,
  vendorEndgoFrameCodec,
  type WsFrame,
  type WsFrameCodec,
} from './envelope.js';
import { evaluateStreamPolicy } from './policy.js';

/** Minimal socket seam; web-standard WebSocket and test fakes both adapt. */
export interface WsSocket {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  onMessage?(fn: (data: string | Uint8Array) => void): void;
  onClose?(fn: (code?: number, reason?: string) => void): void;
}

/**
 * Adapts a web-standard WebSocket (Bun/Workers/Deno) to
 * {@link WsSocket}. Binary frames are delivered as bytes: binaryType
 * is set to 'arraybuffer' where the host exposes it, a Blob delivered
 * anyway is read via arrayBuffer() in arrival order, and unknown
 * data types close the socket 1003 — binary is never coerced with
 * String(data) ("[object Blob]").
 */
export function adaptWebSocket(ws: {
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, fn: (event: any) => void): void;
  binaryType?: string;
}): WsSocket {
  try {
    if ('binaryType' in ws) ws.binaryType = 'arraybuffer';
  } catch {
    /* Blob handling below still delivers bytes */
  }
  let chain: Promise<void> = Promise.resolve();
  let dead = false;
  return {
    send: (data) => ws.send(data),
    close: (code, reason) => ws.close(code, reason),
    onMessage: (fn) =>
      ws.addEventListener('message', (event: any) => {
        const data = event.data;
        chain = chain.then(async () => {
          if (dead) return;
          if (typeof data === 'string') fn(data);
          else if (data instanceof Uint8Array) fn(data);
          else if (data instanceof ArrayBuffer) fn(new Uint8Array(data));
          else if (ArrayBuffer.isView(data)) {
            fn(new Uint8Array(
              data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
            ));
          } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
            fn(new Uint8Array(await data.arrayBuffer()));
          } else {
            dead = true;
            try {
              ws.close(1003, 'unsupported WebSocket data type');
            } catch {
              /* host already gone */
            }
          }
        }).catch(() => {
          dead = true;
          try {
            ws.close(1011, 'WebSocket message decode failed');
          } catch {
            /* host already gone */
          }
        });
      }),
    onClose: (fn) =>
      ws.addEventListener('close', (event: any) => fn(event.code, event.reason)),
  };
}

export interface WsAttachOptions {
  /** Connection path (handshake route), e.g. `/chat`. */
  readonly path: string;
  readonly connId?: string;
  readonly sessionId?: string;
  readonly shape?: EnvelopeShape;
  readonly headers?: Headers;
  /** Handshake gate (origin/auth/accessControl); false ⇒ close 4403. */
  readonly authorize?: (
    actor: Requestor,
    event: EndGOEvent
  ) => boolean | Promise<boolean>;
  /** Per-route StreamPolicy lookup (endpoint/app default). */
  readonly streamPolicyFor?: (routeKey: string) => StreamPolicy | undefined;
  /** Max frame payload bytes; oversize frames get an error frame. Host-set. */
  readonly maxFrameBytes?: number;
}

interface Connection {
  readonly id: string;
  readonly sessionId: string;
  readonly socket: WsSocket;
  readonly actor: Requestor;
  readonly path: string;
  inFlight: number;
  queue: Promise<void>;
  closed: boolean;
  unsubscribes: (() => void)[];
  dedicated?: {
    routeKey: string;
    controller: ReadableStreamDefaultController<StreamMessage>;
    done: Promise<void>;
  };
}

let connCounter = 0;

/**
 * Multiplexed WebSocket shell. Construct with the app server context,
 * register unified operations, attach sockets from any runtime adapter.
 */
export class StreamMultiplexer {
  readonly dispatcher: UnifiedDispatcher;
  private readonly server: ServerContext<any, any>;
  private readonly codec: WsFrameCodec;
  private readonly connections = new Map<string, Connection>();
  private readonly bySession = new Map<string, Set<string>>();

  constructor(
    server: ServerContext<any, any>,
    opts: { codec?: WsFrameCodec; stores?: UnifiedStores } = {}
  ) {
    this.server = server;
    this.codec = opts.codec ?? vendorEndgoFrameCodec;
    this.dispatcher = new UnifiedDispatcher(server, {
      stores: opts.stores,
      sink: {
        emit: (target, payload) => this.fanOut(target, payload),
      },
    });
  }

  get stores(): UnifiedStores {
    return this.dispatcher.stores;
  }

  register(route: string, operation: UnifiedOperation): this {
    this.dispatcher.register(route, operation);
    return this;
  }

  connectionCount(): number {
    return this.connections.size;
  }

  /** Emit fan-out: connection / session / topic targets. */
  fanOut(target: EmitTarget, payload: unknown): void {
    const frame = this.codec.encode({
      ...replyFrame(undefined, payload),
      type: 'emit',
    });
    if (target.type === 'connection') {
      this.connections.get(target.id)?.socket.send(frame);
      return;
    }
    if (target.type === 'session') {
      for (const connId of this.bySession.get(target.id) ?? []) {
        this.connections.get(connId)?.socket.send(frame);
      }
      return;
    }
    // topic: deliver to live connections; topic subscribers in stores also fire.
    for (const conn of this.connections.values()) {
      if (!conn.closed) conn.socket.send(frame);
    }
  }

  /**
   * Attaches a socket: runs the conn.open handshake through the envelope
   * router + authorize gate before accepting messages. Returns the
   * connection id, or undefined when the handshake was rejected (socket
   * closed with 4403).
   */
  async attach(
    socket: WsSocket,
    actor: Requestor,
    opts: WsAttachOptions
  ): Promise<string | undefined> {
    connCounter += 1;
    const connId = opts.connId ?? `ws-${connCounter}`;
    const sessionId = opts.sessionId ?? connId;
    const conn: Connection = {
      id: connId,
      sessionId,
      socket,
      actor,
      path: opts.path,
      inFlight: 0,
      queue: Promise.resolve(),
      closed: false,
      unsubscribes: [],
    };

    const openEvent = createEvent({
      kind: 'conn.open',
      transport: 'ws',
      shape: opts.shape ?? 'vendor:endgo-v1',
      routeKey: opts.path,
      headers: opts.headers ?? new Headers(),
    });
    if (opts.authorize && !(await opts.authorize(actor, openEvent))) {
      socket.close(4403, 'forbidden');
      return undefined;
    }
    const openResult = await this.dispatcher.dispatch(actor, openEvent);
    if (openResult.denied) {
      socket.close(4403, 'forbidden');
      return undefined;
    }

    this.connections.set(connId, conn);
    let sessionConns = this.bySession.get(sessionId);
    if (!sessionConns) {
      sessionConns = new Set();
      this.bySession.set(sessionId, sessionConns);
    }
    sessionConns.add(connId);

    socket.onMessage?.((data) => {
      conn.queue = conn.queue.then(() => this.handleFrame(conn, data, opts));
    });
    socket.onClose?.(() => void this.handleClose(conn));
    return connId;
  }

  /** Programmatic frame entry (tests, non-socket transports). */
  async receive(connId: string, data: string | Uint8Array): Promise<void> {
    const conn = this.connections.get(connId);
    if (!conn) throw new Error(`Unknown WebSocket connection "${connId}"`);
    await this.handleFrame(conn, data, { path: conn.path });
  }

  private async handleClose(conn: Connection): Promise<void> {
    if (conn.closed) return;
    conn.closed = true;
    const closeEvent = createEvent({
      kind: 'conn.close',
      transport: 'ws',
      routeKey: conn.path,
    });
    await this.dispatcher.dispatch(conn.actor, closeEvent).catch(() => undefined);
    if (conn.dedicated) {
      try {
        conn.dedicated.controller.close();
      } catch {
        /* already closed */
      }
    }
    for (const unsub of conn.unsubscribes) unsub();
    disposeConnection(this.stores, conn.id);
    this.connections.delete(conn.id);
    const sessionConns = this.bySession.get(conn.sessionId);
    sessionConns?.delete(conn.id);
    if (sessionConns && sessionConns.size === 0) {
      this.bySession.delete(conn.sessionId);
    }
  }

  private async handleFrame(
    conn: Connection,
    data: string | Uint8Array,
    opts: WsAttachOptions
  ): Promise<void> {
    if (conn.closed) return;
    let frame: WsFrame;
    try {
      frame = this.codec.decode(data);
    } catch {
      conn.socket.send(
        this.codec.encode(errorFrame(undefined, 'SYNTAX_ERROR', 'Malformed frame'))
      );
      return;
    }
    const payload = framePayloadBytes(frame);
    if (opts.maxFrameBytes !== undefined && payload.length > opts.maxFrameBytes) {
      conn.socket.send(
        this.codec.encode(
          errorFrame(frame.id, 'FRAME_TOO_LARGE', `Frame exceeds ${opts.maxFrameBytes} bytes`)
        )
      );
      return;
    }
    const shape = frame.shape ?? opts.shape ?? 'vendor:endgo-v1';
    const extracted = extractRouteKey(shape, payload, frame.routeKey ?? conn.path);
    const routeKey = frame.routeKey ?? extracted.routeKey;

    const resolution = this.dispatcher.router.resolve(routeKey, 'msg.received');
    if (!resolution) {
      conn.socket.send(
        this.codec.encode(
          errorFrame(frame.id, 'VERSION_NOT_FOUND', `No operation for ${routeKey}`)
        )
      );
      return;
    }
    const operation = resolution.handler;
    const policy = opts.streamPolicyFor?.(resolution.matched);
    const allocation = evaluateStreamPolicy(
      policy,
      { payloadBytes: payload.length },
      operation.signature
    );
    if (allocation.promotionHint) {
      conn.socket.send(
        this.codec.encode({
          id: frame.id,
          type: 'promote',
          routeKey: resolution.matched,
          reason: allocation.reason,
        })
      );
    }

    // Dedicated stream-pinned route: pin handler for the connection.
    if (allocation.allocation === 'dedicated' && operation.streamHandler) {
      await this.feedDedicated(conn, operation, routeKey, frame, payload);
      return;
    }

    const maxInFlight = policy?.maxInFlight;
    if (maxInFlight !== undefined && conn.inFlight >= maxInFlight) {
      conn.socket.send(
        this.codec.encode(
          errorFrame(frame.id, 'RATE_LIMITED', 'Too many in-flight events on this connection')
        )
      );
      return;
    }

    const event = createEvent({
      id: frame.id,
      kind: 'msg.received',
      transport: 'ws',
      shape,
      routeKey,
      headers: new Headers(frame.headers ?? {}),
      payload,
      input: frame.input ?? extracted.input,
    });
    conn.inFlight += 1;
    try {
      if (operation.authorize && !(await operation.authorize(conn.actor, event))) {
        conn.socket.send(
          this.codec.encode(errorFrame(frame.id, 'FORBIDDEN', 'Policy denied'))
        );
        return;
      }
      const ctx = createEnrichedServerContext(this.server, {
        stores: this.stores,
        connId: conn.id,
        sessionId: conn.sessionId,
        invoke: this.dispatcher.invokeFor(conn.actor),
        onEmit: (target, msg) => this.fanOut(target, msg),
      });
      const out = await operation.handler(conn.actor, event, ctx);
      const effects = normalizeEffects(out);
      const execution = await executeEffects(effects, {
        emit: (target, msg) => this.fanOut(target, msg),
        setSession: (patch) => applySetSession(this.stores, conn.sessionId, patch),
        close: (code, reason) => conn.socket.close(code, reason),
      });
      if (execution.reply) {
        conn.socket.send(
          this.codec.encode(replyFrame(frame.id, execution.reply.payload))
        );
      }
    } catch (err) {
      conn.socket.send(
        this.codec.encode(
          errorFrame(
            frame.id,
            'INTERNAL_ERROR',
            err instanceof Error ? err.message : 'Handler failed'
          )
        )
      );
    } finally {
      conn.inFlight -= 1;
    }
  }

  private async feedDedicated(
    conn: Connection,
    operation: UnifiedOperation,
    routeKey: string,
    frame: WsFrame,
    payload: Uint8Array
  ): Promise<void> {
    if (!conn.dedicated || conn.dedicated.routeKey !== routeKey) {
      let controller!: ReadableStreamDefaultController<StreamMessage>;
      const input = new ReadableStream<StreamMessage>({
        start(c) {
          controller = c;
        },
      });
      const ctx = createEnrichedServerContext(this.server, {
        stores: this.stores,
        connId: conn.id,
        sessionId: conn.sessionId,
        invoke: this.dispatcher.invokeFor(conn.actor),
        onEmit: (target, msg) => this.fanOut(target, msg),
      });
      const done = (async () => {
        const output = await operation.streamHandler!(conn.actor, input, ctx);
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
          if (conn.closed) break;
          conn.socket.send(
            this.codec.encode(
              replyFrame(
                message.id,
                message.data !== undefined ? message.data : message.payload
              )
            )
          );
        }
      })().catch((err) => {
        if (!conn.closed) {
          conn.socket.send(
            this.codec.encode(
              errorFrame(
                frame.id,
                'INTERNAL_ERROR',
                err instanceof Error ? err.message : 'Stream handler failed'
              )
            )
          );
        }
      });
      conn.dedicated = { routeKey, controller, done };
    }
    conn.dedicated.controller.enqueue({
      id: frame.id,
      routeKey,
      payload,
      data: frame.input,
    });
    // Let the stream handler process before returning (deterministic tests,
    // natural backpressure for synchronous handlers).
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

export { subscribeTopic };
export type { Effect };

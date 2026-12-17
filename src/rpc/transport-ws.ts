/**
 * WebSocket multiplexed-frame RPC transport (`endgo/rpc`).
 *
 * Unary calls ride multiplexed `vendor:endgo-v1` frames on one connection;
 * correlation is by frame id, with timeout and AbortSignal support.
 * Dedicated/streaming routes negotiate per StreamPolicy on the server
 * multiplexer; this transport carries the unary surface.
 */
import {
  vendorEndgoFrameCodec,
  type WsFrame,
  type WsFrameCodec,
} from '../ws/envelope.js';
import type { WsSocket } from '../ws/multiplexer.js';
import { RpcError, type RpcTransport } from './types.js';

/**
 * Builds an RPC transport over an attached WebSocket-like socket.
 * The socket must already be connected (handshake/auth done by the host).
 */
export function wsRpcTransport(opts: {
  readonly socket: WsSocket;
  readonly codec?: WsFrameCodec;
  /** Default per-call timeout; host-configured, no invented default. */
  readonly timeoutMs?: number;
}): RpcTransport {
  const codec = opts.codec ?? vendorEndgoFrameCodec;
  const pending = new Map<
    string,
    { resolve: (v: unknown) => void; reject: (e: unknown) => void }
  >();

  opts.socket.onMessage?.((data) => {
    let frame: WsFrame;
    try {
      frame = codec.decode(data);
    } catch {
      return;
    }
    if (!frame.id) return;
    const entry = pending.get(frame.id);
    if (!entry) return;
    pending.delete(frame.id);
    if (frame.type === 'error' && frame.error) {
      entry.reject(new RpcError(frame.error.code, frame.error.message));
    } else {
      entry.resolve(frame.input ?? frame.payload ?? null);
    }
  });
  opts.socket.onClose?.(() => {
    for (const entry of pending.values()) {
      entry.reject(new RpcError('CONNECTION_CLOSED', 'WebSocket closed'));
    }
    pending.clear();
  });

  return {
    call(envelope, callOpts) {
      return new Promise((resolve, reject) => {
        const timeoutMs = callOpts?.timeoutMs ?? opts.timeoutMs;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = () => {
          if (timer) clearTimeout(timer);
          pending.delete(envelope.id);
        };
        pending.set(envelope.id, {
          resolve: (v) => {
            cleanup();
            resolve(v);
          },
          reject: (e) => {
            cleanup();
            reject(e);
          },
        });
        if (timeoutMs !== undefined) {
          timer = setTimeout(() => {
            cleanup();
            reject(
              new RpcError('TIMEOUT', `RPC ${envelope.routeKey} timed out after ${timeoutMs}ms`)
            );
          }, timeoutMs);
        }
        if (callOpts?.signal) {
          if (callOpts.signal.aborted) {
            cleanup();
            reject(new RpcError('ABORTED', 'RPC call aborted'));
            return;
          }
          callOpts.signal.addEventListener(
            'abort',
            () => {
              cleanup();
              reject(new RpcError('ABORTED', 'RPC call aborted'));
            },
            { once: true }
          );
        }
        opts.socket.send(
          codec.encode({
            id: envelope.id,
            routeKey: envelope.routeKey,
            shape: 'vendor:endgo-v1',
            input: envelope.input,
            headers: callOpts?.headers,
          })
        );
      });
    },
    close() {
      for (const entry of pending.values()) {
        entry.reject(new RpcError('CONNECTION_CLOSED', 'RPC transport closed'));
      }
      pending.clear();
    },
  };
}

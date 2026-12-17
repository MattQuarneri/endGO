/**
 * Typed RPC client (`endgo/rpc`).
 *
 * `createRpcClient<typeof routes>({ transport })` — or `{ url, transport:
 * 'http' }` — returns a client whose methods are inferred from the route
 * manifest. Transport negotiation: 'http' unary, 'ws' multiplexed frames,
 * 'auto' prefers an injected WS transport and falls back to HTTP on
 * connection-level failure (never on a structured RPC error).
 */
import type { WsSocket } from '../ws/multiplexer.js';
import { httpRpcTransport, mintRpcId } from './transport-http.js';
import { wsRpcTransport } from './transport-ws.js';
import {
  RpcError,
  type RpcClient,
  type RpcManifest,
  type RpcTransport,
} from './types.js';

export interface RpcClientOptions {
  /** HTTP RPC base URL (required for transport 'http'/'auto' fallback). */
  readonly url?: string;
  readonly transport?: 'http' | 'ws' | 'auto' | RpcTransport;
  /** Connected socket for transport 'ws'/'auto'. */
  readonly socket?: WsSocket;
  readonly headers?: Readonly<Record<string, string>>;
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

function resolveTransport(opts: RpcClientOptions): RpcTransport {
  const transport = opts.transport ?? (opts.socket ? 'ws' : 'http');
  if (typeof transport === 'object') return transport;
  if (transport === 'ws') {
    if (!opts.socket) throw new Error("transport 'ws' requires a connected socket");
    return wsRpcTransport({ socket: opts.socket, timeoutMs: opts.timeoutMs });
  }
  if (transport === 'http') {
    if (!opts.url) throw new Error("transport 'http' requires url");
    return httpRpcTransport({
      url: opts.url,
      headers: opts.headers,
      fetch: opts.fetch,
    });
  }
  // auto: WS when a socket is provided, HTTP fallback on connection failure.
  if (!opts.socket && !opts.url) {
    throw new Error("transport 'auto' requires socket and/or url");
  }
  const ws = opts.socket
    ? wsRpcTransport({ socket: opts.socket, timeoutMs: opts.timeoutMs })
    : undefined;
  const http = opts.url
    ? httpRpcTransport({ url: opts.url, headers: opts.headers, fetch: opts.fetch })
    : undefined;
  if (!ws) return http!;
  if (!http) return ws;
  return {
    async call(envelope, callOpts) {
      try {
        return await ws.call(envelope, callOpts);
      } catch (err) {
        // Structured RPC errors are answers, not transport failures.
        if (err instanceof RpcError && err.code !== 'CONNECTION_CLOSED') {
          throw err;
        }
        return http.call(envelope, callOpts);
      }
    },
  };
}

/**
 * Creates a typed RPC client. Route keys are manifest keys; each call
 * carries params/input/AbortSignal/headers over the negotiated transport.
 */
export function createRpcClient<TManifest extends RpcManifest>(
  opts: RpcClientOptions
): RpcClient<TManifest> {
  const transport = resolveTransport(opts);
  const client = new Proxy(
    {},
    {
      get(_target, prop) {
        if (typeof prop !== 'string') return undefined;
        const routeKey = prop.startsWith('/') ? prop : `/${prop}`;
        return async (input: unknown, callOpts?: import('./types.js').RpcCallOptions) => {
          return transport.call(
            {
              id: mintRpcId(),
              routeKey,
              input,
              params: callOpts?.params,
            },
            { timeoutMs: opts.timeoutMs, ...callOpts }
          );
        };
      },
    }
  );
  return client as RpcClient<TManifest>;
}

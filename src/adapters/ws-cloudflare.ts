/**
 * Cloudflare Workers WebSocket adapter seam: `WebSocketPair` + `101`
 * response, Hibernation-compatible stateless ACTOR_EVT_SRV dispatch (the
 * multiplexer holds no per-connection handler state beyond conn/session
 * stores, which hosts may back with Durable Objects via UnifiedStores).
 * No Workers types are imported; hosts inject the pair factory.
 */
import type { Requestor } from '../types.js';
import {
  adaptWebSocket,
  StreamMultiplexer,
  type WsAdaptOptions,
  type WsAttachOptions,
} from '../ws/multiplexer.js';

/** Minimal Workers WebSocket shape (server side of a pair). */
export interface WorkersWebSocket {
  accept(): void;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: string, fn: (event: any) => void): void;
}

export interface CloudflareWsOptions extends Omit<WsAttachOptions, 'path'>, WsAdaptOptions {
  readonly actorFor: (request: Request) => Requestor | Promise<Requestor>;
  readonly checkOrigin?: (request: Request) => boolean;
  /**
   * WebSocketPair factory; defaults to the Workers global. Injectable for
   * tests and non-Workers hosts.
   */
  readonly createPair?: () => {
    client: unknown;
    server: WorkersWebSocket;
  };
}

/**
 * Handles a Workers WebSocket upgrade request. Returns 426 for non-upgrade
 * requests, 403 for origin/handshake rejection, else the 101 response
 * carrying the client socket (host passes it through the Workers
 * `webSocket` response init extension).
 */
export async function cloudflareUpgradeHandler(
  multiplexer: StreamMultiplexer,
  request: Request,
  opts: CloudflareWsOptions
): Promise<Response> {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
    return new Response('Expected WebSocket upgrade', { status: 426 });
  }
  if (opts.checkOrigin && !opts.checkOrigin(request)) {
    return new Response('Origin not allowed', { status: 403 });
  }
  const pair = opts.createPair
    ? opts.createPair()
    : (() => {
        const Pair = (globalThis as any).WebSocketPair;
        if (typeof Pair !== 'function') {
          throw new Error(
            'WebSocketPair is not available in this runtime; inject createPair'
          );
        }
        const [client, server] = Object.values(new Pair()) as [
          unknown,
          WorkersWebSocket,
        ];
        return { client, server };
      })();

  pair.server.accept();
  const actor = await opts.actorFor(request);
  const url = new URL(request.url);
  const attached = await multiplexer.attach(
    adaptWebSocket(pair.server, opts),
    actor,
    { ...opts, path: url.pathname, headers: request.headers }
  );
  if (!attached) {
    return new Response('Handshake rejected', { status: 403 });
  }
  return new Response(null, {
    status: 101,
    // Workers extension; ignored by other runtimes.
    webSocket: pair.client,
  } as ResponseInit);
}

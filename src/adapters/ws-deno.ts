/**
 * Deno WebSocket adapter seam: `Deno.upgradeWebSocket` (HTTP/1.1
 * upgrade only) handing sockets to the portable StreamMultiplexer,
 * mirroring the Bun and Cloudflare upgrade seams. The host global is
 * shape-validated at handler construction and fails closed with
 * guidance where the upgrade seam is absent — a handler that silently
 * never upgrades is the failure this prevents.
 */
import {
  validateDenoConnectionGlobal,
  type DenoWebSocketLike,
} from '../platform/seams.js';
import type { Requestor } from '../types.js';
import {
  StreamMultiplexer,
  type WsAttachOptions,
  type WsSocket,
} from '../ws/multiplexer.js';

export interface DenoWsOptions extends Omit<WsAttachOptions, 'path'> {
  /** Resolves the verified actor for a handshake request. */
  readonly actorFor: (request: Request) => Requestor | Promise<Requestor>;
  /** Origin allowlist check; return false to reject before upgrade. */
  readonly checkOrigin?: (request: Request) => boolean;
  /**
   * Deno-global-shaped host; defaults to the runtime global.
   * Injectable for tests and non-Deno hosts.
   */
  readonly denoGlobal?: unknown;
}

/**
 * Adapt a Deno WebSocket to the multiplexer socket seam, buffering
 * inbound messages/close that arrive before the multiplexer registers
 * its handlers (attach runs the conn.open gate first), then flushing
 * them in arrival order. Nothing is dropped silently.
 */
function bufferedDenoSocket(socket: DenoWebSocketLike): WsSocket {
  const bufferedMessages: Array<string | Uint8Array> = [];
  let bufferedClose: { code?: number; reason?: string } | null = null;
  let messageFn: ((data: string | Uint8Array) => void) | null = null;
  let closeFn: ((code?: number, reason?: string) => void) | null = null;
  socket.addEventListener('message', (event: { data?: unknown }) => {
    const data = event.data;
    const bytes =
      typeof data === 'string'
        ? data
        : data instanceof Uint8Array
          ? data
          : data instanceof ArrayBuffer
            ? new Uint8Array(data)
            : String(data);
    if (messageFn) messageFn(bytes);
    else bufferedMessages.push(bytes);
  });
  socket.addEventListener('close', (event: { code?: number; reason?: string }) => {
    if (closeFn) closeFn(event.code, event.reason);
    else bufferedClose = { code: event.code, reason: event.reason };
  });
  return {
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
    onMessage: (fn) => {
      messageFn = fn;
      for (const message of bufferedMessages.splice(0)) fn(message);
    },
    onClose: (fn) => {
      closeFn = fn;
      if (bufferedClose) {
        const { code, reason } = bufferedClose;
        bufferedClose = null;
        fn(code, reason);
      }
    },
  };
}

/**
 * Builds a Deno fetch-handler fragment for WebSocket upgrades:
 * returns 426 for non-upgrade requests, 403 for origin/actor
 * rejection before upgrade, else the upgrade response from
 * Deno.upgradeWebSocket with the socket attached to the multiplexer.
 * Compose with serveDeno/denoFetchHandler by routing upgrade requests
 * here first. Throws at construction when the host has no
 * upgradeWebSocket seam.
 */
export function denoUpgradeHandler(
  multiplexer: StreamMultiplexer,
  opts: DenoWsOptions,
): (request: Request) => Promise<Response> {
  let deno;
  try {
    deno = validateDenoConnectionGlobal(
      opts.denoGlobal ?? (globalThis as { Deno?: unknown }).Deno,
    );
  } catch (e) {
    throw new Error(
      'denoUpgradeHandler: Deno runtime is not available or misshapen ' +
        `(${e instanceof Error ? e.message : e}). Use the Bun or Cloudflare ` +
        'WebSocket seams on those runtimes; Node and Fastly have no ' +
        'WebSocket shell yet.',
    );
  }
  if (typeof deno.upgradeWebSocket !== 'function') {
    throw new Error(
      'denoUpgradeHandler: host has no upgradeWebSocket seam; refusing to ' +
        'build a handler that would never upgrade',
    );
  }
  const upgradeWebSocket = deno.upgradeWebSocket;
  return async (request: Request): Promise<Response> => {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    if (opts.checkOrigin && !opts.checkOrigin(request)) {
      return new Response('Origin not allowed', { status: 403 });
    }
    let actor: Requestor;
    try {
      actor = await opts.actorFor(request);
    } catch {
      return new Response('Handshake rejected', { status: 403 });
    }
    const { socket, response } = upgradeWebSocket(request);
    const url = new URL(request.url);
    await multiplexer.attach(bufferedDenoSocket(socket), actor, {
      ...opts,
      path: url.pathname,
      headers: request.headers,
    });
    return response;
  };
}

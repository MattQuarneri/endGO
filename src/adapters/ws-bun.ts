/**
 * Bun WebSocket adapter seam: handshake authorization runs before
 * `server.upgrade()` commits the upgrade (Unified Event Model Phase 2).
 * The multiplexer itself is runtime-portable; this file only bridges Bun's
 * upgrade API. Hosts pass their Bun server object — no Bun types are
 * imported, keeping the core zero-dependency.
 */
import type { Requestor } from '../types.js';
import {
  adaptWebSocket,
  StreamMultiplexer,
  type WsAdaptOptions,
  type WsAttachOptions,
} from '../ws/multiplexer.js';

/** Minimal Bun server shape used for upgrades. */
export interface BunUpgradeServer {
  upgrade(
    request: Request,
    options?: { data?: unknown; headers?: HeadersInit }
  ): boolean;
}

export interface BunWsOptions extends Omit<WsAttachOptions, 'path'>, WsAdaptOptions {
  /** Resolves the verified actor for a handshake request. */
  readonly actorFor: (request: Request) => Requestor | Promise<Requestor>;
  /** Origin allowlist check; return false to reject before upgrade. */
  readonly checkOrigin?: (request: Request) => boolean;
}

/**
 * Builds a Bun `fetch` handler fragment for WebSocket upgrades: returns a
 * Response when the request is not an upgrade or is rejected, or undefined
 * when Bun committed the upgrade (Bun convention). Pair with Bun.serve's
 * `websocket` handlers calling {@link bunWebSocketHandlers}.
 */
export function bunUpgradeHandler(
  multiplexer: StreamMultiplexer,
  opts: BunWsOptions
) {
  return async (
    request: Request,
    server: BunUpgradeServer
  ): Promise<Response | undefined> => {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    if (opts.checkOrigin && !opts.checkOrigin(request)) {
      return new Response('Origin not allowed', { status: 403 });
    }
    const actor = await opts.actorFor(request);
    const url = new URL(request.url);
    const upgraded = server.upgrade(request, {
      data: { actor, path: url.pathname, opts },
    });
    if (!upgraded) {
      return new Response('Upgrade failed', { status: 500 });
    }
    return undefined;
  };
}

/**
 * Bun.serve `websocket` handler object wiring opened sockets into the
 * multiplexer. Message/close flow through the socket seam thereafter.
 */
export function bunWebSocketHandlers(multiplexer: StreamMultiplexer) {
  return {
    async open(ws: any) {
      const { actor, path, opts } = ws.data as {
        actor: Requestor;
        path: string;
        opts: BunWsOptions;
      };
      await multiplexer.attach(adaptWebSocket(ws, opts), actor, {
        ...opts,
        path,
      });
    },
    message(_ws: any, _message: unknown) {
      // Delivered via adaptWebSocket's addEventListener seam in Bun.
    },
    close(_ws: any, _code: number, _reason: string) {
      // Delivered via adaptWebSocket's addEventListener seam in Bun.
    },
  };
}

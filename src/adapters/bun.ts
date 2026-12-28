import { validateBunGlobal, type BunGlobalLike, type BunServeConfigLike } from '../platform/seams.js';

/**
 * Minimal application contract accepted by runtime adapters.
 */
export interface endGOFetchApp {
  fetch: (req: Request) => Response | Promise<Response>;
  emit?: (event: 'startup' | 'shutdown', payload?: unknown) => Promise<void>;
}

/**
 * Options accepted by {@link serveBun}.
 */
export type BunServeOptions =
  | number
  | string
  | {
      port?: number | string;
      hostname?: string;
      [key: string]: unknown;
    };

/**
 * Starts a Bun HTTP server bound to the provided endGO application's `fetch` handler.
 */
export function serveBun(
  app: endGOFetchApp,
  options?: BunServeOptions,
  callback?: () => void
): unknown {
  let bunGlobal: BunGlobalLike;
  try {
    // Shape-validate the host global against the seam before trusting it.
    bunGlobal = validateBunGlobal((globalThis as { Bun?: unknown }).Bun);
  } catch {
    throw new Error(
      'Bun runtime is not available. Use export default app for Cloudflare Workers, serveDeno/denoFetchHandler from "endgo/adapters/deno" for Deno, serveFastly from "endgo/adapters/fastly" for Fastly Compute, or serveNode from "endgo/adapters/node" for Node.js.'
    );
  }

  let port: number | undefined;
  let hostname: string | undefined;

  if (typeof options === 'number') {
    port = options;
  } else if (typeof options === 'string') {
    const parsed = Number(options);
    if (!Number.isNaN(parsed)) {
      port = parsed;
    }
  } else if (options && typeof options === 'object') {
    if (typeof options.port === 'number') {
      port = options.port;
    } else if (typeof options.port === 'string') {
      const parsed = Number(options.port);
      if (!Number.isNaN(parsed)) {
        port = parsed;
      }
    }
    if (typeof options.hostname === 'string') {
      hostname = options.hostname;
    }
  }

  const serveConfig: BunServeConfigLike = {
    fetch: app.fetch,
  };
  if (port !== undefined) {
    serveConfig.port = port;
  }
  if (hostname !== undefined) {
    serveConfig.hostname = hostname;
  }

  let server;
  try {
    // The seam wrapper validates the returned server shape (stop
    // function, numeric-or-undefined port) before startup is announced:
    // a garbage return throws here, so neither emit nor callback fires
    // for a server that does not exist.
    server = bunGlobal.serve(serveConfig);
  } catch (e) {
    throw new Error(
      `Bun.serve failed to start a valid server (${e instanceof Error ? e.message : e}).`
    );
  }
  void app.emit?.('startup', server);
  callback?.();
  return server;
}

import {
  validateDenoGlobal,
  type DenoGlobalLike,
  type DenoServeHandlerInfoLike,
  type DenoServeHandlerLike,
  type DenoServeOptionsLike,
  type DenoServerLike,
} from '../platform/seams.js';
import type { ExecutionContext } from '../types.js';

/**
 * Minimal application contract accepted by the Deno adapter. `env` is
 * only ever the value the operator passed via {@link DenoServeOptions};
 * Deno's per-request handler info is never forwarded as `workerEnv`
 * (that mismatch is why `Deno.serve(app.fetch)` does not type-check).
 */
export interface DenoFetchApp<TEnv = Record<string, unknown>> {
  fetch: (
    req: Request,
    env?: Partial<TEnv>,
    ctx?: ExecutionContext,
  ) => Response | Promise<Response>;
  emit?: (event: 'startup' | 'shutdown', payload?: unknown) => Promise<void>;
}

/** Structural Deno serve-handler subset; see `denoFetchHandler`. */
export type { DenoServeHandlerLike } from '../platform/seams.js';
/** Structural Deno handler-info subset (`remoteAddr`, `completed`). */
export type { DenoServeHandlerInfoLike } from '../platform/seams.js';
/** Structural Deno server subset returned by {@link serveDeno}. */
export type { DenoServerLike } from '../platform/seams.js';

/**
 * Options accepted by {@link serveDeno}: a port number, or Deno serve
 * options plus an explicit `env` forwarded to `app.fetch`.
 */
export type DenoServeOptions<TEnv = Record<string, unknown>> =
  | number
  | (DenoServeOptionsLike & { env?: Partial<TEnv> });

/**
 * Adapt an endGO app to Deno's serve-handler shape:
 * `(req, info) => app.fetch(req, env)`. The handler info (client
 * `remoteAddr`, `completed`) is deliberately not passed into the app:
 * endGO has no core surface for a trusted client address yet (handlers
 * see only forwarding-header-derived `request.resolved.ip`), and
 * forwarding `info` as `workerEnv` would pollute `server.env`. Use the
 * returned handler with `Deno.serve(handler)` or as a Deno Deploy
 * default export: `export default { fetch: denoFetchHandler(app) }`.
 */
export function denoFetchHandler<TEnv = Record<string, unknown>>(
  app: DenoFetchApp<TEnv>,
  env?: Partial<TEnv>,
): DenoServeHandlerLike {
  return (req: Request, _info: DenoServeHandlerInfoLike) => app.fetch(req, env);
}

/**
 * Starts a Deno HTTP server bound to the provided endGO application's
 * `fetch` handler. Fails closed with a clear error when the Deno global
 * is absent or misshapen, mirroring {@link serveBun}'s contract: the
 * returned server shape is validated before startup is announced, so
 * neither `emit` nor `callback` fires for a server that does not exist.
 */
export function serveDeno<TEnv = Record<string, unknown>>(
  app: DenoFetchApp<TEnv>,
  options?: DenoServeOptions<TEnv>,
  callback?: () => void,
): DenoServerLike {
  let denoGlobal: DenoGlobalLike;
  try {
    denoGlobal = validateDenoGlobal((globalThis as { Deno?: unknown }).Deno);
  } catch {
    throw new Error(
      'Deno runtime is not available. Use export default app for Cloudflare Workers, serveFastly from "endgo/adapters/fastly" for Fastly Compute, serveBun from "endgo/adapters/bun" for Bun, or serveNode from "endgo/adapters/node" for Node.js.'
    );
  }

  let env: Partial<TEnv> | undefined;
  let serveOptions: DenoServeOptionsLike | undefined;
  if (typeof options === 'number') {
    serveOptions = { port: options };
  } else if (options && typeof options === 'object') {
    const { env: optionsEnv, ...rest } = options;
    env = optionsEnv;
    serveOptions = rest;
  }

  let server: DenoServerLike;
  try {
    server = denoGlobal.serve({ ...serveOptions, handler: denoFetchHandler(app, env) });
  } catch (e) {
    throw new Error(
      `Deno.serve failed to start a valid server (${e instanceof Error ? e.message : e}).`
    );
  }
  void app.emit?.('startup', server);
  callback?.();
  return server;
}

import {
  validateFastlyFetchEvent,
  validateFastlyGlobal,
  type FastlyFetchEventLike,
  type FastlyFetchListenerLike,
  type FastlyGlobalLike,
} from '../platform/seams.js';
import type { ExecutionContext } from '../types.js';

/**
 * Minimal application contract accepted by the Fastly adapter. `env` is
 * only ever the value the operator passed to {@link serveFastly}; the
 * fetch event itself is never forwarded as `workerEnv`.
 */
export interface FastlyFetchApp<TEnv = Record<string, unknown>> {
  fetch: (
    req: Request,
    env?: Partial<TEnv>,
    ctx?: ExecutionContext,
  ) => Response | Promise<Response>;
  emit?: (event: 'startup' | 'shutdown', payload?: unknown) => Promise<void>;
}

/** Structural Fastly fetch-event subset; see `fastlyFetchListener`. */
export type { FastlyFetchEventLike } from '../platform/seams.js';
/** Structural Fastly fetch-listener subset returned by {@link serveFastly}. */
export type { FastlyFetchListenerLike } from '../platform/seams.js';

/**
 * Adapt an endGO app to Fastly Compute's fetch-event dispatch:
 * `event.respondWith(app.fetch(event.request, env, { waitUntil }))`.
 * Fastly does not use the modules-style default export, so
 * `export default app` receives no requests there. The event's trusted
 * `client.address` is deliberately not passed into the app: endGO has
 * no core surface for a trusted client address yet (handlers see only
 * forwarding-header-derived `request.resolved.ip`), and forwarding the
 * event as `workerEnv` would pollute `server.env`.
 */
export function fastlyFetchListener<TEnv = Record<string, unknown>>(
  app: FastlyFetchApp<TEnv>,
  env?: Partial<TEnv>,
): FastlyFetchListenerLike {
  return (rawEvent: FastlyFetchEventLike) => {
    const event = validateFastlyFetchEvent(rawEvent);
    const ctx: ExecutionContext = {
      waitUntil: (promise) => {
        event.waitUntil(Promise.resolve(promise));
      },
    };
    event.respondWith(app.fetch(event.request, env, ctx));
  };
}

// Hosts (identified by their addEventListener function) that already
// have an endGO fetch listener. A second registration on the same host
// would double-dispatch every request and the second respondWith would
// throw inside the runtime; refuse it at startup instead. Keyed by
// function identity so distinct hosts (and test doubles) are unaffected.
const registeredHosts = new WeakSet<object>();

/**
 * Registers the endGO app as the Fastly Compute fetch handler. Fails
 * closed with a clear error when no `addEventListener` host global is
 * present, and refuses a second registration on the same host. Returns
 * the registered listener. Note the shape check proves a callable
 * `addEventListener` exists, not that the host is Fastly — other
 * runtimes expose one too; calling this on the wrong runtime registers
 * a listener that host may never dispatch as a fetch event.
 */
export function serveFastly<TEnv = Record<string, unknown>>(
  app: FastlyFetchApp<TEnv>,
  env?: Partial<TEnv>,
): FastlyFetchListenerLike {
  let host: FastlyGlobalLike;
  try {
    host = validateFastlyGlobal(globalThis);
  } catch {
    throw new Error(
      'Fastly Compute runtime is not available (no addEventListener host global). Use export default app for Cloudflare Workers, serveDeno from "endgo/adapters/deno" for Deno, serveBun from "endgo/adapters/bun" for Bun, or serveNode from "endgo/adapters/node" for Node.js.'
    );
  }
  const hostKey = (globalThis as { addEventListener?: unknown }).addEventListener;
  if (typeof hostKey === 'function' && registeredHosts.has(hostKey)) {
    throw new Error(
      'serveFastly was already called on this host; refusing to register a second fetch listener that would double-dispatch requests.'
    );
  }
  const listener = fastlyFetchListener(app, env);
  host.addEventListener('fetch', listener);
  if (typeof hostKey === 'function') registeredHosts.add(hostKey);
  void app.emit?.('startup', listener);
  return listener;
}

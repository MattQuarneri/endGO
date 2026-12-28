// Scoped Deno conformance check (deno check --sloppy-imports; Deno ships
// its own checker with the Deno namespace built in, so there is no type
// package to load and no tsconfig program). The authoritative Deno types
// must accept endGO's structural seams and the adapter's handler shape;
// if either drifts, this file stops compiling. --sloppy-imports is
// required because src imports use .js specifiers Deno will not map to
// .ts sources without it; the published dist/ would not need it. This
// file is type-only evidence: it is never emitted or shipped.
import { denoFetchHandler, serveDeno, type DenoFetchApp } from '../src/adapters/deno.js';
import { denoUpgradeHandler } from '../src/adapters/ws-deno.js';
import type {
  DenoConnLike,
  DenoConnectionGlobalLike,
  DenoDatagramConnLike,
  DenoGlobalLike,
  DenoListenerLike,
  DenoServeHandlerLike,
  DenoServerLike,
} from '../src/platform/seams.js';

type AssertAssignable<From, To> = From extends To ? true : never;

declare const app: DenoFetchApp;

// The adapter handler is a real Deno serve handler, and works as a
// Deno Deploy default export — the two shapes the README claims. (The
// raw app.fetch is neither: its second parameter is workerEnv, where
// Deno passes handler info.)
const handler: Deno.ServeHandler = denoFetchHandler(app);
const defaultExport: Deno.ServeDefaultExport = { fetch: denoFetchHandler(app) };
const seamHandlerCheck: AssertAssignable<DenoServeHandlerLike, Deno.ServeHandler> = true;

// The Deno global and its server satisfy the structural seams.
const denoGlobal: DenoGlobalLike = Deno;
// The exact call shape the adapter makes must type-check against the
// real Deno.serve: one options object carrying the handler. (There is
// no (handler, options) form; a second argument is silently ignored by
// the runtime, which a runtime probe caught — options were dropped and
// the server listened on the default port.)
const serverFromOptions: Deno.HttpServer = Deno.serve({
  port: 8123,
  hostname: '127.0.0.1',
  handler: denoFetchHandler(app),
});
const serverCheck: AssertAssignable<Deno.HttpServer, DenoServerLike> = true;

// Deno.listen / listenDatagram / upgradeWebSocket -> connection seams.
// listenDatagram is unstable (--unstable-net); its type is still checked
// here so the seam cannot drift from the real surface.
const denoConnectionGlobal: DenoConnectionGlobalLike = Deno;
const denoListenerCheck: AssertAssignable<Deno.Listener, DenoListenerLike> = true;
const denoConnCheck: AssertAssignable<Deno.Conn, DenoConnLike> = true;
const denoDatagramCheck: AssertAssignable<Deno.DatagramConn, DenoDatagramConnLike> = true;

export {
  defaultExport,
  denoConnCheck,
  denoConnectionGlobal,
  denoDatagramCheck,
  denoGlobal,
  denoListenerCheck,
  handler,
  seamHandlerCheck,
  serverFromOptions,
  serverCheck,
  serveDeno,
  denoUpgradeHandler,
};

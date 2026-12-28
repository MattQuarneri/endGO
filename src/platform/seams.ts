// Platform seams: endGO-owned structural interfaces for the small slices
// of host-runtime surface the generic core actually touches.
//
// The core compiles with no platform type packages loaded (tsconfig
// "types": []), so nothing here references a specific runtime's types and
// the emitted declarations stay runtime-neutral. Authoritative platform
// types are checked against these seams only in the scoped conformance
// programs under type-tests/ (tsconfig.platform-node.json /
// tsconfig.platform-bun.json), never in the core compilation.
//
// A seam is a claim about runtime shape, so every dynamically loaded
// platform module is also validated at runtime by the validate* functions
// below before use; a member-shape or return-shape mismatch fails closed
// at the caller. That is the limit of what shape checking can prove: a
// host implementation that returns correctly-shaped no-ops (a promise
// that resolves without persisting, a server-shaped object that never
// listens) cannot be detected without readback, and is not claimed to
// be. Members are function-typed properties (not method syntax) so
// conformance checks use strict contravariance instead of method
// bivariance.

// ---------------------------------------------------------------------------
// Filesystem promises seam (append-log cache backing)
// ---------------------------------------------------------------------------

export interface FileHandleLike {
  close: () => Promise<void>;
}

export interface FsPromisesLike {
  open: (path: string, flags: string) => Promise<FileHandleLike>;
  readFile: (path: string, encoding: 'utf8') => Promise<string>;
  appendFile: (path: string, data: string) => Promise<void>;
}

// ---------------------------------------------------------------------------
// SQLite seam (sqlite cache backing)
// ---------------------------------------------------------------------------

export type SqliteParam = string | number | null;

export interface SqliteStatementLike {
  all: (...params: SqliteParam[]) => unknown[];
  get: (...params: SqliteParam[]) => unknown;
}

export interface SqliteRunResult {
  changes: number;
  // bigint when the driver is configured for safe integers.
  lastInsertRowid: number | bigint;
}

export interface SqliteDatabaseLike {
  // Bindings are passed as one array argument, matching the host driver's
  // typed signature (its conformance check rejects spread bindings and an
  // explicit undefined bindings argument, hence overloads, not optional).
  run: {
    (sql: string): SqliteRunResult;
    (sql: string, params: SqliteParam[]): SqliteRunResult;
  };
  query: (sql: string) => SqliteStatementLike;
  transaction: <A>(fn: (arg: A) => void) => (arg: A) => void;
  close: () => void;
}

export interface SqliteDatabaseConstructor {
  new (path: string): SqliteDatabaseLike;
}

export interface SqliteModuleLike {
  Database: SqliteDatabaseConstructor;
}

// ---------------------------------------------------------------------------
// HTTP server seam (Node adapter)
// ---------------------------------------------------------------------------

export interface NodeIncomingMessage {
  url?: string;
  method?: string;
  httpVersion?: string;
  httpVersionMajor?: number;
  headers: Record<string, string | string[] | undefined>;
  // remoteAddress is the property every host socket carries; encrypted is
  // present only on TLS sockets. Both optional, neither assumed.
  socket?: { encrypted?: boolean; remoteAddress?: string };
  on: {
    (event: 'data', listener: (chunk: Uint8Array | string) => void): unknown;
    (event: 'end', listener: () => void): unknown;
    (event: 'error', listener: (err: Error) => void): unknown;
  };
  /** Flow control for pull-based request-body streaming. */
  pause: () => unknown;
  resume: () => unknown;
  destroy: () => void;
}

export interface NodeServerResponse {
  headersSent: boolean;
  destroyed: boolean;
  writableEnded: boolean;
  setHeader: (name: string, value: string | string[]) => unknown;
  // Common subset of http.ServerResponse and http2 compat
  // Http2ServerResponse writeHead; no statusMessage (HTTP/2 has no
  // reason phrase, and the adapter sets headers via setHeader first).
  writeHead: (statusCode: number, headers?: Record<string, string>) => unknown;
  write: (chunk: Uint8Array) => boolean;
  end: {
    (): unknown;
    (data: string | Uint8Array): unknown;
  };
  destroy: () => void;
  once: {
    (event: 'drain' | 'close' | 'finish', listener: () => void): unknown;
    (event: 'error', listener: (err: Error) => void): unknown;
  };
  off: {
    (event: 'drain' | 'close' | 'finish', listener: () => void): unknown;
    (event: 'error', listener: (err: Error) => void): unknown;
  };
}

export interface NodeHttpServer {
  listen: (port?: number, hostname?: string, listeningListener?: () => void) => NodeHttpServer;
  close: (callback?: (err?: Error) => void) => NodeHttpServer;
  on: (event: string, listener: (...args: unknown[]) => void) => NodeHttpServer;
}

export type NodeHttpRequestHandler = (
  req: NodeIncomingMessage,
  res: NodeServerResponse,
) => void | Promise<void>;

export interface NodeHttpModuleLike {
  createServer: (handler: NodeHttpRequestHandler) => NodeHttpServer;
}

// HTTP/2 compat seam (Node adapter, explicit opt-in). The compat API
// hands the shell the same request/response shapes as HTTP/1.1; the
// shell labels events http2 from httpVersionMajor. Cleartext h2c only:
// TLS termination (and therefore ALPN) is the ingress's job, and
// trailers/native gRPC binding modes remain capability step (c).
export interface NodeHttp2ModuleLike {
  createServer: (handler: NodeHttpRequestHandler) => NodeHttpServer;
}

// ---------------------------------------------------------------------------
// Serve seam (Bun adapter)
// ---------------------------------------------------------------------------

export interface BunServeConfigLike {
  fetch: (req: Request) => Response | Promise<Response>;
  port?: number;
  hostname?: string;
}

export interface BunServerLike {
  // Undefined when listening on a unix socket rather than a TCP port.
  port?: number;
  stop: (closeActiveConnections?: boolean) => Promise<void>;
}

export type BunServeLike = (config: BunServeConfigLike) => BunServerLike;

export interface BunGlobalLike {
  serve: BunServeLike;
}

// ---------------------------------------------------------------------------
// Serve seam (Deno adapter)
// ---------------------------------------------------------------------------

export interface DenoRemoteAddrLike {
  transport?: string;
  hostname?: string;
  port?: number;
  path?: string;
}

export interface DenoServeHandlerInfoLike {
  remoteAddr?: DenoRemoteAddrLike;
  completed?: Promise<void>;
}

export type DenoServeHandlerLike = (
  req: Request,
  info: DenoServeHandlerInfoLike,
) => Response | Promise<Response>;

export interface DenoServeOptionsLike {
  port?: number;
  hostname?: string;
  signal?: AbortSignal;
  onListen?: (addr: DenoRemoteAddrLike) => void;
  reusePort?: boolean;
}

export interface DenoServerLike {
  addr?: DenoRemoteAddrLike;
  finished: Promise<void>;
  shutdown: () => Promise<void>;
  ref?: () => void;
  unref?: () => void;
}

// Deno.serve takes either a bare handler or one options object carrying
// the handler; there is no (handler, options) form — a second argument
// is silently ignored by the runtime, so the seam does not offer it.
export type DenoServeLike = (
  options: DenoServeOptionsLike & { handler: DenoServeHandlerLike },
) => DenoServerLike;

export interface DenoGlobalLike {
  serve: DenoServeLike;
}

// ---------------------------------------------------------------------------
// Fetch-event seam (Fastly adapter)
// ---------------------------------------------------------------------------

export interface FastlyFetchEventLike {
  request: Request;
  respondWith: (response: Response | Promise<Response>) => void;
  waitUntil: (promise: Promise<unknown>) => void;
  client?: { address?: string };
}

export type FastlyFetchListenerLike = (event: FastlyFetchEventLike) => void;

export interface FastlyGlobalLike {
  addEventListener: (type: 'fetch', listener: FastlyFetchListenerLike) => void;
}


// ---------------------------------------------------------------------------
// Connection seams (TCP/UDP shells, endgo/connections)
//
// The neutral host seam is endGO-owned: a composition root supplies a
// TcpHostLike/UdpHostLike (tests, an unknown platform), or the shell
// resolves Bun.listen/Bun.udpSocket, Deno.listen/listenDatagram, or
// node:net/node:dgram through the platform seams below and adapts them
// to the neutral shape. Nothing platform-shaped crosses into handlers:
// no socket object, no peer address as identity or env (a UDP sender
// address is only a reply destination / session-affinity key, and an
// untrusted claim at that — see docs/connection-adapters.design.md §2.8).
// ---------------------------------------------------------------------------

export interface ConnectionAddress {
  readonly hostname?: string;
  readonly port: number;
}

export interface TcpConnectionLike {
  /** Returns false (or a promise of false) when the host buffer is full. */
  write: (data: Uint8Array) => boolean | void | Promise<boolean | void>;
  /** Graceful half-close of our side after queued writes flush. */
  end: () => void | Promise<void>;
  destroy?: () => void;
  pause?: () => void;
  resume?: () => void;
  onData: (fn: (chunk: Uint8Array) => void) => void;
  /** Peer half-close (FIN): no more input, writes may still flush. */
  onEnd?: (fn: () => void) => void;
  onClose: (fn: () => void) => void;
  onError?: (fn: (err: unknown) => void) => void;
  onDrain?: (fn: () => void) => void;
}

export interface TcpListenerLike {
  readonly address: ConnectionAddress;
  close: () => void | Promise<void>;
  /** Post-bind listener errors (accept loop failure), if the host has any. */
  onError?: (fn: (err: unknown) => void) => void;
}

export interface TcpHostLike {
  listen: (
    options: { port: number; hostname?: string },
    onConnection: (connection: TcpConnectionLike) => void,
  ) => TcpListenerLike | Promise<TcpListenerLike>;
}

export interface UdpSenderLike {
  readonly hostname: string;
  readonly port: number;
}

export interface UdpSocketLike {
  readonly address: ConnectionAddress;
  send: (data: Uint8Array, target: UdpSenderLike) => void | Promise<void>;
  close: () => void | Promise<void>;
  onError?: (fn: (err: unknown) => void) => void;
}

export interface UdpHostLike {
  bind: (
    options: { port: number; hostname?: string },
    onMessage: (
      data: Uint8Array,
      sender: UdpSenderLike,
      meta?: { truncated?: boolean },
    ) => void,
  ) => UdpSocketLike | Promise<UdpSocketLike>;
}

// Node net/dgram seams (checked against @types/node in the scoped
// platform-node conformance program).

export interface NodeNetSocketLike {
  write: (data: Uint8Array) => boolean;
  end: () => unknown;
  destroy: () => unknown;
  pause: () => unknown;
  resume: () => unknown;
  on: {
    (event: 'data', listener: (chunk: Uint8Array) => void): unknown;
    (event: 'end' | 'close' | 'drain', listener: () => void): unknown;
    (event: 'error', listener: (err: Error) => void): unknown;
  };
}

export interface NodeNetServerLike {
  listen: (port: number, hostname: string | undefined, callback: () => void) => unknown;
  close: (callback?: (err?: Error) => void) => unknown;
  address: () => { address: string; port: number; family: string } | string | null;
  on: (event: 'error', listener: (err: Error) => void) => unknown;
}

export interface NodeNetModuleLike {
  createServer: (
    options: { allowHalfOpen: boolean },
    onConnection: (socket: NodeNetSocketLike) => void,
  ) => NodeNetServerLike;
}

export interface NodeDgramSocketLike {
  bind: (port: number, hostname: string | undefined, callback: () => void) => unknown;
  send: (
    data: Uint8Array,
    port: number,
    address: string,
    callback: (err: Error | null) => void,
  ) => unknown;
  close: (callback?: () => void) => unknown;
  address: () => { address: string; port: number; family: string };
  on: {
    (
      event: 'message',
      listener: (msg: Uint8Array, rinfo: { address: string; port: number }) => void,
    ): unknown;
    (event: 'error', listener: (err: Error) => void): unknown;
    (event: 'close', listener: () => void): unknown;
  };
}

export interface NodeDgramModuleLike {
  createSocket: (type: 'udp4' | 'udp6') => NodeDgramSocketLike;
}

// Bun listen/udpSocket seams (checked against bun-types in the scoped
// platform-bun conformance program).

export interface BunTcpSocketLike {
  write: (data: Uint8Array) => number;
  end: () => unknown;
  terminate?: () => unknown;
  pause?: () => unknown;
  resume?: () => unknown;
  /** Per-socket slot the adapter uses to route handler callbacks. */
  data?: unknown;
}

export interface BunTcpHandlersLike {
  open?: (socket: BunTcpSocketLike) => void;
  data: (socket: BunTcpSocketLike, data: Uint8Array) => void;
  end?: (socket: BunTcpSocketLike) => void;
  close?: (socket: BunTcpSocketLike) => void;
  drain?: (socket: BunTcpSocketLike) => void;
  error?: (socket: BunTcpSocketLike, error: unknown) => void;
}

export interface BunTcpListenerLike {
  readonly port: number;
  readonly hostname: string;
  stop: (closeActiveConnections?: boolean) => unknown;
}

export interface BunUdpSocketLike {
  readonly port: number;
  readonly hostname: string;
  send: (data: Uint8Array, port: number, address: string) => boolean | number;
  close: () => void;
}

export interface BunUdpHandlersLike {
  data: (
    socket: BunUdpSocketLike,
    data: Uint8Array,
    port: number,
    address: string,
    flags?: { truncated?: boolean },
  ) => void;
  error?: (socket: BunUdpSocketLike, error: unknown) => void;
}

export interface BunConnectionGlobalLike {
  // Bun's types require hostname for listen (no implicit default in
  // the typed surface); the adapter passes '0.0.0.0' explicitly.
  listen: (options: {
    hostname: string;
    port: number;
    socket: BunTcpHandlersLike;
  }) => BunTcpListenerLike;
  udpSocket: (options: {
    hostname?: string;
    port: number;
    socket: BunUdpHandlersLike;
  }) => Promise<BunUdpSocketLike>;
}

// Deno listen/listenDatagram/upgradeWebSocket seams (checked with
// deno check in type-tests/platform-deno.ts). listenDatagram is an
// unstable API (--unstable-net), hence optional: absent means UDP
// fails closed with guidance, never a silent fallback.

export interface DenoConnLike {
  read: (buffer: Uint8Array) => Promise<number | null>;
  write: (data: Uint8Array) => Promise<number>;
  close: () => void;
  closeWrite?: () => Promise<void>;
}

export interface DenoAddrLike {
  readonly hostname?: string;
  readonly port?: number;
  readonly transport?: string;
}

export interface DenoListenerLike {
  readonly addr: DenoAddrLike;
  accept: () => Promise<DenoConnLike>;
  close: () => void;
}

export interface DenoDatagramConnLike {
  readonly addr: DenoAddrLike;
  // The sender address shape is validated at runtime; Deno's Addr union
  // (net/unix) is deliberately not narrowed here.
  receive: () => Promise<readonly [Uint8Array, unknown]>;
  send: (
    data: Uint8Array,
    addr: { hostname: string; port: number; transport: 'udp' },
  ) => Promise<number>;
  close: () => void;
}

export interface DenoWebSocketLike {
  send: (data: string | Uint8Array) => void;
  close: (code?: number, reason?: string) => void;
  /**
   * Binary frame delivery mode. The ws-deno shell sets 'arraybuffer'
   * before attaching, so binary frames never arrive as Blob by
   * default (and are handled if a host delivers Blob anyway).
   */
  binaryType: 'blob' | 'arraybuffer';
  // Host event objects are a platform union (message/close/error);
  // the ws shell's adaptWebSocket seam uses the same shape.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  addEventListener: (type: string, fn: (event: any) => void) => void;
}

export interface DenoConnectionGlobalLike {
  listen: (options: {
    hostname?: string;
    port: number;
    transport: 'tcp';
  }) => DenoListenerLike;
  listenDatagram?: (options: {
    hostname?: string;
    port: number;
    transport: 'udp';
  }) => DenoDatagramConnLike;
  upgradeWebSocket?: (request: Request) => {
    socket: DenoWebSocketLike;
    response: Response;
  };
}

// ---------------------------------------------------------------------------
// Runtime shape validation
//
// Types alone cannot prove a dynamically imported module is what the seam
// claims (wrong runtime, partial compat layer, future drift). These
// validators check the exact members endGO will call AND the shape of
// what those members return, throwing a TypeError naming the mismatch;
// callers wrap that in their fail-closed error.
//
// Validated function references are captured once, bound to the object
// they were read from, and the returned seam object calls the captured
// references — properties are never re-read per call, so a hostile or
// drifting getter cannot swap implementations after validation (TOCTOU).
// Throwing getters are shape mismatches, not raw propagation. The one
// exception: http/Bun server objects are returned to the caller as-is
// after their shape is proven (consumers use more of them than the seam
// slice), so a hostile server object could still swap members on later
// reads; the adapters wrap their synchronous startup calls so that
// surfaces as a clear error rather than obscure failure.
//
// Limit, stated plainly: this proves shape, not honesty. A host that
// returns correctly-shaped no-ops (appendFile resolving without writing,
// run returning a plausible Changes object without executing) passes;
// detecting that would require readback after every write.
// ---------------------------------------------------------------------------

type AnyFunction = (this: unknown, ...args: never[]) => unknown;

function isRecord(value: unknown): value is Record<string, unknown> {
  return (typeof value === 'object' && value !== null) || typeof value === 'function';
}

function describe(value: unknown): string {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function shapeError(label: string, detail: string): TypeError {
  return new TypeError(`${label} shape mismatch: ${detail}`);
}

function errorDetail(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * Read the named members off `value` exactly once. Every member must be a
 * function; a throwing getter is a shape mismatch. Returns the captured
 * functions keyed by member name, ready to bind to `value`.
 */
function captureFunctions(
  value: unknown,
  label: string,
  members: readonly string[],
): Record<string, AnyFunction> {
  if (!isRecord(value)) {
    throw shapeError(label, `expected an object, got ${describe(value)}`);
  }
  const captured: Record<string, AnyFunction> = {};
  const missing: string[] = [];
  for (const member of members) {
    let fn: unknown;
    try {
      fn = value[member];
    } catch (e) {
      throw shapeError(label, `reading '${member}' threw (${errorDetail(e)})`);
    }
    if (typeof fn !== 'function') missing.push(member);
    else captured[member] = fn as AnyFunction;
  }
  if (missing.length > 0) {
    throw shapeError(label, `missing function(s) ${missing.join(', ')}`);
  }
  return captured;
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
  if (!isRecord(value)) return false;
  try {
    return typeof value.then === 'function';
  } catch {
    return false;
  }
}

/** A seam member declared async must actually return a thenable. */
function requireThenable(value: unknown, label: string): PromiseLike<unknown> {
  if (!isThenable(value)) {
    throw shapeError(label, `expected a promise, got ${describe(value)}`);
  }
  return value;
}

export function validateFsPromisesModule(mod: unknown): FsPromisesLike {
  const label = 'fs/promises module';
  const fns = captureFunctions(mod, label, ['open', 'readFile', 'appendFile']);
  const open = fns.open as (this: unknown, path: string, flags: string) => unknown;
  const readFile = fns.readFile as (this: unknown, path: string, encoding: 'utf8') => unknown;
  const appendFile = fns.appendFile as (this: unknown, path: string, data: string) => unknown;
  return {
    async open(path, flags) {
      const handle: unknown = await requireThenable(open.call(mod, path, flags), `${label} open()`);
      const handleFns = captureFunctions(handle, 'fs/promises file handle', ['close']);
      const close = handleFns.close as (this: unknown) => unknown;
      return {
        async close() {
          await requireThenable(close.call(handle), 'fs/promises file handle close()');
        },
      };
    },
    async readFile(path, encoding) {
      const text: unknown = await requireThenable(readFile.call(mod, path, encoding), `${label} readFile()`);
      if (typeof text !== 'string') {
        throw shapeError(`${label} readFile()`, `expected a string, got ${describe(text)}`);
      }
      return text;
    },
    async appendFile(path, data) {
      // A non-thenable return (e.g. 42) previously resolved as success
      // while persisting nothing; it is now a shape mismatch.
      await requireThenable(appendFile.call(mod, path, data), `${label} appendFile()`);
    },
  };
}

export function validateSqliteModule(mod: unknown): SqliteModuleLike {
  const fns = captureFunctions(mod, 'sqlite module', ['Database']);
  return { Database: fns.Database as unknown as SqliteDatabaseConstructor };
}

function validateSqliteStatement(stmt: unknown): SqliteStatementLike {
  const label = 'sqlite statement';
  const fns = captureFunctions(stmt, label, ['all', 'get']);
  const all = fns.all as (this: unknown, ...params: SqliteParam[]) => unknown;
  const get = fns.get as (this: unknown, ...params: SqliteParam[]) => unknown;
  return {
    all: (...params) => {
      const rows: unknown = all.call(stmt, ...params);
      if (!Array.isArray(rows)) {
        // A non-array (e.g. a string) previously iterated as zero/garbage
        // rows and loaded silently empty; it is a shape mismatch.
        throw shapeError(`${label} all()`, `expected an array of rows, got ${describe(rows)}`);
      }
      return rows;
    },
    // Row shape itself is the backing's concern (shape-invalid rows are
    // skipped / fail closed there); get() may return any row value.
    get: (...params) => get.call(stmt, ...params),
  };
}

function validateSqliteRunResult(result: unknown): SqliteRunResult {
  const label = 'sqlite Database run()';
  if (!isRecord(result)) {
    throw shapeError(label, `expected a {changes, lastInsertRowid} object, got ${describe(result)}`);
  }
  let changes: unknown;
  let lastInsertRowid: unknown;
  try {
    changes = result.changes;
    lastInsertRowid = result.lastInsertRowid;
  } catch (e) {
    throw shapeError(label, `reading result threw (${errorDetail(e)})`);
  }
  if (typeof changes !== 'number' || !Number.isFinite(changes)) {
    throw shapeError(label, `expected numeric changes, got ${describe(changes)}`);
  }
  const rowidOk =
    typeof lastInsertRowid === 'bigint' ||
    (typeof lastInsertRowid === 'number' && Number.isFinite(lastInsertRowid));
  if (!rowidOk) {
    throw shapeError(label, `expected numeric lastInsertRowid, got ${describe(lastInsertRowid)}`);
  }
  return result as unknown as SqliteRunResult;
}

export function validateSqliteDatabase(db: unknown): SqliteDatabaseLike {
  const label = 'sqlite Database instance';
  const fns = captureFunctions(db, label, ['run', 'query', 'transaction', 'close']);
  const run = fns.run as (this: unknown, sql: string, params?: SqliteParam[]) => unknown;
  const query = fns.query as (this: unknown, sql: string) => unknown;
  const transaction = fns.transaction as (this: unknown, fn: (arg: never) => void) => unknown;
  const close = fns.close as (this: unknown) => unknown;
  const wrapped: SqliteDatabaseLike = {
    run: ((sql: string, params?: SqliteParam[]) =>
      validateSqliteRunResult(
        params === undefined ? run.call(db, sql) : run.call(db, sql, params),
      )) as SqliteDatabaseLike['run'],
    query: (sql) => validateSqliteStatement(query.call(db, sql)),
    transaction: <A>(fn: (arg: A) => void) => {
      const state = { invoked: false, failed: false, error: undefined as unknown };
      const tx: unknown = transaction.call(db, (arg: A) => {
        state.invoked = true;
        try {
          fn(arg);
        } catch (e) {
          state.failed = true;
          state.error = e;
          throw e;
        }
      });
      if (typeof tx !== 'function') {
        throw shapeError(`${label} transaction()`, `expected a function, got ${describe(tx)}`);
      }
      const runTx = tx as (this: unknown, arg: A) => unknown;
      return (arg: A) => {
        state.invoked = false;
        state.failed = false;
        state.error = undefined;
        runTx.call(db, arg);
        if (state.failed) {
          // The host swallowed the callback's failure and reported
          // success; surface the original error instead.
          throw state.error;
        }
        if (!state.invoked) {
          // A transaction that never runs its callback previously
          // reported success while persisting nothing.
          throw shapeError(
            `${label} transaction()`,
            'returned function never invoked its callback; refusing to report the write as persisted',
          );
        }
      };
    },
    close: () => {
      close.call(db);
    },
  };
  return wrapped;
}

export function validateNodeHttpModule(mod: unknown): NodeHttpModuleLike {
  const fns = captureFunctions(mod, 'http module', ['createServer']);
  const createServer = fns.createServer as (this: unknown, handler: NodeHttpRequestHandler) => unknown;
  return {
    createServer: (handler) => {
      const server: unknown = createServer.call(mod, handler);
      // Prove the returned server shape before the adapter calls into it;
      // the original object is returned (consumers may use more of it
      // than the seam slice), with its members read exactly once here.
      captureFunctions(server, 'http server', ['listen', 'close', 'on']);
      return server as NodeHttpServer;
    },
  };
}

export function validateNodeHttp2Module(mod: unknown): NodeHttp2ModuleLike {
  const fns = captureFunctions(mod, 'http2 module', ['createServer']);
  const createServer = fns.createServer as (
    this: unknown,
    handler: NodeHttpRequestHandler,
  ) => unknown;
  return {
    createServer: (handler) => {
      const server: unknown = createServer.call(mod, handler);
      captureFunctions(server, 'http2 server', ['listen', 'close', 'on']);
      return server as NodeHttpServer;
    },
  };
}

export function validateBunGlobal(value: unknown): BunGlobalLike {
  const fns = captureFunctions(value, 'Bun global', ['serve']);
  const serve = fns.serve as (this: unknown, config: BunServeConfigLike) => unknown;
  return {
    serve: (config) => {
      const server: unknown = serve.call(value, config);
      const label = 'Bun.serve() result';
      captureFunctions(server, label, ['stop']);
      let port: unknown;
      try {
        port = (server as Record<string, unknown>).port;
      } catch (e) {
        throw shapeError(label, `reading 'port' threw (${errorDetail(e)})`);
      }
      if (port !== undefined && (typeof port !== 'number' || !Number.isFinite(port))) {
        throw shapeError(label, `expected numeric or undefined port, got ${describe(port)}`);
      }
      return server as BunServerLike;
    },
  };
}

export function validateDenoGlobal(value: unknown): DenoGlobalLike {
  const fns = captureFunctions(value, 'Deno global', ['serve']);
  const serve = fns.serve as (
    this: unknown,
    options: DenoServeOptionsLike & { handler: DenoServeHandlerLike },
  ) => unknown;
  return {
    serve: (options) => {
      const server: unknown = serve.call(value, options);
      const label = 'Deno.serve() result';
      captureFunctions(server, label, ['shutdown']);
      let finished: unknown;
      try {
        finished = (server as Record<string, unknown>).finished;
      } catch (e) {
        throw shapeError(label, `reading 'finished' threw (${errorDetail(e)})`);
      }
      requireThenable(finished, `${label} finished`);
      return server as DenoServerLike;
    },
  };
}

export function validateFastlyGlobal(value: unknown): FastlyGlobalLike {
  const fns = captureFunctions(value, 'Fastly global', ['addEventListener']);
  const addEventListener = fns.addEventListener as (
    this: unknown,
    type: 'fetch',
    listener: FastlyFetchListenerLike,
  ) => unknown;
  return {
    addEventListener: (type, listener) => {
      addEventListener.call(value, type, listener);
    },
  };
}

/**
 * Validate a dispatched fetch event before the adapter trusts it: a
 * request object plus callable respondWith/waitUntil, captured once and
 * bound to the event so per-call getter swaps cannot redirect them.
 */
export function validateFastlyFetchEvent(event: unknown): FastlyFetchEventLike {
  const label = 'Fastly fetch event';
  const fns = captureFunctions(event, label, ['respondWith', 'waitUntil']);
  let request: unknown;
  try {
    request = (event as Record<string, unknown>).request;
  } catch (e) {
    throw shapeError(label, `reading 'request' threw (${errorDetail(e)})`);
  }
  if (!isRecord(request) || typeof (request as { url?: unknown }).url !== 'string') {
    throw shapeError(label, `expected a Request, got ${describe(request)}`);
  }
  const respondWith = fns.respondWith as (this: unknown, r: Response | Promise<Response>) => unknown;
  const waitUntil = fns.waitUntil as (this: unknown, p: Promise<unknown>) => unknown;
  return {
    request: request as unknown as Request,
    respondWith: (response) => {
      respondWith.call(event, response);
    },
    waitUntil: (promise) => {
      waitUntil.call(event, promise);
    },
  };
}


function validateConnectionAddress(value: unknown, label: string): ConnectionAddress {
  if (!isRecord(value)) {
    throw shapeError(label, `expected an address object, got ${describe(value)}`);
  }
  let port: unknown;
  let hostname: unknown;
  try {
    port = value.port;
    hostname = value.hostname;
  } catch (e) {
    throw shapeError(label, `reading address threw (${errorDetail(e)})`);
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535) {
    throw shapeError(label, `expected integer port 0-65535, got ${describe(port)}`);
  }
  if (hostname !== undefined && typeof hostname !== 'string') {
    throw shapeError(label, `expected string hostname, got ${describe(hostname)}`);
  }
  return Object.freeze(
    hostname === undefined ? { port } : { hostname, port },
  ) as ConnectionAddress;
}

export function validateUdpSender(value: unknown): UdpSenderLike {
  const label = 'udp sender';
  if (!isRecord(value)) {
    throw shapeError(label, `expected a sender object, got ${describe(value)}`);
  }
  let hostname: unknown;
  let port: unknown;
  try {
    hostname = value.hostname;
    port = value.port;
  } catch (e) {
    throw shapeError(label, `reading sender threw (${errorDetail(e)})`);
  }
  if (typeof hostname !== 'string' || hostname.length === 0) {
    throw shapeError(label, `expected non-empty sender hostname, got ${describe(hostname)}`);
  }
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw shapeError(label, `expected integer sender port 1-65535, got ${describe(port)}`);
  }
  return Object.freeze({ hostname, port });
}

export function validateTcpConnection(value: unknown): TcpConnectionLike {
  const label = 'tcp connection';
  const fns = captureFunctions(value, label, ['write', 'end', 'onData', 'onClose']);
  const optional: Record<string, AnyFunction | undefined> = {};
  for (const member of ['destroy', 'pause', 'resume', 'onEnd', 'onError', 'onDrain']) {
    let fn: unknown;
    try {
      fn = (value as Record<string, unknown>)[member];
    } catch (e) {
      throw shapeError(label, `reading '${member}' threw (${errorDetail(e)})`);
    }
    if (fn !== undefined && typeof fn !== 'function') {
      throw shapeError(label, `expected '${member}' to be a function or absent, got ${describe(fn)}`);
    }
    optional[member] = fn as AnyFunction | undefined;
  }
  const write = fns.write as (this: unknown, data: Uint8Array) => unknown;
  const end = fns.end as (this: unknown) => unknown;
  const onData = fns.onData as (this: unknown, fn: (chunk: Uint8Array) => void) => unknown;
  const onClose = fns.onClose as (this: unknown, fn: () => void) => unknown;
  const wrapped: TcpConnectionLike = {
    write: (data) => {
      const result: unknown = write.call(value, data);
      if (result === undefined || typeof result === 'boolean') return result;
      if (isThenable(result)) {
        return Promise.resolve(result).then((resolved) => {
          if (resolved !== undefined && typeof resolved !== 'boolean') {
            throw shapeError(`${label} write()`, `expected boolean/void, got ${describe(resolved)}`);
          }
          return resolved as boolean | void;
        });
      }
      throw shapeError(`${label} write()`, `expected boolean/void/promise, got ${describe(result)}`);
    },
    end: () => {
      const result: unknown = end.call(value);
      if (result === undefined) return undefined;
      return requireThenable(result, `${label} end()`) as Promise<void>;
    },
    onData: (fn) => {
      onData.call(value, fn);
    },
    onClose: (fn) => {
      onClose.call(value, fn);
    },
  };
  if (optional.destroy) {
    const destroy = optional.destroy as (this: unknown) => unknown;
    wrapped.destroy = () => {
      destroy.call(value);
    };
  }
  if (optional.pause) {
    const pause = optional.pause as (this: unknown) => unknown;
    wrapped.pause = () => {
      pause.call(value);
    };
  }
  if (optional.resume) {
    const resume = optional.resume as (this: unknown) => unknown;
    wrapped.resume = () => {
      resume.call(value);
    };
  }
  if (optional.onEnd) {
    const onEnd = optional.onEnd as (this: unknown, fn: () => void) => unknown;
    wrapped.onEnd = (fn) => {
      onEnd.call(value, fn);
    };
  }
  if (optional.onError) {
    const onError = optional.onError as (this: unknown, fn: (err: unknown) => void) => unknown;
    wrapped.onError = (fn) => {
      onError.call(value, fn);
    };
  }
  if (optional.onDrain) {
    const onDrain = optional.onDrain as (this: unknown, fn: () => void) => unknown;
    wrapped.onDrain = (fn) => {
      onDrain.call(value, fn);
    };
  }
  return wrapped;
}

export function validateTcpListener(value: unknown): TcpListenerLike {
  const label = 'tcp listener';
  const fns = captureFunctions(value, label, ['close']);
  let address: unknown;
  try {
    address = (value as Record<string, unknown>).address;
  } catch (e) {
    throw shapeError(label, `reading 'address' threw (${errorDetail(e)})`);
  }
  const capturedAddress = validateConnectionAddress(address, `${label} address`);
  const close = fns.close as (this: unknown) => unknown;
  let onErrorFn: unknown;
  try {
    onErrorFn = (value as Record<string, unknown>).onError;
  } catch (e) {
    throw shapeError(label, `reading 'onError' threw (${errorDetail(e)})`);
  }
  if (onErrorFn !== undefined && typeof onErrorFn !== 'function') {
    throw shapeError(label, `expected 'onError' to be a function or absent, got ${describe(onErrorFn)}`);
  }
  const wrapped: TcpListenerLike = {
    address: capturedAddress,
    close: () => {
      const result: unknown = close.call(value);
      if (result === undefined) return undefined;
      return requireThenable(result, `${label} close()`) as Promise<void>;
    },
  };
  if (onErrorFn) {
    const onError = onErrorFn as (this: unknown, fn: (err: unknown) => void) => unknown;
    wrapped.onError = (fn) => {
      onError.call(value, fn);
    };
  }
  return wrapped;
}

export function validateUdpSocket(value: unknown): UdpSocketLike {
  const label = 'udp socket';
  const fns = captureFunctions(value, label, ['send', 'close']);
  let address: unknown;
  let onErrorFn: unknown;
  try {
    address = (value as Record<string, unknown>).address;
    onErrorFn = (value as Record<string, unknown>).onError;
  } catch (e) {
    throw shapeError(label, `reading socket threw (${errorDetail(e)})`);
  }
  if (onErrorFn !== undefined && typeof onErrorFn !== 'function') {
    throw shapeError(label, `expected 'onError' to be a function or absent, got ${describe(onErrorFn)}`);
  }
  const capturedAddress = validateConnectionAddress(address, `${label} address`);
  const send = fns.send as (this: unknown, data: Uint8Array, target: UdpSenderLike) => unknown;
  const close = fns.close as (this: unknown) => unknown;
  const wrapped: UdpSocketLike = {
    address: capturedAddress,
    send: (data, target) => {
      const result: unknown = send.call(value, data, target);
      if (result === undefined) return undefined;
      return requireThenable(result, `${label} send()`) as Promise<void>;
    },
    close: () => {
      const result: unknown = close.call(value);
      if (result === undefined) return undefined;
      return requireThenable(result, `${label} close()`) as Promise<void>;
    },
  };
  if (onErrorFn) {
    const onError = onErrorFn as (this: unknown, fn: (err: unknown) => void) => unknown;
    wrapped.onError = (fn) => {
      onError.call(value, fn);
    };
  }
  return wrapped;
}

/**
 * Default budget for closing a refused (shape-mismatched) raw
 * listener/socket. Mirrors the connections shell drain default;
 * serveTcp/serveUdp pass their actual drain budget so a refused
 * host's never-resolving close() cannot hang startup past it.
 */
export const REFUSED_HOST_CLOSE_TIMEOUT_MS = 5000;

/**
 * Best-effort close of a refused raw host object, bounded: the close
 * is attempted (a refused listener/socket must not leak live) but
 * never awaited unboundedly — a lying host whose close() never
 * resolves must not hang the shape-mismatch refusal itself. Errors
 * and timeouts are swallowed; the shape error is what propagates.
 */
async function closeRefusedBounded(raw: unknown, timeoutMs: number): Promise<void> {
  let close: unknown;
  try {
    close = (raw as Record<string, unknown> | null)?.close;
  } catch {
    return;
  }
  if (typeof close !== 'function') return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve()
        .then(() => (close as (this: unknown) => unknown).call(raw))
        .catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, Math.max(0, timeoutMs));
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function validateTcpHost(
  value: unknown,
  opts: { refusedCloseTimeoutMs?: number } = {},
): TcpHostLike {
  const fns = captureFunctions(value, 'tcp host', ['listen']);
  const listen = fns.listen as (
    this: unknown,
    options: { port: number; hostname?: string },
    onConnection: (connection: TcpConnectionLike) => void,
  ) => unknown;
  const refusedCloseTimeoutMs =
    opts.refusedCloseTimeoutMs ?? REFUSED_HOST_CLOSE_TIMEOUT_MS;
  return {
    listen: async (options, onConnection) => {
      const listener: unknown = await listen.call(value, options, onConnection);
      try {
        return validateTcpListener(listener);
      } catch (e) {
        await closeRefusedBounded(listener, refusedCloseTimeoutMs);
        throw e;
      }
    },
  };
}

export function validateUdpHost(
  value: unknown,
  opts: { refusedCloseTimeoutMs?: number } = {},
): UdpHostLike {
  const fns = captureFunctions(value, 'udp host', ['bind']);
  const bind = fns.bind as (
    this: unknown,
    options: { port: number; hostname?: string },
    onMessage: (
      data: Uint8Array,
      sender: UdpSenderLike,
      meta?: { truncated?: boolean },
    ) => void,
  ) => unknown;
  const refusedCloseTimeoutMs =
    opts.refusedCloseTimeoutMs ?? REFUSED_HOST_CLOSE_TIMEOUT_MS;
  return {
    bind: async (options, onMessage) => {
      const socket: unknown = await bind.call(value, options, onMessage);
      try {
        return validateUdpSocket(socket);
      } catch (e) {
        await closeRefusedBounded(socket, refusedCloseTimeoutMs);
        throw e;
      }
    },
  };
}

export function validateNodeNetModule(mod: unknown): NodeNetModuleLike {
  const fns = captureFunctions(mod, 'net module', ['createServer']);
  const createServer = fns.createServer as (
    this: unknown,
    options: { allowHalfOpen: boolean },
    onConnection: (socket: NodeNetSocketLike) => void,
  ) => unknown;
  return {
    createServer: (options, onConnection) => {
      const server: unknown = createServer.call(mod, options, onConnection);
      captureFunctions(server, 'net server', ['listen', 'close', 'address', 'on']);
      return server as NodeNetServerLike;
    },
  };
}

export function validateNodeDgramModule(mod: unknown): NodeDgramModuleLike {
  const fns = captureFunctions(mod, 'dgram module', ['createSocket']);
  const createSocket = fns.createSocket as (this: unknown, type: 'udp4' | 'udp6') => unknown;
  return {
    createSocket: (type) => {
      const socket: unknown = createSocket.call(mod, type);
      captureFunctions(socket, 'dgram socket', ['bind', 'send', 'close', 'address', 'on']);
      return socket as NodeDgramSocketLike;
    },
  };
}

export function validateBunConnectionGlobal(value: unknown): BunConnectionGlobalLike {
  const fns = captureFunctions(value, 'Bun global (connections)', ['listen', 'udpSocket']);
  const listen = fns.listen as (this: unknown, options: unknown) => unknown;
  const udpSocket = fns.udpSocket as (this: unknown, options: unknown) => unknown;
  return {
    listen: (options) => {
      const listener: unknown = listen.call(value, options);
      captureFunctions(listener, 'Bun.listen() result', ['stop']);
      return listener as BunTcpListenerLike;
    },
    udpSocket: async (options) => {
      const socket: unknown = await requireThenable(
        udpSocket.call(value, options),
        'Bun.udpSocket()',
      );
      captureFunctions(socket, 'Bun.udpSocket() result', ['send', 'close']);
      return socket as BunUdpSocketLike;
    },
  };
}

export function validateDenoConnectionGlobal(value: unknown): DenoConnectionGlobalLike {
  const fns = captureFunctions(value, 'Deno global (connections)', ['listen']);
  const listen = fns.listen as (this: unknown, options: unknown) => unknown;
  let listenDatagramFn: unknown;
  let upgradeFn: unknown;
  try {
    listenDatagramFn = (value as Record<string, unknown>).listenDatagram;
    upgradeFn = (value as Record<string, unknown>).upgradeWebSocket;
  } catch (e) {
    throw shapeError('Deno global (connections)', `reading members threw (${errorDetail(e)})`);
  }
  for (const [name, fn] of [
    ['listenDatagram', listenDatagramFn],
    ['upgradeWebSocket', upgradeFn],
  ] as const) {
    if (fn !== undefined && typeof fn !== 'function') {
      throw shapeError(
        'Deno global (connections)',
        `expected '${name}' to be a function or absent, got ${describe(fn)}`,
      );
    }
  }
  const wrapped: DenoConnectionGlobalLike = {
    listen: (options) => {
      const listener: unknown = listen.call(value, options);
      captureFunctions(listener, 'Deno.listen() result', ['accept', 'close']);
      return listener as DenoListenerLike;
    },
  };
  if (listenDatagramFn) {
    const listenDatagram = listenDatagramFn as (this: unknown, options: unknown) => unknown;
    wrapped.listenDatagram = (options) => {
      const conn: unknown = listenDatagram.call(value, options);
      captureFunctions(conn, 'Deno.listenDatagram() result', ['receive', 'send', 'close']);
      return conn as DenoDatagramConnLike;
    };
  }
  if (upgradeFn) {
    const upgrade = upgradeFn as (this: unknown, request: Request) => unknown;
    wrapped.upgradeWebSocket = (request) => {
      const result: unknown = upgrade.call(value, request);
      if (!isRecord(result)) {
        throw shapeError('Deno.upgradeWebSocket() result', `expected an object, got ${describe(result)}`);
      }
      let socket: unknown;
      let response: unknown;
      try {
        socket = result.socket;
        response = result.response;
      } catch (e) {
        throw shapeError('Deno.upgradeWebSocket() result', `reading result threw (${errorDetail(e)})`);
      }
      const socketFns = captureFunctions(socket, 'Deno.upgradeWebSocket() socket', [
        'send',
        'close',
        'addEventListener',
      ]);
      if (!(response instanceof Response)) {
        throw shapeError(
          'Deno.upgradeWebSocket() result',
          `expected a Response, got ${describe(response)}`,
        );
      }
      const send = socketFns.send as (this: unknown, data: string | Uint8Array) => unknown;
      const close = socketFns.close as (
        this: unknown,
        code?: number,
        reason?: string,
      ) => unknown;
      const addEventListener = socketFns.addEventListener as (
        this: unknown,
        type: string,
        fn: (event: never) => void,
      ) => unknown;
      const wrappedSocket: DenoWebSocketLike = {
        send: (data) => {
          send.call(socket, data);
        },
        close: (code, reason) => {
          close.call(socket, code, reason);
        },
        addEventListener: (type, fn) => {
          addEventListener.call(socket, type, fn as never);
        },
        get binaryType() {
          const value = (socket as Record<string, unknown>).binaryType;
          if (value !== 'blob' && value !== 'arraybuffer') {
            throw shapeError(
              'Deno.upgradeWebSocket() socket',
              `expected binaryType 'blob'|'arraybuffer', got ${describe(value)}`,
            );
          }
          return value;
        },
        set binaryType(value: 'blob' | 'arraybuffer') {
          (socket as Record<string, unknown>).binaryType = value;
        },
      };
      return { socket: wrappedSocket, response };
    };
  }
  return wrapped;
}

/**
 * Best-effort unref for flush timers: DOM-lib timers are numbers, host
 * timers are objects that may expose unref(). Never assume either shape,
 * and never let a hostile timer (throwing getter or unref) break the
 * flush scheduling it merely decorates.
 */
export function unrefTimer(timer: unknown): void {
  try {
    if (isRecord(timer) && typeof timer.unref === 'function') {
      (timer.unref as () => void).call(timer);
    }
  } catch {
    // Best effort only: a timer that cannot unref still fires.
  }
}

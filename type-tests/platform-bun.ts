// Scoped Bun conformance check (tsconfig.platform-bun.json, types:
// ["bun"], no stub "paths"). The authoritative Bun types must be
// assignable to endGO's structural seams; if a seam drifts from the real
// platform surface, this program stops compiling. Seam members are
// function-typed properties, so these assignments check parameters
// contravariantly (no method bivariance, no any). This file is type-only
// evidence: it is never emitted or shipped.
import * as sqlite from 'bun:sqlite';
import { Database } from 'bun:sqlite';

import { serveBun } from '../src/adapters/bun.js';
import type {
  BunConnectionGlobalLike,
  BunGlobalLike,
  BunServeLike,
  BunTcpListenerLike,
  BunTcpSocketLike,
  BunUdpSocketLike,
  SqliteDatabaseConstructor,
  SqliteDatabaseLike,
  SqliteModuleLike,
} from '../src/platform/seams.js';

type AssertAssignable<From, To> = From extends To ? true : never;

// sqlite module + Database constructor/instance -> SQLite seam (sqlite
// cache backing). Rows come back as unknown by design and are validated
// at runtime in the backing; the seam claims no row shape.
const sqliteModule: SqliteModuleLike = sqlite;
const databaseConstructor: SqliteDatabaseConstructor = Database;
const databaseInstanceCheck: AssertAssignable<InstanceType<typeof Database>, SqliteDatabaseLike> = true;

// Bun global + Bun.serve -> serve seam (Bun adapter).
const bunGlobal: BunGlobalLike = Bun;
const bunServe: BunServeLike = Bun.serve;

// Bun.listen / Bun.udpSocket -> connection seams (endgo/connections).
const bunConnectionGlobal: BunConnectionGlobalLike = Bun;
const bunConnectionCheck: AssertAssignable<typeof Bun, BunConnectionGlobalLike> = true;
const bunTcpListenerCheck: AssertAssignable<
  Bun.TCPSocketListener<unknown>,
  BunTcpListenerLike
> = true;
const bunTcpSocketCheck: AssertAssignable<Bun.Socket<unknown>, BunTcpSocketLike> = true;
const bunUdpSocketCheck: AssertAssignable<
  Awaited<ReturnType<typeof Bun.udpSocket>>,
  BunUdpSocketLike
> = true;

export {
  bunConnectionCheck,
  bunConnectionGlobal,
  bunGlobal,
  bunTcpListenerCheck,
  bunTcpSocketCheck,
  bunUdpSocketCheck,
  bunServe,
  databaseConstructor,
  databaseInstanceCheck,
  serveBun,
  sqliteModule,
};

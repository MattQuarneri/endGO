// Composable Cache object (cloudc-auth §12, zero-trust §7 Call 8).
// In-memory tier + pluggable persistence backing + write policy.
// Zero-dependency: host fs / sqlite modules are reached only through
// guarded dynamic imports typed by the structural platform seams in
// ./platform/seams.ts and shape-validated at runtime before use, so
// importing this module never pulls a host platform module in.

import {
  unrefTimer,
  validateFsPromisesModule,
  validateSqliteDatabase,
  validateSqliteModule,
  type FsPromisesLike,
  type SqliteDatabaseConstructor,
  type SqliteDatabaseLike,
} from './platform/seams.js';

export type WritePolicy = 'through' | 'back' | 'behind';

export interface CacheEntry { value: string; expiresAt: number | null }
export type CacheOp =
  | { op: 'set'; key: string; value: string; expiresAt: number | null }
  | { op: 'delete'; key: string };

export interface CacheBacking {
  readonly kind: string;
  readonly persistent: boolean;
  /** Whether reads can be served fast (memory tier). Default true. */
  readonly fast?: boolean;
  /** Declared durability, surfaced to the manifest. */
  readonly durability: string;
  /** Snapshot-hook presence, for manifest validation of hook × policy. */
  readonly hooks?: { onBoot: boolean; onWrite: boolean; onSnapshot: boolean };
  load(): Promise<Map<string, CacheEntry>>;
  /** Point read for second-instance coherence (read-through on miss). */
  read?(key: string): Promise<CacheEntry | null>;
  /** Atomic cross-instance get-and-delete, where the backing offers it. */
  take?(key: string): Promise<CacheEntry | null>;
  /**
   * Atomic cross-instance increment, where the backing offers it
   * (SQLite: BEGIN IMMEDIATE read-modify-write). Receives the expiry
   * to use if the key is absent/expired; an existing live entry keeps
   * its expiry. Throws RangeError on a non-numeric live value, and
   * fails closed over a shape-invalid stored row rather than
   * overwriting it. Only the coherentReads path uses this: the
   * default miss-only increment (and coherent point-read + write
   * where the backing offers no atomic increment) treats a
   * shape-invalid row as absent, like load/read, so its write may
   * overwrite the corrupt row — declared in manifest coherence.
   * Without it, coherent increment is point-read + write and a
   * concurrent cross-instance increment can be lost (declared in
   * manifest coherence).
   */
  increment?(key: string, by: number, expiresAt: number | null, nowMs: number): Promise<CacheEntry>;
  apply(ops: CacheOp[]): Promise<void>;
  snapshot?(entries: Map<string, CacheEntry>): Promise<void>;
  close?(): Promise<void>;
}

export class CacheManifestError extends Error {
  constructor(requirement: string, remedy: string) {
    super(`Cannot manifest cache intention: ${requirement} required but not delivered by this platform/backing. ${remedy} (manifesting the intention: declare a backing that provides it, or drop the requirement.)`);
    this.name = 'CacheManifestError';
  }
}

export function noneBacking(): CacheBacking {
  return {
    kind: 'none', persistent: false, fast: true, durability: 'ephemeral (per-instance memory only)',
    async load() { return new Map(); },
    async apply() {},
  };
}

function errorCode(e: unknown): string | undefined {
  if (e && typeof e === 'object' && 'code' in e && typeof e.code === 'string') return e.code;
  return undefined;
}

function errorDetail(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export function appendLogBacking(path: string): CacheBacking {
  let fs: FsPromisesLike | undefined;
  const getFs = async (): Promise<FsPromisesLike> => {
    if (fs) return fs;
    let mod: unknown;
    try {
      mod = await import('node:fs/promises');
    } catch {
      throw new CacheManifestError('append-log persistence', 'node:fs is unavailable on this runtime; use KV/Durable Object/snapshot backing.');
    }
    try {
      // The seam type is a claim; prove the loaded module's shape before
      // trusting it (partial compat layers fail closed here).
      fs = validateFsPromisesModule(mod);
    } catch (e) {
      throw new CacheManifestError('append-log persistence',
        `node:fs/promises loaded but does not match the expected shape (${e instanceof Error ? e.message : e}); refusing to use it. Use KV/Durable Object/snapshot backing.`);
    }
    return fs;
  };
  return {
    kind: 'append-log', persistent: true, fast: true,
    durability: 'append-log replay on boot; torn final record discarded',
    async load() {
      const f = await getFs();
      // Validate the path at boot: a bad directory must fail closed here,
      // not boot serving memory and throw on first write.
      try {
        const h = await f.open(path, 'a');
        await h.close();
      } catch (e) {
        throw new CacheManifestError('append-log persistence',
          `Path '${path}' could not be opened for append (${errorCode(e) ?? errorDetail(e)}). Declare a writable path (existing directory, write permission) or another backing.`);
      }
      const map = new Map<string, CacheEntry>();
      let text: string;
      try { text = await f.readFile(path, 'utf8'); }
      catch (e) {
        if (errorCode(e) === 'ENOENT') return map;
        // Includes seam shape mismatches (e.g. readFile resolving to a
        // non-string): never boot empty over unreadable existing data.
        throw new CacheManifestError('append-log persistence',
          `Path '${path}' could not be read (${errorCode(e) ?? errorDetail(e)}); refusing to boot empty over existing data.`);
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let parsed: unknown;
        try { parsed = JSON.parse(line); } catch { break; } // torn tail: stop, keep prior
        // Shape-invalid record: treat as torn/corrupt tail, never accept or crash.
        if (!parsed || typeof parsed !== 'object') break;
        const op = parsed as { op?: unknown; key?: unknown; value?: unknown; expiresAt?: unknown };
        if (typeof op.key !== 'string') break;
        if (op.op === 'set') {
          if (typeof op.value !== 'string') break;
          if (op.expiresAt !== null && !Number.isFinite(op.expiresAt)) break;
          map.set(op.key, { value: op.value, expiresAt: op.expiresAt as number | null });
        } else if (op.op === 'delete') map.delete(op.key);
        else break;
      }
      return map;
    },
    async apply(ops) {
      const f = await getFs();
      try {
        await f.appendFile(path, ops.map(o => JSON.stringify(o)).join('\n') + '\n');
      } catch (e) {
        // Still throws (flush retains pending ops for retry); the type
        // and wording distinguish a failed/shape-mismatched append from
        // a persisted write.
        throw new CacheManifestError('append-log persistence',
          `Appending to '${path}' failed (${errorCode(e) ?? errorDetail(e)}); refusing to report the write as persisted. Declare a writable path or another backing.`);
      }
    },
  };
}

/**
 * Validate one SQLite row as a cache entry. Column affinity is not a
 * guarantee: a BLOB value, a TEXT expires_at, or a NULL key (SQLite allows
 * it in a TEXT PRIMARY KEY) must never load as a trusted CacheEntry.
 * Returns null for a shape-invalid row.
 */
function parseSqliteEntryRow(row: unknown): CacheEntry | null {
  if (!row || typeof row !== 'object') return null;
  const { value, expires_at } = row as { value?: unknown; expires_at?: unknown };
  if (typeof value !== 'string') return null;
  if (expires_at !== null && !Number.isFinite(expires_at)) return null;
  return { value, expiresAt: expires_at as number | null };
}

export function sqliteBacking(path: string): CacheBacking {
  let db: SqliteDatabaseLike | undefined;
  // In-flight open, memoized so concurrent load/read/apply share one
  // Database instance instead of constructing several and closing one.
  let opening: Promise<SqliteDatabaseLike> | undefined;
  let closing: Promise<void> | undefined;

  const closeQuietly = (instance: unknown): void => {
    try {
      const close = (instance as { close?: unknown } | null)?.close;
      if (typeof close === 'function') (close as () => void).call(instance);
    } catch { /* the original failure is the one that matters */ }
  };

  const doOpen = async (): Promise<SqliteDatabaseLike> => {
    let mod: unknown;
    try {
      mod = await import('bun:sqlite');
    } catch {
      throw new CacheManifestError('SQLite persistence', 'bun:sqlite is unavailable on this runtime; run on Bun/cloudland or declare KV/D1/snapshot backing.');
    }
    let Database: SqliteDatabaseConstructor;
    try {
      Database = validateSqliteModule(mod).Database;
    } catch (e) {
      throw new CacheManifestError('SQLite persistence',
        `bun:sqlite loaded but does not match the expected shape (${errorDetail(e)}); refusing to use it. Run on Bun/cloudland or declare KV/D1/snapshot backing.`);
    }
    let raw: unknown;
    try {
      raw = new Database(path);
    } catch (e) {
      // A constructor failure (bad path, permissions, corrupt file) is an
      // open failure, not a shape mismatch; say so.
      throw new CacheManifestError('SQLite persistence',
        `bun:sqlite loaded but opening '${path}' failed (${errorDetail(e)}). Declare a writable path in an existing directory, or KV/D1/snapshot backing.`);
    }
    let opened: SqliteDatabaseLike;
    try {
      opened = validateSqliteDatabase(raw);
    } catch (e) {
      closeQuietly(raw); // never leak a constructed instance
      throw new CacheManifestError('SQLite persistence',
        `bun:sqlite loaded but its Database instance does not match the expected shape (${errorDetail(e)}); refusing to use it. Run on Bun/cloudland or declare KV/D1/snapshot backing.`);
    }
    try {
      opened.run('PRAGMA journal_mode = WAL');
      opened.run('PRAGMA busy_timeout = 5000');
      opened.run('CREATE TABLE IF NOT EXISTS endgo_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)');
    } catch (e) {
      closeQuietly(opened); // never leak a constructed instance
      throw new CacheManifestError('SQLite persistence',
        `SQLite open/schema setup for '${path}' failed (${errorDetail(e)}). Repair the database file/schema or declare another backing.`);
    }
    return opened;
  };

  const open = (): Promise<SqliteDatabaseLike> => {
    if (db) return Promise.resolve(db);
    if (closing) {
      // Wait out an in-flight close, then open fresh; a failed close
      // does not block reopening (its error already surfaced there).
      return closing.catch(() => undefined).then(open);
    }
    if (!opening) {
      opening = doOpen().then((opened) => {
        db = opened;
        return opened;
      });
      // Clear the memo once settled: on success `db` holds the instance;
      // on failure a later call may retry instead of replaying the error.
      const memo = opening;
      void memo.then(
        () => { if (opening === memo) opening = undefined; },
        () => { if (opening === memo) opening = undefined; },
      );
    }
    return opening;
  };

  // Operational/shape failures surface as CacheManifestError with the
  // underlying detail, never as raw driver TypeErrors. RangeError
  // (non-numeric/overflow increment) and CacheManifestError pass through.
  const failure = (action: string, e: unknown): unknown => {
    if (e instanceof CacheManifestError || e instanceof RangeError) return e;
    return new CacheManifestError('SQLite persistence',
      `${action} failed (${errorDetail(e)}); refusing to treat the operation as served/persisted. Repair the database file/schema or declare another backing.`);
  };

  return {
    kind: 'sqlite', persistent: true, fast: true, durability: 'SQLite row per entry; write-through is transactional',
    async load() {
      const d = await open();
      const map = new Map<string, CacheEntry>();
      try {
        for (const row of d.query('SELECT key, value, expires_at FROM endgo_cache').all()) {
          // Skip shape-invalid rows, consistent with snapshot load: corrupt
          // rows never load as trusted entries, valid rows still restore.
          if (!row || typeof row !== 'object') continue;
          const key = (row as { key?: unknown }).key;
          if (typeof key !== 'string') continue;
          const entry = parseSqliteEntryRow(row);
          if (entry) map.set(key, entry);
        }
      } catch (e) {
        // Includes alien-schema failures (missing column) and seam shape
        // mismatches (all() not returning an array): fail closed rather
        // than boot silently empty over existing data.
        throw failure('Reading existing SQLite rows (schema/query)', e);
      }
      return map;
    },
    async read(key) {
      const d = await open();
      try {
        const row = d.query('SELECT value, expires_at FROM endgo_cache WHERE key = ?').get(key);
        // Shape-invalid row reads as absent (skip semantics, as in load).
        return row === null || row === undefined ? null : parseSqliteEntryRow(row);
      } catch (e) {
        throw failure(`Reading SQLite row at '${key}'`, e);
      }
    },
    async take(key) {
      const d = await open();
      try {
        const row = d.query('DELETE FROM endgo_cache WHERE key = ? RETURNING value, expires_at').get(key);
        // Shape-invalid row is deleted but never redeemed as a trusted value.
        return row === null || row === undefined ? null : parseSqliteEntryRow(row);
      } catch (e) {
        throw failure(`Taking SQLite row at '${key}'`, e);
      }
    },
    async increment(key, by, expiresAt, nowMs) {
      const d = await open();
      // BEGIN IMMEDIATE takes the write lock up front (busy_timeout
      // queues contenders), so read-modify-write is atomic across
      // instances/processes sharing the file: no lost update. This
      // backing-level increment fails closed over a shape-invalid row;
      // the default miss-only cache increment does not reach here (see
      // CacheBacking.increment and manifest coherence).
      try {
        d.run('BEGIN IMMEDIATE');
        try {
          const row = d.query('SELECT value, expires_at FROM endgo_cache WHERE key = ?').get(key);
          let current: CacheEntry | null = null;
          if (row !== null && row !== undefined) {
            current = parseSqliteEntryRow(row);
            if (!current) {
              // Fail closed, as with a non-numeric live value: never
              // increment over (and thereby destroy) a corrupt row.
              throw new CacheManifestError('SQLite persistence',
                `Row at '${key}' is shape-invalid (value/expires_at do not match the cache schema); refusing to increment over corrupt data. Repair or delete the row, or declare another backing.`);
            }
          }
          const liveEntry = current && (current.expiresAt === null || current.expiresAt > nowMs) ? current : null;
          const base = liveEntry ? Number(liveEntry.value) : 0;
          if (!Number.isFinite(base)) throw new RangeError(`cannot increment non-numeric value at '${key}'`);
          const next = base + by;
          if (!Number.isFinite(next)) throw new RangeError(`increment overflow at '${key}'`);
          const exp = liveEntry ? liveEntry.expiresAt : expiresAt;
          d.run('INSERT INTO endgo_cache(key,value,expires_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at',
            [key, String(next), exp]);
          d.run('COMMIT');
          return { value: String(next), expiresAt: exp };
        } catch (e) {
          try { d.run('ROLLBACK'); } catch { /* no transaction active */ }
          throw e;
        }
      } catch (e) {
        throw failure(`Incrementing SQLite row at '${key}'`, e);
      }
    },
    async apply(ops) {
      const d = await open();
      try {
        const tx = d.transaction((list: CacheOp[]) => {
          for (const op of list) {
            if (op.op === 'set') d.run('INSERT INTO endgo_cache(key,value,expires_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at', [op.key, op.value, op.expiresAt]);
            else d.run('DELETE FROM endgo_cache WHERE key = ?', [op.key]);
          }
        });
        tx(ops);
      } catch (e) {
        // Still throws, so flush retains pending ops for retry.
        throw failure('Applying writes to SQLite', e);
      }
    },
    close() {
      if (!closing) {
        closing = (async () => {
          const inFlight = opening;
          let toClose = db;
          db = undefined;
          if (!toClose && inFlight) {
            // Close during open: wait for the instance, then close it,
            // rather than leaking it or leaving `db` pointing at a
            // closed instance. A failed open has nothing to close.
            try { toClose = await inFlight; } catch { toClose = undefined; }
            if (db === toClose) db = undefined;
            if (opening === inFlight) opening = undefined;
          }
          if (toClose) {
            try {
              toClose.close();
            } catch (e) {
              throw failure('Closing SQLite database', e);
            }
          }
        })().finally(() => { closing = undefined; });
      }
      return closing;
    },
  };
}

export interface SnapshotHooks {
  onBoot?: () => Promise<string | null>;
  onWrite?: (ops: CacheOp[]) => Promise<void>;
  onSnapshot?: (serialized: string) => Promise<void>;
}

export function snapshotHooksBacking(hooks: SnapshotHooks): CacheBacking {
  // Persistent only if data can both come back (onBoot) and go out
  // (onWrite or onSnapshot); createCache validates hook × write policy.
  const persistent = !!(hooks.onBoot && (hooks.onWrite || hooks.onSnapshot));
  const backing: CacheBacking = {
    kind: 'snapshot-hooks', persistent, fast: true,
    durability: persistent
      ? 'last-snapshot restore (S3-class); not transactional'
      : 'ephemeral (snapshot hooks incomplete: persistence requires onBoot plus onWrite or onSnapshot)',
    hooks: { onBoot: !!hooks.onBoot, onWrite: !!hooks.onWrite, onSnapshot: !!hooks.onSnapshot },
    async load() {
      const map = new Map<string, CacheEntry>();
      const raw = await hooks.onBoot?.();
      if (!raw) return map;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return map;
      for (const [k, e] of Object.entries(parsed as Record<string, unknown>)) {
        // Skip shape-invalid entries: a non-string value or a missing /
        // non-finite expiresAt would otherwise load as immortal garbage
        // (review C2). Valid entries are copied, not aliased.
        if (!e || typeof e !== 'object') continue;
        const { value, expiresAt } = e as { value?: unknown; expiresAt?: unknown };
        if (typeof value !== 'string') continue;
        if (expiresAt !== null && !Number.isFinite(expiresAt)) continue;
        map.set(k, { value, expiresAt: expiresAt as number | null });
      }
      return map;
    },
    async apply(ops) { await hooks.onWrite?.(ops); },
  };
  // Only offer snapshot when a hook actually persists it; a no-op snapshot
  // would let 'behind' boot and silently lose data.
  if (hooks.onSnapshot) {
    backing.snapshot = async (entries) => {
      await hooks.onSnapshot!(JSON.stringify(Object.fromEntries(entries)));
    };
  }
  return backing;
}

export interface CacheOptions {
  backing: CacheBacking;
  writePolicy?: WritePolicy; // default 'through'
  flushMs?: number;          // 'back'/'behind' window, default 1000
  require?: { persistent?: boolean; fast?: boolean };
  /**
   * Point-read the backing on every get, getAndDelete, and increment
   * (requires backing.read), so second-instance updates/deletes of
   * cached keys are seen — a redeem never returns an externally
   * deleted/updated stale value, and a counter never increments from
   * a stale cached base. Pending local writes still take precedence
   * until flushed. Default false: miss-only read-through, with the
   * stale window declared in manifest().coherence.
   */
  coherentReads?: boolean;
  now?: () => number;
}

export interface CacheManifest {
  backing: string;
  persistent: boolean;
  fast: boolean;
  writePolicy: WritePolicy;
  durability: string;
  /** Honest second-instance coherence declaration, incl. stale window. */
  coherence: string;
}

export interface Cache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  getAndDelete(key: string): Promise<string | null>;
  increment(key: string, by?: number, ttlSeconds?: number): Promise<number>;
  flush(): Promise<void>;
  close(): Promise<void>;
  manifest(): CacheManifest;
  readonly backing: CacheBacking;
  readonly writePolicy: WritePolicy;
  readonly coherence: string;
}

export async function createCache(opts: CacheOptions): Promise<Cache> {
  const backing = opts.backing;
  const writePolicy = opts.writePolicy ?? 'through';
  const now = opts.now ?? Date.now;
  const flushMs = opts.flushMs ?? 1000;
  if (!['through', 'back', 'behind'].includes(writePolicy))
    throw new CacheManifestError(`writePolicy '${writePolicy}'`, "Declare 'through', 'back', or 'behind'.");
  if (!Number.isFinite(flushMs) || flushMs < 0)
    throw new CacheManifestError(`flushMs ${flushMs}`, 'Declare a finite, non-negative flush window in milliseconds.');
  if (opts.require?.fast && backing.fast === false)
    throw new CacheManifestError('fast: true', `Backing '${backing.kind}' declares fast: false (no memory-tier reads). Declare a backing with an in-memory tier, or drop the fast requirement.`);
  if (opts.coherentReads && !backing.read)
    throw new CacheManifestError('coherentReads: true', `Backing '${backing.kind}' offers no point read, so coherent reads cannot be delivered. Declare SQLite/KV/Durable Object backing, or accept miss-only coherence (declared in manifest).`);
  if (writePolicy === 'behind' && !backing.snapshot)
    throw new CacheManifestError("writePolicy 'behind'", `Backing '${backing.kind}' offers no snapshot; use 'through'/'back' or snapshot-hooks backing with onSnapshot.`);
  if (backing.hooks) {
    const h = backing.hooks;
    // Hook combination × write policy must actually persist when required.
    if (opts.require?.persistent) {
      if (!h.onBoot)
        throw new CacheManifestError('persistent: true', 'Snapshot hooks have no onBoot, so nothing is restored on restart. Declare onBoot plus onWrite (through/back) or onSnapshot (behind).');
      if (writePolicy === 'behind' && !h.onSnapshot)
        throw new CacheManifestError('persistent: true with writePolicy \'behind\'', 'Snapshot hooks have no onSnapshot, so behind-flush persists nothing. Declare onSnapshot, or use through/back with onWrite.');
      if (writePolicy !== 'behind' && !h.onWrite)
        throw new CacheManifestError(`persistent: true with writePolicy '${writePolicy}'`, 'Snapshot hooks have no onWrite, so writes persist nothing. Declare onWrite, or use behind with onSnapshot.');
    }
  } else if (opts.require?.persistent && !backing.persistent) {
    throw new CacheManifestError('persistent: true', `Backing '${backing.kind}' is ${backing.durability}. Declare append-log, SQLite, snapshot-hooks, KV, or Durable Object backing.`);
  }

  // Corrupt-row honesty: only the atomic backing increment fails closed
  // over a shape-invalid stored row. Every other path reads it as absent
  // (load/read skip semantics), so a set/increment write may overwrite it.
  const corruptRowNote = !backing.read
    ? ''
    : opts.coherentReads && backing.increment
      ? '; shape-invalid backing rows fail closed on increment (increment never overwrites them; set still can)'
      : '; shape-invalid backing rows read as absent and a set/increment may overwrite them';
  const pendingWindow = writePolicy === 'through'
    ? ''
    : `; writePolicy '${writePolicy}' pending window: a locally redeemed/deleted key remains redeemable by another instance until the pending delete flushes (up to flushMs=${flushMs}ms, longer if flush fails/retries) — double-redeem window; use 'through' for single-winner redeem`;
  const coherence = (opts.coherentReads
    ? 'coherent point-read on every get, getAndDelete (redeem consults the backing, via atomic take where offered), and increment (' +
      (backing.increment
        ? 'atomic backing increment, no lost update'
        : 'point-read base + write; backing offers no atomic increment, so a concurrent cross-instance increment may be lost (lost-update window)') +
      '); staleness bounded by backing visibility; pending local writes take precedence until flushed'
    : backing.read
      ? 'miss-only read-through: second-instance updates/deletes of already-cached keys may serve stale values on get/getAndDelete and increment may clobber a newer backing counter (lost update), until ttl expiry (unbounded without ttl); declare coherentReads: true for point-read coherence'
      : 'per-instance only: other instances\' writes are invisible until restart/reload; no cross-instance coherence; increment is per-instance read-modify-write (cross-instance lost update)') + corruptRowNote + pendingWindow;

  const mem = await backing.load();
  let pending: CacheOp[] = [];
  // Latest unflushed op per key: pending-aware reads must never resurrect
  // a locally deleted/redeemed key from the backing (review hole 1).
  const pendingByKey = new Map<string, CacheOp>();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let chain: Promise<unknown> = Promise.resolve();
  const enqueue = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = chain.then(fn, fn);
    chain = run.catch(() => {});
    return run;
  };

  const live = (key: string): CacheEntry | null => {
    const e = mem.get(key);
    if (!e) return null;
    if (e.expiresAt !== null && e.expiresAt <= now()) { mem.delete(key); return null; }
    return e;
  };
  const checkTtl = (ttlSeconds?: number) => {
    if (ttlSeconds !== undefined && (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0))
      throw new RangeError(`ttlSeconds must be finite and > 0, got ${ttlSeconds}`);
  };
  const expiry = (ttlSeconds?: number) => ttlSeconds ? now() + ttlSeconds * 1000 : null;

  const doFlush = async (): Promise<void> => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (writePolicy === 'behind' && backing.snapshot) {
      for (const k of [...mem.keys()]) live(k);
      const ops = pending;
      await backing.snapshot(new Map(mem)); // throws -> pending retained
      pending = pending.slice(ops.length); // ops added during snapshot survive
      for (const op of ops)
        if (pendingByKey.get(op.key) === op && !pending.some(o => o.key === op.key))
          pendingByKey.delete(op.key);
      return;
    }
    if (!pending.length) return;
    const ops = pending;
    // Apply BEFORE clearing: a failed flush retains every op for retry,
    // never silently drops (review hole 4).
    await backing.apply(ops);
    pending = pending.slice(ops.length);
    for (const op of ops)
      if (pendingByKey.get(op.key) === op && !pending.some(o => o.key === op.key))
        pendingByKey.delete(op.key);
  };
  const scheduleFlush = () => {
    if (timer || closed) return;
    timer = setTimeout(() => {
      timer = null;
      // Timer flush failure: retain ops and retry next window; the error
      // also surfaces on the next explicit flush()/close(). No unhandled
      // rejection, no silent drop.
      void enqueue(doFlush).catch(() => scheduleFlush());
    }, flushMs);
    unrefTimer(timer);
  };
  const record = async (op: CacheOp, applyToMem: () => void): Promise<void> => {
    if (closed) throw new Error('cache is closed');
    if (writePolicy === 'through') {
      // Backing first: if apply throws, memory is untouched and the error
      // propagates — memory and backing never silently diverge.
      await backing.apply([op]);
      applyToMem();
      return;
    }
    applyToMem();
    pending.push(op);
    pendingByKey.set(op.key, op);
    scheduleFlush();
  };

  const cache: Cache = {
    backing, writePolicy, coherence,
    manifest: () => ({
      backing: backing.kind,
      persistent: backing.persistent,
      fast: backing.fast !== false,
      writePolicy,
      durability: backing.durability,
      coherence,
    }),
    async get(key) {
      if (closed) throw new Error('cache is closed');
      const pend = pendingByKey.get(key);
      if (pend?.op === 'delete') return null; // tombstone: never resurrect
      if (pend?.op === 'set') return live(key)?.value ?? null;
      if (opts.coherentReads && backing.read) {
        const r = await backing.read(key);
        // A local write may have landed while reading; it wins.
        if (pendingByKey.has(key)) return cache.get(key);
        if (r && (r.expiresAt === null || r.expiresAt > now())) { mem.set(key, r); return r.value; }
        mem.delete(key);
        return null;
      }
      const e = live(key);
      if (e) return e.value;
      if (backing.read) { // miss-only read-through (declared in coherence)
        const r = await backing.read(key);
        if (pendingByKey.has(key) || mem.has(key)) return cache.get(key);
        if (r && (r.expiresAt === null || r.expiresAt > now())) { mem.set(key, r); return r.value; }
      }
      return null;
    },
    set: (key, value, ttlSeconds) => enqueue(async () => {
      checkTtl(ttlSeconds);
      const expiresAt = expiry(ttlSeconds);
      await record({ op: 'set', key, value, expiresAt }, () => mem.set(key, { value, expiresAt }));
    }),
    delete: (key) => enqueue(async () => {
      await record({ op: 'delete', key }, () => mem.delete(key));
    }),
    getAndDelete: (key) => enqueue(async () => {
      const pend = pendingByKey.get(key);
      if (pend?.op === 'delete') return null; // pending tombstone wins
      if (!pend && opts.coherentReads && (backing.take || backing.read)) {
        // Coherent redeem (review C1): the backing, not the memory tier,
        // decides — an externally deleted key must not redeem from a
        // stale cached copy (double-redeem), and an externally updated
        // key redeems its current backing value, exactly once.
        if (backing.take) {
          const r = await backing.take(key); // atomic where offered
          mem.delete(key); // evict stale copy either way
          if (r && (r.expiresAt === null || r.expiresAt > now())) return r.value;
          return null;
        }
        const r = await backing.read!(key);
        if (!r || (r.expiresAt !== null && r.expiresAt <= now())) {
          mem.delete(key); // externally deleted/expired: evict stale copy
          return null;
        }
        // Non-atomic cross-instance (declared): point-read, then delete
        // via normal record (through: backing first, so a failed delete
        // propagates and nothing is redeemed).
        await record({ op: 'delete', key }, () => mem.delete(key));
        return r.value;
      }
      const e = live(key);
      if (e) {
        await record({ op: 'delete', key }, () => mem.delete(key));
        return e.value;
      }
      if (pend) return null; // pending set already expired locally
      // Backing-only key (written by another instance): redeem from backing.
      if (backing.take) {
        const r = await backing.take(key); // atomic where offered
        if (r && (r.expiresAt === null || r.expiresAt > now())) return r.value;
        return null;
      }
      if (backing.read) {
        const r = await backing.read(key);
        if (!r || (r.expiresAt !== null && r.expiresAt <= now())) return null;
        // Non-atomic cross-instance (declared): delete via normal record.
        await record({ op: 'delete', key }, () => mem.delete(key));
        return r.value;
      }
      return null;
    }),
    increment: (key, by = 1, ttlSeconds) => enqueue(async () => {
      checkTtl(ttlSeconds);
      if (!Number.isFinite(by)) throw new RangeError(`increment by must be finite, got ${by}`);
      if (!pendingByKey.has(key) && opts.coherentReads && backing.increment) {
        // Atomic backing increment (SQLite BEGIN IMMEDIATE): concurrent
        // cross-instance increments cannot lose an update. A pending
        // local op still wins (skipped above); memory mirrors result.
        const entry = await backing.increment(key, by, expiry(ttlSeconds), now());
        mem.set(key, entry);
        return Number(entry.value);
      }
      let cur = live(key);
      if (!pendingByKey.has(key) && backing.read && (opts.coherentReads || !cur)) {
        // Coherent counter (review C1): point-read the backing base even
        // when a cached copy exists, so a stale base never clobbers a
        // newer backing value; backing absent/expired means base 0 and
        // the stale copy is evicted. A pending local op still wins
        // (handled above by skipping the consult). Non-coherent keeps
        // miss-only read-through.
        const r = await backing.read(key);
        if (r && (r.expiresAt === null || r.expiresAt > now())) { mem.set(key, r); cur = r; }
        else if (opts.coherentReads) { mem.delete(key); cur = null; }
      }
      const base = cur ? Number(cur.value) : 0;
      if (!Number.isFinite(base)) throw new RangeError(`cannot increment non-numeric value at '${key}'`);
      const next = base + by;
      if (!Number.isFinite(next)) throw new RangeError(`increment overflow at '${key}'`);
      const expiresAt = cur?.expiresAt ?? expiry(ttlSeconds);
      await record({ op: 'set', key, value: String(next), expiresAt },
        () => mem.set(key, { value: String(next), expiresAt }));
      return next;
    }),
    flush: () => enqueue(doFlush),
    close: () => enqueue(async () => {
      if (closed) return;
      await doFlush(); // throws -> stays open, ops retained for retry
      closed = true;
      if (timer) { clearTimeout(timer); timer = null; }
      await backing.close?.();
    }),
  };
  return cache;
}

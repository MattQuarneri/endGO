// Composable Cache object (cloudc-auth §12, zero-trust §7 Call 8).
// In-memory tier + pluggable persistence backing + write policy.
// Zero-dependency: node:fs / bun:sqlite via guarded dynamic import only.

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
   * its expiry. Throws RangeError on a non-numeric live value.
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

// Interim portability warning: the two guarded platform imports below use
// @ts-ignore until scoped typed-import conformance checks replace the
// suppressions. Warn once per process per backing kind (not per instance or
// operation) when such a backing is first opened.
const warnedSuppressedPlatformImports = new Set<string>();
function warnSuppressedPlatformImport(kind: string, specifier: string): void {
  if (warnedSuppressedPlatformImports.has(kind)) return;
  warnedSuppressedPlatformImports.add(kind);
  console.warn(
    `[endGO] Warning: type-check errors for the guarded platform import '${specifier}' ` +
    `(${kind} cache backing) are being ignored/suppressed with @ts-ignore and may be ` +
    `potentially meaningful. Runtime availability is still checked, and this backing ` +
    `fails closed if the platform module is unavailable.`,
  );
}

export function appendLogBacking(path: string): CacheBacking {
  let fs: any;
  const getFs = async () => {
    if (fs) return fs;
    warnSuppressedPlatformImport('append-log', 'node:fs/promises');
    // @ts-ignore — interim: generic core has no Node types; scoped typed-import conformance is the replacement. Runtime import is guarded and fails closed below.
    fs = await import('node:fs/promises').catch(() => {
      throw new CacheManifestError('append-log persistence', 'node:fs is unavailable on this runtime; use KV/Durable Object/snapshot backing.');
    });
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
      } catch (e: any) {
        throw new CacheManifestError('append-log persistence',
          `Path '${path}' is not appendable (${e?.code ?? e}). Declare a writable path (existing directory, write permission) or another backing.`);
      }
      const map = new Map<string, CacheEntry>();
      let text: string;
      try { text = await f.readFile(path, 'utf8'); }
      catch (e: any) {
        if (e?.code === 'ENOENT') return map;
        throw new CacheManifestError('append-log persistence',
          `Path '${path}' exists but is not readable (${e?.code ?? e}); refusing to boot empty over existing data.`);
      }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let op: any;
        try { op = JSON.parse(line); } catch { break; } // torn tail: stop, keep prior
        // Shape-invalid record: treat as torn/corrupt tail, never accept or crash.
        if (!op || typeof op !== 'object' || typeof op.key !== 'string') break;
        if (op.op === 'set') {
          if (typeof op.value !== 'string') break;
          if (op.expiresAt !== null && !Number.isFinite(op.expiresAt)) break;
          map.set(op.key, { value: op.value, expiresAt: op.expiresAt });
        } else if (op.op === 'delete') map.delete(op.key);
        else break;
      }
      return map;
    },
    async apply(ops) {
      const f = await getFs();
      await f.appendFile(path, ops.map(o => JSON.stringify(o)).join('\n') + '\n');
    },
  };
}

export function sqliteBacking(path: string): CacheBacking {
  let db: any;
  const open = async () => {
    if (db) return db;
    let Database: any;
    try {
      warnSuppressedPlatformImport('sqlite', 'bun:sqlite');
      // @ts-ignore — interim: generic core has no Bun types; scoped typed-import conformance is the replacement. Runtime import is guarded and fails closed below.
      ({ Database } = await import('bun:sqlite'));
    } catch {
      throw new CacheManifestError('SQLite persistence', 'bun:sqlite is unavailable on this runtime; run on Bun/cloudland or declare KV/D1/snapshot backing.');
    }
    db = new Database(path);
    db.run('PRAGMA journal_mode = WAL');
    db.run('PRAGMA busy_timeout = 5000');
    db.run('CREATE TABLE IF NOT EXISTS endgo_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)');
    return db;
  };
  return {
    kind: 'sqlite', persistent: true, fast: true, durability: 'SQLite row per entry; write-through is transactional',
    async load() {
      const d = await open();
      const map = new Map<string, CacheEntry>();
      for (const r of d.query('SELECT key, value, expires_at FROM endgo_cache').all())
        map.set(r.key, { value: r.value, expiresAt: r.expires_at });
      return map;
    },
    async read(key) {
      const d = await open();
      const r = d.query('SELECT value, expires_at FROM endgo_cache WHERE key = ?').get(key);
      return r ? { value: r.value, expiresAt: r.expires_at } : null;
    },
    async take(key) {
      const d = await open();
      const r = d.query('DELETE FROM endgo_cache WHERE key = ? RETURNING value, expires_at').get(key);
      return r ? { value: r.value, expiresAt: r.expires_at } : null;
    },
    async increment(key, by, expiresAt, nowMs) {
      const d = await open();
      // BEGIN IMMEDIATE takes the write lock up front (busy_timeout
      // queues contenders), so read-modify-write is atomic across
      // instances/processes sharing the file: no lost update.
      d.run('BEGIN IMMEDIATE');
      try {
        const r = d.query('SELECT value, expires_at FROM endgo_cache WHERE key = ?').get(key);
        const liveEntry = r && (r.expires_at === null || r.expires_at > nowMs) ? r : null;
        const base = liveEntry ? Number(liveEntry.value) : 0;
        if (!Number.isFinite(base)) throw new RangeError(`cannot increment non-numeric value at '${key}'`);
        const next = base + by;
        if (!Number.isFinite(next)) throw new RangeError(`increment overflow at '${key}'`);
        const exp = liveEntry ? liveEntry.expires_at : expiresAt;
        d.run('INSERT INTO endgo_cache(key,value,expires_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at',
          [key, String(next), exp]);
        d.run('COMMIT');
        return { value: String(next), expiresAt: exp };
      } catch (e) {
        try { d.run('ROLLBACK'); } catch { /* no transaction active */ }
        throw e;
      }
    },
    async apply(ops) {
      const d = await open();
      const tx = d.transaction((list: CacheOp[]) => {
        for (const op of list) {
          if (op.op === 'set') d.run('INSERT INTO endgo_cache(key,value,expires_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, expires_at=excluded.expires_at', [op.key, op.value, op.expiresAt]);
          else d.run('DELETE FROM endgo_cache WHERE key = ?', [op.key]);
        }
      });
      tx(ops);
    },
    async close() { db?.close(); db = undefined; },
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
      : 'per-instance only: other instances\' writes are invisible until restart/reload; no cross-instance coherence; increment is per-instance read-modify-write (cross-instance lost update)') + pendingWindow;

  const mem = await backing.load();
  let pending: CacheOp[] = [];
  // Latest unflushed op per key: pending-aware reads must never resurrect
  // a locally deleted/redeemed key from the backing (review hole 1).
  const pendingByKey = new Map<string, CacheOp>();
  let timer: any = null;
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
    timer.unref?.();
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

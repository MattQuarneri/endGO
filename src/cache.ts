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
  /** Declared durability, surfaced to the manifest. */
  readonly durability: string;
  load(): Promise<Map<string, CacheEntry>>;
  /** Point read for second-instance coherence (read-through on miss). */
  read?(key: string): Promise<CacheEntry | null>;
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
    kind: 'none', persistent: false, durability: 'ephemeral (per-instance memory only)',
    async load() { return new Map(); },
    async apply() {},
  };
}

export function appendLogBacking(path: string): CacheBacking {
  let fs: any;
  const getFs = async () => fs ??= await import('node:fs/promises').catch(() => {
    throw new CacheManifestError('append-log persistence', 'node:fs is unavailable on this runtime; use KV/Durable Object/snapshot backing.');
  });
  return {
    kind: 'append-log', persistent: true,
    durability: 'append-log replay on boot; torn final record discarded',
    async load() {
      const f = await getFs();
      const map = new Map<string, CacheEntry>();
      let text: string;
      try { text = await f.readFile(path, 'utf8'); } catch { return map; }
      for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        let op: CacheOp;
        try { op = JSON.parse(line); } catch { break; } // torn tail: stop, keep prior
        if (op.op === 'set') map.set(op.key, { value: op.value, expiresAt: op.expiresAt });
        else if (op.op === 'delete') map.delete(op.key);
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
      ({ Database } = await import('bun:sqlite'));
    } catch {
      throw new CacheManifestError('SQLite persistence', 'bun:sqlite is unavailable on this runtime; run on Bun/cloudland or declare KV/D1/snapshot backing.');
    }
    db = new Database(path);
    db.run('CREATE TABLE IF NOT EXISTS endgo_cache (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)');
    return db;
  };
  return {
    kind: 'sqlite', persistent: true, durability: 'SQLite row per entry; write-through is transactional',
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
  return {
    kind: 'snapshot-hooks', persistent: !!(hooks.onSnapshot || hooks.onWrite),
    durability: 'last-snapshot restore (S3-class); not transactional',
    async load() {
      const map = new Map<string, CacheEntry>();
      const raw = await hooks.onBoot?.();
      if (!raw) return map;
      for (const [k, e] of Object.entries(JSON.parse(raw) as Record<string, CacheEntry>)) map.set(k, e);
      return map;
    },
    async apply(ops) { await hooks.onWrite?.(ops); },
    async snapshot(entries) {
      await hooks.onSnapshot?.(JSON.stringify(Object.fromEntries(entries)));
    },
  };
}

export interface CacheOptions {
  backing: CacheBacking;
  writePolicy?: WritePolicy; // default 'through'
  flushMs?: number;          // 'back'/'behind' window, default 1000
  require?: { persistent?: boolean; fast?: boolean };
  now?: () => number;
}

export interface Cache {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, ttlSeconds?: number): Promise<void>;
  delete(key: string): Promise<void>;
  getAndDelete(key: string): Promise<string | null>;
  increment(key: string, by?: number, ttlSeconds?: number): Promise<number>;
  flush(): Promise<void>;
  close(): Promise<void>;
  readonly backing: CacheBacking;
  readonly writePolicy: WritePolicy;
}

export async function createCache(opts: CacheOptions): Promise<Cache> {
  const backing = opts.backing;
  const writePolicy = opts.writePolicy ?? 'through';
  const now = opts.now ?? Date.now;
  if (opts.require?.persistent && !backing.persistent)
    throw new CacheManifestError('persistent: true', `Backing '${backing.kind}' is ${backing.durability}. Declare append-log, SQLite, snapshot-hooks, KV, or Durable Object backing.`);
  if (writePolicy === 'behind' && !backing.snapshot && backing.kind !== 'snapshot-hooks')
    throw new CacheManifestError("writePolicy 'behind'", `Backing '${backing.kind}' offers no snapshot; use 'through'/'back' or snapshot-hooks backing.`);

  const mem = await backing.load();
  let pending: CacheOp[] = [];
  let timer: any = null;

  const live = (key: string): CacheEntry | null => {
    const e = mem.get(key);
    if (!e) return null;
    if (e.expiresAt !== null && e.expiresAt <= now()) { mem.delete(key); return null; }
    return e;
  };
  const flush = async () => {
    if (timer) { clearTimeout(timer); timer = null; }
    if (writePolicy === 'behind' && backing.snapshot) {
      for (const k of [...mem.keys()]) live(k);
      await backing.snapshot(mem);
      pending = [];
      return;
    }
    if (!pending.length) return;
    const ops = pending; pending = [];
    await backing.apply(ops);
  };
  const record = async (op: CacheOp) => {
    if (writePolicy === 'through') { await backing.apply([op]); return; }
    pending.push(op);
    if (!timer) {
      timer = setTimeout(() => { void flush(); }, opts.flushMs ?? 1000);
      timer.unref?.();
    }
  };

  return {
    backing, writePolicy,
    async get(key) {
      const e = live(key);
      if (e) return e.value;
      if (backing.read) { // second-instance coherence within window
        const r = await backing.read(key);
        if (r && (r.expiresAt === null || r.expiresAt > now())) { mem.set(key, r); return r.value; }
      }
      return null;
    },
    async set(key, value, ttlSeconds) {
      const expiresAt = ttlSeconds ? now() + ttlSeconds * 1000 : null;
      mem.set(key, { value, expiresAt });
      await record({ op: 'set', key, value, expiresAt });
    },
    async delete(key) {
      mem.delete(key);
      await record({ op: 'delete', key });
    },
    async getAndDelete(key) { // single-threaded critical section: atomic in-process
      const e = live(key);
      if (!e) return null;
      mem.delete(key);
      await record({ op: 'delete', key });
      return e.value;
    },
    async increment(key, by = 1, ttlSeconds) {
      const cur = live(key);
      const next = (cur ? Number(cur.value) || 0 : 0) + by;
      const expiresAt = cur?.expiresAt ?? (ttlSeconds ? now() + ttlSeconds * 1000 : null);
      mem.set(key, { value: String(next), expiresAt });
      await record({ op: 'set', key, value: String(next), expiresAt });
      return next;
    },
    flush,
    async close() { await flush(); await backing.close?.(); },
  };
}

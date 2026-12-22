// cloudC data-structure LEGO blocks: common composition style.
// Same pattern as src/cache.ts (cloudc-auth §12): declare intent,
// compose a backing, manifest honesty, fail closed on bad config.
// Every structure is snapshot/restore-able so it can persist via any
// Cache backing (append-log, SQLite, S3 hooks, KV) or source its
// state from wherever a snapshot string lives.

import type { Cache } from '../cache.js';

/** A composable structure: named kind + serializable state. */
export interface Structure<S> {
  readonly kind: string;
  snapshot(): S;
  restore(state: S): void;
}

export class StructureError extends Error {
  constructor(message: string) { super(message); this.name = 'StructureError'; }
}

/** Fail closed on config that cannot manifest the declared intention. */
export function requireFinite(name: string, v: number, opts: { min?: number; integer?: boolean } = {}): number {
  if (!Number.isFinite(v) || (opts.integer && !Number.isInteger(v)) || (opts.min !== undefined && v < opts.min))
    throw new StructureError(`Cannot manifest structure intention: ${name} must be ${opts.integer ? 'an integer' : 'finite'}${opts.min !== undefined ? ` >= ${opts.min}` : ''}, got ${v}. Declare a valid ${name}.`);
  return v;
}

/** Persist a structure's snapshot into a Cache under `key`. */
export async function persistToCache<S>(s: Structure<S>, cache: Cache, key: string, ttlSeconds?: number): Promise<void> {
  await cache.set(key, JSON.stringify({ kind: s.kind, state: s.snapshot() }), ttlSeconds);
}

/**
 * Source a structure's state from a Cache. Returns false when absent
 * (fresh start is the caller's declared choice, never silent data
 * invention); throws on kind mismatch — restoring a DAG snapshot into
 * an LRU must fail closed, not corrupt.
 */
export async function restoreFromCache<S>(s: Structure<S>, cache: Cache, key: string): Promise<boolean> {
  const raw = await cache.get(key);
  if (raw === null) return false;
  let parsed: any;
  try { parsed = JSON.parse(raw); } catch { throw new StructureError(`Snapshot at '${key}' is not valid JSON; refusing to restore ${s.kind} from corrupt state.`); }
  if (!parsed || parsed.kind !== s.kind)
    throw new StructureError(`Snapshot at '${key}' is kind '${parsed?.kind}', not '${s.kind}'; refusing cross-kind restore.`);
  s.restore(parsed.state as S);
  return true;
}

// LRU lookup table: capacity-bounded, optional per-entry ttl,
// persistence/sourcing via Cache backing (snapshot under a key).
import { StructureError, requireFinite, type Structure } from './common.js';
import type { Cache } from '../cache.js';
import { persistToCache, restoreFromCache } from './common.js';

export interface LruOptions {
  capacity: number;
  /** Default ttl for entries, seconds. Omit = no expiry. */
  ttlSeconds?: number;
  now?: () => number;
  /** Declared persistence: cache + key. persist()/hydrate() use it. */
  backing?: { cache: Cache; key: string };
}

interface Entry<V> { value: V; expiresAt: number | null }
export interface LruSnapshot<V> { entries: [string, Entry<V>][] } // LRU -> MRU order

export class LruTable<V = unknown> implements Structure<LruSnapshot<V>> {
  readonly kind = 'lru';
  private map = new Map<string, Entry<V>>();
  private capacity: number;
  private ttlMs: number | null;
  private now: () => number;
  private backing?: { cache: Cache; key: string };

  constructor(opts: LruOptions) {
    this.capacity = requireFinite('capacity', opts.capacity, { min: 1, integer: true });
    this.ttlMs = opts.ttlSeconds === undefined ? null
      : requireFinite('ttlSeconds', opts.ttlSeconds, { min: 0 }) * 1000;
    this.now = opts.now ?? Date.now;
    this.backing = opts.backing;
  }

  get size(): number { this.sweep(); return this.map.size; }

  get(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e) return undefined;
    if (e.expiresAt !== null && e.expiresAt <= this.now()) { this.map.delete(key); return undefined; }
    this.map.delete(key); this.map.set(key, e); // promote to MRU
    return e.value;
  }

  /** Peek without promoting (inspection, not use). */
  peek(key: string): V | undefined {
    const e = this.map.get(key);
    if (!e || (e.expiresAt !== null && e.expiresAt <= this.now())) return undefined;
    return e.value;
  }

  set(key: string, value: V, ttlSeconds?: number): void {
    const ttl = ttlSeconds === undefined ? this.ttlMs
      : requireFinite('ttlSeconds', ttlSeconds, { min: 0 }) * 1000;
    this.map.delete(key);
    this.map.set(key, { value, expiresAt: ttl === null ? null : this.now() + ttl });
    this.sweep();
    while (this.map.size > this.capacity) {
      const lru = this.map.keys().next().value as string;
      this.map.delete(lru);
    }
  }

  delete(key: string): boolean { return this.map.delete(key); }
  clear(): void { this.map.clear(); }
  /** Keys LRU -> MRU. */
  keys(): string[] { this.sweep(); return [...this.map.keys()]; }

  private sweep(): void {
    const t = this.now();
    for (const [k, e] of this.map) if (e.expiresAt !== null && e.expiresAt <= t) this.map.delete(k);
  }

  snapshot(): LruSnapshot<V> { this.sweep(); return { entries: [...this.map.entries()] }; }
  restore(state: LruSnapshot<V>): void {
    if (!state || !Array.isArray(state.entries)) throw new StructureError('LRU snapshot malformed: entries array required.');
    this.map = new Map(state.entries.slice(-this.capacity));
    this.sweep();
  }

  /** Persist state via declared Cache backing. */
  async persist(): Promise<void> {
    if (!this.backing) throw new StructureError('LRU persist() with no backing declared. Declare backing: {cache, key} or use snapshot()/persistToCache explicitly.');
    await persistToCache(this, this.backing.cache, this.backing.key);
  }
  /** Source state from declared Cache backing. False = nothing stored yet. */
  async hydrate(): Promise<boolean> {
    if (!this.backing) throw new StructureError('LRU hydrate() with no backing declared. Declare backing: {cache, key}.');
    return restoreFromCache(this, this.backing.cache, this.backing.key);
  }
  manifest(): { kind: string; capacity: number; ttlSeconds: number | null; persistent: boolean; durability: string } {
    return {
      kind: this.kind, capacity: this.capacity,
      ttlSeconds: this.ttlMs === null ? null : this.ttlMs / 1000,
      persistent: !!this.backing,
      durability: this.backing ? `snapshot via cache backing '${this.backing.cache.backing.kind}' at '${this.backing.key}'; last persist wins` : 'ephemeral (per-instance memory only)',
    };
  }
}

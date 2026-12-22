// BST ordered map: sorted keys, range queries. Plain (unbalanced)
// binary search tree — composition seam is the comparator; snapshot
// stores entries in-order and restore rebuilds balanced.
import { StructureError, type Structure } from './common.js';

export type Compare<K> = (a: K, b: K) => number;
export interface BstSnapshot<K, V> { entries: [K, V][] } // in-order

interface Node<K, V> { key: K; value: V; left: Node<K, V> | null; right: Node<K, V> | null }

export class BstMap<K, V> implements Structure<BstSnapshot<K, V>> {
  readonly kind = 'bst';
  private root: Node<K, V> | null = null;
  private count = 0;
  private cmp: Compare<K>;

  constructor(compare?: Compare<K>) {
    this.cmp = compare ?? ((a, b) => (a as any) < (b as any) ? -1 : (a as any) > (b as any) ? 1 : 0);
  }

  get size(): number { return this.count; }

  set(key: K, value: V): void {
    if (!this.root) { this.root = { key, value, left: null, right: null }; this.count++; return; }
    let cur = this.root;
    for (;;) {
      const c = this.cmp(key, cur.key);
      if (c === 0) { cur.value = value; return; }
      const side = c < 0 ? 'left' : 'right';
      if (!cur[side]) { cur[side] = { key, value, left: null, right: null }; this.count++; return; }
      cur = cur[side]!;
    }
  }

  get(key: K): V | undefined {
    let cur = this.root;
    while (cur) {
      const c = this.cmp(key, cur.key);
      if (c === 0) return cur.value;
      cur = c < 0 ? cur.left : cur.right;
    }
    return undefined;
  }
  has(key: K): boolean { return this.get(key) !== undefined; }

  delete(key: K): boolean {
    const del = (n: Node<K, V> | null): Node<K, V> | null => {
      if (!n) return null;
      const c = this.cmp(key, n.key);
      if (c < 0) n.left = del(n.left);
      else if (c > 0) n.right = del(n.right);
      else {
        this.count--;
        if (!n.left) return n.right;
        if (!n.right) return n.left;
        let succ = n.right; while (succ.left) succ = succ.left;
        n.key = succ.key; n.value = succ.value;
        this.count++; // successor removal below decrements again
        const saved = key; (key as any) = succ.key; n.right = del(n.right); (key as any) = saved;
      }
      return n;
    };
    const before = this.count;
    this.root = del(this.root);
    return this.count < before;
  }

  min(): [K, V] | undefined { let c = this.root; if (!c) return undefined; while (c.left) c = c.left; return [c.key, c.value]; }
  max(): [K, V] | undefined { let c = this.root; if (!c) return undefined; while (c.right) c = c.right; return [c.key, c.value]; }

  /** In-order entries, optionally bounded [lo, hi] inclusive. */
  range(lo?: K, hi?: K): [K, V][] {
    const out: [K, V][] = [];
    const walk = (n: Node<K, V> | null): void => {
      if (!n) return;
      if (lo === undefined || this.cmp(n.key, lo) > 0) walk(n.left);
      if ((lo === undefined || this.cmp(n.key, lo) >= 0) && (hi === undefined || this.cmp(n.key, hi) <= 0))
        out.push([n.key, n.value]);
      if (hi === undefined || this.cmp(n.key, hi) < 0) walk(n.right);
    };
    walk(this.root);
    return out;
  }
  keys(): K[] { return this.range().map(([k]) => k); }

  snapshot(): BstSnapshot<K, V> { return { entries: this.range() }; }
  restore(state: BstSnapshot<K, V>): void {
    if (!state || !Array.isArray(state.entries)) throw new StructureError('BST snapshot malformed: entries array required.');
    this.root = null; this.count = 0;
    // Rebuild balanced from sorted entries (median-first insert).
    const build = (lo: number, hi: number): void => {
      if (lo > hi) return;
      const mid = (lo + hi) >> 1;
      this.set(state.entries[mid][0], state.entries[mid][1]);
      build(lo, mid - 1); build(mid + 1, hi);
    };
    build(0, state.entries.length - 1);
  }
}

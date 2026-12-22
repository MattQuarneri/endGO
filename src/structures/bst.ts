// BST ordered map: sorted keys, range queries. Plain (unbalanced)
// binary search tree — composition seam is the comparator; snapshot
// stores entries in-order and restore rebuilds balanced.
// All traversals are iterative: a degenerate (sorted-insert) tree is
// a linked list, and recursion would stack-overflow on range/delete.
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

  /** NaN keys have no order: every comparison is false, so the tree
   *  would silently misplace them. Reject at every entry point. */
  private checkKey(key: K): void {
    if (typeof key === 'number' && Number.isNaN(key))
      throw new StructureError('BST key must not be NaN; NaN has no order in the tree.');
  }
  private compare(a: K, b: K): number {
    const c = this.cmp(a, b);
    if (!Number.isFinite(c))
      throw new StructureError(`BST comparator returned ${c}; comparisons must be finite or ordering is undefined.`);
    return c;
  }

  get size(): number { return this.count; }

  set(key: K, value: V): void {
    this.checkKey(key);
    if (!this.root) { this.root = { key, value, left: null, right: null }; this.count++; return; }
    let cur = this.root;
    for (;;) {
      const c = this.compare(key, cur.key);
      if (c === 0) { cur.value = value; return; }
      const side = c < 0 ? 'left' : 'right';
      if (!cur[side]) { cur[side] = { key, value, left: null, right: null }; this.count++; return; }
      cur = cur[side]!;
    }
  }

  get(key: K): V | undefined {
    this.checkKey(key);
    let cur = this.root;
    while (cur) {
      const c = this.compare(key, cur.key);
      if (c === 0) return cur.value;
      cur = c < 0 ? cur.left : cur.right;
    }
    return undefined;
  }

  /** Presence walk — not get() !== undefined, so a stored undefined
   *  value still counts as present. */
  has(key: K): boolean {
    this.checkKey(key);
    let cur = this.root;
    while (cur) {
      const c = this.compare(key, cur.key);
      if (c === 0) return true;
      cur = c < 0 ? cur.left : cur.right;
    }
    return false;
  }

  delete(key: K): boolean {
    this.checkKey(key);
    // Iterative: find node + parent without recursion.
    let parent: Node<K, V> | null = null;
    let cur = this.root;
    while (cur) {
      const c = this.compare(key, cur.key);
      if (c === 0) break;
      parent = cur;
      cur = c < 0 ? cur.left : cur.right;
    }
    if (!cur) return false;
    if (cur.left && cur.right) {
      // Two children: copy successor (min of right subtree) into cur,
      // then splice out the successor node (it has no left child).
      let succParent = cur;
      let succ = cur.right;
      while (succ.left) { succParent = succ; succ = succ.left; }
      cur.key = succ.key; cur.value = succ.value;
      if (succParent === cur) succParent.right = succ.right;
      else succParent.left = succ.right;
    } else {
      const child = cur.left ?? cur.right;
      if (!parent) this.root = child;
      else if (parent.left === cur) parent.left = child;
      else parent.right = child;
    }
    this.count--;
    return true;
  }

  min(): [K, V] | undefined { let c = this.root; if (!c) return undefined; while (c.left) c = c.left; return [c.key, c.value]; }
  max(): [K, V] | undefined { let c = this.root; if (!c) return undefined; while (c.right) c = c.right; return [c.key, c.value]; }

  /** In-order entries, optionally bounded [lo, hi] inclusive.
   *  Iterative with bound pruning; safe on degenerate trees. */
  range(lo?: K, hi?: K): [K, V][] {
    if (lo !== undefined) this.checkKey(lo);
    if (hi !== undefined) this.checkKey(hi);
    const out: [K, V][] = [];
    const stack: Node<K, V>[] = [];
    // Descend to the lower bound, stacking candidates >= lo.
    let cur = this.root;
    while (cur) {
      if (lo === undefined || this.compare(cur.key, lo) >= 0) { stack.push(cur); cur = cur.left; }
      else cur = cur.right;
    }
    while (stack.length) {
      const node = stack.pop()!;
      if (hi !== undefined && this.compare(node.key, hi) > 0) break; // in-order: rest are larger
      out.push([node.key, node.value]);
      // Successors: left spine of the right subtree (all > node >= lo).
      cur = node.right;
      while (cur) { stack.push(cur); cur = cur.left; }
    }
    return out;
  }
  keys(): K[] { return this.range().map(([k]) => k); }

  snapshot(): BstSnapshot<K, V> { return { entries: this.range() }; }
  restore(state: BstSnapshot<K, V>): void {
    if (!state || typeof state !== 'object' || !Array.isArray(state.entries))
      throw new StructureError('BST snapshot malformed: entries array required.');
    // Validate pairs, NaN keys, and strict in-order before building;
    // build into a fresh tree and swap only on success.
    const entries: [K, V][] = state.entries.map((pair, i) => {
      if (!Array.isArray(pair) || pair.length !== 2)
        throw new StructureError(`BST snapshot malformed: entry ${i} must be a [key, value] pair.`);
      this.checkKey(pair[0]);
      return [pair[0], pair[1]];
    });
    for (let i = 1; i < entries.length; i++)
      if (this.compare(entries[i - 1][0], entries[i][0]) >= 0)
        throw new StructureError('BST snapshot malformed: entries must be strictly increasing in-order (no duplicates).');
    const next = new BstMap<K, V>(this.cmp);
    // Rebuild balanced from sorted entries (median-first insert),
    // iterative over index ranges.
    const ranges: [number, number][] = [[0, entries.length - 1]];
    while (ranges.length) {
      const [lo, hi] = ranges.pop()!;
      if (lo > hi) continue;
      const mid = (lo + hi) >> 1;
      next.set(entries[mid][0], entries[mid][1]);
      ranges.push([lo, mid - 1], [mid + 1, hi]);
    }
    this.root = next.root; this.count = next.count;
  }
}

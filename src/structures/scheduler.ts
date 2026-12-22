// Scheduler: binary heap + FIFO queue composition. Priority first,
// then due time, then insertion order (the queue tie-break) — so
// equal-priority work is fair, and time-based due items surface via
// due(now) without scanning.
import { StructureError, requireFinite, type Structure } from './common.js';

export interface Scheduled<T> { id: string; priority: number; dueAt: number; seq: number; data?: T }
export interface SchedulerSnapshot<T> { items: Scheduled<T>[]; nextSeq: number }

export class Scheduler<T = unknown> implements Structure<SchedulerSnapshot<T>> {
  readonly kind = 'scheduler';
  private heap: Scheduled<T>[] = [];
  private nextSeq = 0;
  private now: () => number;

  constructor(opts: { now?: () => number } = {}) { this.now = opts.now ?? Date.now; }

  get size(): number { return this.heap.length; }

  /** Lower priority number = sooner. dueAt defaults to now (immediately due). */
  schedule(id: string, opts: { priority?: number; dueAt?: number; data?: T } = {}): Scheduled<T> {
    const item: Scheduled<T> = {
      id,
      priority: requireFinite('priority', opts.priority ?? 0),
      dueAt: requireFinite('dueAt', opts.dueAt ?? this.now()),
      seq: this.nextSeq++,
      data: opts.data,
    };
    this.heap.push(item); this.bubbleUp(this.heap.length - 1);
    return item;
  }

  private before(a: Scheduled<T>, b: Scheduled<T>): boolean {
    if (a.priority !== b.priority) return a.priority < b.priority;
    if (a.dueAt !== b.dueAt) return a.dueAt < b.dueAt;
    return a.seq < b.seq; // FIFO queue tie-break
  }
  private bubbleUp(i: number): void {
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (!this.before(this.heap[i], this.heap[p])) break;
      [this.heap[i], this.heap[p]] = [this.heap[p], this.heap[i]]; i = p;
    }
  }
  private sink(i: number): void {
    for (;;) {
      const l = 2 * i + 1, r = l + 1; let m = i;
      if (l < this.heap.length && this.before(this.heap[l], this.heap[m])) m = l;
      if (r < this.heap.length && this.before(this.heap[r], this.heap[m])) m = r;
      if (m === i) break;
      [this.heap[i], this.heap[m]] = [this.heap[m], this.heap[i]]; i = m;
    }
  }

  peek(): Scheduled<T> | undefined { return this.heap[0]; }

  /** Pop highest-priority item regardless of due time. */
  pop(): Scheduled<T> | undefined {
    if (!this.heap.length) return undefined;
    const top = this.heap[0];
    const last = this.heap.pop()!;
    if (this.heap.length) { this.heap[0] = last; this.sink(0); }
    return top;
  }

  /** Pop all items due at `now` (default: clock), in schedule order.
   *  Note: heap order is priority-first, so a high-priority future
   *  item does not block lower-priority due items — due() extracts
   *  every due item, sorted by (priority, dueAt, seq). */
  due(now: number = this.now()): Scheduled<T>[] {
    requireFinite('now', now);
    const ready = this.heap.filter(i => i.dueAt <= now)
      .sort((a, b) => this.before(a, b) ? -1 : 1);
    if (!ready.length) return [];
    const readySet = new Set(ready);
    this.heap = this.heap.filter(i => !readySet.has(i));
    for (let i = (this.heap.length >> 1) - 1; i >= 0; i--) this.sink(i); // re-heapify
    return ready;
  }

  /** Cancel by id; returns whether anything was removed. */
  cancel(id: string): boolean {
    const before = this.heap.length;
    this.heap = this.heap.filter(i => i.id !== id);
    if (this.heap.length === before) return false;
    for (let i = (this.heap.length >> 1) - 1; i >= 0; i--) this.sink(i);
    return true;
  }

  snapshot(): SchedulerSnapshot<T> {
    return { items: this.heap.map(i => ({ ...i })), nextSeq: this.nextSeq };
  }
  restore(state: SchedulerSnapshot<T>): void {
    if (!state || !Array.isArray(state.items)) throw new StructureError('Scheduler snapshot malformed: items array required.');
    this.heap = state.items.map(i => ({ ...i }));
    this.nextSeq = requireFinite('nextSeq', state.nextSeq ?? this.heap.length, { min: 0, integer: true });
    for (let i = (this.heap.length >> 1) - 1; i >= 0; i--) this.sink(i);
  }
}

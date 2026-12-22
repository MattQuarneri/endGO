// MinQueue: queue composed from two min-stacks. Each stack tracks
// its running minimum, so queue min() is O(1); enqueue/dequeue are
// amortized O(1). Windowing block: sliding-window minimum, rate
// windows, monotonic queues compose on top.
import { StructureError, type Structure } from './common.js';

class MinStack {
  items: { value: number; min: number }[] = [];
  push(v: number): void {
    const m = this.items.length ? Math.min(v, this.items[this.items.length - 1].min) : v;
    this.items.push({ value: v, min: m });
  }
  pop(): number | undefined { return this.items.pop()?.value; }
  peek(): number | undefined { return this.items[this.items.length - 1]?.value; }
  min(): number | undefined { return this.items[this.items.length - 1]?.min; }
  get size(): number { return this.items.length; }
}

export interface MinQueueSnapshot { values: number[] } // front -> back

export class MinQueue implements Structure<MinQueueSnapshot> {
  readonly kind = 'minqueue';
  private inbox = new MinStack();  // enqueue side
  private outbox = new MinStack(); // dequeue side

  get size(): number { return this.inbox.size + this.outbox.size; }

  enqueue(value: number): void {
    if (!Number.isFinite(value)) throw new StructureError(`MinQueue enqueue: value must be finite, got ${value}.`);
    this.inbox.push(value);
  }

  private shift(): void {
    if (this.outbox.size) return;
    let v: number | undefined;
    while ((v = this.inbox.pop()) !== undefined) this.outbox.push(v);
  }

  dequeue(): number | undefined { this.shift(); return this.outbox.pop(); }
  peek(): number | undefined { this.shift(); return this.outbox.peek(); }

  /** O(1): min of the two stack minima. */
  min(): number | undefined {
    const a = this.inbox.min(), b = this.outbox.min();
    if (a === undefined) return b;
    if (b === undefined) return a;
    return Math.min(a, b);
  }

  snapshot(): MinQueueSnapshot {
    // front->back = outbox reversed + inbox
    return { values: [...this.outbox.items.map(i => i.value).reverse(), ...this.inbox.items.map(i => i.value)] };
  }
  restore(state: MinQueueSnapshot): void {
    if (!state || typeof state !== 'object' || !Array.isArray(state.values))
      throw new StructureError('MinQueue snapshot malformed: values array required.');
    // Validate all values and build the replacement first; a failed
    // restore preserves the prior queue.
    for (const [i, v] of state.values.entries())
      if (!Number.isFinite(v))
        throw new StructureError(`MinQueue snapshot malformed: value ${i} must be finite, got ${v}.`);
    const inbox = new MinStack();
    for (const v of state.values) inbox.push(v);
    this.inbox = inbox; this.outbox = new MinStack();
  }
}

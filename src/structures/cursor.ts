// Cursor: sequence with a position, composed from left stack +
// right stack. Insert/delete/move at the cursor are O(1); the seam
// for editors, pagers, undo streams, workflow steppers.
import { StructureError, type Structure } from './common.js';

export interface CursorSnapshot<T> { left: T[]; right: T[] } // right is reversed (next item last)

export class Cursor<T> implements Structure<CursorSnapshot<T>> {
  readonly kind = 'cursor';
  private left: T[] = [];  // items before cursor, last = just before
  private right: T[] = []; // items after cursor, last = just after

  constructor(items: T[] = [], position = 0) {
    if (!Number.isInteger(position) || position < 0 || position > items.length)
      throw new StructureError(`Cursor position must be an integer in [0, ${items.length}], got ${position}.`);
    this.left = items.slice(0, position);
    this.right = items.slice(position).reverse();
  }

  get size(): number { return this.left.length + this.right.length; }
  get position(): number { return this.left.length; }
  /** Item just after the cursor. */
  peek(): T | undefined { return this.right[this.right.length - 1]; }
  /** Item just before the cursor. */
  peekBack(): T | undefined { return this.left[this.left.length - 1]; }

  insert(item: T): void { this.left.push(item); } // cursor advances past it
  /** Delete item after cursor; returns it. */
  delete(): T | undefined { return this.right.pop(); }
  /** Delete item before cursor (backspace); returns it. */
  deleteBack(): T | undefined { return this.left.pop(); }

  moveRight(): boolean {
    if (!this.right.length) return false;
    this.left.push(this.right.pop()!); return true;
  }
  moveLeft(): boolean {
    if (!this.left.length) return false;
    this.right.push(this.left.pop()!); return true;
  }
  moveToStart(): void { while (this.moveLeft()) {} }
  moveToEnd(): void { while (this.moveRight()) {} }

  toArray(): T[] { return [...this.left, ...[...this.right].reverse()]; }

  snapshot(): CursorSnapshot<T> { return { left: [...this.left], right: [...this.right] }; }
  restore(state: CursorSnapshot<T>): void {
    if (!state || typeof state !== 'object' || !Array.isArray(state.left) || !Array.isArray(state.right))
      throw new StructureError('Cursor snapshot malformed: left/right arrays required.');
    const left = [...state.left]; const right = [...state.right];
    this.left = left; this.right = right;
  }
}

// Idempotent DAG for workflows/processes: add/apply are safe to
// replay (same node/edge/step-state twice = same graph), cycles are
// rejected at edge-add time, step states drive ready-set computation.
import { StructureError, type Structure } from './common.js';

export type StepState = 'pending' | 'running' | 'done' | 'failed';
export interface DagNode<T = unknown> { id: string; data?: T; state: StepState }
export interface DagSnapshot<T = unknown> {
  nodes: DagNode<T>[];
  edges: [string, string][]; // [from, to]: from must finish before to
}

export class Dag<T = unknown> implements Structure<DagSnapshot<T>> {
  readonly kind = 'dag';
  private nodes = new Map<string, DagNode<T>>();
  private out = new Map<string, Set<string>>();
  private into = new Map<string, Set<string>>();

  /** Idempotent: re-adding an id keeps existing node (state preserved). */
  addNode(id: string, data?: T): DagNode<T> {
    let n = this.nodes.get(id);
    if (!n) {
      n = { id, data, state: 'pending' };
      this.nodes.set(id, n); this.out.set(id, new Set()); this.into.set(id, new Set());
    }
    return n;
  }

  /** Idempotent edge add; rejects unknown nodes and cycles. */
  addEdge(from: string, to: string): void {
    if (!this.nodes.has(from) || !this.nodes.has(to))
      throw new StructureError(`DAG edge ${from} -> ${to}: both nodes must exist (addNode first).`);
    if (this.out.get(from)!.has(to)) return; // replay is a no-op
    if (from === to || this.reaches(to, from))
      throw new StructureError(`DAG edge ${from} -> ${to} would create a cycle; rejected, graph unchanged.`);
    this.out.get(from)!.add(to); this.into.get(to)!.add(from);
  }

  private reaches(start: string, target: string): boolean {
    const seen = new Set<string>(); const stack = [start];
    while (stack.length) {
      const cur = stack.pop()!;
      if (cur === target) return true;
      if (seen.has(cur)) continue; seen.add(cur);
      for (const n of this.out.get(cur) ?? []) stack.push(n);
    }
    return false;
  }

  /** Idempotent step-state apply: setting the same state twice is a no-op.
   *  done/failed are terminal — replaying an older state cannot rewind. */
  applyState(id: string, state: StepState): StepState {
    const n = this.nodes.get(id);
    if (!n) throw new StructureError(`DAG applyState: unknown node '${id}'.`);
    if (n.state === state) return n.state;
    if (n.state === 'done' || n.state === 'failed') return n.state; // terminal, idempotent replay
    n.state = state;
    return n.state;
  }

  node(id: string): DagNode<T> | undefined { return this.nodes.get(id); }
  get size(): number { return this.nodes.size; }

  /** Kahn topological order (deterministic: insertion order tie-break). */
  topoOrder(): string[] {
    const indeg = new Map([...this.nodes.keys()].map(id => [id, this.into.get(id)!.size]));
    const queue = [...this.nodes.keys()].filter(id => indeg.get(id) === 0);
    const order: string[] = [];
    while (queue.length) {
      const cur = queue.shift()!;
      order.push(cur);
      for (const n of this.out.get(cur)!) {
        indeg.set(n, indeg.get(n)! - 1);
        if (indeg.get(n) === 0) queue.push(n);
      }
    }
    if (order.length !== this.nodes.size) throw new StructureError('DAG topoOrder: cycle present (invariant broken).');
    return order;
  }

  /** Steps runnable now: pending with all dependencies done. */
  ready(): string[] {
    return [...this.nodes.values()]
      .filter(n => n.state === 'pending' && [...this.into.get(n.id)!].every(d => this.nodes.get(d)!.state === 'done'))
      .map(n => n.id);
  }
  /** True when every step is done. */
  get complete(): boolean { return [...this.nodes.values()].every(n => n.state === 'done'); }

  snapshot(): DagSnapshot<T> {
    return {
      nodes: [...this.nodes.values()].map(n => ({ ...n })),
      edges: [...this.out.entries()].flatMap(([f, tos]) => [...tos].map(t => [f, t] as [string, string])),
    };
  }
  restore(state: DagSnapshot<T>): void {
    if (!state || !Array.isArray(state.nodes) || !Array.isArray(state.edges))
      throw new StructureError('DAG snapshot malformed: nodes/edges arrays required.');
    this.nodes.clear(); this.out.clear(); this.into.clear();
    for (const n of state.nodes) { const node = this.addNode(n.id, n.data); node.state = n.state; }
    for (const [f, t] of state.edges) this.addEdge(f, t); // cycle in snapshot fails closed
  }
}

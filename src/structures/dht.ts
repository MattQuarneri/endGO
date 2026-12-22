// Distributed hash table: interface + in-memory consistent-hash ring.
// The interface is the LEGO seam — a network DHT (Kademlia-class)
// implements the same get/put/delete + membership surface; the ring
// here is the single-process composition with honest limits declared.
import { StructureError, requireFinite, type Structure } from './common.js';

export interface Dht {
  readonly kind: string;
  put(key: string, value: string): Promise<void>;
  get(key: string): Promise<string | null>;
  delete(key: string): Promise<boolean>;
  /** Which node owns a key under current membership. */
  owner(key: string): string;
  join(nodeId: string): void;
  leave(nodeId: string): void;
  nodes(): string[];
}

/** FNV-1a 32-bit + murmur finalizer: deterministic across
 *  processes/runtimes, zero-dep. Finalizer matters: vnode names
 *  (n1#0..n1#63) cluster under raw FNV and break ring balance. */
export function hashKey(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  h ^= h >>> 16; h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13; h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

export interface DhtSnapshot { nodes: string[]; entries: [string, string][]; virtualNodes: number }

export class RingDht implements Dht, Structure<DhtSnapshot> {
  readonly kind = 'dht-ring';
  private ring: { hash: number; nodeId: string }[] = []; // sorted by hash
  private members = new Set<string>();
  private data = new Map<string, string>();
  private vnodes: number;

  constructor(opts: { nodes?: string[]; virtualNodes?: number } = {}) {
    this.vnodes = requireFinite('virtualNodes', opts.virtualNodes ?? 64, { min: 1, integer: true });
    for (const n of opts.nodes ?? []) this.join(n);
  }

  join(nodeId: string): void {
    if (this.members.has(nodeId)) return; // idempotent membership
    this.members.add(nodeId);
    for (let i = 0; i < this.vnodes; i++)
      this.ring.push({ hash: hashKey(`${nodeId}#${i}`), nodeId });
    this.ring.sort((a, b) => a.hash - b.hash);
  }

  leave(nodeId: string): void {
    if (!this.members.delete(nodeId)) return;
    this.ring = this.ring.filter(r => r.nodeId !== nodeId);
    // Data stays in the table; ownership re-maps to surviving nodes.
    // (A network DHT would hand off ranges here — declared limit.)
  }

  nodes(): string[] { return [...this.members]; }

  owner(key: string): string {
    if (!this.ring.length) throw new StructureError('DHT owner(): no nodes in ring. join() a node first — an ownerless key cannot be manifested.');
    const h = hashKey(key);
    let lo = 0, hi = this.ring.length - 1, ans = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (this.ring[mid].hash >= h) { ans = mid; hi = mid - 1; } else lo = mid + 1;
    }
    return this.ring[ans].nodeId;
  }

  async put(key: string, value: string): Promise<void> { this.owner(key); this.data.set(key, value); }
  async get(key: string): Promise<string | null> { this.owner(key); return this.data.get(key) ?? null; }
  async delete(key: string): Promise<boolean> { this.owner(key); return this.data.delete(key); }

  manifest(): { kind: string; nodes: number; virtualNodes: number; coherence: string } {
    return {
      kind: this.kind, nodes: this.members.size, virtualNodes: this.vnodes,
      coherence: 'single-process ring: ownership is consistent-hash placement; no replication, no network handoff on leave — declare a network Dht implementation for multi-instance use',
    };
  }

  snapshot(): DhtSnapshot {
    return { nodes: this.nodes(), entries: [...this.data.entries()], virtualNodes: this.vnodes };
  }
  restore(state: DhtSnapshot): void {
    if (!state || typeof state !== 'object' || !Array.isArray(state.nodes) || !Array.isArray(state.entries))
      throw new StructureError('DHT snapshot malformed: nodes/entries arrays required.');
    // Validate everything and build the replacement ring first; swap
    // only on success so a failed restore preserves prior membership/data.
    const vnodes = requireFinite('virtualNodes', state.virtualNodes ?? this.vnodes, { min: 1, integer: true });
    const members = new Set<string>();
    for (const [i, n] of state.nodes.entries()) {
      if (typeof n !== 'string')
        throw new StructureError(`DHT snapshot malformed: node ${i} must be a string id.`);
      if (members.has(n)) throw new StructureError(`DHT snapshot malformed: duplicate node '${n}'.`);
      members.add(n);
    }
    const data = new Map<string, string>();
    for (const [i, pair] of state.entries.entries()) {
      if (!Array.isArray(pair) || pair.length !== 2 || typeof pair[0] !== 'string' || typeof pair[1] !== 'string')
        throw new StructureError(`DHT snapshot malformed: entry ${i} must be a [key, value] string pair.`);
      if (data.has(pair[0])) throw new StructureError(`DHT snapshot malformed: duplicate key '${pair[0]}'.`);
      data.set(pair[0], pair[1]);
    }
    const ring: { hash: number; nodeId: string }[] = [];
    for (const n of members)
      for (let i = 0; i < vnodes; i++) ring.push({ hash: hashKey(`${n}#${i}`), nodeId: n });
    ring.sort((a, b) => a.hash - b.hash);
    this.members = members; this.ring = ring; this.data = data; this.vnodes = vnodes;
  }
}

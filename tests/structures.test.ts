import { describe, test, expect } from 'bun:test';
import { LruTable, Dag, RingDht, BstMap, MinQueue, Cursor, Scheduler,
  persistToCache, restoreFromCache, StructureError } from '../src/structures/index';
import { createCache, noneBacking, appendLogBacking } from '../src/cache';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

describe('LRU', () => {
  test('evicts least-recently-used, get promotes', () => {
    const l = new LruTable<string>({ capacity: 2 });
    l.set('a', '1'); l.set('b', '2');
    expect(l.get('a')).toBe('1'); // a now MRU
    l.set('c', '3');              // evicts b
    expect(l.peek('b')).toBeUndefined();
    expect(l.keys()).toEqual(['a', 'c']);
  });
  test('ttl expiry with injected clock', () => {
    let t = 0;
    const l = new LruTable<string>({ capacity: 10, ttlSeconds: 5, now: () => t });
    l.set('a', '1'); t = 6000;
    expect(l.get('a')).toBeUndefined();
    expect(l.size).toBe(0);
  });
  test('bad capacity fails closed', () => {
    expect(() => new LruTable({ capacity: NaN })).toThrow(StructureError);
    expect(() => new LruTable({ capacity: 0 })).toThrow(StructureError);
  });
  test('snapshot/restore roundtrip preserves order', () => {
    const l = new LruTable<number>({ capacity: 3 });
    l.set('a', 1); l.set('b', 2); l.get('a');
    const m = new LruTable<number>({ capacity: 3 });
    m.restore(JSON.parse(JSON.stringify(l.snapshot())));
    expect(m.keys()).toEqual(['b', 'a']);
    expect(m.get('b')).toBe(2);
  });
  test('persistence via cache backing: persist, new instance hydrates', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lru-'));
    const cache = await createCache({ backing: appendLogBacking(join(dir, 'c.log')) });
    const l = new LruTable<string>({ capacity: 5, backing: { cache, key: 'lru:main' } });
    l.set('x', '9'); l.set('y', '8');
    await l.persist();
    expect(l.manifest().persistent).toBe(true);
    const cache2 = await createCache({ backing: appendLogBacking(join(dir, 'c.log')) });
    const m = new LruTable<string>({ capacity: 5, backing: { cache: cache2, key: 'lru:main' } });
    expect(await m.hydrate()).toBe(true);
    expect(m.get('x')).toBe('9');
    expect(m.keys()).toEqual(['y', 'x']);
  });
  test('hydrate absent = false; cross-kind restore throws', async () => {
    const cache = await createCache({ backing: noneBacking() });
    const l = new LruTable({ capacity: 2, backing: { cache, key: 'k' } });
    expect(await l.hydrate()).toBe(false);
    const d = new Dag(); d.addNode('a');
    await persistToCache(d, cache, 'k');
    await expect(l.hydrate()).rejects.toThrow(StructureError);
  });
});

describe('DAG', () => {
  test('idempotent add/edge/apply, cycle rejected', () => {
    const d = new Dag();
    d.addNode('a'); d.addNode('b'); d.addNode('a'); // replay no-op
    d.addEdge('a', 'b'); d.addEdge('a', 'b');
    expect(() => d.addEdge('b', 'a')).toThrow(StructureError);
    expect(() => d.addEdge('a', 'a')).toThrow(StructureError);
    expect(d.topoOrder()).toEqual(['a', 'b']);
  });
  test('ready set + terminal states cannot rewind', () => {
    const d = new Dag();
    ['a', 'b', 'c'].forEach(id => d.addNode(id));
    d.addEdge('a', 'c'); d.addEdge('b', 'c');
    expect(d.ready().sort()).toEqual(['a', 'b']);
    d.applyState('a', 'done'); d.applyState('a', 'pending'); // replay cannot rewind
    expect(d.node('a')!.state).toBe('done');
    expect(d.ready()).toEqual(['b']);
    d.applyState('b', 'done');
    expect(d.ready()).toEqual(['c']);
    d.applyState('c', 'done');
    expect(d.complete).toBe(true);
  });
  test('snapshot/restore roundtrip incl. states', () => {
    const d = new Dag<string>();
    d.addNode('a', 'first'); d.addNode('b'); d.addEdge('a', 'b');
    d.applyState('a', 'done');
    const e = new Dag<string>();
    e.restore(JSON.parse(JSON.stringify(d.snapshot())));
    expect(e.topoOrder()).toEqual(['a', 'b']);
    expect(e.ready()).toEqual(['b']);
    expect(e.node('a')!.data).toBe('first');
  });
});

describe('DHT ring', () => {
  test('put/get/delete, owner stable, join/leave remaps minimally', async () => {
    const dht = new RingDht({ nodes: ['n1', 'n2', 'n3'] });
    for (let i = 0; i < 100; i++) await dht.put(`k${i}`, `v${i}`);
    for (let i = 0; i < 100; i++) expect(await dht.get(`k${i}`)).toBe(`v${i}`);
    const ownersBefore = Array.from({ length: 100 }, (_, i) => dht.owner(`k${i}`));
    dht.join('n4');
    const moved = ownersBefore.filter((o, i) => dht.owner(`k${i}`) !== o).length;
    expect(moved).toBeGreaterThan(0);
    expect(moved).toBeLessThan(60); // consistent hashing: minority moves
    dht.leave('n4');
    expect(Array.from({ length: 100 }, (_, i) => dht.owner(`k${i}`))).toEqual(ownersBefore);
    expect(await dht.delete('k0')).toBe(true);
    expect(await dht.get('k0')).toBeNull();
  });
  test('empty ring fails closed; snapshot roundtrip', async () => {
    const empty = new RingDht();
    await expect(empty.put('k', 'v')).rejects.toThrow(StructureError);
    const dht = new RingDht({ nodes: ['a', 'b'] });
    await dht.put('x', '1');
    const e = new RingDht();
    e.restore(JSON.parse(JSON.stringify(dht.snapshot())));
    expect(await e.get('x')).toBe('1');
    expect(e.owner('x')).toBe(dht.owner('x'));
  });
});

describe('BST', () => {
  test('ordered map, range, min/max, delete', () => {
    const b = new BstMap<number, string>();
    [5, 3, 8, 1, 4, 7, 9].forEach(k => b.set(k, `v${k}`));
    expect(b.keys()).toEqual([1, 3, 4, 5, 7, 8, 9]);
    expect(b.range(3, 7).map(([k]) => k)).toEqual([3, 4, 5, 7]);
    expect(b.min()).toEqual([1, 'v1']);
    expect(b.max()).toEqual([9, 'v9']);
    b.set(5, 'five'); expect(b.get(5)).toBe('five'); expect(b.size).toBe(7);
    expect(b.delete(5)).toBe(true);
    expect(b.keys()).toEqual([1, 3, 4, 7, 8, 9]);
    expect(b.delete(5)).toBe(false);
  });
  test('snapshot/restore roundtrip', () => {
    const b = new BstMap<string, number>();
    b.set('b', 2); b.set('a', 1); b.set('c', 3);
    const c = new BstMap<string, number>();
    c.restore(JSON.parse(JSON.stringify(b.snapshot())));
    expect(c.range()).toEqual([['a', 1], ['b', 2], ['c', 3]]);
  });
});

describe('MinQueue', () => {
  test('FIFO + O(1) min across shift boundary', () => {
    const q = new MinQueue();
    [3, 1, 4, 1, 5].forEach(v => q.enqueue(v));
    expect(q.min()).toBe(1);
    expect(q.dequeue()).toBe(3);
    expect(q.dequeue()).toBe(1);
    expect(q.min()).toBe(1);
    q.enqueue(0);
    expect(q.min()).toBe(0);
    expect([q.dequeue(), q.dequeue(), q.dequeue(), q.dequeue()]).toEqual([4, 1, 5, 0]);
    expect(q.min()).toBeUndefined();
  });
  test('snapshot/restore roundtrip', () => {
    const q = new MinQueue();
    [2, 7, 1].forEach(v => q.enqueue(v)); q.dequeue();
    const r = new MinQueue();
    r.restore(JSON.parse(JSON.stringify(q.snapshot())));
    expect(r.min()).toBe(1);
    expect([r.dequeue(), r.dequeue()]).toEqual([7, 1]);
  });
});

describe('Cursor', () => {
  test('insert/delete/move invariants', () => {
    const c = new Cursor(['a', 'c'], 1);
    c.insert('b');
    expect(c.toArray()).toEqual(['a', 'b', 'c']);
    expect(c.position).toBe(2);
    expect(c.peek()).toBe('c');
    expect(c.deleteBack()).toBe('b');
    expect(c.delete()).toBe('c');
    expect(c.toArray()).toEqual(['a']);
    expect(c.moveRight()).toBe(false);
    expect(c.moveLeft()).toBe(true);
    expect(c.peek()).toBe('a');
  });
  test('snapshot/restore roundtrip preserves position', () => {
    const c = new Cursor([1, 2, 3, 4], 2);
    const d = new Cursor<number>();
    d.restore(JSON.parse(JSON.stringify(c.snapshot())));
    expect(d.toArray()).toEqual([1, 2, 3, 4]);
    expect(d.position).toBe(2);
  });
});

describe('Scheduler', () => {
  test('priority, then dueAt, then FIFO', () => {
    const s = new Scheduler({ now: () => 1000 });
    s.schedule('low', { priority: 5 });
    s.schedule('high', { priority: 1 });
    s.schedule('mid-a', { priority: 3 });
    s.schedule('mid-b', { priority: 3 });
    expect([s.pop()!.id, s.pop()!.id, s.pop()!.id, s.pop()!.id])
      .toEqual(['high', 'mid-a', 'mid-b', 'low']);
  });
  test('due() extracts only due, future high-priority does not block', () => {
    const s = new Scheduler({ now: () => 1000 });
    s.schedule('future', { priority: 0, dueAt: 5000 });
    s.schedule('now-low', { priority: 9, dueAt: 900 });
    s.schedule('now-high', { priority: 1, dueAt: 800 });
    expect(s.due(1000).map(i => i.id)).toEqual(['now-high', 'now-low']);
    expect(s.size).toBe(1);
    expect(s.due(6000).map(i => i.id)).toEqual(['future']);
  });
  test('cancel + snapshot/restore roundtrip', () => {
    const s = new Scheduler<string>({ now: () => 0 });
    s.schedule('a', { priority: 2, data: 'A' });
    s.schedule('b', { priority: 1 });
    s.schedule('c', { priority: 3 });
    expect(s.cancel('b')).toBe(true);
    const r = new Scheduler<string>({ now: () => 0 });
    r.restore(JSON.parse(JSON.stringify(s.snapshot())));
    expect(r.pop()!.id).toBe('a');
    expect(r.pop()!.id).toBe('c');
    expect(() => s.schedule('x', { priority: NaN })).toThrow(StructureError);
  });
});

describe('composition via Cache', () => {
  test('any structure persists/sources through a Cache backing', async () => {
    const cache = await createCache({ backing: noneBacking() });
    const dag = new Dag(); dag.addNode('a'); dag.addNode('b'); dag.addEdge('a', 'b');
    await persistToCache(dag, cache, 'wf:1');
    const restored = new Dag();
    expect(await restoreFromCache(restored, cache, 'wf:1')).toBe(true);
    expect(restored.topoOrder()).toEqual(['a', 'b']);
    expect(await restoreFromCache(new Dag(), cache, 'absent')).toBe(false);
  });
});

describe('review gated holes: restore validation, copy-out, BST robustness', () => {
  test('failed LRU restore preserves prior table; snapshot entries are copies', () => {
    const l = new LruTable<string>({ capacity: 3 });
    l.set('a', '1'); l.set('b', '2');
    const snap = l.snapshot();
    snap.entries[0][1].expiresAt = 0; // mutating snapshot must not expire live entry
    snap.entries[0][0] = 'zzz';
    expect(l.get('a')).toBe('1');
    for (const bad of [
      { entries: [['x']] },
      { entries: [[42, { value: 'v', expiresAt: null }]] },
      { entries: [['x', null]] },
      { entries: [['x', { expiresAt: null }]] },
      { entries: [['x', { value: 'v', expiresAt: NaN }]] },
      { entries: [['x', { value: 'v', expiresAt: 'soon' }]] },
      { entries: [['x', { value: 'v', expiresAt: null }], ['x', { value: 'w', expiresAt: null }]] },
    ]) expect(() => l.restore(bad as any)).toThrow(StructureError);
    expect(l.keys()).toEqual(['b', 'a']); // untouched by every failed restore
    expect(l.peek('a')).toBe('1');
  });

  test('failed Scheduler restore preserves prior heap; nextSeq must exceed max seq', () => {
    const s = new Scheduler({ now: () => 0 });
    s.schedule('a', { priority: 1 }); s.schedule('b', { priority: 2 });
    for (const bad of [
      { items: [{ id: 'x', priority: NaN, dueAt: 0, seq: 5 }], nextSeq: 6 },
      { items: [{ id: 'x', priority: 1, dueAt: Infinity, seq: 5 }], nextSeq: 6 },
      { items: [{ id: 'x', priority: 1, dueAt: 0, seq: 1.5 }], nextSeq: 6 },
      { items: [{ id: 7, priority: 1, dueAt: 0, seq: 5 }], nextSeq: 6 },
      { items: [{ id: 'x', priority: 1, dueAt: 0, seq: 5 }, { id: 'y', priority: 1, dueAt: 0, seq: 5 }], nextSeq: 6 },
      { items: [{ id: 'x', priority: 1, dueAt: 0, seq: 5 }], nextSeq: 5 }, // collides with max seq
      { items: [{ id: 'x', priority: 1, dueAt: 0, seq: 5 }], nextSeq: NaN },
    ]) expect(() => s.restore(bad as any)).toThrow(StructureError);
    expect(s.size).toBe(2);
    expect(s.peek()!.id).toBe('a');
    expect(s.schedule('c', { priority: 3 }).seq).toBe(2); // nextSeq untouched
  });

  test('Scheduler copies on the way out (schedule/peek/pop/due)', () => {
    const s = new Scheduler({ now: () => 0 });
    const scheduled = s.schedule('a', { priority: 5, dueAt: 0 });
    scheduled.priority = -999; scheduled.id = 'hacked';
    s.schedule('b', { priority: 1, dueAt: 0 });
    const peeked = s.peek()!;
    peeked.priority = 999; peeked.id = 'hacked';
    expect(s.peek()!.id).toBe('b'); // heap order/id unaffected
    const popped = s.pop()!;
    popped.id = 'hacked';
    const due = s.due(0);
    expect(due.map(i => i.id)).toEqual(['a']);
    due[0].id = 'hacked';
    expect(s.size).toBe(0);
  });

  test('failed DAG restore preserves prior graph; dup ids and bad states rejected', () => {
    const d = new Dag();
    d.addNode('a'); d.addNode('b'); d.addEdge('a', 'b'); d.applyState('a', 'done');
    for (const bad of [
      { nodes: [{ id: 'x', state: 'bogus' }], edges: [] },
      { nodes: [{ id: 'x', state: 'pending' }, { id: 'x', state: 'done' }], edges: [] },
      { nodes: [{ id: 9, state: 'pending' }], edges: [] },
      { nodes: [{ id: 'x', state: 'pending' }], edges: [['x', 'ghost']] },
      { nodes: [{ id: 'x', state: 'pending' }, { id: 'y', state: 'pending' }], edges: [['x', 'y'], ['y', 'x']] },
      { nodes: [{ id: 'x', state: 'pending' }], edges: [['x']] },
    ]) expect(() => d.restore(bad as any)).toThrow(StructureError);
    expect(d.topoOrder()).toEqual(['a', 'b']);
    expect(d.node('a')!.state).toBe('done');
    expect(d.ready()).toEqual(['b']);
  });

  test('DAG copies on the way out; applyState runtime-validates', () => {
    const d = new Dag();
    const added = d.addNode('a');
    added.state = 'done'; added.id = 'hacked';
    expect(d.node('a')!.state).toBe('pending');
    const fetched = d.node('a')!;
    fetched.state = 'done';
    expect(d.node('a')!.state).toBe('pending');
    expect(d.complete).toBe(false);
    expect(() => d.applyState('a', 'bogus' as any)).toThrow(StructureError);
    expect(() => d.applyState('a', undefined as any)).toThrow(StructureError);
    expect(d.node('a')!.state).toBe('pending');
  });

  test('failed DHT restore preserves prior membership and data', async () => {
    const dht = new RingDht({ nodes: ['n1', 'n2'] });
    await dht.put('k', 'v');
    const ownerBefore = dht.owner('k');
    for (const bad of [
      { nodes: ['x', 'x'], entries: [], virtualNodes: 8 },
      { nodes: [42], entries: [], virtualNodes: 8 },
      { nodes: ['x'], entries: [['k']], virtualNodes: 8 },
      { nodes: ['x'], entries: [['k', 42]], virtualNodes: 8 },
      { nodes: ['x'], entries: [['k', '1'], ['k', '2']], virtualNodes: 8 },
      { nodes: ['x'], entries: [], virtualNodes: NaN },
      { nodes: ['x'], entries: [], virtualNodes: 0 },
    ]) expect(() => dht.restore(bad as any)).toThrow(StructureError);
    expect(dht.nodes()).toEqual(['n1', 'n2']);
    expect(dht.owner('k')).toBe(ownerBefore);
    expect(await dht.get('k')).toBe('v');
  });

  test('failed BST/MinQueue/Cursor restore preserves prior state', () => {
    const b = new BstMap<number, string>();
    b.set(1, 'a'); b.set(2, 'b');
    for (const bad of [
      { entries: [[3]] },
      { entries: [[NaN, 'x']] },
      { entries: [[3, 'x'], [3, 'y']] },
      { entries: [[3, 'x'], [2, 'y']] },
    ]) expect(() => b.restore(bad as any)).toThrow(StructureError);
    expect(b.range()).toEqual([[1, 'a'], [2, 'b']]);

    const q = new MinQueue();
    q.enqueue(3); q.enqueue(1);
    expect(() => q.restore({ values: [2, NaN] })).toThrow(StructureError);
    expect(() => q.restore({ values: ['x' as any] })).toThrow(StructureError);
    expect(q.min()).toBe(1);
    expect([q.dequeue(), q.dequeue()]).toEqual([3, 1]);

    const c = new Cursor([1, 2, 3], 1);
    expect(() => c.restore({ left: [9], right: 'nope' as any })).toThrow(StructureError);
    expect(c.toArray()).toEqual([1, 2, 3]);
    expect(c.position).toBe(1);
  });

  test('BST has() walks (stored undefined present); NaN keys rejected everywhere', () => {
    const b = new BstMap<number, string | undefined>();
    b.set(1, undefined); b.set(2, 'b');
    expect(b.has(1)).toBe(true);
    expect(b.get(1)).toBeUndefined();
    expect(b.has(3)).toBe(false);
    expect(() => b.set(NaN, 'x')).toThrow(StructureError);
    expect(() => b.get(NaN)).toThrow(StructureError);
    expect(() => b.has(NaN)).toThrow(StructureError);
    expect(() => b.delete(NaN)).toThrow(StructureError);
    expect(() => b.range(NaN)).toThrow(StructureError);
    expect(() => b.range(0, NaN)).toThrow(StructureError);
    expect(b.keys()).toEqual([1, 2]);
  });

  test('BST range/delete iterative on degenerate sorted-insert tree', () => {
    const b = new BstMap<number, number>();
    const n = 10000;
    for (let i = 0; i < n; i++) b.set(i, i * 2); // degenerate right spine
    expect(b.range(9990).map(([k]) => k)).toEqual([9990, 9991, 9992, 9993, 9994, 9995, 9996, 9997, 9998, 9999]);
    expect(b.range(2, 4).map(([k]) => k)).toEqual([2, 3, 4]);
    expect(b.delete(0)).toBe(true);
    expect(b.delete(5000)).toBe(true);
    expect(b.delete(n - 1)).toBe(true);
    expect(b.size).toBe(n - 3);
    expect(b.min()![0]).toBe(1);
    expect(b.max()![0]).toBe(n - 2);
    expect(b.has(5000)).toBe(false);
  });

  test('BST delete two-children successor splice, range bounds exact', () => {
    const b = new BstMap<number, string>();
    [5, 3, 8, 1, 4, 7, 9, 6].forEach(k => b.set(k, `v${k}`));
    expect(b.range(5, 5)).toEqual([[5, 'v5']]);
    expect(b.range(6, 6)).toEqual([[6, 'v6']]);
    expect(b.delete(5)).toBe(true); // successor 6 spliced
    expect(b.keys()).toEqual([1, 3, 4, 6, 7, 8, 9]);
    expect(b.get(6)).toBe('v6');
    expect(b.delete(8)).toBe(true);
    expect(b.keys()).toEqual([1, 3, 4, 6, 7, 9]);
  });
});

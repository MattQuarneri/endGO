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

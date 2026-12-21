import { describe, test, expect } from 'bun:test';
import { mkdtempSync, appendFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createCache, noneBacking, appendLogBacking, sqliteBacking, snapshotHooksBacking,
  CacheManifestError,
} from '../src/cache.ts';

const tmp = () => mkdtempSync(join(tmpdir(), 'endgo-cache-'));
let now = 1_000_000;
const clock = () => now;

describe('conf-cache-backings: memory tier', () => {
  test('get/set/delete, ttl enforced on read', async () => {
    now = 1_000_000;
    const c = await createCache({ backing: noneBacking(), now: clock });
    await c.set('a', '1', 10);
    expect(await c.get('a')).toBe('1');
    now += 11_000;
    expect(await c.get('a')).toBeNull();
    await c.set('b', '2');
    await c.delete('b');
    expect(await c.get('b')).toBeNull();
    await c.close();
  });

  test('atomic getAndDelete and increment', async () => {
    const c = await createCache({ backing: noneBacking(), now: clock });
    await c.set('k', 'v');
    expect(await c.getAndDelete('k')).toBe('v');
    expect(await c.getAndDelete('k')).toBeNull();
    expect(await c.increment('n')).toBe(1);
    expect(await c.increment('n', 5)).toBe(6);
    await c.close();
  });
});

describe('conf-cache-backings: append-log', () => {
  test('restart recovery; torn tail recovered', async () => {
    const path = join(tmp(), 'cache.log');
    let c = await createCache({ backing: appendLogBacking(path), now: clock });
    await c.set('a', '1');
    await c.set('b', '2');
    await c.delete('b');
    await c.close();
    // simulate torn final write
    appendFileSync(path, '{"op":"set","key":"c","val');
    c = await createCache({ backing: appendLogBacking(path), now: clock });
    expect(await c.get('a')).toBe('1');
    expect(await c.get('b')).toBeNull();
    expect(await c.get('c')).toBeNull();
    await c.close();
  });
});

describe('conf-cache-backings: sqlite', () => {
  test('restart recovery', async () => {
    const path = join(tmp(), 'cache.db');
    let c = await createCache({ backing: sqliteBacking(path), now: clock });
    await c.set('a', '1');
    await c.close();
    c = await createCache({ backing: sqliteBacking(path), now: clock });
    expect(await c.get('a')).toBe('1');
    await c.close();
  });
});

describe('conf-cache-backings: snapshot hooks', () => {
  test('onBoot hydrates, onSnapshot persists (behind)', async () => {
    let stored: string | null = null;
    const hooks = () => snapshotHooksBacking({
      onBoot: async () => stored,
      onSnapshot: async (s: string) => { stored = s; },
    });
    let c = await createCache({ backing: hooks(), writePolicy: 'behind', now: clock });
    await c.set('a', '1');
    await c.flush();
    expect(stored).not.toBeNull();
    await c.close();
    c = await createCache({ backing: hooks(), writePolicy: 'behind', now: clock });
    expect(await c.get('a')).toBe('1');
    await c.close();
  });
});

describe('conf-cache-write-policy', () => {
  test('through: durable before set resolves', async () => {
    const path = join(tmp(), 'c.log');
    const c = await createCache({ backing: appendLogBacking(path), writePolicy: 'through', now: clock });
    await c.set('a', '1');
    const c2 = await createCache({ backing: appendLogBacking(path), now: clock });
    expect(await c2.get('a')).toBe('1');
    await c.close(); await c2.close();
  });

  test('back: not durable until flush window', async () => {
    const path = join(tmp(), 'c.log');
    const c = await createCache({ backing: appendLogBacking(path), writePolicy: 'back', flushMs: 60_000, now: clock });
    await c.set('a', '1');
    expect(existsSync(path) ? await (await createCache({ backing: appendLogBacking(path), now: clock })).get('a') : null).toBeNull();
    await c.flush();
    const c2 = await createCache({ backing: appendLogBacking(path), now: clock });
    expect(await c2.get('a')).toBe('1');
    await c.close(); await c2.close();
  });

  test('second instance coherent within window (shared backing, through)', async () => {
    const path = join(tmp(), 'c.db');
    const a = await createCache({ backing: sqliteBacking(path), writePolicy: 'through', now: clock });
    const b = await createCache({ backing: sqliteBacking(path), writePolicy: 'through', now: clock });
    await a.set('x', '9');
    expect(await b.get('x')).toBe('9'); // read-through on miss
    await a.close(); await b.close();
  });
});

describe('manifest boot errors', () => {
  test('persistent required but backing none -> guidance error', async () => {
    await expect(createCache({ backing: noneBacking(), require: { persistent: true } }))
      .rejects.toBeInstanceOf(CacheManifestError);
    try {
      await createCache({ backing: noneBacking(), require: { persistent: true } });
    } catch (e: any) {
      expect(e.message).toContain('manifesting the intention');
      expect(e.message).toContain('persistent');
    }
  });
});

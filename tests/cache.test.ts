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

describe('review hole 1: pending-aware get (back + sqlite)', () => {
  test('delete does not resurrect same-instance, before or after flush', async () => {
    const path = join(tmp(), 'c.db');
    const c = await createCache({ backing: sqliteBacking(path), writePolicy: 'back', flushMs: 60_000, now: clock });
    await c.set('sess', '1');
    await c.flush();
    await c.delete('sess');
    expect(await c.get('sess')).toBeNull(); // tombstone beats read-through
    await c.flush();
    expect(await c.get('sess')).toBeNull();
    await c.close();
  });

  test('redeemed OTP (getAndDelete) is not reusable', async () => {
    const path = join(tmp(), 'c.db');
    const c = await createCache({ backing: sqliteBacking(path), writePolicy: 'back', flushMs: 60_000, now: clock });
    await c.set('otp', '123456');
    await c.flush();
    expect(await c.getAndDelete('otp')).toBe('123456');
    expect(await c.get('otp')).toBeNull();
    expect(await c.getAndDelete('otp')).toBeNull();
    await c.flush();
    expect(await c.getAndDelete('otp')).toBeNull();
    await c.close();
  });

  test('getAndDelete redeems backing-only key; cross-instance single winner (sqlite take)', async () => {
    const path = join(tmp(), 'c.db');
    const a = await createCache({ backing: sqliteBacking(path), now: clock });
    const b = await createCache({ backing: sqliteBacking(path), now: clock });
    await a.set('otp', 'x');
    // b never cached it; backing-only redeem must work and delete
    const [r1, r2] = await Promise.all([a.getAndDelete('otp'), b.getAndDelete('otp')]);
    expect([r1, r2].filter(v => v === 'x').length).toBe(1);
    expect(await b.get('otp')).toBeNull();
    await a.close(); await b.close();
  });
});

describe('review hole 2: coherence declared; coherentReads option', () => {
  test('miss-only stale window is declared in manifest', async () => {
    const path = join(tmp(), 'c.db');
    const c = await createCache({ backing: sqliteBacking(path), now: clock });
    expect(c.manifest().coherence).toContain('miss-only');
    expect(c.manifest().coherence).toContain('stale');
    await c.close();
    const n = await createCache({ backing: noneBacking(), now: clock });
    expect(n.manifest().coherence).toContain('per-instance only');
    await n.close();
  });

  test('coherentReads sees second-instance update and delete of cached key', async () => {
    const path = join(tmp(), 'c.db');
    const a = await createCache({ backing: sqliteBacking(path), now: clock });
    const b = await createCache({ backing: sqliteBacking(path), coherentReads: true, now: clock });
    await a.set('k', '1');
    expect(await b.get('k')).toBe('1');
    await a.set('k', '2');
    expect(await b.get('k')).toBe('2'); // not stale
    await a.delete('k');
    expect(await b.get('k')).toBeNull(); // revocation seen
    expect(b.manifest().coherence).toContain('coherent point-read');
    await a.close(); await b.close();
  });

  test('coherentReads without point-read backing fails boot with guidance', async () => {
    await expect(createCache({ backing: noneBacking(), coherentReads: true }))
      .rejects.toBeInstanceOf(CacheManifestError);
  });
});

describe('review hole 3: manifest validation', () => {
  const hooks = (h: any) => snapshotHooksBacking(h);
  test('snapshot hooks: incomplete combos cannot claim persistent', async () => {
    const stored = { v: null as string | null };
    // onWrite-only: nothing restored on restart
    await expect(createCache({ backing: hooks({ onWrite: async () => {} }), require: { persistent: true } }))
      .rejects.toBeInstanceOf(CacheManifestError);
    // onSnapshot-only + through: writes persist nothing
    await expect(createCache({
      backing: hooks({ onBoot: async () => stored.v, onSnapshot: async (s: string) => { stored.v = s; } }),
      writePolicy: 'through', require: { persistent: true },
    })).rejects.toBeInstanceOf(CacheManifestError);
    // behind + onWrite-only: snapshot persists nothing
    await expect(createCache({
      backing: hooks({ onBoot: async () => stored.v, onWrite: async () => {} }),
      writePolicy: 'behind', require: { persistent: true },
    })).rejects.toBeInstanceOf(CacheManifestError);
    // behind without onSnapshot fails even without require (silent loss)
    await expect(createCache({
      backing: hooks({ onBoot: async () => null, onWrite: async () => {} }),
      writePolicy: 'behind',
    })).rejects.toBeInstanceOf(CacheManifestError);
    // valid combo boots: onBoot + onWrite, through
    const ok = await createCache({
      backing: hooks({ onBoot: async () => stored.v, onWrite: async () => {} }),
      writePolicy: 'through', require: { persistent: true }, now: clock,
    });
    expect(ok.manifest().persistent).toBe(true);
    await ok.close();
  });

  test('require fast checked against backing declaration', async () => {
    const slow: any = { kind: 'remote', persistent: true, fast: false, durability: 'remote only',
      load: async () => new Map(), apply: async () => {} };
    await expect(createCache({ backing: slow, require: { fast: true } }))
      .rejects.toBeInstanceOf(CacheManifestError);
  });

  test('append-log bad path fails at boot, not first write', async () => {
    const bad = join(tmp(), 'no-such-dir', 'cache.log');
    await expect(createCache({ backing: appendLogBacking(bad), require: { persistent: true } }))
      .rejects.toBeInstanceOf(CacheManifestError);
  });
});

describe('review hole 4: write failures never silently drop/diverge', () => {
  const flaky = (failures: number) => {
    const state = { ops: [] as any[], left: failures };
    return { state, backing: {
      kind: 'flaky', persistent: true, fast: true, durability: 'test',
      load: async () => new Map(),
      apply: async (ops: any[]) => {
        if (state.left-- > 0) throw new Error('backing down');
        state.ops.push(...ops);
      },
    } as any };
  };

  test('back flush failure surfaces, retains ops, retry persists', async () => {
    const { state, backing } = flaky(1);
    const c = await createCache({ backing, writePolicy: 'back', flushMs: 60_000, now: clock });
    await c.set('a', '1');
    await expect(c.flush()).rejects.toThrow('backing down');
    expect(state.ops.length).toBe(0);
    await c.flush(); // retry: retained op lands
    expect(state.ops).toEqual([{ op: 'set', key: 'a', value: '1', expiresAt: null }]);
    await c.close();
  });

  test('timer flush failure retries instead of dropping', async () => {
    const { state, backing } = flaky(1);
    const c = await createCache({ backing, writePolicy: 'back', flushMs: 10, now: clock });
    await c.set('a', '1');
    await new Promise(r => setTimeout(r, 120));
    expect(state.ops.length).toBe(1);
    await c.close();
  });

  test('through write failure: error propagates, memory unchanged', async () => {
    const { backing } = flaky(1);
    const c = await createCache({ backing, writePolicy: 'through', now: clock });
    await expect(c.set('a', '1')).rejects.toThrow('backing down');
    expect(await c.get('a')).toBeNull(); // no silent divergence
    await c.set('a', '1');
    expect(await c.get('a')).toBe('1');
    await c.close();
  });

  test('close failure retains ops; second close succeeds after recovery', async () => {
    const { state, backing } = flaky(1);
    const c = await createCache({ backing, writePolicy: 'back', flushMs: 60_000, now: clock });
    await c.set('a', '1');
    await expect(c.close()).rejects.toThrow('backing down');
    await c.close();
    expect(state.ops.length).toBe(1);
  });
});

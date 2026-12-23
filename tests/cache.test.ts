import { describe, test, expect } from 'bun:test';
import { mkdtempSync, appendFileSync, existsSync, writeFileSync } from 'node:fs';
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

describe('review C1: coherentReads covers getAndDelete and increment', () => {
  test('external delete then coherent getAndDelete is null (no double-redeem)', async () => {
    const path = join(tmp(), 'c.db');
    const a = await createCache({ backing: sqliteBacking(path), now: clock });
    const b = await createCache({ backing: sqliteBacking(path), coherentReads: true, now: clock });
    await a.set('otp', '123456');
    expect(await b.get('otp')).toBe('123456'); // b now caches it
    await a.delete('otp'); // redeemed/revoked elsewhere
    expect(await b.getAndDelete('otp')).toBeNull(); // not the stale copy
    expect(await b.get('otp')).toBeNull();
    expect(await b.getAndDelete('otp')).toBeNull();
    expect(b.manifest().coherence).toContain('getAndDelete');
    expect(b.manifest().coherence).toContain('increment');
    await a.close(); await b.close();
  });

  test('external update then coherent getAndDelete returns new value once', async () => {
    const path = join(tmp(), 'c.db');
    const a = await createCache({ backing: sqliteBacking(path), now: clock });
    const b = await createCache({ backing: sqliteBacking(path), coherentReads: true, now: clock });
    await a.set('otp', 'old');
    expect(await b.get('otp')).toBe('old'); // b caches the old value
    await a.set('otp', 'new');
    expect(await b.getAndDelete('otp')).toBe('new'); // backing value, not stale
    expect(await b.getAndDelete('otp')).toBeNull(); // exactly once
    const c = await createCache({ backing: sqliteBacking(path), now: clock });
    expect(await c.get('otp')).toBeNull(); // deleted from backing too
    await a.close(); await b.close(); await c.close();
  });

  test('external set 99 then coherent increment is 100; external delete resets base', async () => {
    const path = join(tmp(), 'c.db');
    const a = await createCache({ backing: sqliteBacking(path), now: clock });
    const b = await createCache({ backing: sqliteBacking(path), coherentReads: true, now: clock });
    await a.set('n', '5');
    expect(await b.get('n')).toBe('5'); // b caches stale base 5
    await a.set('n', '99');
    expect(await b.increment('n')).toBe(100); // not 6: no clobber
    expect(await b.get('n')).toBe('100');
    await a.delete('n');
    expect(await b.increment('n')).toBe(1); // backing absent: base 0, stale evicted
    await a.close(); await b.close();
  });

  test('non-coherent behavior unchanged: stale redeem and stale counter base', async () => {
    const path = join(tmp(), 'c.db');
    const a = await createCache({ backing: sqliteBacking(path), now: clock });
    const b = await createCache({ backing: sqliteBacking(path), now: clock }); // miss-only
    await a.set('otp', 'old');
    expect(await b.get('otp')).toBe('old');
    await a.set('otp', 'new');
    expect(await b.getAndDelete('otp')).toBe('old'); // declared stale window
    await a.set('n', '5');
    expect(await b.get('n')).toBe('5');
    await a.set('n', '99');
    expect(await b.increment('n')).toBe(6); // declared stale base
    await a.close(); await b.close();
  });

  test('pending local op wins over coherent backing consult', async () => {
    const path = join(tmp(), 'c.db');
    const a = await createCache({ backing: sqliteBacking(path), now: clock });
    const b = await createCache({
      backing: sqliteBacking(path), coherentReads: true,
      writePolicy: 'back', flushMs: 60_000, now: clock,
    });
    await a.set('otp', 'ext');
    await b.set('otp', 'local'); // pending, unflushed
    expect(await b.getAndDelete('otp')).toBe('local');
    await b.set('n', '5'); // pending
    await a.set('n', '99');
    expect(await b.increment('n')).toBe(6); // pending base wins until flush
    await a.set('t', 'ext');
    await b.delete('t'); // pending tombstone
    await a.set('t', 'ext2');
    expect(await b.getAndDelete('t')).toBeNull();
    await b.flush();
    const c = await createCache({ backing: sqliteBacking(path), now: clock });
    expect(await c.get('otp')).toBeNull();
    expect(await c.get('n')).toBe('6');
    expect(await c.get('t')).toBeNull();
    await a.close(); await b.close(); await c.close();
  });

  test('coherent redeem via point-read + delete when backing has no take', async () => {
    const shared = new Map<string, { value: string; expiresAt: number | null }>();
    const backing = () => ({
      kind: 'shared-map', persistent: true, fast: true, durability: 'test',
      load: async () => new Map([...shared].map(([k, e]) => [k, { ...e }])),
      read: async (key: string) => {
        const e = shared.get(key);
        return e ? { ...e } : null;
      },
      // deliberately no take(): redeem must point-read, then delete
      apply: async (ops: any[]) => {
        for (const op of ops) {
          if (op.op === 'set') shared.set(op.key, { value: op.value, expiresAt: op.expiresAt });
          else shared.delete(op.key);
        }
      },
    } as any);
    const a = await createCache({ backing: backing(), now: clock });
    const b = await createCache({ backing: backing(), coherentReads: true, now: clock });
    await a.set('otp', 'old');
    expect(await b.get('otp')).toBe('old');
    await a.delete('otp');
    expect(await b.getAndDelete('otp')).toBeNull(); // externally deleted
    await a.set('otp', 'new');
    expect(await b.get('otp')).toBe('new');
    await a.set('otp', 'newer');
    expect(await b.getAndDelete('otp')).toBe('newer'); // backing value
    expect(shared.has('otp')).toBe(false); // and deleted from backing
    expect(await b.getAndDelete('otp')).toBeNull();
    await a.close(); await b.close();
  });
});

describe('review C2: snapshot load validates entry shape', () => {
  test('shape-invalid entries are skipped, valid entries load', async () => {
    now = 1_000_000;
    const stored = JSON.stringify({
      good: { value: '1', expiresAt: null },
      goodTtl: { value: '2', expiresAt: now + 60_000 },
      badValue: { value: 42, expiresAt: null },
      noExpiry: { value: 'x' },
      strExpiry: { value: 'x', expiresAt: 'never' },
      nullEntry: null,
      strEntry: 'garbage',
    });
    const c = await createCache({
      backing: snapshotHooksBacking({
        onBoot: async () => stored,
        onWrite: async () => {},
      }),
      writePolicy: 'through', now: clock,
    });
    expect(await c.get('good')).toBe('1');
    expect(await c.get('goodTtl')).toBe('2');
    expect(await c.get('badValue')).toBeNull();
    expect(await c.get('noExpiry')).toBeNull(); // not immortal garbage
    expect(await c.get('strExpiry')).toBeNull();
    expect(await c.get('nullEntry')).toBeNull();
    expect(await c.get('strEntry')).toBeNull();
    expect(await c.increment('noExpiry')).toBe(1); // skipped, so base 0
    await c.close();
  });
});

describe('re-review: atomic increment + coherence honesty', () => {
  test('coherent sqlite increment is atomic across instances: no lost update', async () => {
    const path = join(tmp(), 'c.db');
    const a = await createCache({ backing: sqliteBacking(path), coherentReads: true, now: clock });
    const b = await createCache({ backing: sqliteBacking(path), coherentReads: true, now: clock });
    await Promise.all([
      ...Array.from({ length: 25 }, () => a.increment('n')),
      ...Array.from({ length: 25 }, () => b.increment('n')),
    ]);
    expect(await a.get('n')).toBe('50');
    expect(a.manifest().coherence).toContain('atomic backing increment');
    await a.close(); await b.close();
  });

  test('coherent increment on non-numeric backing value rejects, value unchanged', async () => {
    const path = join(tmp(), 'c.db');
    const a = await createCache({ backing: sqliteBacking(path), coherentReads: true, now: clock });
    await a.set('n', 'abc');
    await expect(a.increment('n')).rejects.toThrow(/non-numeric/);
    expect(await a.get('n')).toBe('abc');
    await a.close();
  });

  test('back-policy coherence declares pending double-redeem window', async () => {
    const path = join(tmp(), 'c.db');
    const back = await createCache({
      backing: sqliteBacking(path), writePolicy: 'back', flushMs: 60_000, coherentReads: true, now: clock,
    });
    expect(back.manifest().coherence).toContain('double-redeem');
    expect(back.manifest().coherence).toContain('pending');
    const through = await createCache({ backing: sqliteBacking(path), coherentReads: true, now: clock });
    expect(through.manifest().coherence).not.toContain('double-redeem');
    await back.close(); await through.close();
  });

  test('coherent increment without atomic backing declares lost-update window', async () => {
    const store = new Map<string, { value: string; expiresAt: number | null }>();
    const backing = {
      kind: 'point-read-only', persistent: true, durability: 'test',
      async load() { return new Map(store); },
      async read(key: string) { return store.get(key) ?? null; },
      async apply(ops: { op: string; key: string; value?: string; expiresAt?: number | null }[]) {
        for (const op of ops) {
          if (op.op === 'set') store.set(op.key, { value: op.value!, expiresAt: op.expiresAt ?? null });
          else store.delete(op.key);
        }
      },
    };
    const c = await createCache({ backing: backing as never, coherentReads: true, now: clock });
    expect(c.manifest().coherence).toContain('lost-update');
    await c.close();
  });
});

describe('interim suppressed platform-import warning', () => {
  test('warns once per process per backing kind on first open, not on import/construction', async () => {
    const dir = tmp();
    const script = join(dir, 'warn-probe.ts');
    const cacheModule = join(import.meta.dir, '..', 'src', 'cache.ts');
    writeFileSync(script, `
      import { appendLogBacking, sqliteBacking } from ${JSON.stringify(cacheModule)};
      const log1 = appendLogBacking(${JSON.stringify(join(dir, 'a.log'))});
      const log2 = appendLogBacking(${JSON.stringify(join(dir, 'b.log'))});
      const db1 = sqliteBacking(${JSON.stringify(join(dir, 'a.db'))});
      const db2 = sqliteBacking(${JSON.stringify(join(dir, 'b.db'))});
      console.log('constructed');
      await log1.load(); await log1.load(); await log2.load();
      await db1.load(); await db1.load(); await db2.load();
      await db1.close?.(); await db2.close?.();
      console.log('done');
    `);
    const proc = Bun.spawn(['bun', script], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    expect(exitCode).toBe(0);
    expect(stdout).toContain('constructed');
    expect(stdout).toContain('done');
    const warnings = stderr.split('\n').filter(line => line.includes('[endGO] Warning:'));
    expect(warnings).toHaveLength(2);
    expect(warnings[0]).toContain("'node:fs/promises'");
    expect(warnings[1]).toContain("'bun:sqlite'");
    for (const warning of warnings) {
      expect(warning).toContain('type-check errors');
      expect(warning).toContain('ignored/suppressed with @ts-ignore');
      expect(warning).toContain('potentially meaningful');
      expect(warning).toContain('Runtime availability is still checked');
      expect(warning).toContain('fails closed');
    }
  });
});

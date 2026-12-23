import { describe, test, expect } from 'bun:test';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  unrefTimer,
  validateBunGlobal,
  validateFsPromisesModule,
  validateNodeHttpModule,
  validateSqliteDatabase,
  validateSqliteModule,
} from '../src/platform/seams.ts';
import { serveBun } from '../src/adapters/bun.ts';

// The seam types are claims about dynamically loaded host modules; these
// validators are what makes a wrong-shaped module fail closed instead of
// being trusted through a cast.
describe('platform seam runtime shape validation', () => {
  test('fs/promises seam accepts the real module shape, rejects partials', async () => {
    const real: unknown = await import('node:fs/promises');
    // The validator returns a capturing wrapper, not the module itself:
    // validated references are held, properties are not re-read per call.
    const wrapped = validateFsPromisesModule(real);
    expect(wrapped.open).toBeFunction();
    expect(wrapped.readFile).toBeFunction();
    expect(wrapped.appendFile).toBeFunction();
    expect(() => validateFsPromisesModule(null)).toThrow(TypeError);
    expect(() => validateFsPromisesModule('node:fs/promises')).toThrow(/shape mismatch/);
    expect(() => validateFsPromisesModule({ open: async () => {}, readFile: async () => '' }))
      .toThrow(/appendFile/);
    expect(() => validateFsPromisesModule({ open: 1, readFile: async () => '', appendFile: async () => {} }))
      .toThrow(/open/);
  });

  test('sqlite seam accepts the real module and instance, rejects partials', async () => {
    const real: unknown = await import('bun:sqlite');
    const mod = validateSqliteModule(real);
    const db = validateSqliteDatabase(new mod.Database(':memory:'));
    db.run('CREATE TABLE t (x TEXT)');
    db.close();
    expect(() => validateSqliteModule({})).toThrow(/Database/);
    expect(() => validateSqliteModule({ Database: 'not-a-constructor' })).toThrow(TypeError);
    expect(() => validateSqliteDatabase({ run() {}, query() {}, close() {} })).toThrow(/transaction/);
    expect(() => validateSqliteDatabase(undefined)).toThrow(TypeError);
  });

  test('http seam accepts the real module, rejects partials', async () => {
    const real: unknown = await import('node:http');
    expect(validateNodeHttpModule(real).createServer).toBeFunction();
    expect(() => validateNodeHttpModule({})).toThrow(/createServer/);
    expect(() => validateNodeHttpModule(null)).toThrow(TypeError);
  });

  test('Bun global seam accepts the real global, rejects absence', () => {
    expect(validateBunGlobal((globalThis as { Bun?: unknown }).Bun).serve).toBeFunction();
    expect(() => validateBunGlobal(undefined)).toThrow(TypeError);
    expect(() => validateBunGlobal({})).toThrow(/serve/);
  });

  test('unrefTimer tolerates numeric, object, and missing timers', () => {
    let unreffed = false;
    unrefTimer({ unref() { unreffed = true; } });
    expect(unreffed).toBe(true);
    expect(() => unrefTimer(42)).not.toThrow();
    expect(() => unrefTimer(null)).not.toThrow();
    expect(() => unrefTimer({})).not.toThrow();
    expect(() => unrefTimer({ unref: 'nope' })).not.toThrow();
  });
});

// Return-shape validation: member presence alone previously let garbage
// returns be trusted (appendFile () => 42 "persisted" nothing, a
// transaction that never ran its callback "succeeded", query().all()
// returning a string loaded silently empty, serve returning undefined
// still fired the startup callback).
describe('platform seam return-shape validation', () => {
  const fsWith = (overrides: Record<string, unknown>) => validateFsPromisesModule({
    open: async () => ({ close: async () => {} }),
    readFile: async () => '',
    appendFile: async () => {},
    ...overrides,
  });

  test('fs: garbage returns fail closed', async () => {
    await expect(fsWith({ appendFile: () => 42 }).appendFile('p', 'd'))
      .rejects.toThrow(/appendFile\(\).*shape mismatch|shape mismatch/);
    await expect(fsWith({ readFile: async () => 42 }).readFile('p', 'utf8'))
      .rejects.toThrow(/readFile\(\).*shape mismatch|shape mismatch/);
    await expect(fsWith({ open: async () => ({}) }).open('p', 'a'))
      .rejects.toThrow(/close/);
    await expect(fsWith({ open: async () => null }).open('p', 'a'))
      .rejects.toThrow(/shape mismatch/);
    const badClose = await fsWith({ open: async () => ({ close: () => 42 }) }).open('p', 'a');
    await expect(badClose.close()).rejects.toThrow(/shape mismatch/);
    // Correctly-shaped returns still work.
    await fsWith({}).appendFile('p', 'd');
    expect(await fsWith({ readFile: async () => 'text' }).readFile('p', 'utf8')).toBe('text');
  });

  const dbWith = (overrides: Record<string, unknown>) => validateSqliteDatabase({
    run: () => ({ changes: 0, lastInsertRowid: 0 }),
    query: () => ({ all: () => [], get: () => null }),
    transaction: (fn: (arg: unknown) => void) => (arg: unknown) => fn(arg),
    close: () => {},
    ...overrides,
  });

  test('sqlite: garbage statement/run/transaction returns fail closed', () => {
    expect(() => dbWith({ query: () => null }).query('SELECT 1')).toThrow(/shape mismatch/);
    expect(() => dbWith({ query: () => ({ all: () => [] }) }).query('SELECT 1')).toThrow(/get/);
    expect(() => dbWith({ query: () => ({ all: () => 'rows', get: () => null }) })
      .query('SELECT 1').all()).toThrow(/all\(\).*shape mismatch|shape mismatch/);
    expect(() => dbWith({ query: () => ({ all: () => 42, get: () => null }) })
      .query('SELECT 1').all()).toThrow(/shape mismatch/);
    expect(() => dbWith({ query: () => ({ all: () => ({}), get: () => null }) })
      .query('SELECT 1').all()).toThrow(/shape mismatch/);
    expect(() => dbWith({ run: () => undefined }).run('SELECT 1')).toThrow(/run\(\).*shape mismatch|shape mismatch/);
    expect(() => dbWith({ run: () => ({}) }).run('SELECT 1')).toThrow(/changes/);
    expect(() => dbWith({ run: () => ({ changes: '1', lastInsertRowid: 0 }) }).run('SELECT 1'))
      .toThrow(/changes/);
    expect(() => dbWith({ run: () => ({ changes: 1 }) }).run('SELECT 1')).toThrow(/lastInsertRowid/);
    // Real driver shapes pass, including bigint rowids (safe integers).
    expect(dbWith({}).run('SELECT 1')).toEqual({ changes: 0, lastInsertRowid: 0 });
    expect(dbWith({ run: () => ({ changes: 1, lastInsertRowid: 7n }) }).run('SELECT 1').lastInsertRowid)
      .toBe(7n);
    expect(() => dbWith({ transaction: () => 42 }).transaction(() => {})).toThrow(/transaction/);
    const neverRuns = dbWith({ transaction: () => () => {} });
    expect(() => neverRuns.transaction(() => {})('arg')).toThrow(/never invoked its callback/);
    let ran = false;
    dbWith({}).transaction(() => { ran = true; })('arg');
    expect(ran).toBe(true);
    // A callback failure propagates as itself, not as a shape mismatch,
    // even if the host transaction swallows it and reports success.
    expect(() => dbWith({}).transaction(() => { throw new Error('cb boom'); })('arg'))
      .toThrow('cb boom');
    const swallowing = dbWith({
      transaction: (fn: (arg: unknown) => void) => (arg: unknown) => {
        try { fn(arg); } catch { /* swallowed */ }
      },
    });
    expect(() => swallowing.transaction(() => { throw new Error('cb boom'); })('arg'))
      .toThrow('cb boom');
  });

  test('http: garbage createServer result fails closed', () => {
    const handler = () => {};
    expect(() => validateNodeHttpModule({ createServer: () => undefined }).createServer(handler))
      .toThrow(/shape mismatch/);
    expect(() => validateNodeHttpModule({ createServer: () => ({}) }).createServer(handler))
      .toThrow(/listen/);
    expect(() => validateNodeHttpModule({
      createServer: () => ({ listen() {}, close() {} }),
    }).createServer(handler)).toThrow(/on/);
    const server = { listen() {}, close() {}, on() {} };
    expect(validateNodeHttpModule({ createServer: () => server }).createServer(handler))
      .toBe(server as never);
  });

  test('Bun: garbage serve result fails closed before any startup signal', () => {
    const config = { fetch: () => new Response('ok') };
    expect(() => validateBunGlobal({ serve: () => undefined }).serve(config))
      .toThrow(/shape mismatch/);
    expect(() => validateBunGlobal({ serve: () => ({}) }).serve(config)).toThrow(/stop/);
    expect(() => validateBunGlobal({ serve: () => ({ stop: 'nope' }) }).serve(config))
      .toThrow(/stop/);
    expect(() => validateBunGlobal({ serve: () => ({ stop() {}, port: '8080' }) }).serve(config))
      .toThrow(/port/);
    expect(validateBunGlobal({ serve: () => ({ stop() {} }) }).serve(config).stop).toBeFunction();
    expect(validateBunGlobal({ serve: () => ({ stop() {}, port: 8080 }) }).serve(config).port)
      .toBe(8080);
  });

  test('serveBun on the real runtime starts, calls back, and stops', async () => {
    let calledBack = false;
    const server = serveBun(
      { fetch: () => new Response('ok') },
      { port: 0 },
      () => { calledBack = true; },
    ) as { port?: number; stop: (force?: boolean) => Promise<void> };
    expect(calledBack).toBe(true);
    expect(typeof server.port).toBe('number');
    await server.stop(true);
  });
});

describe('platform seam hostile shapes', () => {
  test('throwing getters are shape mismatches, not raw propagation', () => {
    const evil = (member: string) => Object.defineProperty({}, member, {
      get() { throw new Error('getter boom'); },
    });
    expect(() => validateFsPromisesModule(evil('open'))).toThrow(/shape mismatch.*getter boom/);
    expect(() => validateSqliteModule(evil('Database'))).toThrow(/shape mismatch/);
    expect(() => validateSqliteDatabase(evil('run'))).toThrow(/shape mismatch/);
    expect(() => validateNodeHttpModule(evil('createServer'))).toThrow(/shape mismatch/);
    expect(() => validateBunGlobal(evil('serve'))).toThrow(/shape mismatch/);
    expect(() => validateNodeHttpModule({
      createServer: () => Object.defineProperty(
        { close() {}, on() {} }, 'listen', { get() { throw new Error('getter boom'); } },
      ),
    }).createServer(() => {})).toThrow(/shape mismatch/);
    expect(() => validateBunGlobal({
      serve: () => Object.defineProperty(
        { stop() {} }, 'port', { get() { throw new Error('getter boom'); } },
      ),
    }).serve({ fetch: () => new Response('ok') })).toThrow(/shape mismatch/);
  });

  test('validated references are captured: later getter swaps cannot redirect calls', async () => {
    let openReads = 0;
    const mod = {
      get open() {
        openReads++;
        return openReads === 1
          ? async () => ({ close: async () => {} })
          : async () => { throw new Error('swapped'); };
      },
      readFile: async () => 'captured',
      appendFile: async () => {},
    };
    const fs = validateFsPromisesModule(mod);
    const handle = await fs.open('p', 'a'); // would throw if open were re-read
    await handle.close();
    expect(openReads).toBe(1);

    let serveReads = 0;
    const bun = validateBunGlobal({
      get serve() {
        serveReads++;
        return serveReads === 1
          ? () => ({ stop() {}, port: 1 })
          : () => { throw new Error('swapped'); };
      },
    });
    expect(bun.serve({ fetch: () => new Response('ok') }).port).toBe(1);
    expect(serveReads).toBe(1);
  });

  test('unrefTimer tolerates throwing getter and throwing unref', () => {
    expect(() => unrefTimer(Object.defineProperty({}, 'unref', {
      get() { throw new Error('getter boom'); },
    }))).not.toThrow();
    expect(() => unrefTimer({ unref() { throw new Error('unref boom'); } })).not.toThrow();
  });
});

// Cache-level behavior under mocked host modules runs in a subprocess:
// mock.module is process-global, and these fakes must never leak into
// the real cache tests sharing this test process.
describe('cache backings under mocked host modules (subprocess)', () => {
  test('garbage host shapes fail closed as CacheManifestError; open is memoized and leak-free', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'endgo-seams-'));
    const script = join(dir, 'mocked-host.test.ts');
    const cacheModule = join(import.meta.dir, '..', 'src', 'cache.ts');
    const nodeAdapter = join(import.meta.dir, '..', 'src', 'adapters', 'node.ts');
    writeFileSync(script, `
import { describe, test, expect, mock } from 'bun:test';
const cache = await import(${JSON.stringify(cacheModule)});
const { sqliteBacking, appendLogBacking, CacheManifestError } = cache;

function goodDb(counters) {
  return class {
    constructor() { counters.constructed++; }
    run() { return { changes: 0, lastInsertRowid: 0 }; }
    query() { return { all: () => [], get: () => null }; }
    transaction(fn) { return (arg) => fn(arg); }
    close() { counters.closed++; }
  };
}
const mockSqlite = (Database) => mock.module('bun:sqlite', () => ({ Database }));
const mockFs = (impl) => mock.module('node:fs/promises', () => impl);
const goodFs = {
  open: async () => ({ close: async () => {} }),
  readFile: async () => '',
  appendFile: async () => {},
};

describe('sqlite open lifecycle', () => {
  test('concurrent load constructs one instance; close closes it once; reopen constructs again', async () => {
    const counters = { constructed: 0, closed: 0 };
    mockSqlite(goodDb(counters));
    const b = sqliteBacking('/tmp/x.db');
    await Promise.all([b.load(), b.load(), b.load()]);
    expect(counters.constructed).toBe(1);
    await Promise.all([b.close(), b.close()]);
    expect(counters.closed).toBe(1);
    await b.load();
    expect(counters.constructed).toBe(2);
    await b.close();
    expect(counters.closed).toBe(2);
  });

  test('close during in-flight open closes the instance, next load reopens', async () => {
    const counters = { constructed: 0, closed: 0 };
    mockSqlite(goodDb(counters));
    const b = sqliteBacking('/tmp/x.db');
    const loading = b.load();
    const closing = b.close();
    await loading;
    await closing;
    expect(counters).toEqual({ constructed: 1, closed: 1 });
    await b.load();
    expect(counters.constructed).toBe(2);
    await b.close();
  });

  test('instance shape failure closes the constructed instance; retry can succeed', async () => {
    const counters = { constructed: 0, closed: 0 };
    mockSqlite(class {
      constructor() { counters.constructed++; }
      run() { return { changes: 0, lastInsertRowid: 0 }; }
      query() { return { all: () => [], get: () => null }; }
      // no transaction: shape-invalid instance
      close() { counters.closed++; }
    });
    const b = sqliteBacking('/tmp/x.db');
    await expect(b.load()).rejects.toBeInstanceOf(CacheManifestError);
    await expect(b.load()).rejects.toThrow(/shape/);
    expect(counters.closed).toBe(counters.constructed); // no leak on either attempt
    mockSqlite(goodDb(counters));
    await b.load(); // failed open cleared the memo: retry succeeds
    await b.close();
  });

  test('PRAGMA failure is open/schema failure, closes instance, retry can succeed', async () => {
    const counters = { constructed: 0, closed: 0 };
    mockSqlite(class {
      constructor() { counters.constructed++; }
      run(sql) { if (sql.startsWith('PRAGMA')) throw new Error('pragma boom'); return { changes: 0, lastInsertRowid: 0 }; }
      query() { return { all: () => [], get: () => null }; }
      transaction(fn) { return (arg) => fn(arg); }
      close() { counters.closed++; }
    });
    const b = sqliteBacking('/tmp/x.db');
    await expect(b.load()).rejects.toThrow(/open\\/schema setup.*pragma boom/);
    expect(counters).toEqual({ constructed: 1, closed: 1 });
    mockSqlite(goodDb(counters));
    await b.load();
    await b.close();
  });

  test('constructor failure is an open failure, not a shape mismatch', async () => {
    mockSqlite(class { constructor() { throw new Error('ctor boom'); } });
    const b = sqliteBacking('/tmp/x.db');
    try {
      await b.load();
      throw new Error('load should have rejected');
    } catch (e) {
      expect(e).toBeInstanceOf(CacheManifestError);
      expect(e.message).toContain('opening');
      expect(e.message).toContain('ctor boom');
      expect(e.message).not.toContain('shape mismatch');
    }
  });
});

describe('sqlite garbage returns', () => {
  test('all() returning a string fails load closed, not silently empty', async () => {
    const counters = { constructed: 0, closed: 0 };
    const Good = goodDb(counters);
    mockSqlite(class extends Good {
      query() { return { all: () => 'rows', get: () => null }; }
    });
    const b = sqliteBacking('/tmp/x.db');
    await expect(b.load()).rejects.toBeInstanceOf(CacheManifestError);
    await expect(b.load()).rejects.toThrow(/all\\(\\)/);
    await b.close();
  });

  test('query() returning null fails closed as CacheManifestError', async () => {
    const counters = { constructed: 0, closed: 0 };
    const Good = goodDb(counters);
    mockSqlite(class extends Good { query() { return null; } });
    const b = sqliteBacking('/tmp/x.db');
    await expect(b.load()).rejects.toBeInstanceOf(CacheManifestError);
    await expect(b.read('k')).rejects.toBeInstanceOf(CacheManifestError);
    await b.close();
  });

  test('transaction that never runs its callback fails apply closed', async () => {
    const counters = { constructed: 0, closed: 0 };
    const Good = goodDb(counters);
    mockSqlite(class extends Good { transaction() { return () => {}; } });
    const b = sqliteBacking('/tmp/x.db');
    await expect(b.apply([{ op: 'set', key: 'a', value: '1', expiresAt: null }]))
      .rejects.toBeInstanceOf(CacheManifestError);
    await expect(b.apply([{ op: 'set', key: 'a', value: '1', expiresAt: null }]))
      .rejects.toThrow(/never invoked/);
    await b.close();
  });

  test('transaction returning a non-function fails apply closed', async () => {
    const counters = { constructed: 0, closed: 0 };
    const Good = goodDb(counters);
    mockSqlite(class extends Good { transaction() { return 42; } });
    const b = sqliteBacking('/tmp/x.db');
    await expect(b.apply([{ op: 'set', key: 'a', value: '1', expiresAt: null }]))
      .rejects.toBeInstanceOf(CacheManifestError);
    await b.close();
  });
});

describe('append-log garbage returns', () => {
  test('appendFile returning 42 fails apply closed as CacheManifestError', async () => {
    mockFs({ ...goodFs, appendFile: () => 42 });
    const b = appendLogBacking('/tmp/x.log');
    await expect(b.apply([{ op: 'set', key: 'a', value: '1', expiresAt: null }]))
      .rejects.toBeInstanceOf(CacheManifestError);
  });

  test('readFile resolving to a number fails load closed as CacheManifestError', async () => {
    mockFs({ ...goodFs, readFile: async () => 42 });
    const b = appendLogBacking('/tmp/x.log');
    await expect(b.load()).rejects.toBeInstanceOf(CacheManifestError);
    await expect(b.load()).rejects.toThrow(/shape mismatch/);
  });

  test('open handle without close fails load closed as CacheManifestError', async () => {
    mockFs({ ...goodFs, open: async () => ({}) });
    const b = appendLogBacking('/tmp/x.log');
    await expect(b.load()).rejects.toBeInstanceOf(CacheManifestError);
  });
});

describe('serveNode garbage http module', () => {
  test('createServer returning garbage throws clearly, callback never fires', async () => {
    mock.module('node:http', () => ({ createServer: () => ({}) }));
    const { serveNode } = await import(${JSON.stringify(nodeAdapter)});
    let calledBack = false;
    expect(() => serveNode(
      { fetch: () => new Response('ok') }, { port: 0 }, () => { calledBack = true; },
    )).toThrow(/serveNode failed to start/);
    expect(calledBack).toBe(false);
  });
});
`);
    const proc = Bun.spawn(['bun', 'test', script], { stdout: 'pipe', stderr: 'pipe' });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (exitCode !== 0) {
      throw new Error(`mocked-host subprocess failed (${exitCode}):\n${stdout}\n${stderr}`);
    }
    expect(stdout + stderr).toContain('0 fail');
    expect(stdout + stderr).toMatch(/[1-9]\d* pass/);
    expect(stdout + stderr).toContain('concurrent load constructs one instance');
  }, 30_000);
});

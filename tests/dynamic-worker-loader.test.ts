/**
 * Dynamic Worker Loader adapter (docs/dynamic-worker-loader.design.md).
 * Fake LOADER: records get(id, callback) and answers like the sample
 * notes package would. This proves adapter + manager wiring, gate,
 * and fail-closed behavior — NOT live Cloudflare execution (pending
 * truth 29).
 */
import { describe, expect, test } from 'bun:test';
import {
  createDynamicWorkerLoader,
  DEFAULT_DYNAMIC_WORKER_POLICY,
  DynamicWorkerLoaderError,
  type DynamicWorkerCodeLike,
  type WorkerLoaderLike,
} from '../src/sdep/cloudflare.js';
import {
  buildPackage,
  DeploymentManager,
  type DeploymentPackage,
  type PackageLoader,
} from '../examples/deployment/manager.js';
import worker from '../examples/deployment-cloudflare/src/worker.js';
import bundledWorker from '../examples/deployment-cloudflare/src/worker-bundled.js';

interface FakeCall {
  id: string;
  code: DynamicWorkerCodeLike;
}

function fakeLoader() {
  const calls: FakeCall[] = [];
  const loader: WorkerLoaderLike = {
    get(id, getCode) {
      return {
        getEntrypoint: () => ({
          fetch: async (request: Request) => {
            const code = await getCode();
            calls.push({ id, code });
            const entry = code.modules[code.mainModule] as string;
            const version = /VERSION = '([^']+)'/.exec(entry)?.[1] ?? '?';
            const url = new URL(request.url);
            const json = (status: number, body: unknown) =>
              new Response(JSON.stringify(body), {
                status,
                headers: { 'content-type': 'application/json', 'x-package-version': version },
              });
            if (url.pathname === '/api/health') return json(200, { ok: true, version });
            if (url.pathname === '/api/notes' && request.method === 'GET') return json(200, []);
            if (url.pathname === '/api/notes' && request.method === 'POST') return json(201, {});
            return json(404, { error: 'not found' });
          },
        }),
      };
    },
    load() {
      throw new Error('adapter must use get(), not load()');
    },
  };
  return { loader, calls };
}

const entryJs = (version: string) => `
const VERSION = '${version}';
import { stamp } from './middleware.js';
export default { fetch: (request, env) => stamp(new Response(VERSION)) };
`;

async function samplePackage(version = '1.0.0'): Promise<DeploymentPackage> {
  return buildPackage({
    name: 'notes',
    versionLabel: version,
    entry: 'entry.js',
    files: {
      'entry.js': entryJs(version),
      'middleware.js': `export const stamp = (r) => r;\n`,
    },
    criteria: { minRequests: 6, maxErrorRate: 0, maxP95Ms: 1000 },
  });
}

const DATE = '2026-11-10';

describe('createDynamicWorkerLoader construction (fail closed)', () => {
  test('missing loader binding refuses', () => {
    expect(() => createDynamicWorkerLoader({ compatibilityDate: DATE })).toThrow(
      DynamicWorkerLoaderError,
    );
  });
  test('missing or malformed compatibility date refuses (no silent default)', () => {
    const { loader } = fakeLoader();
    expect(() => createDynamicWorkerLoader({ loader })).toThrow(/compatibilityDate/);
    expect(() =>
      createDynamicWorkerLoader({ loader, compatibilityDate: 'latest' }),
    ).toThrow(/compatibilityDate/);
  });
  test('unknown policy key and bad values refuse', () => {
    const { loader } = fakeLoader();
    expect(() =>
      createDynamicWorkerLoader({
        loader,
        compatibilityDate: DATE,
        policy: { outbond: 'none' } as never,
      }),
    ).toThrow(/unknown dynamic worker policy key/);
    expect(() =>
      createDynamicWorkerLoader({
        loader,
        compatibilityDate: DATE,
        policy: { limits: { cpuMs: Number.NaN } },
      }),
    ).toThrow(/cpuMs/);
    expect(() =>
      createDynamicWorkerLoader({
        loader,
        compatibilityDate: DATE,
        policy: { outbound: 'binding' },
      }),
    ).toThrow(/globalOutbound/);
  });
  test('shipped defaults: outbound none, empty env, labelled policy', () => {
    expect(DEFAULT_DYNAMIC_WORKER_POLICY.outbound).toBe('none');
  });
});

describe('adapter load + dispatch', () => {
  test('module map fidelity, globalOutbound null, empty env, no host secrets', async () => {
    const { loader, calls } = fakeLoader();
    const adapter = createDynamicWorkerLoader({ loader, compatibilityDate: DATE });
    const pkg = await samplePackage();
    const loaded = await adapter.load(pkg, 'digest-abc');
    const res = await loaded.live(new Request('https://x/api/health'));
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    const code = calls[0].code;
    expect(code.mainModule).toBe('entry.js');
    expect(code.modules).toEqual(pkg.files);
    expect(code.compatibilityDate).toBe(DATE);
    expect(code.globalOutbound).toBeNull();
    expect(code.env).toEqual({});
    expect(JSON.stringify(code)).not.toContain('ENDGO_DEPLOY_TOKEN');
  });

  test('stage and live are distinct isolates; identical package+config reuses ID', async () => {
    const { loader, calls } = fakeLoader();
    const adapter = createDynamicWorkerLoader({ loader, compatibilityDate: DATE });
    const pkg = await samplePackage();
    const a = await adapter.load(pkg, 'digest-abc');
    const b = await adapter.load(pkg, 'digest-abc');
    await a.stage(new Request('https://x/api/health'));
    await a.live(new Request('https://x/api/health'));
    await b.live(new Request('https://x/api/health'));
    const [stageId, liveId, liveId2] = calls.map((c) => c.id);
    expect(stageId).not.toBe(liveId);
    expect(liveId).toBe(liveId2);
    expect(stageId).toContain(':stage:');
    expect(liveId).toContain(':live:');
  });

  test('config change or digest change produces a new ID', async () => {
    const { loader, calls } = fakeLoader();
    const pkg = await samplePackage();
    const base = createDynamicWorkerLoader({ loader, compatibilityDate: DATE });
    const otherDate = createDynamicWorkerLoader({ loader, compatibilityDate: '2026-01-01' });
    const widened = createDynamicWorkerLoader({
      loader,
      compatibilityDate: DATE,
      policy: { outbound: 'inherit' },
    });
    await (await base.load(pkg, 'd1')).live(new Request('https://x/api/health'));
    await (await base.load(pkg, 'd2')).live(new Request('https://x/api/health'));
    await (await otherDate.load(pkg, 'd1')).live(new Request('https://x/api/health'));
    const widenedLoaded = await widened.load(pkg, 'd1');
    await widenedLoaded.live(new Request('https://x/api/health'));
    const ids = calls.map((c) => c.id);
    expect(new Set(ids).size).toBe(4);
    // 'inherit' omits globalOutbound entirely (Cloudflare default).
    expect('globalOutbound' in calls[3].code).toBe(false);
  });

  test('explicit env and limits pass through; env values never enter the ID', async () => {
    const { loader, calls } = fakeLoader();
    const mk = (secret: string) =>
      createDynamicWorkerLoader({
        loader,
        compatibilityDate: DATE,
        env: { API_KEY: secret },
        policy: { limits: { cpuMs: 50, subRequests: 5 } },
      });
    const pkg = await samplePackage();
    await (await mk('s3cret-one').load(pkg, 'd1')).live(new Request('https://x/api/health'));
    await (await mk('s3cret-two').load(pkg, 'd1')).live(new Request('https://x/api/health'));
    expect(calls[0].code.env).toEqual({ API_KEY: 's3cret-one' });
    expect(calls[0].code.limits).toEqual({ cpuMs: 50, subRequests: 5 });
    expect(calls[0].id).toBe(calls[1].id);
    expect(calls[0].id).not.toContain('s3cret');
  });

  test('caller mutation after load cannot change what an ID resolves to', async () => {
    const { loader, calls } = fakeLoader();
    const adapter = createDynamicWorkerLoader({ loader, compatibilityDate: DATE });
    const pkg = await samplePackage();
    const loaded = await adapter.load(pkg, 'd1');
    (pkg.files as Record<string, string>)['entry.js'] = 'tampered';
    await loaded.live(new Request('https://x/api/health'));
    expect(calls[0].code.modules['entry.js']).toContain("VERSION = '1.0.0'");
  });
});

describe('adapter refuses hostile packages before staging', () => {
  const load = async (files: Record<string, string>, entry = 'entry.js', policy?: object) => {
    const { loader } = fakeLoader();
    const adapter = createDynamicWorkerLoader({
      loader,
      compatibilityDate: DATE,
      ...(policy ? { policy } : {}),
    });
    return adapter.load(
      { manifest: { name: 'x', versionLabel: '1', entry, files: {} }, files },
      'd1',
    );
  };

  test('path traversal, absolute, backslash, dot-segment, non-js names refuse', async () => {
    for (const name of ['../evil.js', '/abs.js', 'a\\b.js', './entry.js', 'a//b.js', 'data.json', 'entry.ts']) {
      await expect(load({ 'entry.js': 'x', [name]: 'y' })).rejects.toThrow(/module name/);
    }
  });
  test('__proto__ module/policy keys cannot pollute or widen', async () => {
    await expect(
      load(Object.fromEntries([['entry.js', 'x'], ['__proto__', 'y']])),
    ).rejects.toThrow(/module name/);
    const { loader, calls } = fakeLoader();
    expect(() =>
      createDynamicWorkerLoader({
        loader,
        compatibilityDate: DATE,
        policy: JSON.parse('{"__proto__":{"outbound":"inherit"}}'),
      }),
    ).toThrow(/unknown dynamic worker policy key/);
    const adapter = createDynamicWorkerLoader({ loader, compatibilityDate: DATE });
    const loaded = await adapter.load(
      {
        manifest: { name: 'x', versionLabel: '1', entry: '__proto__.js', files: {} },
        files: { '__proto__.js': "const VERSION = '9';" },
      },
      'd1',
    );
    await loaded.live(new Request('https://x/api/health'));
    expect(calls[0].code.modules['__proto__.js']).toContain('VERSION');
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
  test('entry not among modules refuses', async () => {
    await expect(load({ 'other.js': 'x' })).rejects.toThrow(/not among/);
  });
  test('oversized package and too many modules refuse', async () => {
    await expect(
      load({ 'entry.js': 'x'.repeat(100) }, 'entry.js', { maxPackageBytes: 10 }),
    ).rejects.toThrow(/maxPackageBytes/);
    await expect(
      load({ 'entry.js': 'x', 'a.js': 'y', 'b.js': 'z' }, 'entry.js', { maxModules: 2 }),
    ).rejects.toThrow(/maxModules/);
  });
});

describe('manager + adapter: practice gate and big hook end to end', () => {
  test('upload -> promote refused -> practice -> promote -> live -> v2 -> big hook', async () => {
    const { loader, calls } = fakeLoader();
    // Structural assignability to the manager seam is the contract.
    const packageLoader: PackageLoader = createDynamicWorkerLoader({
      loader,
      compatibilityDate: DATE,
    });
    const manager = new DeploymentManager({ allowUnauthenticated: true, packageLoader });

    await manager.uploadPackage(await samplePackage('1.0.0'));
    await expect(manager.promote('1.0.0')).rejects.toThrow(/practice/i);
    const report = await manager.practice('1.0.0');
    expect(report.passed).toBe(true);
    await manager.promote('1.0.0');
    let res = await manager.dispatchLive(new Request('https://x/api/health'));
    expect(res.headers.get('x-package-version')).toBe('1.0.0');

    await manager.uploadPackage(await samplePackage('2.0.0'));
    await manager.practice('2.0.0');
    await manager.promote('2.0.0');
    res = await manager.dispatchLive(new Request('https://x/api/health'));
    expect(res.headers.get('x-package-version')).toBe('2.0.0');

    const hooked = await manager.bigHook('bad act');
    expect(hooked.live.versionLabel).toBe('1.0.0');
    res = await manager.dispatchLive(new Request('https://x/api/health'));
    expect(res.headers.get('x-package-version')).toBe('1.0.0');

    // Every dispatch went through the loader; stage/live IDs differ.
    expect(calls.length).toBeGreaterThan(0);
    expect(calls.some((c) => c.id.includes(':stage:'))).toBe(true);
    expect(calls.some((c) => c.id.includes(':live:'))).toBe(true);
  });

  test('loader refusal refuses the upload and records it', async () => {
    const { loader } = fakeLoader();
    const manager = new DeploymentManager({
      allowUnauthenticated: true,
      packageLoader: createDynamicWorkerLoader({
        loader,
        compatibilityDate: DATE,
        policy: { maxPackageBytes: 10 },
      }),
    });
    await expect(manager.uploadPackage(await samplePackage())).rejects.toThrow(
      /maxPackageBytes/,
    );
    expect(manager.status().stage).toBeNull();
    expect(manager.ledger().some((e) => e.type === 'upload_refused')).toBe(true);
  });
});

describe('example host Worker', () => {
  test('fails closed 503 naming missing config, never values', async () => {
    const res = await worker.fetch(new Request('https://x/'), {});
    expect(res.status).toBe(503);
    const body = await res.text();
    expect(body).toContain('LOADER');
    expect(body).toContain('ENDGO_DEPLOY_TOKEN');
    expect(body).toContain('ENDGO_COMPATIBILITY_DATE');
  });

  test('configured host serves deploy surface; unauthenticated refused', async () => {
    const { loader } = fakeLoader();
    const env = {
      LOADER: loader,
      ENDGO_DEPLOY_TOKEN: 'test-token-at-least-16-chars',
      ENDGO_COMPATIBILITY_DATE: DATE,
    };
    const root = await worker.fetch(new Request('https://x/'), env);
    expect(root.status).toBe(200);
    const denied = await worker.fetch(new Request('https://x/deploy/status'), env);
    expect(denied.status).toBe(401);
    const ok = await worker.fetch(
      new Request('https://x/deploy/status', {
        headers: { authorization: 'Bearer test-token-at-least-16-chars' },
      }),
      env,
    );
    expect(ok.status).toBe(200);
  });
});

describe('bundle+redeploy path', () => {
  test('bundled worker serves the package directly (no loader)', async () => {
    const res = await bundledWorker.fetch(new Request('https://x/api/health'), {}, {});
    expect(res.status).toBe(200);
    expect(res.headers.get('x-package-version')).toBe('1.0.0');
  });

  test('ceremony script dry-runs the Versions mapping, executes nothing', async () => {
    const { execFileSync } = await import('node:child_process');
    const script = new URL(
      '../examples/deployment-cloudflare/bundle-redeploy.sh',
      import.meta.url,
    ).pathname;
    const stage = execFileSync('bash', [script, 'stage'], { encoding: 'utf8' });
    expect(stage).toContain('wrangler versions upload');
    expect(stage).toContain('dry-run');
    const promote = execFileSync('bash', [script, 'promote', 'v-123'], { encoding: 'utf8' });
    expect(promote).toContain('wrangler versions deploy v-123@100%');
    const hook = execFileSync('bash', [script, 'big-hook'], { encoding: 'utf8' });
    expect(hook).toContain('wrangler rollback');
    expect(() => execFileSync('bash', [script, 'promote'], { encoding: 'utf8' })).toThrow();
  });
});

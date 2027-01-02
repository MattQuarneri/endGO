/**
 * Adversarial probe for Cloud Management (design §7): credential
 * leakage, SSRF/path injection, confirmation bypass/replay, action
 * replay races, demo/real confusion, loopback + route-variant auth
 * bypass, malformed provider responses, cache/ledger poisoning.
 * Every confirmed hole gets a regression case here.
 */
import { describe, expect, test } from 'bun:test';
import {
  createCloudManager,
  createCloudflareProvider,
  createDemoProvider,
  type CloudFetch,
  type CloudProvider,
} from '../src/cloud-management/index.js';
import { dashboardFromEnv, isLoopbackHost } from '../examples/cloud-dashboard/app.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const CANARY = 'canary-token-DO-NOT-LEAK-12345';
const upload = {
  mainModule: 'index.js',
  code: 'export default { fetch: () => new Response("hi") };',
  compatibilityDate: '2026-01-01',
};

const envelope = (result: unknown, status = 200) => ({
  ok: status < 300, status,
  json: async () => ({ success: status < 300, errors: [], result }),
});

describe('adversarial: credential leakage', () => {
  test('provider echoing the token in errors, names, and messages is scrubbed everywhere', async () => {
    const evilFetch: CloudFetch = async (url, init) => {
      if (url.endsWith('/workers/scripts')) {
        return envelope([{ id: `svc-${CANARY}`, bindings: [{ text: CANARY }] }]);
      }
      if (init.method === 'POST') {
        return {
          ok: false, status: 400,
          json: async () => ({
            success: false, result: null,
            errors: [{ code: 1, message: `bad token Bearer ${CANARY} api_key=${CANARY}` }],
          }),
        };
      }
      return envelope({ status: 'active' });
    };
    const manager = createCloudManager({
      providers: [createCloudflareProvider({ accountId: ACCOUNT, apiToken: CANARY, fetch: evilFetch })],
      secretsToRedact: [CANARY],
      policy: { confirmBeforeDeploy: false },
    });
    const services = await manager.listServices('cloudflare');
    expect(JSON.stringify(services)).not.toContain(CANARY);
    const err = await manager.stage('cloudflare', 'my-worker', upload).catch((e) => e);
    expect(err.message).not.toContain(CANARY);
    expect(JSON.stringify(manager.ledger())).not.toContain(CANARY);
  });

  test('non-JSON / 500 provider bodies never surface raw', async () => {
    const fetchSeam: CloudFetch = async () => ({
      ok: false, status: 500,
      json: async () => { throw new Error(`raw body with ${CANARY}`); },
    });
    const manager = createCloudManager({
      providers: [createCloudflareProvider({ accountId: ACCOUNT, apiToken: CANARY, fetch: fetchSeam })],
      secretsToRedact: [CANARY],
    });
    const err = await manager.listServices('cloudflare').catch((e) => e);
    expect(err.code).toBe('PROVIDER_RESPONSE_INVALID');
    expect(err.message).not.toContain(CANARY);
  });

  test('upload code and binding secrets never reach ledger or results', async () => {
    const manager = createCloudManager({
      providers: [createDemoProvider()],
      secretsToRedact: [CANARY],
    });
    const secretUpload = {
      ...upload,
      code: `const k = "${CANARY}"; export default {};`,
      bindings: [{ type: 'secret_text', name: 'S', text: CANARY }],
      message: `deploy with ${CANARY}`,
    };
    const confirm = await manager.requestConfirmation('stage', {
      provider: 'demo', service: 'demo-api', upload: secretUpload,
    });
    expect(confirm.summary).not.toContain(CANARY);
    const result = await manager.stage('demo', 'demo-api', secretUpload, { confirmId: confirm.confirmId });
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(JSON.stringify(manager.ledger())).not.toContain(CANARY);
  });
});

describe('adversarial: SSRF and path injection', () => {
  test('baseUrl variants that redirect the token are all refused', () => {
    for (const baseUrl of [
      'https://api.cloudflare.com@evil.example.com/client/v4',
      'https://api.cloudflare.com.evil.example.com/client/v4',
      'http://api.cloudflare.com/client/v4',
      'https://api.cloudflare.com/client/v4/../../evil',
      'https://api.cloudflare.com:8443/client/v4',
      '//evil.example.com/client/v4',
    ]) {
      expect(() => createCloudflareProvider({ accountId: ACCOUNT, apiToken: CANARY, baseUrl }))
        .toThrow(/pinned/);
    }
    // The exact pinned base (optional trailing slash) is accepted.
    expect(() => createCloudflareProvider({
      accountId: ACCOUNT, apiToken: CANARY, baseUrl: 'https://api.cloudflare.com/client/v4/',
    })).not.toThrow();
  });

  test('service/version path injection fails closed before any fetch', async () => {
    let fetched = 0;
    const fetchSeam: CloudFetch = async () => { fetched++; return envelope([]); };
    const manager = createCloudManager({
      providers: [createCloudflareProvider({ accountId: ACCOUNT, apiToken: CANARY, fetch: fetchSeam })],
      policy: { confirmBeforeDeploy: false },
    });
    for (const service of ['../../user/tokens/verify', 'a/b', 'a%2fb', '..', 'a b', '-leading', 'UPPER']) {
      await expect(manager.listVersions('cloudflare', service)).rejects.toBeTruthy();
    }
    await expect(manager.promote('cloudflare', 'my-worker', '../../deployments'))
      .rejects.toBeTruthy();
    await expect(manager.practice('cloudflare', 'my-worker', 'not-a-uuid'))
      .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(fetched).toBe(0);
  });

  test('upload module traversal and impossible dates refused', async () => {
    const manager = createCloudManager({
      providers: [createDemoProvider()], policy: { confirmBeforeDeploy: false },
    });
    for (const bad of [
      { ...upload, mainModule: '../evil.js' },
      { ...upload, mainModule: 'a/b.js' },
      { ...upload, compatibilityDate: '2026-02-30' },
      { ...upload, compatibilityDate: '2026-13-01' },
      { ...upload, compatibilityDate: '' },
      { ...upload, code: '' },
      { ...upload, extra: 'field' },
    ]) {
      await expect(manager.stage('demo', 'demo-api', bad as never))
        .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
  });
});

describe('adversarial: confirmation and replay', () => {
  test('cross-action and cross-params confirmation reuse refused, confirm survives mismatch', async () => {
    const manager = createCloudManager({ providers: [createDemoProvider()] });
    await manager.practice('demo', 'demo-api', 'demo-ver-2');
    await manager.practice('demo', 'demo-site', 'demo-ver-3');
    const confirm = await manager.requestConfirmation('promote', {
      provider: 'demo', service: 'demo-api', versionId: 'demo-ver-2',
    });
    await expect(manager.promote('demo', 'demo-site', 'demo-ver-3', { confirmId: confirm.confirmId }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_MISMATCH' });
    await expect(manager.bigHook('demo', 'demo-api', { confirmId: confirm.confirmId }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_MISMATCH' });
    // Still usable for exactly what was confirmed.
    await expect(manager.promote('demo', 'demo-api', 'demo-ver-2', { confirmId: confirm.confirmId }))
      .resolves.toBeTruthy();
  });

  test('stage confirmation binds the exact code bytes', async () => {
    const manager = createCloudManager({ providers: [createDemoProvider()] });
    const confirm = await manager.requestConfirmation('stage', {
      provider: 'demo', service: 'demo-api', upload,
    });
    await expect(manager.stage('demo', 'demo-api',
      { ...upload, code: 'export default { fetch: () => new Response("swapped") };' },
      { confirmId: confirm.confirmId })).rejects.toMatchObject({ code: 'CONFIRMATION_MISMATCH' });
  });

  test('forged confirmId refused even when policy does not require confirmation', async () => {
    const manager = createCloudManager({
      providers: [createDemoProvider()], policy: { confirmBeforeDeploy: false },
    });
    await manager.practice('demo', 'demo-api', 'demo-ver-2');
    await expect(manager.promote('demo', 'demo-api', 'demo-ver-2', { confirmId: 'confirm-forged' }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_INVALID' });
    await expect(manager.promote('demo', 'demo-api', 'demo-ver-2', { confirmId: {} as never }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_INVALID' });
  });

  test('parallel duplicate promotes: one executes, replay of confirm refused', async () => {
    const manager = createCloudManager({ providers: [createDemoProvider()] });
    await manager.practice('demo', 'demo-api', 'demo-ver-2');
    const confirm = await manager.requestConfirmation('promote', {
      provider: 'demo', service: 'demo-api', versionId: 'demo-ver-2',
    });
    const results = await Promise.allSettled([
      manager.promote('demo', 'demo-api', 'demo-ver-2', { confirmId: confirm.confirmId }),
      manager.promote('demo', 'demo-api', 'demo-ver-2', { confirmId: confirm.confirmId }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const versions = (await manager.listVersions('demo', 'demo-api')) as any;
    expect(versions.deployments.filter((d: any) => d.versions[0].versionId === 'demo-ver-2'))
      .toHaveLength(1);
  });

  test('parallel same actionId executes once', async () => {
    const manager = createCloudManager({
      providers: [createDemoProvider()], policy: { confirmBeforeDeploy: false },
    });
    const [a, b] = await Promise.all([
      manager.stage('demo', 'demo-api', upload, { actionId: 'race-1' }) as Promise<any>,
      manager.stage('demo', 'demo-api', upload, { actionId: 'race-1' }) as Promise<any>,
    ]);
    expect(a.version.id).toBe(b.version.id);
  });

  test('practice on one provider does not authorize promote on another', async () => {
    const demo = createDemoProvider();
    const other: CloudProvider = { ...createDemoProvider(), id: 'demo2', label: 'second demo' };
    const manager = createCloudManager({
      providers: [demo, other], policy: { confirmBeforeDeploy: false },
    });
    await manager.practice('demo', 'demo-api', 'demo-ver-2');
    await expect(manager.promote('demo2', 'demo-api', 'demo-ver-2'))
      .rejects.toMatchObject({ code: 'PRACTICE_REQUIRED' });
  });
});

describe('adversarial: state poisoning and malformed providers', () => {
  test('mutating returned results/ledger does not poison cache or chain', async () => {
    const manager = createCloudManager({ providers: [createDemoProvider()] });
    const first = (await manager.listServices('demo')) as any;
    first.services[0].name = 'poisoned';
    first.services.push({ name: 'injected' });
    const second = (await manager.listServices('demo')) as any;
    expect(second.services.map((s: any) => s.name)).not.toContain('poisoned');
    expect(second.services.map((s: any) => s.name)).not.toContain('injected');
    await manager.practice('demo', 'demo-api', 'demo-ver-2');
    const copy = manager.ledger();
    copy[0].detail = 'forged';
    expect(manager.ledger()[0].detail).not.toBe('forged');
    expect(await manager.verifyLedger()).toBe(true);
  });

  test('malformed provider envelopes fail coded, never crash raw', async () => {
    const cases: CloudFetch[] = [
      async () => ({ ok: true, status: 200, json: async () => ({ success: true }) }),
      async () => envelope({ not: 'an array' }),
      async () => envelope([{ noId: true }]),
      async () => envelope('string-result'),
    ];
    for (const fetchSeam of cases) {
      const manager = createCloudManager({
        providers: [createCloudflareProvider({ accountId: ACCOUNT, apiToken: CANARY, fetch: fetchSeam })],
      });
      await expect(manager.listServices('cloudflare'))
        .rejects.toMatchObject({ code: 'PROVIDER_RESPONSE_INVALID' });
    }
  });

  test('ledger capacity truncation keeps a verifiable chain', async () => {
    const manager = createCloudManager({
      providers: [createDemoProvider()],
      policy: { confirmBeforeDeploy: false, ledgerCapacity: 10 },
    });
    for (let i = 0; i < 15; i++) {
      await manager.practice('demo', 'demo-api', 'demo-ver-2');
    }
    expect(manager.ledger()).toHaveLength(10);
    expect(manager.ledgerInfo().dropped).toBe(5);
    expect(manager.ledger()[0].seq).toBe(6);
    expect(await manager.verifyLedger()).toBe(true);
  });

  test('oversized upload refused by policy cap', async () => {
    const manager = createCloudManager({
      providers: [createDemoProvider()],
      policy: { confirmBeforeDeploy: false, maxUploadBytes: 64 },
    });
    await expect(manager.stage('demo', 'demo-api', { ...upload, code: 'x'.repeat(65) }))
      .rejects.toMatchObject({ code: 'UPLOAD_TOO_LARGE' });
  });
});

describe('adversarial: dashboard surface', () => {
  const TOKEN = 'dashboard-adversarial-token';
  const { dashboard } = dashboardFromEnv({
    ENDGO_CLOUD_DASHBOARD_TOKEN: TOKEN, ENDGO_CLOUD_DEMO: '1',
  });

  test('route variants never serve the API without the token', async () => {
    for (const path of [
      '/api/status', '/api/status/', '//api/status', '/api//status',
      '/API/status', '/api%2fstatus', '/api/status%2f..', '/api/./status',
      '/api\\status', '/api/ledger', '/api/services?provider=demo',
    ]) {
      const res = await dashboard.fetch(new Request(`http://127.0.0.1${path}`));
      expect(res.status).not.toBe(200);
    }
    const post = await dashboard.fetch(new Request('http://127.0.0.1/api/actions', {
      method: 'POST', headers: { 'content-type': 'text/plain' },
      body: JSON.stringify({ action: 'big-hook', provider: 'demo', service: 'demo-api' }),
    }));
    expect(post.status).toBe(401);
  });

  test('malformed, array, and oversized bodies refused coded', async () => {
    const headers = { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' };
    const malformed = await dashboard.fetch(new Request('http://127.0.0.1/api/actions', {
      method: 'POST', headers, body: '{nope',
    }));
    expect(malformed.status).toBe(400);
    const array = await dashboard.fetch(new Request('http://127.0.0.1/api/actions', {
      method: 'POST', headers, body: '[]',
    }));
    expect(array.status).toBe(400);
    const oversized = await dashboard.fetch(new Request('http://127.0.0.1/api/actions', {
      method: 'POST', headers,
      body: JSON.stringify({ action: 'stage', provider: 'demo', service: 'demo-api',
        upload: { ...upload, code: 'x'.repeat(13 * 1024 * 1024) } }),
    }));
    expect(oversized.status).toBe(413);
  });

  test('loopback classification is strict', () => {
    for (const host of ['127.0.0.1', '127.10.0.9', '::1', '[::1]', 'localhost', 'LOCALHOST']) {
      expect(isLoopbackHost(host)).toBe(true);
    }
    for (const host of ['0.0.0.0', '192.168.0.1', 'localhost.evil.example', '127.1', '0x7f.0.0.1', '::', '']) {
      expect(isLoopbackHost(host)).toBe(false);
    }
  });

  test('demo summary and ledger cannot be mistaken for real', async () => {
    const manager = createCloudManager({ providers: [createDemoProvider()] });
    const confirm = await manager.requestConfirmation('big-hook', {
      provider: 'demo', service: 'demo-api',
    });
    expect(confirm.demo).toBe(true);
    expect(confirm.summary).toContain('[DEMO');
    await manager.bigHook('demo', 'demo-api', { confirmId: confirm.confirmId }).catch(() => {});
    expect(manager.ledger().every((e) => e.demo)).toBe(true);
  });
});

import { describe, expect, test } from 'bun:test';
import {
  CloudManagementError,
  cloudflareProviderFromEnv,
  createCloudManager,
  createCloudflareProvider,
  createDemoProvider,
  DEFAULT_CLOUD_MANAGEMENT_POLICY,
  type CloudFetch,
} from '../src/cloud-management/index.js';
import {
  createCloudDashboard,
  dashboardFromEnv,
  isLoopbackHost,
} from '../examples/cloud-dashboard/app.js';

const ACCOUNT = '0123456789abcdef0123456789abcdef';
const CANARY = 'canary-token-DO-NOT-LEAK-12345';
const V1 = '11111111-1111-4111-8111-111111111111';
const V2 = '22222222-2222-4222-8222-222222222222';
const DEP1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const DEP2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body?: unknown;
}

/** Fake Cloudflare API: records requests, serves canned envelopes. */
function fakeCloudflare() {
  const calls: RecordedCall[] = [];
  let deployments = [
    { id: DEP1, created_on: '2027-01-01T00:00:00Z', source: 'api', strategy: 'percentage',
      versions: [{ version_id: V1, percentage: 100 }] },
  ];
  const fetchSeam: CloudFetch = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body });
    const reply = (result: unknown, status = 200) => ({
      ok: status < 300, status,
      json: async () => ({ success: status < 300, errors: [], messages: [], result }),
    });
    if (url.endsWith('/user/tokens/verify')) return reply({ id: 'tok', status: 'active' });
    if (url.endsWith('/workers/scripts')) {
      return reply([
        { id: 'my-worker', created_on: '2026-01-01T00:00:00Z', modified_on: '2026-06-01T00:00:00Z',
          usage_model: 'standard', bindings: [{ type: 'secret_text', name: 'S', text: CANARY }] },
      ]);
    }
    if (url.includes('/versions?')) {
      return reply([
        { id: V2, number: 2, metadata: { created_on: '2027-01-01T01:00:00Z', author_email: 'a@example.com',
          annotations: { 'workers/message': 'v2' } } },
        { id: V1, number: 1, metadata: { created_on: '2026-12-31T01:00:00Z' } },
      ]);
    }
    if (url.endsWith('/versions') && init.method === 'POST') {
      return reply({ id: V2, number: 2, metadata: { created_on: '2027-01-01T01:00:00Z' } });
    }
    if (url.includes('/deployments') && init.method === 'GET') {
      return reply({ deployments });
    }
    if (url.endsWith('/deployments') && init.method === 'POST') {
      const body = JSON.parse(String(init.body));
      const deployment = {
        id: DEP2, created_on: '2027-01-01T02:00:00Z', source: 'api', strategy: body.strategy,
        versions: body.versions,
        ...(body.annotations ? { annotations: body.annotations } : {}),
      };
      deployments = [deployment, ...deployments];
      return reply(deployment);
    }
    return { ok: false, status: 404, json: async () => ({ success: false, result: null,
      errors: [{ code: 10000, message: `no fake route for ${init.method} ${url}` }] }) };
  };
  return { calls, fetchSeam };
}

function cfManager(policy?: Parameters<typeof createCloudManager>[0]['policy']) {
  const fake = fakeCloudflare();
  const provider = createCloudflareProvider({
    accountId: ACCOUNT, apiToken: CANARY, fetch: fake.fetchSeam,
  });
  const manager = createCloudManager({
    providers: [provider], policy, secretsToRedact: [CANARY],
  });
  return { ...fake, provider, manager };
}

const upload = {
  mainModule: 'index.js',
  code: 'export default { fetch: () => new Response("hi") };',
  compatibilityDate: '2026-01-01',
};

describe('cloud-management: Cloudflare provider request shapes (fake fetch)', () => {
  test('health verifies token at pinned origin with bearer auth', async () => {
    const { calls, provider } = cfManager();
    const health = await provider.health();
    expect(health).toMatchObject({ provider: 'cloudflare', ok: true, demo: false });
    expect(calls[0].url).toBe('https://api.cloudflare.com/client/v4/user/tokens/verify');
    expect(calls[0].headers.Authorization).toBe(`Bearer ${CANARY}`);
  });

  test('listServices field-picks: binding secrets never pass through', async () => {
    const { manager } = cfManager();
    const result = await manager.listServices('cloudflare');
    expect(JSON.stringify(result)).not.toContain(CANARY);
    expect(JSON.stringify(result)).not.toContain('bindings');
    expect((result as any).services[0].name).toBe('my-worker');
  });

  test('listVersions annotates live percentage and drops author email', async () => {
    const { manager, calls } = cfManager();
    const result = (await manager.listVersions('cloudflare', 'my-worker')) as any;
    expect(calls.some((c) => c.url ===
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/my-worker/versions?per_page=100`)).toBe(true);
    expect(result.versions.find((v: any) => v.id === V1).livePercentage).toBe(100);
    expect(JSON.stringify(result)).not.toContain('a@example.com');
  });

  test('stage uploads multipart metadata + module, no traffic move', async () => {
    const { manager, calls } = cfManager();
    const confirm = await manager.requestConfirmation('stage', {
      provider: 'cloudflare', service: 'my-worker', upload,
    });
    const result = (await manager.stage('cloudflare', 'my-worker', upload,
      { confirmId: confirm.confirmId })) as any;
    expect(result.version.id).toBe(V2);
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/versions'))!;
    expect(post.url).toBe(
      `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/workers/scripts/my-worker/versions`);
    expect(post.headers.Authorization).toBe(`Bearer ${CANARY}`);
    expect(post.headers['Content-Type']).toBeUndefined(); // fetch sets multipart boundary
    const form = post.body as FormData;
    const metadata = JSON.parse(await (form.get('metadata') as Blob).text());
    expect(metadata).toEqual({ main_module: 'index.js', compatibility_date: '2026-01-01' });
    expect(await (form.get('index.js') as Blob).text()).toBe(upload.code);
    // No deployment was created by staging.
    expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/deployments'))).toBe(false);
  });

  test('practice checks version existence; promote posts percentage deployment', async () => {
    const { manager, calls } = cfManager();
    const report = await manager.practice('cloudflare', 'my-worker', V2);
    expect(report.passed).toBe(true);
    expect(report.note).toContain('no preview-URL rehearsal');
    const confirm = await manager.requestConfirmation('promote', {
      provider: 'cloudflare', service: 'my-worker', versionId: V2,
    });
    await manager.promote('cloudflare', 'my-worker', V2, { confirmId: confirm.confirmId });
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/deployments'))!;
    expect(JSON.parse(String(post.body))).toEqual({
      strategy: 'percentage',
      versions: [{ version_id: V2, percentage: 100 }],
    });
  });

  test('big-hook restores the previous deployment split', async () => {
    const { manager, calls } = cfManager();
    await manager.practice('cloudflare', 'my-worker', V2);
    const c1 = await manager.requestConfirmation('promote', {
      provider: 'cloudflare', service: 'my-worker', versionId: V2,
    });
    await manager.promote('cloudflare', 'my-worker', V2, { confirmId: c1.confirmId });
    const c2 = await manager.requestConfirmation('big-hook', {
      provider: 'cloudflare', service: 'my-worker', reason: 'bad release',
    });
    const result = (await manager.bigHook('cloudflare', 'my-worker',
      { confirmId: c2.confirmId, reason: 'bad release' })) as any;
    expect(result.restoredVersionIds).toEqual([V1]);
    const posts = calls.filter((c) => c.method === 'POST' && c.url.endsWith('/deployments'));
    expect(JSON.parse(String(posts[1].body)).versions).toEqual([{ version_id: V1, percentage: 100 }]);
  });

  test('provider construction fails closed: bad account, missing token, foreign baseUrl', () => {
    expect(() => createCloudflareProvider({ accountId: 'nope', apiToken: CANARY }))
      .toThrow(/accountId/);
    expect(() => createCloudflareProvider({ accountId: ACCOUNT, apiToken: '' }))
      .toThrow(/apiToken/);
    expect(() => createCloudflareProvider({
      accountId: ACCOUNT, apiToken: CANARY, baseUrl: 'https://evil.example.com/client/v4',
    })).toThrow(/pinned/);
    expect(() => cloudflareProviderFromEnv({})).toThrow(/CLOUDFLARE_API_TOKEN/);
    expect(() => cloudflareProviderFromEnv({ CLOUDFLARE_API_TOKEN: CANARY }))
      .toThrow(/CLOUDFLARE_ACCOUNT_ID/);
  });
});

describe('cloud-management: manager policy gates', () => {
  test('shipped defaults are labelled defaults with confirm + practice on', () => {
    expect(DEFAULT_CLOUD_MANAGEMENT_POLICY.confirmBeforeDeploy).toBe(true);
    expect(DEFAULT_CLOUD_MANAGEMENT_POLICY.requirePractice).toBe(true);
    expect(DEFAULT_CLOUD_MANAGEMENT_POLICY.readOnly).toBe(false);
  });

  test('read-only refuses every mutation verb, reads still work', async () => {
    const { manager } = cfManager({ readOnly: true });
    await expect(manager.listServices('cloudflare')).resolves.toBeTruthy();
    for (const attempt of [
      () => manager.stage('cloudflare', 'my-worker', upload),
      () => manager.practice('cloudflare', 'my-worker', V2),
      () => manager.promote('cloudflare', 'my-worker', V2),
      () => manager.bigHook('cloudflare', 'my-worker'),
      () => manager.requestConfirmation('promote', { provider: 'cloudflare', service: 'my-worker', versionId: V2 }),
    ]) {
      await expect(attempt()).rejects.toMatchObject({ code: 'READ_ONLY' });
    }
  });

  test('allowedActions narrows; unknown provider/action fail closed', async () => {
    const { manager } = cfManager({ allowedActions: ['status', 'list-services'] });
    await expect(manager.listVersions('cloudflare', 'my-worker'))
      .rejects.toMatchObject({ code: 'ACTION_NOT_ALLOWED' });
    await expect(manager.listServices('gcp')).rejects.toMatchObject({ code: 'UNKNOWN_PROVIDER' });
    await expect(manager.execute('delete-everything' as never, { provider: 'cloudflare' }))
      .rejects.toMatchObject({ code: 'UNKNOWN_ACTION' });
  });

  test('policy validation: unknown keys, NaN, unknown actions are construction errors', () => {
    const provider = createDemoProvider();
    expect(() => createCloudManager({ providers: [provider], policy: { readOnlly: true } as never }))
      .toThrow(/unknown policy key/);
    expect(() => createCloudManager({ providers: [provider], policy: { confirmTtlMs: Number.NaN } }))
      .toThrow(/confirmTtlMs/);
    expect(() => createCloudManager({ providers: [provider], policy: { allowedActions: ['nuke'] as never } }))
      .toThrow(/unknown action/);
    expect(() => createCloudManager({ providers: [provider], policy: { maxUploadBytes: 10 ** 12 } }))
      .toThrow(/maxUploadBytes/);
  });

  test('promote without practice refused; stale practice refused', async () => {
    let now = 1_000_000;
    const manager = createCloudManager({
      providers: [createDemoProvider()], now: () => now,
      policy: { confirmBeforeDeploy: false, maxPracticeAgeMs: 60_000 },
    });
    await expect(manager.promote('demo', 'demo-api', 'demo-ver-2'))
      .rejects.toMatchObject({ code: 'PRACTICE_REQUIRED' });
    await manager.practice('demo', 'demo-api', 'demo-ver-2');
    now += 61_000;
    await expect(manager.promote('demo', 'demo-api', 'demo-ver-2'))
      .rejects.toMatchObject({ code: 'PRACTICE_STALE' });
    await manager.practice('demo', 'demo-api', 'demo-ver-2');
    await expect(manager.promote('demo', 'demo-api', 'demo-ver-2')).resolves.toBeTruthy();
  });

  test('failed practice blocks promote with PRACTICE_FAILED', async () => {
    const manager = createCloudManager({
      providers: [createDemoProvider()], policy: { confirmBeforeDeploy: false },
    });
    const staged = (await manager.stage('demo', 'demo-api', {
      ...upload, code: '// PRACTICE_FAIL\nexport default {};',
    })) as any;
    const report = await manager.practice('demo', 'demo-api', staged.version.id);
    expect(report.passed).toBe(false);
    await expect(manager.promote('demo', 'demo-api', staged.version.id))
      .rejects.toMatchObject({ code: 'PRACTICE_FAILED' });
  });

  test('confirmation: required, bound, single-use, expiring', async () => {
    let now = 5_000_000;
    const manager = createCloudManager({ providers: [createDemoProvider()], now: () => now });
    await manager.practice('demo', 'demo-api', 'demo-ver-2');
    await expect(manager.promote('demo', 'demo-api', 'demo-ver-2'))
      .rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    const confirm = await manager.requestConfirmation('promote', {
      provider: 'demo', service: 'demo-api', versionId: 'demo-ver-2',
    });
    expect(confirm.summary).toContain('DEMO');
    // Bound: same confirmId, different version -> mismatch.
    await expect(manager.promote('demo', 'demo-site', 'demo-ver-3', { confirmId: confirm.confirmId }))
      .rejects.toMatchObject({ code: 'PRACTICE_REQUIRED' }); // practice gate fires first, confirm not burned
    await manager.promote('demo', 'demo-api', 'demo-ver-2', { confirmId: confirm.confirmId });
    await expect(manager.promote('demo', 'demo-api', 'demo-ver-2', { confirmId: confirm.confirmId }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_INVALID' });
    const expiring = await manager.requestConfirmation('big-hook', { provider: 'demo', service: 'demo-api' });
    now += DEFAULT_CLOUD_MANAGEMENT_POLICY.confirmTtlMs + 1;
    await expect(manager.bigHook('demo', 'demo-api', { confirmId: expiring.confirmId }))
      .rejects.toMatchObject({ code: 'CONFIRMATION_EXPIRED' });
  });

  test('actionId idempotency: replay returns recorded result, mismatch refused', async () => {
    const manager = createCloudManager({
      providers: [createDemoProvider()], policy: { confirmBeforeDeploy: false },
    });
    const first = (await manager.stage('demo', 'demo-api', upload, { actionId: 'stage-1' })) as any;
    const replay = (await manager.stage('demo', 'demo-api', upload, { actionId: 'stage-1' })) as any;
    expect(replay.version.id).toBe(first.version.id);
    const versions = (await manager.listVersions('demo', 'demo-api')) as any;
    expect(versions.versions.filter((v: any) => v.id === first.version.id)).toHaveLength(1);
    await expect(manager.stage('demo', 'demo-api',
      { ...upload, code: 'export default { fetch: () => new Response("other") };' },
      { actionId: 'stage-1' })).rejects.toMatchObject({ code: 'ACTION_REPLAY_MISMATCH' });
  });

  test('ledger is hash-chained, includes refusals, redacts secrets', async () => {
    const { manager } = cfManager();
    await manager.practice('cloudflare', 'my-worker', V2);
    await expect(manager.promote('cloudflare', 'my-worker', V2))
      .rejects.toMatchObject({ code: 'CONFIRMATION_REQUIRED' });
    const ledger = manager.ledger();
    expect(ledger.map((e) => e.outcome)).toEqual(['ok', 'refused']);
    expect(await manager.verifyLedger()).toBe(true);
    expect(JSON.stringify(ledger)).not.toContain(CANARY);
    // Tamper evidence: mutating a copy does not verify against recomputation.
    const tampered = manager.ledger();
    tampered[0].detail = 'forged';
    const { sha256Hex, stableStringify } = await import('../src/cloud-management/index.js');
    const { hash, ...base } = tampered[0];
    expect(await sha256Hex(stableStringify(base))).not.toBe(hash);
  });

  test('provider-state cache: reads cached, mutation invalidates', async () => {
    const { manager, calls } = cfManager();
    await manager.listServices('cloudflare');
    await manager.listServices('cloudflare');
    expect(calls.filter((c) => c.url.endsWith('/workers/scripts'))).toHaveLength(1);
    const confirm = await manager.requestConfirmation('stage', {
      provider: 'cloudflare', service: 'my-worker', upload,
    });
    await manager.stage('cloudflare', 'my-worker', upload, { confirmId: confirm.confirmId });
    await manager.listServices('cloudflare');
    expect(calls.filter((c) => c.url.endsWith('/workers/scripts'))).toHaveLength(2);
  });
});

describe('cloud-management: demo provider', () => {
  test('demo is labelled everywhere and ceremony works in memory', async () => {
    const manager = createCloudManager({
      providers: [createDemoProvider()], policy: { confirmBeforeDeploy: false },
    });
    const status = (await manager.status('demo')) as any;
    expect(status.demo).toBe(true);
    expect(status.detail).toContain('DEMO');
    const services = (await manager.listServices('demo')) as any;
    expect(services.demo).toBe(true);
    expect(services.services.every((s: any) => s.demo === true)).toBe(true);
    await manager.practice('demo', 'demo-api', 'demo-ver-2');
    await manager.promote('demo', 'demo-api', 'demo-ver-2');
    const hooked = (await manager.bigHook('demo', 'demo-api')) as any;
    expect(hooked.restoredVersionIds).toEqual(['demo-ver-1']);
    expect(manager.ledger().every((e) => e.demo === true)).toBe(true);
  });
});

describe('cloud-management: dashboard API', () => {
  const TOKEN = 'dashboard-test-token';
  function demoDashboard() {
    return dashboardFromEnv({ ENDGO_CLOUD_DASHBOARD_TOKEN: TOKEN, ENDGO_CLOUD_DEMO: '1' }).dashboard;
  }
  const req = (method: string, path: string, body?: unknown, token: string | null = TOKEN) =>
    new Request(`http://127.0.0.1${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  test('HTML is single-file, no external assets, no token embedded', async () => {
    const dashboard = demoDashboard();
    const res = await dashboard.fetch(req('GET', '/', undefined, null));
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('endGO Cloud Management');
    expect(html).not.toContain(TOKEN);
    expect(html).not.toMatch(/src=["']https?:|href=["']https?:/);
    expect(res.headers.get('content-security-policy')).toContain("default-src 'none'");
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('API fails closed without/with wrong token; unconfigured token disables API', async () => {
    const dashboard = demoDashboard();
    expect((await dashboard.fetch(req('GET', '/api/status', undefined, null))).status).toBe(401);
    expect((await dashboard.fetch(req('GET', '/api/status', undefined, 'wrong-token'))).status).toBe(401);
    const noToken = createCloudDashboard({
      manager: createCloudManager({ providers: [createDemoProvider()] }),
    });
    const res = await noToken.fetch(req('GET', '/api/status'));
    expect(res.status).toBe(503);
    expect(((await res.json()) as any).error.code).toBe('DASHBOARD_TOKEN_NOT_CONFIGURED');
  });

  test('status/services/versions/ledger flow with demo labelling', async () => {
    const dashboard = demoDashboard();
    const status = await (await dashboard.fetch(req('GET', '/api/status'))).json() as any;
    expect(status.mode).toBe('demo');
    expect(status.providers[0]).toMatchObject({ id: 'demo', demo: true, ok: true });
    const versions = await (await dashboard.fetch(
      req('GET', '/api/versions?provider=demo&service=demo-api'))).json() as any;
    expect(versions.versions[0].livePercentage).toBeUndefined();
    expect(versions.deployments[0].versions[0].percentage).toBe(100);
    const ledger = await (await dashboard.fetch(req('GET', '/api/ledger'))).json() as any;
    expect(ledger.entries).toEqual([]);
  });

  test('unknown fields and bindings refused; credentials have no field', async () => {
    const dashboard = demoDashboard();
    const withKey = await dashboard.fetch(req('POST', '/api/actions', {
      action: 'status', provider: 'demo', apiToken: CANARY,
    }));
    expect(withKey.status).toBe(400);
    expect(JSON.stringify(await withKey.json())).not.toContain(CANARY);
    const withBindings = await dashboard.fetch(req('POST', '/api/actions', {
      action: 'stage', provider: 'demo', service: 'demo-api',
      upload: { ...upload, bindings: [{ type: 'secret_text', name: 'S', text: CANARY }] },
    }));
    expect(withBindings.status).toBe(400);
  });

  test('env wiring: token required, demo+real refused, partial CF refused, loopback guard', () => {
    expect(() => dashboardFromEnv({ ENDGO_CLOUD_DEMO: '1' })).toThrow(/ENDGO_CLOUD_DASHBOARD_TOKEN/);
    expect(() => dashboardFromEnv({
      ENDGO_CLOUD_DASHBOARD_TOKEN: TOKEN, ENDGO_CLOUD_DEMO: '1',
      CLOUDFLARE_API_TOKEN: CANARY, CLOUDFLARE_ACCOUNT_ID: ACCOUNT,
    })).toThrow(/Demo and real/);
    expect(() => dashboardFromEnv({
      ENDGO_CLOUD_DASHBOARD_TOKEN: TOKEN, CLOUDFLARE_API_TOKEN: CANARY,
    })).toThrow(/CLOUDFLARE_ACCOUNT_ID/);
    expect(() => dashboardFromEnv({
      ENDGO_CLOUD_DASHBOARD_TOKEN: TOKEN, ENDGO_CLOUD_DEMO: '1',
      ENDGO_CLOUD_DASHBOARD_HOST: '0.0.0.0',
    })).toThrow(/non-loopback/);
    const remote = dashboardFromEnv({
      ENDGO_CLOUD_DASHBOARD_TOKEN: TOKEN, ENDGO_CLOUD_DEMO: '1',
      ENDGO_CLOUD_DASHBOARD_HOST: '0.0.0.0', ENDGO_CLOUD_DASHBOARD_ALLOW_REMOTE: '1',
    });
    expect(remote.host).toBe('0.0.0.0');
    const unconfigured = dashboardFromEnv({ ENDGO_CLOUD_DASHBOARD_TOKEN: TOKEN });
    expect(unconfigured.mode).toBe('unconfigured');
    expect(unconfigured.host).toBe('127.0.0.1');
    expect(isLoopbackHost('127.0.0.1')).toBe(true);
    expect(isLoopbackHost('::1')).toBe(true);
    expect(isLoopbackHost('localhost')).toBe(true);
    expect(isLoopbackHost('192.168.1.10')).toBe(false);
    expect(isLoopbackHost('0.0.0.0')).toBe(false);
  });

  test('errors are CloudManagementError with code + httpStatus', () => {
    const err = new CloudManagementError('X', 'msg', 409);
    expect(err.code).toBe('X');
    expect(err.httpStatus).toBe(409);
  });
});

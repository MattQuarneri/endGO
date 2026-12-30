/**
 * Deployment example (docs/deployment.design.md): package upload to
 * STAGE via SDEP, practice-performance gate before PROMOTE, big-hook
 * ROLLBACK to PREVIOUS. These are the "true" truths of step 2 in the
 * TDD procedure; the pending truths live in
 * pending-tests/deployment.pending.ts and must fail.
 */
import { describe, expect, test } from 'bun:test';
import {
  buildPackage,
  createDeploymentApp,
  samplePackage,
  DEFAULT_DEPLOYMENT_POLICY,
  type DeploymentApp,
  type DeploymentPolicyInput,
} from '../examples/deployment/app.js';

const TOKEN = 'test-deploy-token';

function harness(policy?: DeploymentPolicyInput) {
  let now = Date.parse('2026-12-30T12:00:00Z');
  const app = createDeploymentApp({
    authToken: TOKEN,
    now: () => now,
    ...(policy ? { policy } : {}),
  });
  return {
    app,
    manager: app.manager,
    advance: (ms: number) => {
      now += ms;
    },
    async deploy(path: string, init: RequestInit = {}, token: string | null = TOKEN) {
      return app.fetch(
        new Request(`https://deploy.example${path}`, {
          ...init,
          headers: {
            'content-type': 'application/json',
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(init.headers as Record<string, string> | undefined),
          },
        }),
      );
    },
    async live(path: string, init: RequestInit = {}) {
      return app.fetch(new Request(`https://deploy.example${path}`, init));
    },
  };
}

async function uploadPracticePromote(app: DeploymentApp, label: 'v1' | 'v2') {
  const pkg = await samplePackage(label);
  await app.manager.uploadPackage(pkg);
  const report = await app.manager.practice(pkg.manifest.versionLabel);
  expect(report.passed).toBe(true);
  return app.manager.promote(pkg.manifest.versionLabel);
}

const BAD_ENTRY = `
export function createHandler() {
  return async () => new Response(JSON.stringify({ error: 'boom' }), {
    status: 500, headers: { 'content-type': 'application/json' },
  });
}
`;

async function badPackage(label = 'bad-1', criteria?: object) {
  return buildPackage({
    name: 'notes-api',
    versionLabel: label,
    entry: 'entry.js',
    files: { 'entry.js': BAD_ENTRY },
    criteria: criteria ?? { minRequests: 3, maxErrorRate: 0, requiredChecks: ['health'] },
  });
}

describe('deployment example: happy path', () => {
  test('upload v1 -> practice -> promote -> live; upload v2 -> practice -> promote -> live v2', async () => {
    const h = harness();
    const v1 = await samplePackage('v1');
    const up1 = await h.manager.uploadPackage(v1);
    expect(up1.changedFiles.added.sort()).toEqual(['entry.js', 'middleware.js', 'notes.js']);
    expect(up1.source).toBe(`sha256:${up1.digest}`);

    // STAGE only: live has nothing before promotion.
    let res = await h.live('/api/notes');
    expect(res.status).toBe(404);

    const report = await h.manager.practice('1.0.0');
    expect(report.passed).toBe(true);
    expect(report.digest).toBe(up1.digest);
    expect(report.requests).toBeGreaterThanOrEqual(
      DEFAULT_DEPLOYMENT_POLICY.practice.minRequests,
    );
    expect(report.errorRate).toBe(0);

    await h.manager.promote('1.0.0');
    res = await h.live('/api/notes');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-package-version')).toBe('1.0.0');
    expect(res.headers.get('x-sdep-environment')).toBe('LIVE');
    const v1Body = (await res.json()) as { notes: Array<Record<string, unknown>> };
    expect(v1Body.notes.length).toBeGreaterThan(0);
    expect(v1Body.notes[0]).not.toHaveProperty('summary');

    // Practice traffic stayed on STAGE: its created note is not live.
    expect(JSON.stringify(v1Body)).not.toContain('[practice]');

    const v2 = await samplePackage('v2');
    const up2 = await h.manager.uploadPackage(v2);
    expect(up2.changedFiles.changed.sort()).toEqual(['entry.js', 'notes.js']);
    expect(up2.changedFiles.unchanged).toEqual(['middleware.js']);
    expect(up2.changedFiles.added).toEqual([]);
    expect(up2.changedFiles.removed).toEqual([]);

    // Live still serves v1 while v2 sits in STAGE.
    res = await h.live('/api/health');
    expect(((await res.json()) as { version: string }).version).toBe('1.0.0');

    const report2 = await h.manager.practice('2.0.0');
    expect(report2.passed).toBe(true);
    await h.manager.promote('2.0.0');

    res = await h.live('/api/notes');
    expect(res.headers.get('x-package-version')).toBe('2.0.0');
    const v2Body = (await res.json()) as { notes: Array<Record<string, unknown>> };
    expect(v2Body.notes[0]).toHaveProperty('summary');

    res = await h.live('/api/notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'Ship the deployment example today' }),
    });
    expect(res.status).toBe(201);
    const created = (await res.json()) as { note: { summary?: string } };
    expect(created.note.summary).toBeDefined();

    const status = h.manager.status();
    expect(status.live?.versionLabel).toBe('2.0.0');
    expect(status.previousLive?.versionLabel).toBe('1.0.0');
    expect(status.stage?.versionLabel).toBe('2.0.0');
  });

  test('HTTP surface: upload/practice/promote/status/ledger over /deploy/*', async () => {
    const h = harness();
    const v1 = await samplePackage('v1');
    let res = await h.deploy('/deploy/packages', {
      method: 'POST',
      body: JSON.stringify(v1),
    });
    expect(res.status).toBe(201);
    const uploaded = (await res.json()) as { digest: string; changedFiles: { added: string[] } };
    expect(uploaded.changedFiles.added.length).toBe(3);

    res = await h.deploy('/deploy/practice', {
      method: 'POST',
      body: JSON.stringify({ version: '1.0.0' }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { passed: boolean }).passed).toBe(true);

    res = await h.deploy('/deploy/promote', {
      method: 'POST',
      body: JSON.stringify({ version: '1.0.0' }),
    });
    expect(res.status).toBe(200);

    res = await h.deploy('/deploy/status');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { live: { versionLabel: string } }).live.versionLabel).toBe(
      '1.0.0',
    );

    res = await h.deploy('/deploy/ledger');
    const ledger = (await res.json()) as {
      entries: Array<{ type: string; hash: string; prevHash: string }>;
    };
    expect(ledger.entries.map((e) => e.type)).toEqual(['upload', 'practice', 'promote']);
    // Hash chain: each entry links to the previous.
    for (let i = 1; i < ledger.entries.length; i++) {
      expect(ledger.entries[i].prevHash).toBe(ledger.entries[i - 1].hash);
    }
  });

  test('STAGE is not reachable from the data plane (no environment passthrough)', async () => {
    const h = harness();
    await uploadPracticePromote(h.app, 'v1');
    const v2 = await samplePackage('v2');
    await h.manager.uploadPackage(v2); // v2 in STAGE, v1 live
    const res = await h.live('/api/health', {
      headers: { 'x-sdep-environment': 'STAGE', 'x-endgo-deployment-env': 'STAGE' },
    });
    expect(((await res.json()) as { version: string }).version).toBe('1.0.0');
    expect(res.headers.get('x-sdep-environment')).toBe('LIVE');
  });
});

describe('deployment example: practice gate', () => {
  test('promote without practice is refused', async () => {
    const h = harness();
    await h.manager.uploadPackage(await samplePackage('v1'));
    await expect(h.manager.promote('1.0.0')).rejects.toMatchObject({
      code: 'PRACTICE_REQUIRED',
    });
    const res = await h.live('/api/notes');
    expect(res.status).toBe(404);
    // The refusal is ledgered.
    expect(h.manager.ledger().map((e) => e.type)).toContain('promote_refused');
  });

  test('failed practice (package 500s) blocks promote', async () => {
    const h = harness();
    await h.manager.uploadPackage(await badPackage());
    const report = await h.manager.practice('bad-1');
    expect(report.passed).toBe(false);
    expect(report.errorRate).toBe(1);
    await expect(h.manager.promote('bad-1')).rejects.toMatchObject({
      code: 'PRACTICE_FAILED',
    });
  });

  test('no explicit criteria anywhere: practice cannot pass', async () => {
    const h = harness();
    const pkg = await buildPackage({
      name: 'notes-api',
      versionLabel: 'no-criteria',
      entry: 'entry.js',
      files: (await samplePackage('v1')).files,
      // no criteria in manifest, none in the practice call
    });
    await h.manager.uploadPackage(pkg);
    const report = await h.manager.practice('no-criteria');
    expect(report.passed).toBe(false);
    expect(report.reasons.join(' ')).toMatch(/criteria/i);
    await expect(h.manager.promote('no-criteria')).rejects.toMatchObject({
      code: 'PRACTICE_FAILED',
    });
  });

  test('criteria gaming: weakening criteria cannot widen policy, and a report binds its digest', async () => {
    const h = harness();
    // Bad package, but practice asks for criteria that would pass it:
    // maxErrorRate 1 and minRequests 1. Policy clamps both.
    await h.manager.uploadPackage(await badPackage());
    const report = await h.manager.practice('bad-1', {
      criteria: { minRequests: 1, maxErrorRate: 1, maxP95Ms: 60_000 },
    });
    expect(report.criteria.maxErrorRate).toBe(DEFAULT_DEPLOYMENT_POLICY.practice.maxErrorRate);
    expect(report.criteria.minRequests).toBe(DEFAULT_DEPLOYMENT_POLICY.practice.minRequests);
    expect(report.passed).toBe(false);
    await expect(h.manager.promote('bad-1')).rejects.toMatchObject({
      code: 'PRACTICE_FAILED',
    });

    // A passing report for v1 does not promote v2 (different digest).
    const h2 = harness();
    await h2.manager.uploadPackage(await samplePackage('v1'));
    const ok = await h2.manager.practice('1.0.0');
    expect(ok.passed).toBe(true);
    await h2.manager.uploadPackage(await samplePackage('v2'));
    await expect(h2.manager.promote('2.0.0')).rejects.toMatchObject({
      code: 'PRACTICE_REQUIRED',
    });

    // Re-uploading the same label with weakened manifest criteria is a
    // different digest; the old report does not carry over.
    const weakened = await buildPackage({
      name: 'notes-api',
      versionLabel: '1.0.0',
      entry: 'entry.js',
      files: (await samplePackage('v1')).files,
      criteria: { minRequests: 1, maxErrorRate: 1 },
    });
    const up = await h2.manager.uploadPackage(weakened);
    expect(up.digest).not.toBe(ok.digest);
    await expect(h2.manager.promote(up.digest)).rejects.toMatchObject({
      code: 'PRACTICE_REQUIRED',
    });
  });

  test('stale practice report refuses promote', async () => {
    const h = harness();
    await h.manager.uploadPackage(await samplePackage('v1'));
    const report = await h.manager.practice('1.0.0');
    expect(report.passed).toBe(true);
    h.advance(DEFAULT_DEPLOYMENT_POLICY.practice.maxPracticeAgeMs + 1);
    await expect(h.manager.promote('1.0.0')).rejects.toMatchObject({
      code: 'PRACTICE_STALE',
    });
  });
});

describe('deployment example: upload verification', () => {
  test('tampered file content (hash mismatch) is refused', async () => {
    const h = harness();
    const pkg = await samplePackage('v1');
    (pkg.files as Record<string, string>)['notes.js'] += '\n// tampered\n';
    await expect(h.manager.uploadPackage(pkg)).rejects.toMatchObject({
      code: 'HASH_MISMATCH',
    });
    expect(h.manager.status().stage).toBeNull();
  });

  test('missing file, extra file, and missing entry are refused', async () => {
    const h = harness();
    const missing = await samplePackage('v1');
    delete (missing.files as Record<string, string>)['middleware.js'];
    await expect(h.manager.uploadPackage(missing)).rejects.toMatchObject({
      code: 'PACKAGE_INCOMPLETE',
    });

    const extra = await samplePackage('v1');
    (extra.files as Record<string, string>)['surprise.js'] = 'export const x = 1;';
    await expect(h.manager.uploadPackage(extra)).rejects.toMatchObject({
      code: 'PACKAGE_INCOMPLETE',
    });

    const noEntry = await buildPackage({
      name: 'notes-api',
      versionLabel: 'no-entry',
      entry: 'main.js',
      files: { 'entry.js': 'export function createHandler() { return async () => new Response("x"); }' },
      criteria: { minRequests: 1 },
    });
    await expect(h.manager.uploadPackage(noEntry)).rejects.toMatchObject({
      code: 'PACKAGE_INCOMPLETE',
    });
  });

  test('changed-files diff: added, changed, removed, unchanged', async () => {
    const h = harness();
    const a = await buildPackage({
      name: 'pkg',
      versionLabel: 'a',
      entry: 'entry.js',
      files: {
        'entry.js': 'export function createHandler() { return async () => new Response("a"); }',
        'keep.js': 'export const k = 1;',
        'drop.js': 'export const d = 1;',
      },
      criteria: { minRequests: 1 },
    });
    await h.manager.uploadPackage(a);
    const b = await buildPackage({
      name: 'pkg',
      versionLabel: 'b',
      entry: 'entry.js',
      files: {
        'entry.js': 'export function createHandler() { return async () => new Response("b"); }',
        'keep.js': 'export const k = 1;',
        'new.js': 'export const n = 1;',
      },
      criteria: { minRequests: 1 },
    });
    const up = await h.manager.uploadPackage(b);
    expect(up.changedFiles).toEqual({
      added: ['new.js'],
      changed: ['entry.js'],
      removed: ['drop.js'],
      unchanged: ['keep.js'],
    });
  });
});

describe('deployment example: big hook', () => {
  test('big hook restores the previous working act; no previous refuses', async () => {
    const h = harness();
    await expect(h.manager.bigHook('too soon')).rejects.toMatchObject({
      code: 'NO_PREVIOUS',
    });
    await uploadPracticePromote(h.app, 'v1');
    // Only one act has ever been live: still no hook target.
    await expect(h.manager.bigHook('still too soon')).rejects.toMatchObject({
      code: 'NO_PREVIOUS',
    });
    await uploadPracticePromote(h.app, 'v2');
    let res = await h.live('/api/health');
    expect(((await res.json()) as { version: string }).version).toBe('2.0.0');

    const hooked = await h.manager.bigHook('v2 is bombing');
    expect(hooked.live.versionLabel).toBe('1.0.0');
    res = await h.live('/api/health');
    expect(((await res.json()) as { version: string }).version).toBe('1.0.0');
    expect(h.manager.ledger().map((e) => e.type)).toContain('big_hook');

    // A second hook must not toggle the bad act back on stage, and the
    // pulled version is quarantined until a fresh practice.
    await expect(h.manager.bigHook('again')).rejects.toMatchObject({
      code: 'NO_PREVIOUS',
    });
    await expect(h.manager.promote('2.0.0')).rejects.toMatchObject({
      code: 'PRACTICE_REQUIRED',
    });
    res = await h.live('/api/health');
    expect(((await res.json()) as { version: string }).version).toBe('1.0.0');
  });

  test('auto-rollback: live error-rate breach over the window pulls the hook', async () => {
    const h = harness({
      autoRollback: { enabled: true, windowRequests: 3, maxErrorRate: 0.5 },
    });
    await uploadPracticePromote(h.app, 'v1');
    // v2 passes practice (health/list/create fine) but 500s on /api/boom.
    const v2files = { ...(await samplePackage('v2')).files };
    v2files['entry.js'] = v2files['entry.js'].replace(
      'return (request) => app.fetch(request);',
      `return (request) => new URL(request.url).pathname === '/api/boom'
        ? new Response('boom', { status: 500 })
        : app.fetch(request);`,
    );
    expect(v2files['entry.js']).toContain('/api/boom');
    const pkg = await buildPackage({
      name: 'notes-api',
      versionLabel: '2.0.0',
      entry: 'entry.js',
      files: v2files,
      criteria: { minRequests: 6, maxErrorRate: 0 },
    });
    await h.manager.uploadPackage(pkg);
    expect((await h.manager.practice('2.0.0')).passed).toBe(true);
    await h.manager.promote('2.0.0');

    for (let i = 0; i < 3; i++) {
      const res = await h.live('/api/boom');
      expect(res.status).toBe(500);
    }
    // Window breached: the hook pulled v2, v1 is live again.
    expect(h.manager.status().live?.versionLabel).toBe('1.0.0');
    const res = await h.live('/api/health');
    expect(((await res.json()) as { version: string }).version).toBe('1.0.0');
    expect(h.manager.ledger().map((e) => e.type)).toContain('auto_rollback');
  });

  test('concurrent promote + big hook are serialized, no corruption', async () => {
    const h = harness();
    await uploadPracticePromote(h.app, 'v1');
    await h.manager.uploadPackage(await samplePackage('v2'));
    expect((await h.manager.practice('2.0.0')).passed).toBe(true);

    // Fire both without awaiting: FIFO queue => promote lands, then hook.
    const [promoted, hooked] = await Promise.allSettled([
      h.manager.promote('2.0.0'),
      h.manager.bigHook('concurrent'),
    ]);
    expect(promoted.status).toBe('fulfilled');
    expect(hooked.status).toBe('fulfilled');
    expect(h.manager.status().live?.versionLabel).toBe('1.0.0');
    expect(h.manager.status().previousLive).toBeNull(); // hook target consumed, bad act quarantined
    const res = await h.live('/api/health');
    expect(((await res.json()) as { version: string }).version).toBe('1.0.0');

    // Double promote of the same version: exactly one wins.
    const h2 = harness();
    await h2.manager.uploadPackage(await samplePackage('v1'));
    await h2.manager.practice('1.0.0');
    const results = await Promise.allSettled([
      h2.manager.promote('1.0.0'),
      h2.manager.promote('1.0.0'),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled').length).toBe(1);
    expect(results.filter((r) => r.status === 'rejected').length).toBe(1);
    expect(h2.manager.status().live?.versionLabel).toBe('1.0.0');
  });
});

describe('deployment example: auth', () => {
  test('/deploy/* requires the bearer token; unset token fails closed', async () => {
    const h = harness();
    for (const token of [null, 'wrong-token']) {
      const res = await h.deploy('/deploy/status', {}, token);
      expect(res.status).toBe(401);
    }
    const ok = await h.deploy('/deploy/status');
    expect(ok.status).toBe(200);

    // No token and no explicit allowUnauthenticated: construction refuses.
    expect(() => createDeploymentApp({})).toThrow(/authToken|allowUnauthenticated/);
    // Explicit opt-in is the only way open.
    const open = createDeploymentApp({ allowUnauthenticated: true });
    const res = await open.fetch(new Request('https://x/deploy/status'));
    expect(res.status).toBe(200);
  });
});

/**
 * SDEP canonical model (docs/sdep-canonical.design.md): policy object,
 * audit fixes, and the composable endpoint/middleware pipeline.
 * Step 2 of the TDD procedure — these are the "true" truths; the
 * pending truths live in pending-tests/sdep.pending.ts.
 */
import { describe, expect, test } from 'bun:test';
import { endGO } from '../src/index.js';
import {
  createSdep,
  DEFAULT_SDEP_POLICY,
  defineSdepControlEndpoint,
  InMemorySdepStore,
  mountSdep,
  parseSdepStatement,
  resolveSdepPolicy,
  sdepAuth,
  sdepErrorEnvelope,
  sdepIdempotency,
  sdepLocals,
  sdepParse,
  type SdepActor,
  type SdepOptions,
} from '../src/sdep.js';

const admin: SdepActor = { subject: 'admin', scopes: ['sdep:admin'] };
const anon: SdepActor = { subject: 'anon', scopes: [] };

function harness(opts: SdepOptions = {}, startMs = Date.parse('2026-12-12T08:50:00Z')) {
  let now = startMs;
  const sdep = createSdep({ now: () => now, allowUnauthenticated: true, random: () => 0, ...opts });
  return {
    sdep,
    plane: sdep.plane,
    advance: (ms: number) => {
      now += ms;
    },
    exec: (statement: string, actor: SdepActor = anon, o?: { ifMatch?: string }) =>
      sdep.plane.execute(parseSdepStatement(statement), actor, o),
    control: (statement: string, headers: Record<string, string> = {}) =>
      sdep.control(
        new Request('https://control.example/v1/sdep', {
          method: 'POST',
          headers: { 'content-type': 'application/sdep', ...headers },
          body: statement,
        }),
      ),
  };
}

const V1 = 'sha256:aaa';
const V2 = 'sha256:bbb';
const V3 = 'sha256:ccc';

function bind(h: ReturnType<typeof harness>, health?: () => boolean | Promise<boolean>) {
  h.plane.registerHandler(V1, { signature: 'REQ_RES', handler: () => new Response('v1') });
  h.plane.registerHandler(V2, {
    signature: 'REQ_RES',
    handler: () => new Response('v2'),
    ...(health ? { health } : {}),
  });
  h.plane.registerHandler(V3, { signature: 'REQ_RES', handler: () => new Response('v3') });
}

const deploy = (source: string, env = 'LIVE', flow = 'IMMEDIATE', extra = '') =>
  `DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${source} TO ${env} FLOW ${flow} ${extra};`;

describe('SDEP policy object', () => {
  test('DEFAULT_SDEP_POLICY snapshot = today behavior (shipped defaults)', () => {
    expect(DEFAULT_SDEP_POLICY).toEqual({
      deploy: { allowToLive: true },
      promote: { requireStaged: false },
      dispatch: { stageHeader: 'allow' },
      idempotency: { ttlMs: 24 * 3_600_000 },
      retention: { keepVersions: 0, historyMaxEntries: 0 },
      guard: { threatRatio: 0.8, minSamples: 1 },
      telemetry: { maxSamples: 100_000 },
      rollback: { previousMode: 'toggle' },
      webhook: { allowedHosts: [] },
    });
  });

  test('resolveSdepPolicy merges, rejects unknown keys and out-of-range values at boot', () => {
    const resolved = resolveSdepPolicy({ deploy: { allowToLive: false } });
    expect(resolved.deploy.allowToLive).toBe(false);
    expect(resolved.dispatch.stageHeader).toBe('allow');
    expect(() => resolveSdepPolicy({ bogus: {} } as never)).toThrow(/bogus/);
    expect(() => resolveSdepPolicy({ deploy: { allowToLiv: false } } as never)).toThrow(/allowToLiv/);
    // Config narrows, never widens: idempotency TTL has a 24h floor.
    expect(() => resolveSdepPolicy({ idempotency: { ttlMs: 1000 } })).toThrow(/ttlMs/);
    expect(() => resolveSdepPolicy({ guard: { threatRatio: 1.5 } })).toThrow(/threatRatio/);
    expect(() => resolveSdepPolicy({ dispatch: { stageHeader: 'maybe' as never } })).toThrow(/stageHeader/);
    expect(() => resolveSdepPolicy({ retention: { keepVersions: -1 } })).toThrow(/keepVersions/);
    expect(() => resolveSdepPolicy({ retention: { keepVersions: 1.5 } })).toThrow(/keepVersions/);
    expect(() => createSdep({ policy: { nope: 1 } as never })).toThrow(/nope/);
    const h = harness({ policy: { deploy: { allowToLive: false } } });
    expect(h.plane.policy.deploy.allowToLive).toBe(false);
  });
});

describe('SDEP audit fixes: META flow, If-Match, validation', () => {
  test('META FLOW exposes previous_version and transition detail', async () => {
    const h = harness();
    bind(h);
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(deploy(V2, 'LIVE', 'ROLLED(STEP 25%, INTERVAL 5m)'));
    let meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    let flow = meta.data.flow as Record<string, any>;
    expect(flow.transition).toMatchObject({
      kind: 'ROLLED',
      to_version: '@2026-12-12T08:51:00Z',
      progress_pct: 25,
      paused: false,
    });
    h.advance(15 * 60_000);
    await h.plane.tick();
    meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    flow = meta.data.flow as Record<string, any>;
    expect(flow.state).toBe('STABLE');
    expect(flow.previous_version).toBe('@2026-12-12T08:50:00Z');
    expect(flow.transition).toBeUndefined();
  });

  test('If-Match honored on DEPLOY/PROMOTE/DROP; DROP returns ETag; ROLLBACK exempt', async () => {
    const h = harness();
    bind(h);
    const d1 = await h.exec(deploy(V1, 'STAGE'));
    await expect(
      h.exec(deploy(V2, 'STAGE'), anon, { ifMatch: '"999"' }),
    ).rejects.toMatchObject({ code: 'STALE_FLOW_STATE', httpStatus: 412 });
    h.advance(60_000);
    await h.exec(deploy(V2, 'STAGE'), anon, { ifMatch: d1.etag });
    const meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    await expect(
      h.exec('PROMOTE /svc@2026-12-12T08:51:00Z TO LIVE FLOW IMMEDIATE;', anon, { ifMatch: '"999"' }),
    ).rejects.toMatchObject({ code: 'STALE_FLOW_STATE' });
    const promoted = await h.exec('PROMOTE /svc@2026-12-12T08:51:00Z TO LIVE FLOW IMMEDIATE;', anon, {
      ifMatch: meta.etag,
    });
    expect(promoted.etag).toBeDefined();
    // ROLLBACK ignores If-Match (spec-exempt).
    const rolled = await h.exec('ROLLBACK /svc IN LIVE TO @2026-12-12T08:50:00Z FLOW IMMEDIATE;', anon, {
      ifMatch: '"999"',
    });
    expect(rolled.status).toBe('OK');
    await expect(h.exec('DROP /svc IN LIVE;', anon, { ifMatch: '"999"' })).rejects.toMatchObject({
      code: 'STALE_FLOW_STATE',
    });
    const dropped = await h.exec('DROP /svc IN LIVE;');
    expect(dropped.etag).toBeDefined();
  });

  test('validation hardening: zero durations, ROUTE duplicates and 0% weights', async () => {
    for (const bad of [
      'DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE x TO LIVE FLOW ROLLED(STEP 10%, INTERVAL 0s);',
      'DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE x TO LIVE FLOW DELAYED(0s);',
      'PROMOTE /svc@2026-12-12T08:50:00Z TO LIVE FLOW IMMEDIATE HEALTH (INTERVAL 0s, TIMEOUT 2s, FAILURES 3);',
      'PROMOTE /svc@2026-12-12T08:50:00Z TO LIVE FLOW IMMEDIATE HEALTH (INTERVAL 10s, TIMEOUT 0s, FAILURES 3);',
      'PROMOTE /svc@2026-12-12T08:50:00Z TO LIVE FLOW IMMEDIATE HEALTH (INTERVAL 10s, TIMEOUT 2s, FAILURES 0);',
      'PROMOTE /svc@2026-12-12T08:50:00Z TO LIVE FLOW ROLLED(STEP 10%, INTERVAL 5m) GUARD (LATENCY(p99) < 0ms) ON_BREACH PAUSE;',
      'SUBSCRIBE HEARTBEAT INTERVAL 0s FOR /svc TO "https://m.example/hb";',
      'META FLOW FOR /svc WINDOW 0s;',
    ]) {
      expect(() => parseSdepStatement(bad)).toThrow();
    }
    const h = harness();
    bind(h);
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(deploy(V2, 'STAGE'));
    await expect(
      h.exec(
        'ROUTE /svc IN LIVE SPLIT @2026-12-12T08:50:00Z WEIGHT 50%, @2026-12-12T08:50:00Z WEIGHT 50% BY RANDOM;',
      ),
    ).rejects.toMatchObject({ code: 'ARTIFACT_INVALID' });
    await expect(
      h.exec(
        'ROUTE /svc IN LIVE SPLIT @2026-12-12T08:50:00Z WEIGHT 100%, @2026-12-12T08:51:00Z WEIGHT 0% BY RANDOM;',
      ),
    ).rejects.toMatchObject({ code: 'ARTIFACT_INVALID' });
  });
});

describe('SDEP audit fixes: health and guard evaluation', () => {
  test('missing health probe fails closed when HEALTH declared', async () => {
    const h = harness();
    bind(h); // no health probe on v2
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(
      deploy(V2, 'LIVE', 'ROLLED(STEP 50%, INTERVAL 5m)', 'HEALTH (INTERVAL 10s, TIMEOUT 2s, FAILURES 1)'),
    );
    h.advance(5 * 60_000);
    await h.plane.tick();
    const meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as any).routes).toEqual([
      { version: '@2026-12-12T08:50:00Z', weight: 100 },
    ]);
    expect(h.plane.events.map((e) => e.event_type)).toContain('HEALTH_DEGRADED');
  });

  test('hanging health probe times out instead of hanging the step', async () => {
    const h = harness();
    bind(h, () => new Promise<boolean>(() => {})); // never resolves
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(
      deploy(V2, 'LIVE', 'ROLLED(STEP 50%, INTERVAL 5m)', 'HEALTH (INTERVAL 10s, TIMEOUT 10ms, FAILURES 1)'),
    );
    h.advance(5 * 60_000);
    await h.plane.tick(); // must return, not hang
    const meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as any).routes).toEqual([
      { version: '@2026-12-12T08:50:00Z', weight: 100 },
    ]);
  });

  test('first ROLLED step is health-checked before traffic shifts', async () => {
    const h = harness();
    bind(h, () => false);
    await h.exec(deploy(V1));
    h.advance(60_000);
    const res = await h.exec(
      deploy(V2, 'LIVE', 'ROLLED(STEP 50%, INTERVAL 5m)', 'HEALTH (INTERVAL 10s, TIMEOUT 2s, FAILURES 1)'),
    );
    expect((res.data.flow as any).routes).toEqual([
      { version: '@2026-12-12T08:50:00Z', weight: 100 },
    ]);
    expect(h.plane.events.map((e) => e.event_type)).toContain('GUARD_BREACHED');
  });

  test('DELAYED guard is evaluated at activation; breach prevents the swap', async () => {
    const h = harness();
    bind(h);
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(
      deploy(V2, 'LIVE', 'DELAYED(10m)', 'GUARD (ERROR_RATE < 10%) ON_BREACH ROLLBACK'),
    );
    for (let i = 0; i < 10; i++) {
      h.plane.telemetry.record({
        service: '/svc',
        environment: 'LIVE',
        version: '@2026-12-12T08:51:00Z',
        atMs: Date.parse('2026-12-12T08:51:00Z'),
        latencyMs: 5,
        error: true,
      });
    }
    h.advance(10 * 60_000);
    await h.plane.tick();
    const res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe('v1');
    expect(h.plane.events.map((e) => e.event_type)).toContain('GUARD_BREACHED');
  });

  test('guard.minSamples and guard.threatRatio are policy', async () => {
    const h = harness({ policy: { guard: { minSamples: 20, threatRatio: 0.5 } } });
    bind(h);
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(
      deploy(V2, 'LIVE', 'ROLLED(STEP 50%, INTERVAL 5m)', 'GUARD (ERROR_RATE < 10%) ON_BREACH ROLLBACK'),
    );
    // 10 samples, all errors: below minSamples, so no breach yet.
    for (let i = 0; i < 10; i++) {
      h.plane.telemetry.record({
        service: '/svc', environment: 'LIVE', version: '@2026-12-12T08:51:00Z',
        atMs: Date.parse('2026-12-12T08:51:00Z'), latencyMs: 5, error: true,
      });
    }
    h.advance(5 * 60_000);
    await h.plane.tick();
    let meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as any).state).toBe('STABLE'); // rollout completed
  });

  test('plane.resume() un-pauses a PAUSEd transition', async () => {
    let healthy = false;
    const h = harness();
    bind(h, () => healthy);
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(
      deploy(
        V2, 'LIVE', 'ROLLED(STEP 50%, INTERVAL 5m)',
        'HEALTH (INTERVAL 10s, TIMEOUT 2s, FAILURES 1) GUARD (ERROR_RATE < 10%) ON_BREACH PAUSE',
      ),
    );
    let meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    // First step health failure with ON_BREACH PAUSE: paused before shifting.
    expect((meta.data.flow as any).state).toBe('PAUSED');
    healthy = true;
    expect(await h.plane.resume('/svc', 'LIVE')).toBe(true);
    h.advance(5 * 60_000);
    await h.plane.tick();
    meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as any).routes).toEqual([
      { version: '@2026-12-12T08:51:00Z', weight: 100 },
    ]);
    expect(await h.plane.resume('/svc', 'LIVE')).toBe(false);
  });
});

describe('SDEP audit fixes: policy enforcement', () => {
  test('deploy.allowToLive=false refuses DEPLOY TO LIVE with POLICY_VIOLATION', async () => {
    const h = harness({ policy: { deploy: { allowToLive: false } } });
    bind(h);
    await expect(h.exec(deploy(V1, 'LIVE'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      h.plane.events.some((e) => e.channel === 'alert' && e.event_type === 'POLICY_VIOLATION'),
    ).toBe(true);
    const ok = await h.exec(deploy(V1, 'STAGE'));
    expect(ok.status).toBe('OK');
    // Refusal was audited in history.
    const meta = await h.exec('META HISTORY FOR /svc IN STAGE;');
    expect((meta.data.history as any[]).map((e) => e.action)).toContain('DEPLOY_REFUSED');
  });

  test('promoteGuard seam: configured gate enforced, absent = current behavior', async () => {
    const gated = harness({
      promoteGuard: ({ version }) =>
        version === '@2026-12-12T08:50:00Z' ? 'practice required' : true,
    });
    bind(gated);
    await gated.exec(deploy(V1, 'STAGE'));
    await expect(
      gated.exec('PROMOTE /svc@2026-12-12T08:50:00Z TO LIVE FLOW IMMEDIATE;'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    gated.advance(60_000);
    await gated.exec(deploy(V2, 'STAGE'));
    const ok = await gated.exec('PROMOTE /svc@2026-12-12T08:51:00Z TO LIVE FLOW IMMEDIATE;');
    expect(ok.status).toBe('OK');

    const ungated = harness();
    bind(ungated);
    await ungated.exec(deploy(V1, 'STAGE'));
    expect(
      (await ungated.exec('PROMOTE /svc@2026-12-12T08:50:00Z TO LIVE FLOW IMMEDIATE;')).status,
    ).toBe('OK');
  });

  test('promote.requireStaged policy', async () => {
    const h = harness({ policy: { promote: { requireStaged: true } } });
    bind(h);
    await h.exec(deploy(V1, 'LIVE')); // live but never staged
    h.advance(60_000);
    await h.exec(deploy(V2, 'STAGE'));
    await expect(
      h.exec('PROMOTE /svc@2026-12-12T08:50:00Z TO LIVE FLOW IMMEDIATE;'),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      (await h.exec('PROMOTE /svc@2026-12-12T08:51:00Z TO LIVE FLOW IMMEDIATE;')).status,
    ).toBe('OK');
  });

  test('dispatch.stageHeader deny / authenticated / allow', async () => {
    const deny = harness({ policy: { dispatch: { stageHeader: 'deny' } } });
    bind(deny);
    await deny.exec(deploy(V1, 'LIVE'));
    deny.advance(60_000);
    await deny.exec(deploy(V2, 'STAGE'));
    let res = await deny.sdep.dispatch(
      new Request('https://x/svc', { headers: { 'x-sdep-environment': 'STAGE' } }),
    );
    expect(await res.text()).toBe('v1');
    // Explicit dispatch option still selects STAGE (host intent, not header).
    res = await deny.sdep.dispatch(new Request('https://x/svc'), { environment: 'STAGE' });
    expect(await res.text()).toBe('v2');

    const auth = harness({ policy: { dispatch: { stageHeader: 'authenticated' } } });
    bind(auth);
    await auth.exec(deploy(V1, 'LIVE'));
    auth.advance(60_000);
    await auth.exec(deploy(V2, 'STAGE'));
    res = await auth.sdep.dispatch(
      new Request('https://x/svc', { headers: { 'x-sdep-environment': 'STAGE' } }),
    );
    expect(await res.text()).toBe('v1');
    res = await auth.sdep.dispatch(
      new Request('https://x/svc', { headers: { 'x-sdep-environment': 'STAGE' } }),
      { actor: { subject: 'op', scopes: ['sdep:read'] } },
    );
    expect(await res.text()).toBe('v2');
  });

  test('rollback.previousMode consume clears PREVIOUS after use', async () => {
    const h = harness({ policy: { rollback: { previousMode: 'consume' } } });
    bind(h);
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(deploy(V2));
    await h.exec('ROLLBACK /svc IN LIVE TO PREVIOUS FLOW IMMEDIATE;');
    let res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe('v1');
    await expect(h.exec('ROLLBACK /svc IN LIVE TO PREVIOUS FLOW IMMEDIATE;')).rejects.toMatchObject({
      code: 'VERSION_NOT_FOUND',
    });
    res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe('v1');
  });
});

describe('SDEP audit fixes: artifact digest, retention, audit', () => {
  test('SOURCE sha256:<hex> digest mismatch is ARTIFACT_INVALID (registered and resolved)', async () => {
    const good = 'a'.repeat(64);
    const bad = 'b'.repeat(64);
    const h = harness();
    h.plane.registerHandler(`sha256:${good}`, {
      signature: 'REQ_RES',
      handler: () => new Response('ok'),
      digest: bad,
    });
    await expect(
      h.exec(`DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE sha256:${good} TO STAGE FLOW IMMEDIATE;`),
    ).rejects.toMatchObject({ code: 'ARTIFACT_INVALID' });

    const h2 = harness({
      artifactResolver: () => ({
        signature: 'REQ_RES' as const,
        handler: () => new Response('ok'),
        digest: good,
      }),
    });
    const ok = await h2.exec(
      `DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE sha256:${good} TO STAGE FLOW IMMEDIATE;`,
    );
    expect(ok.status).toBe('OK');
    const meta = await h2.exec('META FLOW FOR /svc IN STAGE;');
    expect((meta.data.bindings as any[])[0].digest).toBe(good);
  });

  test('retention.keepVersions prunes on DEPLOY, protecting routed/PREVIOUS/transition', async () => {
    const h = harness({ policy: { retention: { keepVersions: 2 } } });
    bind(h);
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(deploy(V2)); // previous = v1
    h.advance(60_000);
    await h.exec(deploy(V3)); // previous = v2; v1 pruned
    let meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.bindings as any[]).map((b) => b.version)).toEqual([
      '@2026-12-12T08:51:00Z',
      '@2026-12-12T08:52:00Z',
    ]);
    await expect(
      h.exec('ROLLBACK /svc IN LIVE TO @2026-12-12T08:50:00Z FLOW IMMEDIATE;'),
    ).rejects.toMatchObject({ code: 'VERSION_NOT_FOUND' });

    // Routed versions are protected even beyond the keep count.
    const h2 = harness({ policy: { retention: { keepVersions: 1 } } });
    bind(h2);
    await h2.exec(deploy(V1));
    h2.advance(60_000);
    await h2.exec(deploy(V2, 'STAGE'));
    await h2.exec(
      'ROUTE /svc IN LIVE SPLIT @2026-12-12T08:50:00Z WEIGHT 50%, @2026-12-12T08:51:00Z WEIGHT 50% BY RANDOM;',
    );
    h2.advance(60_000);
    await h2.exec(deploy(V3, 'STAGE'));
    meta = await h2.exec('META FLOW FOR /svc IN LIVE;');
    const versions = (meta.data.bindings as any[]).map((b) => b.version);
    expect(versions).toContain('@2026-12-12T08:50:00Z');
    expect(versions).toContain('@2026-12-12T08:51:00Z');
  });

  test('DROP clears dangling previousVersion', async () => {
    const h = harness();
    bind(h);
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(deploy(V2)); // previous = v1
    await h.exec('DROP /svc@2026-12-12T08:50:00Z IN LIVE;');
    await expect(h.exec('ROLLBACK /svc IN LIVE TO PREVIOUS FLOW IMMEDIATE;')).rejects.toMatchObject({
      code: 'VERSION_NOT_FOUND',
    });
    const meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as any).previous_version).toBeUndefined();
  });

  test('DROP of a rolled-from (fromRoutes) version refused mid-ROLLED, env and whole-version', async () => {
    const h = harness();
    bind(h);
    await h.exec(deploy(V1));
    h.advance(60_000);
    await h.exec(deploy(V2, 'LIVE', 'ROLLED(STEP 20%, INTERVAL 5m)'));
    // Repro 1: DROP IN LIVE must not silently resurrect on the next tick.
    await expect(h.exec('DROP /svc@2026-12-12T08:50:00Z IN LIVE;')).rejects.toMatchObject({
      code: 'CONFLICT_ACTIVE_ROLLOUT',
    });
    // Repro 2: DROP entirely must not leave routes to a deleted version.
    await expect(h.exec('DROP /svc@2026-12-12T08:50:00Z;')).rejects.toMatchObject({
      code: 'CONFLICT_ACTIVE_ROLLOUT',
    });
    h.advance(25 * 60_000);
    await h.plane.tick(); // rollout completes; v1 legitimately becomes PREVIOUS
    const meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as any).routes).toEqual([{ version: '@2026-12-12T08:51:00Z', weight: 100 }]);
    expect((meta.data.flow as any).previous_version).toBe('@2026-12-12T08:50:00Z');
    const res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe('v2');
    // After the transition resolves, DROP works and clears PREVIOUS.
    await h.exec('DROP /svc@2026-12-12T08:50:00Z IN LIVE;');
    const meta2 = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta2.data.flow as any).previous_version).toBeUndefined();
  });

  test('retention protects fromRoutes versions whose rolled weight rounded to 0', async () => {
    const h = harness({ policy: { retention: { keepVersions: 3 } } });
    bind(h);
    h.plane.registerHandler('sha256:ddd', { signature: 'REQ_RES', handler: () => new Response('v4') });
    await h.exec(deploy(V1)); // @08:50
    h.advance(60_000);
    await h.exec(deploy(V2, 'STAGE')); // @08:51
    await h.exec(
      'ROUTE /svc IN LIVE SPLIT @2026-12-12T08:50:00Z WEIGHT 1%, @2026-12-12T08:51:00Z WEIGHT 99% BY RANDOM;',
    );
    h.advance(60_000);
    // STEP 99: v1's rolled weight rounds to 0 and leaves routes, but it is
    // still in fromRoutes (the breach-restore target).
    await h.exec(deploy(V3, 'LIVE', 'ROLLED(STEP 99%, INTERVAL 5m)')); // @08:52
    let meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as any).routes.map((r: any) => r.version)).not.toContain(
      '@2026-12-12T08:50:00Z',
    );
    h.advance(60_000);
    await h.exec(deploy('sha256:ddd', 'STAGE')); // @08:53; triggers prune to 3
    meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.bindings as any[]).map((b) => b.version)).toContain('@2026-12-12T08:50:00Z');
  });

  test('refusals audited; historyMaxEntries bounds history; store seam used', async () => {
    const store = new InMemorySdepStore();
    const h = harness({ store, policy: { retention: { historyMaxEntries: 3 } } });
    bind(h);
    await h.exec(deploy(V1, 'STAGE'));
    await expect(
      h.exec('PROMOTE /svc@2026-01-01T00:00:00Z TO LIVE FLOW IMMEDIATE;'),
    ).rejects.toMatchObject({ code: 'VERSION_NOT_FOUND' });
    let meta = await h.exec('META HISTORY FOR /svc IN STAGE;');
    const actions = (meta.data.history as any[]).map((e) => e.action);
    expect(actions).toContain('PROMOTE_REFUSED');
    expect((await store.listHistory('/svc')).length).toBeGreaterThan(0);
    h.advance(60_000);
    await h.exec(deploy(V2, 'STAGE'));
    h.advance(60_000);
    await h.exec(deploy(V3, 'STAGE'));
    meta = await h.exec('META HISTORY FOR /svc IN STAGE;');
    expect((meta.data.history as any[]).length).toBeLessThanOrEqual(3);
  });
});

describe('SDEP audit fixes: scopes, subscriptions, sink', () => {
  test('scope holes closed in plane.execute; empty scopes stay unrestricted', async () => {
    const h = harness();
    bind(h);
    const writer: SdepActor = { subject: 'writer', scopes: ['sdep:write'] };
    const reader: SdepActor = { subject: 'reader', scopes: ['sdep:read'] };
    await h.exec(deploy(V1, 'STAGE'), writer);
    // DROP with no env deletes LIVE too: needs sdep:live.
    await expect(h.exec('DROP /svc;', writer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(h.exec('DROP /svc IN LIVE;', writer)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // SUBSCRIBE IN LIVE needs sdep:live.
    await expect(
      h.exec('SUBSCRIBE DEPLOYED FOR /svc IN LIVE TO "https://hooks.example/x";', writer),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // No-environment SUBSCRIBE receives LIVE events: also needs sdep:live.
    await expect(
      h.exec('SUBSCRIBE DEPLOYED FOR /svc TO "https://hooks.example/x";', writer),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const sub = await h.exec('SUBSCRIBE DEPLOYED FOR /svc IN STAGE TO "https://hooks.example/x";', writer);
    const subId = sub.data.subscription_id as string;
    // UNSUBSCRIBE ownership: another writer cannot, owner and admin can.
    await expect(
      h.exec(`UNSUBSCRIBE ${subId};`, { subject: 'other', scopes: ['sdep:write'] }),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await h.exec(`UNSUBSCRIBE ${subId};`, writer);
    const sub2 = await h.exec('SUBSCRIBE DEPLOYED FOR /svc IN STAGE TO "https://hooks.example/x";', writer);
    await h.exec(`UNSUBSCRIBE ${sub2.data.subscription_id};`, admin);
    // Reader cannot mutate; empty-scopes actor unrestricted (compat).
    await expect(h.exec(deploy(V2, 'STAGE'), reader)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await h.exec('META FLOW FOR /svc IN STAGE;', reader)).status).toBe('OK');
    expect((await h.exec('DROP /svc;', anon)).status).toBe('OK');
  });

  test('webhook URL validation and allowedHosts policy', async () => {
    const h = harness();
    await expect(
      h.exec('SUBSCRIBE DEPLOYED FOR /svc TO "http://hooks.example/x";'),
    ).rejects.toMatchObject({ code: 'ARTIFACT_INVALID' });
    await expect(h.exec('SUBSCRIBE DEPLOYED FOR /svc TO "not a url";')).rejects.toMatchObject({
      code: 'ARTIFACT_INVALID',
    });
    expect(
      (await h.exec('SUBSCRIBE DEPLOYED FOR /svc TO "http://localhost:9999/x";')).status,
    ).toBe('OK');
    const restricted = harness({ policy: { webhook: { allowedHosts: ['hooks.example'] } } });
    await expect(
      restricted.exec('SUBSCRIBE DEPLOYED FOR /svc TO "https://evil.example/x";'),
    ).rejects.toMatchObject({ code: 'ARTIFACT_INVALID' });
    expect(
      (await restricted.exec('SUBSCRIBE DEPLOYED FOR /svc TO "https://hooks.example/x";')).status,
    ).toBe('OK');
  });

  test('heartbeat carries subscribed metrics; sink errors are logged, not swallowed', async () => {
    const errors: unknown[] = [];
    const h = harness({
      eventSink: () => {
        throw new Error('sink down');
      },
      logger: { info: () => {}, error: (...meta: unknown[]) => errors.push(meta) },
    });
    bind(h);
    await h.exec(deploy(V1));
    await h.sdep.dispatch(new Request('https://x/svc'));
    await h.exec(
      'SUBSCRIBE HEARTBEAT INTERVAL 30s METRICS THROUGHPUT, FLOW FOR /svc IN LIVE TO "https://m.example/hb";',
    );
    h.advance(31_000);
    const events = await h.plane.tick();
    const hb = events.find((e) => e.event_type === 'HEARTBEAT');
    expect(hb).toBeDefined();
    const metrics = (hb!.details as any).metrics;
    expect(metrics.throughput.requests_total).toBe(1);
    expect(metrics.flow.state).toBe('STABLE');
    // Sink threw on DEPLOYED etc.; logged, execution unaffected.
    await new Promise((r) => setTimeout(r, 0));
    expect(errors.length).toBeGreaterThan(0);
  });
});

describe('SDEP audit fixes: concurrency and idempotency', () => {
  test('per-service mutex serializes concurrent executes', async () => {
    const entered: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const h = harness({
      artifactResolver: async (source) => {
        entered.push(source);
        if (source === 'slow') await gate;
        return { signature: 'REQ_RES' as const, handler: () => new Response(source) };
      },
    });
    const first = h.exec(
      'DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE slow TO STAGE FLOW IMMEDIATE;',
    );
    const second = h.exec(
      'DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE fast TO STAGE FLOW IMMEDIATE;',
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(entered).toEqual(['slow']); // second has not entered the critical section
    release();
    const [r1, r2] = await Promise.all([first, second]);
    expect(r1.version).toBeDefined();
    expect(r2.version).toBeDefined();
    expect(r1.version).not.toBe(r2.version);
  });

  test('idempotency keys are actor-scoped; expired records evicted; TTL policy', async () => {
    let now = Date.parse('2026-12-12T08:50:00Z');
    const sdep = createSdep({
      now: () => now,
      authorize: (token) =>
        token === 'alice'
          ? { subject: 'alice', scopes: ['sdep:admin'] }
          : token === 'bob'
            ? { subject: 'bob', scopes: ['sdep:admin'] }
            : null,
    });
    sdep.plane.registerHandler(V1, { handler: () => new Response('v1') });
    const post = (body: string, token: string, key: string) =>
      sdep.control(
        new Request('https://x/v1/sdep', {
          method: 'POST',
          headers: {
            'content-type': 'application/sdep',
            authorization: `Bearer ${token}`,
            'idempotency-key': key,
          },
          body,
        }),
      );
    const stmt = deploy(V1, 'STAGE');
    const a1 = await post(stmt, 'alice', 'shared-key');
    expect(a1.status).toBe(200);
    // Bob reusing Alice's key+body executes his own mutation, no replay.
    const b1 = await post(stmt, 'bob', 'shared-key');
    expect(b1.status).toBe(200);
    expect(b1.headers.get('x-sdep-idempotent-replay')).toBeNull();
    // Alice replaying her own key replays.
    const a2 = await post(stmt, 'alice', 'shared-key');
    expect(a2.headers.get('x-sdep-idempotent-replay')).toBe('true');
    // After TTL expiry the key may be reused with a different body.
    now += 24 * 3_600_000 + 1000;
    const reused = await post('DROP /svc IN STAGE;', 'alice', 'shared-key');
    expect(reused.status).toBe(200);
  });

  test('authToken actor carries explicit sdep:admin scope', async () => {
    const seen: SdepActor[] = [];
    const app = new endGO();
    const sdep = createSdep({ authToken: 'secret-token' });
    sdep.plane.registerHandler(V1, { handler: () => new Response('v1') });
    mountSdep(app, sdep.plane, {
      middleware: [
        async (ctx, next) => {
          const locals = sdepLocals(ctx.request.raw);
          if (locals?.actor) seen.push(locals.actor);
          return next();
        },
      ],
    });
    const bad = await app.fetch(
      new Request('https://x/v1/sdep', {
        method: 'POST',
        headers: { 'content-type': 'application/sdep', 'idempotency-key': 'k0' },
        body: 'META CAPABILITIES;',
      }),
    );
    expect(bad.status).toBe(401);
    const ok = await app.fetch(
      new Request('https://x/v1/sdep', {
        method: 'POST',
        headers: {
          'content-type': 'application/sdep',
          authorization: 'Bearer secret-token',
        },
        body: 'META CAPABILITIES;',
      }),
    );
    expect(ok.status).toBe(200);
    expect(seen[0]?.scopes).toEqual(['sdep:admin']);
    const caps = (await ok.json()) as Record<string, any>;
    expect(caps.policy.deploy.allowToLive).toBe(true);
  });
});

describe('SDEP canonical composable endpoint', () => {
  test('defineSdepControlEndpoint on an endGO app: envelope, ANY terminal, etag, replay', async () => {
    const app = new endGO();
    const endpoint = defineSdepControlEndpoint(
      { authToken: 'tok' },
      {
        middleware: [
          async (_ctx, next) => {
            const res = await next();
            const headers = new Headers(res.headers);
            headers.set('x-user-middleware', 'yes');
            return new Response(res.body, { status: res.status, headers });
          },
        ],
      },
    );
    endpoint.plane.registerHandler(V1, { handler: () => new Response('v1') });
    app.register(endpoint);
    const post = (body: string, headers: Record<string, string> = {}) =>
      app.fetch(
        new Request('https://x/v1/sdep', {
          method: 'POST',
          headers: {
            'content-type': 'application/sdep',
            authorization: 'Bearer tok',
            ...headers,
          },
          body,
        }),
      );
    // Non-POST stays 400 SYNTAX_ERROR with the SDEP envelope, not 405.
    const get = await app.fetch(new Request('https://x/v1/sdep'));
    expect(get.status).toBe(400);
    expect(((await get.json()) as any).error.code).toBe('SYNTAX_ERROR');
    const head = await app.fetch(new Request('https://x/v1/sdep', { method: 'HEAD' }));
    expect(head.status).toBe(400);
    // Wrong content-type and bad auth are enveloped, not flattened.
    const wrongType = await app.fetch(
      new Request('https://x/v1/sdep', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
        body: '{}',
      }),
    );
    expect(wrongType.status).toBe(400);
    expect(((await wrongType.json()) as any).error.code).toBe('SYNTAX_ERROR');
    const unauth = await app.fetch(
      new Request('https://x/v1/sdep', {
        method: 'POST',
        headers: { 'content-type': 'application/sdep', 'idempotency-key': 'u1' },
        body: deploy(V1, 'STAGE'),
      }),
    );
    expect(unauth.status).toBe(401);
    expect(((await unauth.json()) as any).error.code).toBe('UNAUTHORIZED');

    const first = await post(deploy(V1, 'STAGE'), { 'idempotency-key': 'd1' });
    expect(first.status).toBe(200);
    expect(first.headers.get('etag')).toBeDefined();
    expect(first.headers.get('x-user-middleware')).toBe('yes');
    const firstBody = await first.text();
    const replay = await post(deploy(V1, 'STAGE'), { 'idempotency-key': 'd1' });
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-sdep-idempotent-replay')).toBe('true');
    expect(replay.headers.get('x-user-middleware')).toBe('yes'); // user mw wraps replay
    expect(await replay.text()).toBe(firstBody);
    // Auth before replay: bad token with a replayable key is 401, not a replay.
    const badReplay = await app.fetch(
      new Request('https://x/v1/sdep', {
        method: 'POST',
        headers: {
          'content-type': 'application/sdep',
          authorization: 'Bearer wrong',
          'idempotency-key': 'd1',
        },
        body: deploy(V1, 'STAGE'),
      }),
    );
    expect(badReplay.status).toBe(401);
  });

  test('middleware factories compose independently in a hand-built pipeline', async () => {
    const sdep = createSdep({ authToken: 'tok' });
    let terminalRuns = 0;
    const app = new endGO();
    app.mid(
      '/custom',
      sdepErrorEnvelope(),
      sdepParse(),
      sdepParse(), // second parse is a no-op: body read once
      sdepAuth(sdep.plane),
      sdepIdempotency(sdep.plane),
    );
    app.end('/custom', {
      ANY: async (ctx) => {
        terminalRuns++;
        const locals = sdepLocals(ctx.request.raw);
        return Response.json({
          command: locals?.statement?.command,
          actor: locals?.actor?.subject,
        });
      },
    });
    const post = (key: string, token = 'tok') =>
      app.fetch(
        new Request('https://x/custom', {
          method: 'POST',
          headers: {
            'content-type': 'application/sdep',
            authorization: `Bearer ${token}`,
            'idempotency-key': key,
          },
          body: 'META CAPABILITIES;',
        }),
      );
    // META is not mutating: idempotency does not cache it.
    expect(((await (await post('m1')).json()) as any).command).toBe('META');
    const deployPost = (key: string, token = 'tok') =>
      app.fetch(
        new Request('https://x/custom', {
          method: 'POST',
          headers: {
            'content-type': 'application/sdep',
            authorization: `Bearer ${token}`,
            'idempotency-key': key,
          },
          body: deploy(V1, 'STAGE'),
        }),
      );
    const before = terminalRuns;
    await deployPost('k1');
    const replay = await deployPost('k1');
    expect(replay.headers.get('x-sdep-idempotent-replay')).toBe('true');
    expect(terminalRuns).toBe(before + 1);
    const badAuth = await deployPost('k1', 'wrong');
    expect(badAuth.status).toBe(401);
    expect(((await badAuth.json()) as any).error.code).toBe('UNAUTHORIZED');
  });

  test('mountSdep works with register-apps and end-only apps; custom path', async () => {
    const app = new endGO();
    const mounted = mountSdep(app, { allowUnauthenticated: true }, { path: '/control/sdep' });
    mounted.plane.registerHandler(V1, { handler: () => new Response('v1') });
    const res = await app.fetch(
      new Request('https://x/control/sdep', {
        method: 'POST',
        headers: { 'content-type': 'application/sdep', 'idempotency-key': 'k1' },
        body: deploy(V1, 'STAGE'),
      }),
    );
    expect(res.status).toBe(200);

    // end-only structural app (EandE precedent shape).
    const routes = new Map<string, Record<string, (ctx: never) => Promise<Response>>>();
    const fakeApp = {
      end(path: string, handler: Record<string, (ctx: never) => Promise<Response>>) {
        routes.set(path, handler);
      },
    };
    const mounted2 = mountSdep(fakeApp, { allowUnauthenticated: true });
    mounted2.plane.registerHandler(V1, { handler: () => new Response('v1') });
    const handler = routes.get('/v1/sdep')!.ANY;
    const res2 = await handler({
      request: {
        raw: new Request('https://x/v1/sdep', {
          method: 'POST',
          headers: { 'content-type': 'application/sdep', 'idempotency-key': 'k2' },
          body: deploy(V1, 'STAGE'),
        }),
      },
    } as never);
    expect(res2.status).toBe(200);
    const get2 = await handler({
      request: { raw: new Request('https://x/v1/sdep') },
    } as never);
    expect(get2.status).toBe(400);
  });
});

describe('SDEP idempotency concurrency', () => {
  test('concurrent duplicate is REQUEST_IN_FLIGHT; failed mutation releases key', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let failFirst = true;
    const sdep = createSdep({
      allowUnauthenticated: true,
      artifactResolver: async () => {
        await gate;
        if (failFirst) return undefined; // ARTIFACT_INVALID
        return { signature: 'REQ_RES' as const, handler: () => new Response('v1') };
      },
    });
    const post = () =>
      sdep.control(
        new Request('https://x/v1/sdep', {
          method: 'POST',
          headers: { 'content-type': 'application/sdep', 'idempotency-key': 'race-1' },
          body: deploy('slow-source', 'STAGE'),
        }),
      );
    const first = post();
    const duplicate = post();
    const dupRes = await duplicate;
    expect(dupRes.status).toBe(409);
    expect(((await dupRes.json()) as any).error.code).toBe('REQUEST_IN_FLIGHT');
    release();
    const firstRes = await first;
    expect(firstRes.status).toBe(422); // failed mutation
    failFirst = false;
    const retry = await post(); // same key released after failure
    expect(retry.status).toBe(200);
  });
});

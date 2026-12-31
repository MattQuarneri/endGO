/**
 * Composability proof (docs/sdep-canonical.design.md §4): the SDEP
 * control plane deployed as a package through the deployment example —
 * SDEP deploying SDEP. Also the graduated practice-gate truth: the
 * manager wires options.promoteGuard by default, so a direct PROMOTE
 * through the manager's plane is gated by the same practice rules.
 */
import { describe, expect, test } from 'bun:test';
import {
  buildPackage,
  createDeploymentApp,
  samplePackage,
} from '../examples/deployment/app.js';
import { parseSdepStatement } from '../src/sdep.js';

const TOKEN = 'proof-deploy-token';
const INNER_TOKEN = 'inner-sdep-token';

const INNER_ENTRY = `
// Inner SDEP package: an endGO app whose /api/sdep route is an SDEP
// control endpoint (canonical model), deploying an inner service.
export function createHandler({ endGO, defineEndpoint, sdep }) {
  const inner = sdep.createSdep({ authToken: '${INNER_TOKEN}' });
  inner.plane.registerHandler('inner-hello', {
    signature: 'REQ_RES',
    handler: () => new Response(JSON.stringify({ inner: true, hello: 'from inner SDEP service' }), {
      headers: { 'content-type': 'application/json' },
    }),
  });
  const app = new endGO();
  app.register(defineEndpoint({
    id: 'inner-health',
    path: '/api/health',
    actions: { GET: ({ server }) => server.reply(200, { status: 'ok', version: 'inner-1' }) },
  }));
  app.register(sdep.defineSdepControlEndpoint(inner.plane, { path: '/api/sdep' }));
  app.end('/api/inner/*', {
    ANY: (ctx) => {
      const url = new URL(ctx.request.raw.url);
      url.pathname = url.pathname.replace(/^\\/api/, '');
      return inner.dispatch(new Request(url.toString(), ctx.request.raw));
    },
  });
  return (request) => app.fetch(request);
}
`;

async function innerPackage() {
  return buildPackage({
    name: 'inner-sdep',
    versionLabel: 'inner-1',
    entry: 'entry.js',
    files: { 'entry.js': INNER_ENTRY },
    criteria: {
      minRequests: 4,
      maxErrorRate: 0,
      maxP95Ms: 1000,
      requiredChecks: ['health', 'inner-meta'],
    },
  });
}

const INNER_CHECKS = [
  { name: 'health', method: 'GET', path: '/api/health', expectStatus: 200 },
  {
    name: 'inner-meta',
    method: 'POST',
    path: '/api/sdep',
    headers: {
      'content-type': 'application/sdep',
      authorization: `Bearer ${INNER_TOKEN}`,
    },
    rawBody: 'META CAPABILITIES;',
    expectStatus: 200,
  },
] as const;

describe('SDEP deploying SDEP (deployment example proof)', () => {
  test('upload inner-SDEP package, practice, promote, inner DEPLOY + replay, inner serves, big hook restores', async () => {
    const app = createDeploymentApp({
      authToken: TOKEN,
      policy: { practice: { requiredChecks: ['health'] } },
    });
    // v1 notes live first, so the big hook has something to restore.
    await app.manager.uploadPackage(await samplePackage('v1'));
    const report1 = await app.manager.practice('1.0.0');
    expect(report1.passed).toBe(true);
    await app.manager.promote('1.0.0');

    const up = await app.manager.uploadPackage(await innerPackage());
    expect(up.versionLabel).toBe('inner-1');
    // Promote before practice is refused by the manager gate.
    await expect(app.manager.promote('inner-1')).rejects.toMatchObject({
      code: 'PRACTICE_REQUIRED',
    });
    const report = await app.manager.practice('inner-1', { checks: [...INNER_CHECKS] });
    expect(report.passed).toBe(true);
    expect(report.checks.map((c) => c.name)).toContain('inner-meta');
    await app.manager.promote('inner-1');

    // Inner control plane is live under /api/sdep. Deploy the inner
    // service through it, with auth + idempotency.
    const innerDeploy =
      'DEPLOY /inner/hello RUNTIME node22 SIGNATURE REQ_RES SOURCE inner-hello TO LIVE FLOW IMMEDIATE;';
    const postInner = (key: string, token = INNER_TOKEN) =>
      app.fetch(
        new Request('https://proof.example/api/sdep', {
          method: 'POST',
          headers: {
            'content-type': 'application/sdep',
            authorization: `Bearer ${token}`,
            'idempotency-key': key,
          },
          body: innerDeploy,
        }),
      );
    expect((await postInner('inner-1', 'wrong')).status).toBe(401);
    const deployed = await postInner('inner-deploy-1');
    expect(deployed.status).toBe(200);
    expect(deployed.headers.get('etag')).toBeDefined();
    const replay = await postInner('inner-deploy-1');
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-sdep-idempotent-replay')).toBe('true');

    const hello = await app.fetch(new Request('https://proof.example/api/inner/hello'));
    expect(hello.status).toBe(200);
    expect(((await hello.json()) as any).inner).toBe(true);
    // Outer plane stamps its own service header over the inner one.
    expect(hello.headers.get('x-sdep-service')).toBe('/api/*');

    // Big hook: inner package pulled, notes v1 restored, inner plane gone.
    const hooked = await app.manager.bigHook('proof complete');
    expect(hooked.live.versionLabel).toBe('1.0.0');
    const health = await app.fetch(new Request('https://proof.example/api/health'));
    expect(((await health.json()) as any).version).toBe('1.0.0');
    expect((await postInner('inner-deploy-2')).status).toBe(404);
  });

  test('manager wires the practice gate into the plane (graduated pending truth)', async () => {
    const app = createDeploymentApp({ authToken: TOKEN });
    const up = await app.manager.uploadPackage(await samplePackage('v1'));
    // Bypass the manager and speak SDEP to its plane: the configured
    // promoteGuard refuses without a passing practice report. (This is
    // the amended deployment.pending truth: the gate is configured by
    // the manager, not magic in the protocol — an ungated plane still
    // promotes, per tests/sdep-canonical.test.ts.)
    await expect(
      app.plane.execute(
        parseSdepStatement(`PROMOTE /api/*${up.sdepVersion} TO LIVE FLOW IMMEDIATE;`),
        { subject: 'bypasser', scopes: [] },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // After practice, the same direct PROMOTE is allowed by the gate.
    const report = await app.manager.practice('1.0.0');
    expect(report.passed).toBe(true);
    const promoted = await app.plane.execute(
      parseSdepStatement(`PROMOTE /api/*${up.sdepVersion} TO LIVE FLOW IMMEDIATE;`),
      { subject: 'bypasser', scopes: [] },
    );
    expect(promoted.status).toBe('OK');
  });

  test('manager policy: DEPLOY TO LIVE refused, stage header denied by policy', async () => {
    const app = createDeploymentApp({ authToken: TOKEN });
    const up = await app.manager.uploadPackage(await samplePackage('v1'));
    expect(app.plane.policy.deploy.allowToLive).toBe(false);
    expect(app.plane.policy.dispatch.stageHeader).toBe('deny');
    await expect(
      app.plane.execute(
        parseSdepStatement(
          `DEPLOY /api/* RUNTIME node22 SIGNATURE REQ_RES SOURCE ${up.source} TO LIVE FLOW IMMEDIATE;`,
        ),
        { subject: 'bypasser', scopes: ['sdep:admin'] },
      ),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(
      app.plane.events.some((e) => e.event_type === 'POLICY_VIOLATION'),
    ).toBe(true);
  });
});

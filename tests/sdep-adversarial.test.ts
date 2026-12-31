/**
 * SDEP adversarial review regressions: auth-cache reuse across planes,
 * practice-gate bypass verbs, tick/mutex blocking, idempotency claim
 * races, policy widening, ETag ABA, and dispatch robustness.
 */
import { describe, expect, test } from 'bun:test';
import { endGO } from '../src/index.js';
import {
  createSdep,
  defineSdepControlEndpoint,
  InMemorySdepStore,
  parseSdepStatement,
  resolveSdepPolicy,
  sdepLocals,
  type SdepActor,
  type SdepOptions,
} from '../src/sdep.js';

const admin: SdepActor = { subject: 'admin', scopes: ['sdep:admin'] };
const V1 = 'sha256:aaa';
const V2 = 'sha256:bbb';
const V3 = 'sha256:ccc';
const deploy = (source: string, env = 'STAGE', flow = 'IMMEDIATE') =>
  `DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${source} TO ${env} FLOW ${flow};`;
const post = (body: string, headers: Record<string, string> = {}, url = 'https://x/v1/sdep') =>
  new Request(url, {
    method: 'POST',
    headers: { 'content-type': 'application/sdep', ...headers },
    body,
  });

function harness(opts: SdepOptions = {}, startMs = Date.parse('2026-12-12T08:50:00Z')) {
  let now = startMs;
  const sdep = createSdep({ now: () => now, allowUnauthenticated: true, random: () => 0, ...opts });
  for (const v of [V1, V2, V3]) {
    sdep.plane.registerHandler(v, { handler: () => new Response(v) });
  }
  return {
    sdep,
    plane: sdep.plane,
    advance: (ms: number) => {
      now += ms;
    },
    exec: (statement: string, actor: SdepActor = admin, o?: { ifMatch?: string }) =>
      sdep.plane.execute(parseSdepStatement(statement), actor, o),
    control: (statement: string, headers: Record<string, string> = {}) =>
      sdep.control(post(statement, headers)),
  };
}

describe('SDEP adversarial: auth', () => {
  test('a Request authenticated against one plane does not carry its actor into another', async () => {
    const open = createSdep({ allowUnauthenticated: true });
    const locked = createSdep({ authToken: 'topsecret' });
    locked.plane.registerHandler(V1, { handler: () => new Response('v1') });
    const req = post(deploy(V1, 'LIVE'), { 'idempotency-key': 'reuse-1' });
    await open.control(req); // anonymous actor recorded for this Request object
    const res = await locked.control(req); // same object, no token
    expect(res.status).toBe(401);
    await expect(
      locked.plane.execute(parseSdepStatement('META FLOW FOR /svc IN LIVE;'), admin),
    ).rejects.toMatchObject({ code: 'VERSION_NOT_FOUND' });
  });

  test('user middleware cannot swap the actor the terminal executes as', async () => {
    const app = new endGO();
    const sdep = createSdep({
      authorize: () => ({ subject: 'writer', scopes: ['sdep:write'] }),
    });
    sdep.plane.registerHandler(V1, { handler: () => new Response('v1') });
    await sdep.plane.execute(parseSdepStatement(deploy(V1)), admin);
    const sub = await sdep.plane.execute(
      parseSdepStatement('SUBSCRIBE DEPLOYED FOR /svc IN STAGE TO "https://hooks.example/x";'),
      { subject: 'owner', scopes: ['sdep:write'] },
    );
    app.register(
      defineSdepControlEndpoint(sdep.plane, {
        middleware: [
          async (ctx, next) => {
            const locals = sdepLocals(ctx.request.raw);
            if (locals) locals.actor = { subject: 'owner', scopes: ['sdep:admin'] };
            return next();
          },
        ],
      }),
    );
    // Writer (not owner) unsubscribing: middleware actor-swap must not help.
    const res = await app.fetch(
      post(`UNSUBSCRIBE ${sub.data.subscription_id};`, { 'idempotency-key': 'unsub-1' }),
    );
    expect(res.status).toBe(403);
    expect(sdep.plane.listSubscriptions()).toHaveLength(1);
  });

  test('malformed actor from authorize() fails closed; scopes are copied', async () => {
    const stringScopes = createSdep({
      authorize: () => ({ subject: 'mallory', scopes: 'sdep:administrator' as never }),
    });
    stringScopes.plane.registerHandler(V1, { handler: () => new Response('v1') });
    const res = await stringScopes.control(
      post(deploy(V1, 'LIVE'), { 'idempotency-key': 'scope-1' }),
    );
    expect(res.status).toBe(401);

    // The authenticated actor is a frozen copy, not the host's object.
    const scopes = ['sdep:read'];
    const mutable = createSdep({ authorize: () => ({ subject: 'u', scopes }) });
    const req = post('META CAPABILITIES;');
    expect((await mutable.control(req)).status).toBe(200);
    const actor = sdepLocals(req)?.actor;
    expect(actor?.scopes).toEqual(['sdep:read']);
    expect(Object.isFrozen(actor)).toBe(true);
    expect(Object.isFrozen(actor?.scopes)).toBe(true);
  });

  test('content-type must be exactly application/sdep (parameters allowed)', async () => {
    const h = harness();
    const evil = await h.sdep.control(
      new Request('https://x/v1/sdep', {
        method: 'POST',
        headers: { 'content-type': 'application/sdep-evil' },
        body: 'META CAPABILITIES;',
      }),
    );
    expect(evil.status).toBe(400);
    const charset = await h.sdep.control(
      new Request('https://x/v1/sdep', {
        method: 'POST',
        headers: { 'content-type': 'application/sdep; charset=utf-8' },
        body: 'META CAPABILITIES;',
      }),
    );
    expect(charset.status).toBe(200);
  });
});

describe('SDEP adversarial: practice gate covers every LIVE-entry verb', () => {
  test('ROUTE / ROLLBACK / DEPLOY TO LIVE consult promoteGuard', async () => {
    const practiced = new Set<string>();
    const h = harness({
      promoteGuard: ({ version }) => (practiced.has(version) ? true : 'not practiced'),
    });
    const d1 = await h.exec(deploy(V1));
    practiced.add(d1.version!);
    await h.exec(`PROMOTE /svc${d1.version} TO LIVE FLOW IMMEDIATE;`);
    h.advance(60_000);
    const d2 = await h.exec(deploy(V2));
    await expect(h.exec(`PROMOTE /svc${d2.version} TO LIVE FLOW IMMEDIATE;`)).rejects.toMatchObject(
      { code: 'FORBIDDEN' },
    );
    await expect(
      h.exec(`ROUTE /svc IN LIVE SPLIT ${d2.version} WEIGHT 100% BY RANDOM;`),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      h.exec(`ROLLBACK /svc IN LIVE TO ${d2.version} FLOW IMMEDIATE;`),
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    h.advance(60_000);
    await expect(h.exec(deploy(V3, 'LIVE'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    // STAGE paths are not gated; practiced versions still enter LIVE.
    practiced.add(d2.version!);
    await h.exec(`ROUTE /svc IN LIVE SPLIT ${d2.version} WEIGHT 100% BY RANDOM;`);
    const res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe(V2);
  });

  test('DELAYED activation re-consults the guard (quarantine during delay)', async () => {
    let allowed = true;
    const h = harness({ promoteGuard: () => (allowed ? true : 'quarantined') });
    const d1 = await h.exec(deploy(V1));
    await h.exec(`PROMOTE /svc${d1.version} TO LIVE FLOW IMMEDIATE;`);
    h.advance(60_000);
    const d2 = await h.exec(deploy(V2));
    await h.exec(`PROMOTE /svc${d2.version} TO LIVE FLOW DELAYED(5m);`);
    allowed = false;
    h.advance(6 * 60_000);
    await h.plane.tick();
    const res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe(V1);
    const meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as { state: string }).state).toBe('STABLE');
  });
});

describe('SDEP adversarial: concurrency', () => {
  test('slow promoteGuard does not block dispatch or other-service executes via tick', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let guardCalls = 0;
    const h = harness({
      promoteGuard: async () => {
        guardCalls++;
        if (guardCalls === 2) await gate;
        return true;
      },
    });
    const d1 = await h.exec(deploy(V1));
    await h.exec(`PROMOTE /svc${d1.version} TO LIVE FLOW IMMEDIATE;`);
    h.advance(60_000);
    const d2 = await h.exec(deploy(V2));
    const promote = h.exec(`PROMOTE /svc${d2.version} TO LIVE FLOW IMMEDIATE;`);
    await new Promise((r) => setTimeout(r, 20));
    // Dispatch still serves the current LIVE version; an unrelated
    // service can still deploy. Neither queues behind the guard.
    const res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe(V1);
    await h.exec(
      'DEPLOY /other RUNTIME wasm SIGNATURE REQ_RES SOURCE sha256:aaa TO STAGE FLOW IMMEDIATE;',
    );
    release();
    await promote;
    const after = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await after.text()).toBe(V2);
  });

  test('retention prune cannot delete a version mid-PROMOTE', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let guardCalls = 0;
    const h = harness({
      policy: { retention: { keepVersions: 1 } },
      promoteGuard: async ({ statement }) => {
        guardCalls++;
        if (statement.command === 'PROMOTE') await gate;
        return true;
      },
    });
    await h.exec(deploy(V1, 'LIVE'));
    h.advance(60_000);
    const d2 = await h.exec(deploy(V2));
    const promote = h.exec(`PROMOTE /svc${d2.version} TO LIVE FLOW IMMEDIATE;`);
    await new Promise((r) => setTimeout(r, 20));
    // STAGE deploys queue behind the per-service lock instead of
    // pruning the promote target out from under it.
    h.advance(60_000);
    const d3 = h.exec(deploy(V3));
    h.advance(60_000);
    const d4 = h.exec(deploy(V1));
    release();
    await promote;
    await d3;
    await d4;
    const res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(res.status).toBe(200);
    expect(await res.text()).toBe(V2);
  });

  test('health probe re-entering dispatch does not deadlock into a spurious failure', async () => {
    const sdep = createSdep({ allowUnauthenticated: true });
    sdep.plane.registerHandler(V1, { handler: () => new Response('v1') });
    sdep.plane.registerHandler(V2, {
      handler: () => new Response('v2'),
      health: async () => (await sdep.dispatch(new Request('https://x/svc'))).ok,
    });
    const exec = (s: string) => sdep.plane.execute(parseSdepStatement(s), admin);
    await exec(deploy(V1, 'LIVE'));
    await new Promise((r) => setTimeout(r, 1100));
    const d2 = await exec(deploy(V2));
    await exec(
      `PROMOTE /svc${d2.version} TO LIVE FLOW ROLLED(STEP 50%, INTERVAL 5m) ` +
        'HEALTH (INTERVAL 10s, TIMEOUT 2s, FAILURES 1);',
    );
    const meta = await exec('META FLOW FOR /svc IN LIVE;');
    const flow = meta.data.flow as { state: string; progress_pct?: number };
    expect(flow.state).toBe('IN_PROGRESS');
    expect(flow.progress_pct).toBe(50);
  });
});

describe('SDEP adversarial: idempotency', () => {
  test('concurrent duplicate across two endpoints with a slow store executes once', async () => {
    const inner = new InMemorySdepStore();
    const store = {
      getIdempotency: async (k: string) => {
        const value = inner.getIdempotency(k);
        await new Promise((r) => setTimeout(r, 30));
        return value;
      },
      putIdempotency: (k: string, r: never) => inner.putIdempotency(k, r),
      deleteIdempotency: (k: string) => inner.deleteIdempotency(k),
      appendHistory: (s: string, e: never) => inner.appendHistory(s, e),
      listHistory: (s: string) => inner.listHistory(s),
      pruneHistory: (s: string, m: number) => inner.pruneHistory(s, m),
    };
    const sdep = createSdep({ allowUnauthenticated: true, store });
    sdep.plane.registerHandler(V1, { handler: () => new Response('v1') });
    const app = new endGO();
    app.register(defineSdepControlEndpoint(sdep.plane, { path: '/a' }));
    app.register(defineSdepControlEndpoint(sdep.plane, { path: '/b' }));
    const mk = (path: string) =>
      post(deploy(V1), { 'idempotency-key': 'dup' }, `https://x${path}`);
    const [r1, r2] = await Promise.all([app.fetch(mk('/a')), app.fetch(mk('/b'))]);
    expect([r1.status, r2.status].sort()).toEqual([200, 409]);
    const meta = await sdep.plane.execute(
      parseSdepStatement('META HISTORY FOR /svc IN STAGE;'),
      admin,
    );
    const deploys = (meta.data.history as Array<{ action: string }>).filter(
      (entry) => entry.action === 'DEPLOY',
    );
    expect(deploys).toHaveLength(1);
  });

  test('store claim failure happens before any mutation; retry is safe', async () => {
    const store = new InMemorySdepStore();
    let puts = 0;
    const original = store.putIdempotency.bind(store);
    store.putIdempotency = (k, r) => {
      puts++;
      if (puts === 1) throw new Error('store down');
      return original(k, r);
    };
    const sdep = createSdep({ allowUnauthenticated: true, store });
    sdep.plane.registerHandler(V1, { handler: () => new Response('v1') });
    const first = await sdep.control(post(deploy(V1), { 'idempotency-key': 'claim-1' }));
    expect(first.status).toBe(500);
    await expect(
      sdep.plane.execute(parseSdepStatement('META FLOW FOR /svc IN STAGE;'), admin),
    ).rejects.toMatchObject({ code: 'VERSION_NOT_FOUND' });
    const retry = await sdep.control(post(deploy(V1), { 'idempotency-key': 'claim-1' }));
    expect(retry.status).toBe(200);
    expect(retry.headers.get('x-sdep-idempotent-replay')).toBeNull();
  });

  test('whitespace inside a quoted string is a different statement', async () => {
    const h = harness();
    const a = await h.control('SUBSCRIBE DEPLOYED FOR /svc IN STAGE TO "https://hooks.example/a  b";', {
      'idempotency-key': 'ws-1',
    });
    expect(a.status).toBe(200);
    const b = await h.control('SUBSCRIBE DEPLOYED FOR /svc IN STAGE TO "https://hooks.example/a b";', {
      'idempotency-key': 'ws-1',
    });
    expect(b.status).toBe(422);
    expect(((await b.json()) as { error: { code: string } }).error.code).toBe(
      'IDEMPOTENCY_MISMATCH',
    );
  });
});

describe('SDEP adversarial: policy, etag, dispatch', () => {
  test('prototype-chain policy keys are unknown keys; allowedHosts cannot widen after resolve', () => {
    for (const key of ['__proto__', 'constructor', 'toString']) {
      expect(() => resolveSdepPolicy({ deploy: { [key]: {} } } as never)).toThrow(/unknown/);
    }
    const hosts = ['hooks.example'];
    const policy = resolveSdepPolicy({ webhook: { allowedHosts: hosts } });
    hosts.push('evil.example');
    expect(policy.webhook.allowedHosts).toEqual(['hooks.example']);
    expect(() => (policy.webhook.allowedHosts as string[]).push('x.example')).toThrow();
  });

  test('ETag from a dropped incarnation never matches the recreated service', async () => {
    const h = harness();
    const d1 = await h.exec(deploy(V1, 'LIVE'));
    await h.exec('DROP /svc;');
    h.advance(60_000);
    const d2 = await h.exec(deploy(V1, 'LIVE'));
    expect(d2.etag).not.toBe(d1.etag);
    await expect(
      h.exec(`PROMOTE /svc${d2.version} TO LIVE FLOW IMMEDIATE;`, admin, { ifMatch: d1.etag }),
    ).rejects.toMatchObject({ code: 'STALE_FLOW_STATE' });
  });

  test('webhook URL with embedded credentials is refused', async () => {
    const h = harness();
    await expect(
      h.exec('SUBSCRIBE DEPLOYED FOR /svc IN STAGE TO "https://user:pass@hooks.example/x";'),
    ).rejects.toMatchObject({ code: 'ARTIFACT_INVALID' });
  });

  test('handler returning a non-Response yields a 500 envelope, not a throw', async () => {
    const sdep = createSdep({ allowUnauthenticated: true });
    sdep.plane.registerHandler(V1, {
      signature: 'REQ_RES',
      handler: (() => 'oops') as never,
    });
    await sdep.plane.execute(parseSdepStatement(deploy(V1, 'LIVE')), admin);
    const res = await sdep.dispatch(new Request('https://x/svc'));
    expect(res.status).toBe(500);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('INTERNAL_ERROR');
  });
});

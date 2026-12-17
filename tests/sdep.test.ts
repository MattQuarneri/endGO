import { describe, expect, test } from 'bun:test';
import {
  createSdep,
  parseSdepStatement,
  reply,
  setSession,
  SdepError,
  type SdepActor,
} from '../src/sdep.js';

const actor: SdepActor = { subject: 'ci-bot@company.com', scopes: [] };

function harness(startMs = Date.parse('2026-12-12T08:50:00Z')) {
  let now = startMs;
  const sdep = createSdep({
    now: () => now,
    allowUnauthenticated: true,
    random: () => 0,
  });
  return {
    sdep,
    plane: sdep.plane,
    advance: (ms: number) => {
      now += ms;
    },
    async exec(statement: string, opts?: { ifMatch?: string }) {
      return sdep.plane.execute(parseSdepStatement(statement), actor, opts);
    },
    async control(
      statement: string,
      headers: Record<string, string> = {},
    ): Promise<Response> {
      return sdep.control(
        new Request('https://control.sdep.internal/v1/sdep', {
          method: 'POST',
          headers: { 'content-type': 'application/sdep', ...headers },
          body: statement,
        }),
      );
    },
  };
}

const v1Source = 'sha256:aaa';
const v2Source = 'sha256:bbb';

function bindVersions(h: ReturnType<typeof harness>) {
  h.plane.registerHandler(v1Source, {
    signature: 'REQ_RES',
    handler: () => new Response('v1'),
  });
  h.plane.registerHandler(v2Source, {
    signature: 'REQ_RES',
    handler: () => new Response('v2'),
  });
}

describe('SDEP parser', () => {
  test('parses every verb incl. HEALTH/GUARD, SHAPE, AFFINITY, FORCE', () => {
    const deploy = parseSdepStatement(
      `DEPLOY /chat/send RUNTIME wasm SIGNATURE ACTOR_EVT_SRV SHAPE std:json-rpc
       AFFINITY SESSION SOURCE s3://endgo-functions/chat-send-v2.wasm
       TO STAGE FLOW IMMEDIATE FORCE;`,
    );
    expect(deploy).toMatchObject({
      command: 'DEPLOY',
      service: '/chat/send',
      signature: 'ACTOR_EVT_SRV',
      shape: 'std:json-rpc',
      affinity: 'SESSION',
      force: true,
    });

    const promote = parseSdepStatement(
      `PROMOTE /payments/charge@2026-12-12T08:50:00Z TO LIVE
       FLOW ROLLED(STEP 10%, INTERVAL 5m)
       HEALTH (INTERVAL 10s, TIMEOUT 2s, FAILURES 3)
       GUARD (ERROR_RATE < 1%, LATENCY(p99) < 250ms) ON_BREACH ROLLBACK;`,
    );
    expect(promote).toMatchObject({
      command: 'PROMOTE',
      version: '@2026-12-12T08:50:00Z',
      flow: { kind: 'ROLLED', stepPct: 10, intervalMs: 300_000 },
      guard: { onBreach: 'ROLLBACK' },
    });

    expect(
      parseSdepStatement(
        'ROUTE /payments/charge IN LIVE SPLIT @2026-12-10T14:00:00Z WEIGHT 80%, @2026-12-12T08:50:00Z WEIGHT 20% BY HEADER("x-tenant");',
      ),
    ).toMatchObject({ command: 'ROUTE', by: { kind: 'HEADER', header: 'x-tenant' } });

    expect(parseSdepStatement('ROLLBACK /a/b IN LIVE TO PREVIOUS FLOW DELAYED(2026-12-13T00:00:00Z);')).toMatchObject({
      command: 'ROLLBACK',
      to: 'PREVIOUS',
      flow: { kind: 'DELAYED', activateAt: '2026-12-13T00:00:00Z' },
    });
    expect(parseSdepStatement('DROP /a/b@2026-12-10T14:00:00Z IN LIVE;')).toMatchObject({ command: 'DROP' });
    expect(parseSdepStatement('META CAPABILITIES;')).toMatchObject({ command: 'META', capabilities: true });
    expect(
      parseSdepStatement('META HISTORY, LATENCY(p50, p99), FLOW FOR /a/b IN LIVE WINDOW 1h;'),
    ).toMatchObject({ command: 'META', windowMs: 3_600_000 });
    expect(
      parseSdepStatement(
        'SUBSCRIBE HEARTBEAT INTERVAL 30s METRICS THROUGHPUT, FLOW FOR /a/b IN LIVE TO "https://m.example/hb" SECRET vault://sdep/hmac;',
      ),
    ).toMatchObject({ command: 'SUBSCRIBE', channel: 'heartbeat', intervalMs: 30_000 });
    expect(
      parseSdepStatement('SUBSCRIBE ALERT (GUARD_THREAT, GUARD_TRIGGERED) FOR /a/* TO "https://a.example/x";'),
    ).toMatchObject({ command: 'SUBSCRIBE', channel: 'alert' });
    expect(parseSdepStatement('UNSUBSCRIBE sub_123;')).toMatchObject({
      command: 'UNSUBSCRIBE',
      subscriptionId: 'sub_123',
    });
    // comments + case-insensitive keywords
    expect(parseSdepStatement('-- hi\nmeta capabilities;')).toMatchObject({ capabilities: true });
  });

  test('syntax errors carry code and position', () => {
    for (const bad of [
      'DEPLOY /a RUNTIME wasm;',
      'FROBNICATE /a;',
      'PROMOTE /a TO LIVE FLOW IMMEDIATE;',
      'ROUTE /a IN LIVE SPLIT @2026-12-10T14:00:00Z WEIGHT 80;',
      'META BOGUS FOR /a;',
      '',
    ]) {
      try {
        parseSdepStatement(bad);
        throw new Error(`expected syntax error for ${bad}`);
      } catch (err) {
        expect(err).toBeInstanceOf(SdepError);
        expect((err as SdepError).code).toBe('SYNTAX_ERROR');
        expect((err as SdepError).httpStatus).toBe(400);
      }
    }
  });
});

describe('SDEP control plane', () => {
  test('deploy to STAGE, promote to LIVE, dispatch serves promoted version; STAGE isolated', async () => {
    const h = harness();
    bindVersions(h);
    const deployed = await h.exec(
      `DEPLOY /payments/charge RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO STAGE FLOW IMMEDIATE;`,
    );
    expect(deployed.version).toBe('@2026-12-12T08:50:00Z');
    // LIVE has nothing yet
    let res = await h.sdep.dispatch(new Request('https://x/payments/charge'));
    expect(res.status).toBe(404);
    res = await h.sdep.dispatch(new Request('https://x/payments/charge'), { environment: 'STAGE' });
    expect(await res.text()).toBe('v1');
    expect(res.headers.get('x-sdep-version')).toBe('@2026-12-12T08:50:00Z');

    await h.exec('PROMOTE /payments/charge@2026-12-12T08:50:00Z TO LIVE FLOW IMMEDIATE;');
    res = await h.sdep.dispatch(new Request('https://x/payments/charge'));
    expect(await res.text()).toBe('v1');
  });

  test('unknown SOURCE is ARTIFACT_INVALID; unsupported runtime/shape is UNSUPPORTED_CAPABILITY', async () => {
    const h = harness();
    await expect(
      h.exec('DEPLOY /a RUNTIME wasm SIGNATURE REQ_RES SOURCE sha256:unknown TO STAGE FLOW IMMEDIATE;'),
    ).rejects.toMatchObject({ code: 'ARTIFACT_INVALID', httpStatus: 422 });
    bindVersions(h);
    await expect(
      h.exec(`DEPLOY /a RUNTIME cobol85 SIGNATURE REQ_RES SOURCE ${v1Source} TO STAGE FLOW IMMEDIATE;`),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    await expect(
      h.exec(
        `DEPLOY /a RUNTIME wasm SIGNATURE REQ_RES SHAPE std:bogus SOURCE ${v1Source} TO STAGE FLOW IMMEDIATE;`,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  test('artifact resolver can bind sources; signature mismatch rejected', async () => {
    let now = Date.parse('2026-12-12T08:50:00Z');
    const sdep = createSdep({
      now: () => now,
      allowUnauthenticated: true,
      artifactResolver: (source) =>
        source === 's3://builds/x.zip'
          ? { signature: 'ACTOR_PAY_SRV', handler: () => ({ ok: true }) }
          : undefined,
    });
    const ok = await sdep.plane.execute(
      parseSdepStatement(
        'DEPLOY /a RUNTIME node22 SIGNATURE ACTOR_PAY_SRV SOURCE s3://builds/x.zip TO LIVE FLOW IMMEDIATE;',
      ),
      actor,
    );
    expect(ok.status).toBe('OK');
    await expect(
      sdep.plane.execute(
        parseSdepStatement(
          'DEPLOY /b RUNTIME node22 SIGNATURE REQ_RES SOURCE s3://builds/x.zip TO LIVE FLOW IMMEDIATE;',
        ),
        actor,
      ),
    ).rejects.toMatchObject({ code: 'ARTIFACT_INVALID' });
    void now;
  });

  test('ROUTE split is deterministic BY REQUESTOR and validates weights/versions/ETag', async () => {
    const h = harness();
    bindVersions(h);
    await h.exec(`DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO LIVE FLOW IMMEDIATE;`);
    h.advance(60_000);
    await h.exec(`DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v2Source} TO STAGE FLOW IMMEDIATE;`);
    const route =
      'ROUTE /svc IN LIVE SPLIT @2026-12-12T08:50:00Z WEIGHT 50%, @2026-12-12T08:51:00Z WEIGHT 50% BY REQUESTOR;';
    const routed = await h.exec(route);
    expect(routed.etag).toBeDefined();

    const seen = new Map<string, string>();
    for (const subject of ['alice', 'bob', 'carol', 'dave', 'erin', 'frank']) {
      const res = await h.sdep.dispatch(new Request('https://x/svc'), {
        actor: { subject, scopes: [] },
      });
      const body = await res.text();
      seen.set(subject, body);
      // same requestor is pinned to the same revision
      const again = await h.sdep.dispatch(new Request('https://x/svc'), {
        actor: { subject, scopes: [] },
      });
      expect(await again.text()).toBe(body);
    }
    expect(new Set(seen.values()).size).toBe(2); // both versions receive traffic

    await expect(
      h.exec('ROUTE /svc IN LIVE SPLIT @2026-12-12T08:50:00Z WEIGHT 60% BY RANDOM;'),
    ).rejects.toMatchObject({ code: 'ARTIFACT_INVALID' });
    await expect(
      h.exec('ROUTE /svc IN LIVE SPLIT @2026-01-01T00:00:00Z WEIGHT 100% BY RANDOM;'),
    ).rejects.toMatchObject({ code: 'VERSION_NOT_FOUND' });
    await expect(h.exec(route, { ifMatch: '"999"' })).rejects.toMatchObject({
      code: 'STALE_FLOW_STATE',
      httpStatus: 412,
    });
    const okRoute = await h.exec(route, { ifMatch: routed.etag });
    expect(okRoute.status).toBe('OK');
  });

  test('ROLLED progression, conflict + FORCE, rollback preemption', async () => {
    const h = harness();
    bindVersions(h);
    await h.exec(`DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO LIVE FLOW IMMEDIATE;`);
    h.advance(60_000);
    const rolled = await h.exec(
      `DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v2Source} TO LIVE FLOW ROLLED(STEP 25%, INTERVAL 5m);`,
    );
    expect((rolled.data.flow as { progress_pct: number }).progress_pct).toBe(25);

    await expect(
      h.exec('PROMOTE /svc@2026-12-12T08:51:00Z TO LIVE FLOW IMMEDIATE;'),
    ).rejects.toMatchObject({ code: 'CONFLICT_ACTIVE_ROLLOUT', httpStatus: 409 });

    h.advance(5 * 60_000);
    await h.plane.tick();
    let meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as { progress_pct: number }).progress_pct).toBe(50);

    // ROLLBACK preempts without FORCE
    await h.exec('ROLLBACK /svc IN LIVE TO @2026-12-12T08:50:00Z FLOW IMMEDIATE;');
    meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as { state: string }).state).toBe('STABLE');
    const res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe('v1');

    // PREVIOUS now points at the rolled-back-from version
    await h.exec('ROLLBACK /svc IN LIVE TO PREVIOUS FLOW IMMEDIATE;');
    const res2 = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res2.text()).toBe('v2');
  });

  test('DELAYED activation via injected clock', async () => {
    const h = harness();
    bindVersions(h);
    await h.exec(`DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO LIVE FLOW IMMEDIATE;`);
    h.advance(60_000);
    await h.exec(
      `DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v2Source} TO LIVE FLOW DELAYED(10m);`,
    );
    let res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe('v1');
    h.advance(10 * 60_000);
    res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe('v2');
  });

  test('GUARD breach rolls back and emits lifecycle + alert events', async () => {
    const h = harness();
    h.plane.registerHandler(v1Source, { signature: 'REQ_RES', handler: () => new Response('v1') });
    h.plane.registerHandler(v2Source, {
      signature: 'REQ_RES',
      handler: () => new Response('boom', { status: 500 }),
    });
    await h.exec(`DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO LIVE FLOW IMMEDIATE;`);
    h.advance(60_000);
    await h.exec(
      `DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v2Source} TO LIVE
       FLOW ROLLED(STEP 50%, INTERVAL 5m)
       GUARD (ERROR_RATE < 10%) ON_BREACH ROLLBACK;`,
    );
    // drive traffic to v2 (random()=0 bucket falls in v1's 50%? routes: v1 50, v2 50;
    // bucket 0 -> v1). Record v2 errors directly through telemetry instead:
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
    h.advance(5 * 60_000);
    await h.plane.tick();
    const meta = await h.exec('META FLOW FOR /svc IN LIVE;');
    expect((meta.data.flow as { routes: { version: string }[] }).routes).toEqual([
      { version: '@2026-12-12T08:50:00Z', weight: 100 },
    ]);
    const types = h.plane.events.map((e) => `${e.channel}:${e.event_type}`);
    expect(types).toContain('lifecycle:GUARD_BREACHED');
    expect(types).toContain('alert:GUARD_TRIGGERED');
    expect(types).toContain('lifecycle:ROLLED_BACK');
  });

  test('DROP version, environment, and whole service', async () => {
    const h = harness();
    bindVersions(h);
    await h.exec(`DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO LIVE FLOW IMMEDIATE;`);
    await h.exec('DROP /svc@2026-12-12T08:50:00Z IN LIVE;');
    let res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(res.status).toBe(404);
    await expect(h.exec('DROP /nope;')).rejects.toMatchObject({ code: 'VERSION_NOT_FOUND' });
    await h.exec('DROP /svc;');
    await expect(h.exec('META FLOW FOR /svc IN LIVE;')).rejects.toMatchObject({
      code: 'VERSION_NOT_FOUND',
    });
    res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(res.status).toBe(404);
  });

  test('META CAPABILITIES / HISTORY / THROUGHPUT / LATENCY / bindings', async () => {
    const h = harness();
    bindVersions(h);
    const caps = await h.control('META CAPABILITIES;');
    expect(caps.status).toBe(200);
    const capsBody = (await caps.json()) as Record<string, unknown>;
    expect(capsBody.sdep_version).toBe('0.2');
    expect(capsBody.signatures).toContain('ACTOR_EVT_SRV');
    expect(capsBody.context_extensions).toContain('side_channel');

    await h.exec(`DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO LIVE FLOW IMMEDIATE;`);
    await h.sdep.dispatch(new Request('https://x/svc'));
    await h.sdep.dispatch(new Request('https://x/svc'));
    const meta = await h.exec('META ALL FOR /svc IN LIVE WINDOW 1h;');
    expect((meta.data.throughput as { requests_total: number }).requests_total).toBe(2);
    expect((meta.data.latency_ms as Record<string, unknown>).p50).toBeDefined();
    expect((meta.data.history as { action: string }[])[0].action).toBe('DEPLOY');
    expect((meta.data.bindings as { bound: boolean }[])[0].bound).toBe(true);
    expect(meta.etag).toBeDefined();
  });
});

describe('SDEP wire handler', () => {
  test('auth: UNAUTHORIZED without token, FORBIDDEN without scopes', async () => {
    const sdep = createSdep({
      authorize: (token) => {
        if (token === 'reader') return { subject: 'reader', scopes: ['sdep:read'] };
        if (token === 'writer') return { subject: 'writer', scopes: ['sdep:write'] };
        if (token === 'admin') return { subject: 'admin', scopes: ['sdep:admin'] };
        return null;
      },
    });
    sdep.plane.registerHandler(v1Source, { handler: () => new Response('v1') });
    const post = (body: string, token?: string, key = 'k1') =>
      sdep.control(
        new Request('https://x/v1/sdep', {
          method: 'POST',
          headers: {
            'content-type': 'application/sdep',
            'idempotency-key': key,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
          body,
        }),
      );
    const deploy = `DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO LIVE FLOW IMMEDIATE;`;
    expect((await post(deploy)).status).toBe(401);
    expect((await post(deploy, 'reader')).status).toBe(403);
    // writer lacks sdep:live
    expect((await post(deploy, 'writer', 'k2')).status).toBe(403);
    const ok = await post(deploy, 'admin', 'k3');
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as Record<string, unknown>;
    expect(body).toMatchObject({ status: 'OK', command: 'DEPLOY', service: '/svc' });
    expect(ok.headers.get('etag')).toBeDefined();
  });

  test('idempotency: required, replay, mismatch', async () => {
    const h = harness();
    bindVersions(h);
    const deploy = `DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO STAGE FLOW IMMEDIATE;`;
    const missing = await h.control(deploy);
    expect(missing.status).toBe(400);

    const first = await h.control(deploy, { 'idempotency-key': 'abc' });
    expect(first.status).toBe(200);
    const firstBody = await first.text();
    const replay = await h.control(deploy, { 'idempotency-key': 'abc' });
    expect(replay.status).toBe(200);
    expect(replay.headers.get('x-sdep-idempotent-replay')).toBe('true');
    expect(await replay.text()).toBe(firstBody);

    const mismatch = await h.control('DROP /svc;', { 'idempotency-key': 'abc' });
    expect(mismatch.status).toBe(422);
    expect(((await mismatch.json()) as { error: { code: string } }).error.code).toBe(
      'IDEMPOTENCY_MISMATCH',
    );
  });

  test('content-type and syntax errors use the error envelope', async () => {
    const h = harness();
    const wrongType = await h.sdep.control(
      new Request('https://x/v1/sdep', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      }),
    );
    expect(wrongType.status).toBe(400);
    const syntax = await h.control('DEPLOY /a;', { 'idempotency-key': 'x' });
    expect(syntax.status).toBe(400);
    const body = (await syntax.json()) as { status: string; error: { code: string; retryable: boolean } };
    expect(body.status).toBe('ERROR');
    expect(body.error.code).toBe('SYNTAX_ERROR');
    expect(body.error.retryable).toBe(false);
  });

  test('combined fetch routes /v1/sdep to control and other paths to dispatch', async () => {
    const h = harness();
    bindVersions(h);
    await h.control(`DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO LIVE FLOW IMMEDIATE;`, {
      'idempotency-key': 'deploy-1',
    });
    const res = await h.sdep.fetch(new Request('https://x/svc'));
    expect(await res.text()).toBe('v1');
  });
});

describe('SDEP unified event model + subscriptions', () => {
  test('ACTOR_EVT_SRV effects: reply + setSession; wildcard envelope routing', async () => {
    const h = harness();
    h.plane.registerHandler('s3://chat.wasm', {
      signature: 'ACTOR_EVT_SRV',
      handler: (actorArg: SdepActor, event: { kind: string; payload: Uint8Array }, ctx: { session: { get(k: string): unknown } }) => {
        const seen = (ctx.session.get('count') as number) ?? 0;
        return [
          setSession({ count: seen + 1 }),
          reply({ kind: event.kind, actor: actorArg.subject, count: seen + 1, echo: new TextDecoder().decode(event.payload) }),
        ];
      },
    });
    await h.exec(
      'DEPLOY /chat/* RUNTIME wasm SIGNATURE ACTOR_EVT_SRV SHAPE std:json-rpc AFFINITY SESSION SOURCE s3://chat.wasm TO LIVE FLOW IMMEDIATE;',
    );
    const res = await h.sdep.dispatch(
      new Request('https://x/chat/send', { method: 'POST', body: 'hello' }),
      { actor: { subject: 'alice', scopes: [] } },
    );
    expect(await res.json()).toEqual({ kind: 'http.request', actor: 'alice', count: 1, echo: 'hello' });
    const res2 = await h.sdep.dispatch(
      new Request('https://x/chat/typing', { method: 'POST', body: '...' }),
      { actor: { subject: 'alice', scopes: [] } },
    );
    expect(((await res2.json()) as { count: number }).count).toBe(2);
  });

  test('ACTOR_PAY_SRV and ACTOR_STREAM_BIDI dispatch', async () => {
    const h = harness();
    h.plane.registerHandler('pay', {
      signature: 'ACTOR_PAY_SRV',
      handler: (actorArg: SdepActor, payload: Uint8Array) => ({
        actor: actorArg.subject,
        bytes: payload.length,
      }),
    });
    h.plane.registerHandler('stream', {
      signature: 'ACTOR_STREAM_BIDI',
      handler: async (_actor: SdepActor, input: ReadableStream<{ payload: Uint8Array }>) => {
        const reader = input.getReader();
        const { value } = await reader.read();
        return (async function* () {
          yield { routeKey: '/voice/stream', payload: value!.payload };
          yield { routeKey: '/voice/stream', payload: new TextEncoder().encode('!') };
        })();
      },
    });
    await h.exec('DEPLOY /pay RUNTIME node22 SIGNATURE ACTOR_PAY_SRV SOURCE pay TO LIVE FLOW IMMEDIATE;');
    await h.exec(
      'DEPLOY /voice/stream RUNTIME go1.23 SIGNATURE ACTOR_STREAM_BIDI SOURCE stream TO LIVE FLOW IMMEDIATE;',
    );
    const pay = await h.sdep.dispatch(new Request('https://x/pay', { method: 'POST', body: '12345' }), {
      actor: { subject: 'bob', scopes: [] },
    });
    expect(await pay.json()).toEqual({ actor: 'bob', bytes: 5 });
    const stream = await h.sdep.dispatch(
      new Request('https://x/voice/stream', { method: 'POST', body: 'hi' }),
    );
    expect(await stream.text()).toBe('hi!');
  });

  test('subscriptions receive lifecycle events; heartbeat on tick; unsubscribe', async () => {
    const received: { type: string; sub?: string }[] = [];
    let now = Date.parse('2026-12-12T08:50:00Z');
    const sdep = createSdep({
      now: () => now,
      allowUnauthenticated: true,
      eventSink: (event, sub) => {
        received.push({ type: event.event_type, sub: sub?.id });
      },
    });
    sdep.plane.registerHandler(v1Source, { handler: () => new Response('v1') });
    const exec = (s: string) => sdep.plane.execute(parseSdepStatement(s), actor);

    const sub = await exec(
      'SUBSCRIBE DEPLOYED, PROMOTED FOR /payments/* IN LIVE TO "https://hooks.example/x" SECRET vault://sdep/hmac;',
    );
    const subId = sub.data.subscription_id as string;
    expect(subId).toStartWith('sub_');
    const hb = await exec(
      'SUBSCRIBE HEARTBEAT INTERVAL 30s FOR /payments/charge IN LIVE TO "https://m.example/hb";',
    );
    expect(hb.data.channel).toBe('heartbeat');

    await exec(`DEPLOY /payments/charge RUNTIME wasm SIGNATURE REQ_RES SOURCE ${v1Source} TO STAGE FLOW IMMEDIATE;`);
    // DEPLOYED was in STAGE; subscription is LIVE-only, so no delivery to it
    expect(received.filter((r) => r.sub === subId)).toHaveLength(0);
    await exec('PROMOTE /payments/charge@2026-12-12T08:50:00Z TO LIVE FLOW IMMEDIATE;');
    expect(received.filter((r) => r.sub === subId).map((r) => r.type)).toEqual(['PROMOTED']);

    now += 31_000;
    await sdep.plane.tick();
    expect(received.map((r) => r.type)).toContain('HEARTBEAT');

    await exec(`UNSUBSCRIBE ${subId};`);
    await expect(exec(`UNSUBSCRIBE ${subId};`)).rejects.toMatchObject({ code: 'VERSION_NOT_FOUND' });
  });
});

describe('SDEP unified-core parity', () => {
  test('emit payload preserved, cache tags work, shape routeKey extracted', async () => {
    const { sdep, plane, exec } = harness();
    plane.registerHandler('sha256:parity', {
      signature: 'ACTOR_EVT_SRV',
      handler: (_actor: any, event: any, ctx: any) => {
        ctx.cache.set('k', 'v', undefined, ['tag1']);
        const before = ctx.cache.get('k');
        ctx.cache.invalidate('tag1');
        return [
          { kind: 'emit', target: { type: 'topic', name: 'chat' }, payload: { text: 'hello' } },
          reply({ before, after: ctx.cache.get('k') ?? null, routeKey: event.routeKey, servicePath: event.servicePath }),
        ];
      },
    });
    await exec(
      'DEPLOY /chat/$message RUNTIME wasm SIGNATURE ACTOR_EVT_SRV SHAPE std:json-rpc SOURCE sha256:parity TO LIVE FLOW IMMEDIATE;',
    );
    const res = await plane.dispatch(
      new Request('https://example.com/chat/send', {
        method: 'POST',
        body: JSON.stringify({ jsonrpc: '2.0', method: 'chat.send', params: {}, id: 1 }),
      }),
      { actor },
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      before: 'v',
      after: null,
      routeKey: '/chat/send',
      servicePath: '/chat/$message',
    });
    const emitEvent = plane.events.find((e) => e.event_type === 'EMIT');
    expect(emitEvent?.details.payload).toEqual({ text: 'hello' });
    expect(sdep).toBeDefined();
  });

  test('META CAPABILITIES advertises all eight context extensions', async () => {
    const { exec } = harness();
    const caps = await exec('META CAPABILITIES;');
    expect(caps.data.context_extensions).toHaveLength(8);
  });
});

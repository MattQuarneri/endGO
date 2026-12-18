/**
 * First cases: transports, auth, SDEP lifecycle, unified dispatch.
 * Server-driver cases run against the suite app itself (endGO testing
 * endGO); browser-driver cases run from the page against the same app.
 */
import { defineCase } from './harness.js';

function req(path: string, init: RequestInit = {}): Request {
  return new Request(`http://suite.internal${path}`, init);
}

// --- transports -----------------------------------------------------------

defineCase({
  id: 'http1-echo',
  group: 'transports',
  name: 'HTTP/1.1 request reaches an endpoint and echoes',
  driver: 'server',
  requires: ['http1'],
  async run(ctx, assert) {
    const res = await ctx.fetch(req('/echo?msg=hello'));
    assert.eq(res.status, 200, 'status 200');
    const body = await res.json() as { msg: string };
    assert.eq(body.msg, 'hello', 'echo round-trips');
  },
});

defineCase({
  id: 'http2-manifest-honesty',
  group: 'transports',
  name: 'Manifest HTTP/2 claim matches feature reality (trailers gate native gRPC)',
  driver: 'server',
  requires: ['http2'],
  run(ctx, assert) {
    const m = ctx.manifest;
    if (!m.features.trailers) {
      assert.ok(!m.transports.grpc.modes.includes('native'),
        'no trailers => native gRPC not claimed');
    } else {
      assert.ok(m.transports.grpc.modes.includes('native'),
        'trailers => native gRPC claimed');
    }
  },
});

defineCase({
  id: 'http3-ingress',
  group: 'transports',
  name: 'HTTP/3 available at ingress on this target',
  driver: 'server',
  requires: ['http3'],
  async run(ctx, assert) {
    // Locally this skips via the manifest; deployed behind Cloudflare
    // ingress it runs. The assertion is the manifest claim itself until
    // a forcing client exists in the runner.
    assert.ok(ctx.manifest.transports.http3 !== 'none', 'manifest claims http3');
  },
});

defineCase({
  id: 'websocket-echo-browser',
  group: 'transports',
  name: 'Browser WebSocket echo round-trip',
  driver: 'browser',
  requires: ['websocket'],
  async run(ctx, assert) {
    assert.ok(ctx.baseUrl, 'page served over a socket');
    const wsUrl = ctx.baseUrl!.replace(/^http/, 'ws') + '/ws';
    const reply = await new Promise<string>((resolve, reject) => {
      const ws = new WebSocket(wsUrl);
      const timer = setTimeout(() => reject(new Error('ws echo timed out')), 5000);
      ws.onopen = () => ws.send('ping');
      ws.onmessage = (ev) => { clearTimeout(timer); ws.close(); resolve(String(ev.data)); };
      ws.onerror = () => { clearTimeout(timer); reject(new Error('ws error')); };
    });
    assert.eq(reply, 'echo:ping', 'ws echo replies');
  },
});

// --- auth -----------------------------------------------------------------

defineCase({
  id: 'auth-rejects-anonymous',
  group: 'auth',
  name: 'Protected endpoint rejects missing bearer token',
  driver: 'server',
  async run(ctx, assert) {
    const res = await ctx.fetch(req('/protected'));
    assert.eq(res.status, 401, 'anonymous gets 401');
  },
});

defineCase({
  id: 'auth-rejects-wrong-token',
  group: 'auth',
  name: 'Protected endpoint rejects wrong bearer token',
  driver: 'server',
  async run(ctx, assert) {
    const res = await ctx.fetch(req('/protected', {
      headers: { authorization: 'Bearer not-the-token' },
    }));
    assert.eq(res.status, 401, 'wrong token gets 401');
  },
});

defineCase({
  id: 'auth-accepts-token',
  group: 'auth',
  name: 'Protected endpoint accepts the suite token',
  driver: 'server',
  async run(ctx, assert) {
    const res = await ctx.fetch(req('/protected', {
      headers: { authorization: `Bearer ${ctx.token}` },
    }));
    assert.eq(res.status, 200, 'valid token gets 200');
  },
});

defineCase({
  id: 'sdep-control-rejects-anonymous',
  group: 'auth',
  name: 'SDEP control plane rejects unauthenticated statements',
  driver: 'server',
  async run(ctx, assert) {
    const res = await ctx.fetch(req('/v1/sdep', {
      method: 'POST',
      headers: { 'content-type': 'application/sdep' },
      body: 'META CAPABILITIES;',
    }));
    assert.eq(res.status, 401, 'unauthenticated META gets 401');
  },
});

// --- SDEP lifecycle -------------------------------------------------------

async function sdep(ctx: { fetch: (r: Request) => Promise<Response>; token: string }, statement: string) {
  return ctx.fetch(req('/v1/sdep', {
    method: 'POST',
    headers: {
      'content-type': 'application/sdep',
      authorization: `Bearer ${ctx.token}`,
      'idempotency-key': `suite-${statement.slice(0, 24)}-${Math.random().toString(36).slice(2)}`,
    },
    body: statement,
  }));
}

defineCase({
  id: 'sdep-meta-capabilities',
  group: 'sdep',
  name: 'META CAPABILITIES surfaces the deployment manifest',
  driver: 'server',
  async run(ctx, assert) {
    const res = await sdep(ctx, 'META CAPABILITIES;');
    assert.eq(res.status, 200, 'META 200');
    const body = await res.json() as { deployment?: { adapter: string } };
    assert.eq(body.deployment?.adapter, ctx.manifest.adapter, 'deployment adapter matches manifest');
  },
});

defineCase({
  id: 'sdep-deploy-promote-dispatch',
  group: 'sdep',
  name: 'DEPLOY to STAGE, PROMOTE to LIVE, dispatch serves the handler',
  driver: 'server',
  async run(ctx, assert) {
    const deploy = await sdep(ctx,
      'DEPLOY /suite/hello RUNTIME node22 SIGNATURE REQ_RES SOURCE sha256:suite-hello TO STAGE FLOW IMMEDIATE;');
    assert.ok(deploy.status < 300, `DEPLOY accepted (${deploy.status})`);
    const { version } = await deploy.json() as { version: string };
    const promote = await sdep(ctx, `PROMOTE /suite/hello${version} TO LIVE FLOW IMMEDIATE;`);
    assert.ok(promote.status < 300, `PROMOTE accepted (${promote.status})`);
    const res = await ctx.fetch(req('/suite/hello'));
    assert.eq(res.status, 200, 'dispatched handler responds');
    assert.eq(await res.text(), 'hello from sdep', 'handler body served');
  },
});

// --- unified dispatch -----------------------------------------------------

defineCase({
  id: 'unified-same-handler',
  group: 'unified',
  name: 'Same echo behavior via GET and POST',
  driver: 'server',
  async run(ctx, assert) {
    const get = await ctx.fetch(req('/echo?msg=same'));
    const post = await ctx.fetch(req('/echo', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ msg: 'same' }),
    }));
    assert.eq(get.status, 200, 'GET 200');
    assert.eq(post.status, 200, 'POST 200');
    const a = await get.json() as { msg: string };
    const b = await post.json() as { msg: string };
    assert.eq(a.msg, b.msg, 'identical echo semantics');
  },
});

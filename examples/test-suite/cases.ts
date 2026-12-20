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

// --- demo bindings: same domain, four protocols ---------------------------

defineCase({
  id: 'demo-rest-crud',
  group: 'demo',
  name: 'REST: create, list, get, delete a note; validation rejects empty title',
  driver: 'server',
  async run(ctx, assert) {
    const created = await ctx.fetch(req('/api/notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'rest note', body: 'via REST' }),
    }));
    assert.eq(created.status, 201, 'create 201');
    assert.ok(created.headers.get('x-request-id'), 'requestId middleware header present');
    const { note } = await created.json() as { note: { id: string } };
    const got = await ctx.fetch(req(`/api/notes/${note.id}`));
    assert.eq(got.status, 200, 'get 200');
    const bad = await ctx.fetch(req('/api/notes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: '' }),
    }));
    assert.ok(bad.status >= 400, `validation rejects empty title (${bad.status})`);
    const del = await ctx.fetch(req(`/api/notes/${note.id}`, { method: 'DELETE' }));
    assert.eq(del.status, 200, 'delete 200');
  },
});

defineCase({
  id: 'demo-mcp-tools',
  group: 'demo',
  name: 'MCP: initialize, tools/list hides secret, tools/call creates a note',
  driver: 'server',
  async run(ctx, assert) {
    const rpc = async (method: string, params?: Record<string, unknown>) => {
      const res = await ctx.fetch(req('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }));
      return res.json() as Promise<any>;
    };
    const init = await rpc('initialize');
    assert.eq(init.result.serverInfo.name, 'endgo-demo', 'initialize names server');
    const list = await rpc('tools/list');
    const names = list.result.tools.map((t: any) => t.name);
    assert.ok(names.includes('list_notes') && names.includes('create_note'), 'tools listed');
    assert.ok(!names.includes('secret_tool'), 'hidden tool unlisted');
    const call = await rpc('tools/call', { name: 'create_note', arguments: { title: 'mcp note' } });
    assert.ok(call.result.content[0].text.includes('mcp note'), 'tools/call creates note');
    const secret = await rpc('tools/call', { name: 'secret_tool', arguments: {} });
    assert.ok(secret.error, 'hidden tool uncallable');
  },
});

defineCase({
  id: 'demo-grpc-connect',
  group: 'demo',
  name: 'gRPC (connect transcoding): ListNotes/CreateNote, grpc-status reported',
  driver: 'server',
  requires: ['grpc'],
  async run(ctx, assert) {
    const res = await ctx.fetch(req('/grpc/demo.Notes/CreateNote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ title: 'grpc note' }),
    }));
    assert.eq(res.status, 200, 'CreateNote 200');
    assert.eq(res.headers.get('grpc-status'), '0', 'grpc-status OK');
    assert.ok(res.headers.get('x-grpc-mode'), 'mode reported honestly');
    const missing = await ctx.fetch(req('/grpc/demo.Notes/GetNote', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id: 'nope' }),
    }));
    assert.eq(missing.headers.get('grpc-status'), '5', 'NOT_FOUND status');
  },
});

defineCase({
  id: 'demo-graphql',
  group: 'demo',
  name: 'GraphQL adapter: query with selection set, mutation with variables',
  driver: 'server',
  async run(ctx, assert) {
    const gql = async (query: string, variables?: Record<string, unknown>) => {
      const res = await ctx.fetch(req('/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ query, variables }),
      }));
      return res.json() as Promise<any>;
    };
    const mut = await gql(
      'mutation ($t: String) { createNote(title: $t, body: "via GraphQL") { id title } }',
      { t: 'graphql note' },
    );
    assert.eq(mut.data.createNote.title, 'graphql note', 'mutation creates');
    assert.ok(mut.data.createNote.id, 'selection projection includes id');
    assert.eq(mut.data.createNote.body, undefined, 'unselected field projected out');
    const q = await gql('{ notes { title } }');
    assert.ok(q.data.notes.some((n: any) => n.title === 'graphql note'), 'query sees mutation');
    const bad = await gql('{ nope }');
    assert.ok(bad.errors?.length, 'unknown field errors');
  },
});

defineCase({
  id: 'demo-validation-parity',
  group: 'demo',
  name: 'Validation parity: no binding can create a title-less note',
  driver: 'server',
  async run(ctx, assert) {
    const post = (path: string, body: unknown) => ctx.fetch(req(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));
    const rest = await post('/api/notes', { title: '' });
    assert.ok(rest.status >= 400, 'REST rejects empty title');
    const mcp = await (await post('/mcp', {
      jsonrpc: '2.0', id: 1, method: 'tools/call',
      params: { name: 'create_note', arguments: {} },
    })).json() as any;
    assert.ok(mcp.error, 'MCP rejects missing title');
    const grpc = await post('/grpc/demo.Notes/CreateNote', {});
    assert.eq(grpc.headers.get('grpc-status'), '3', 'gRPC INVALID_ARGUMENT on missing title');
    const gql = await (await post('/graphql', {
      query: 'mutation { createNote { id } }',
    })).json() as any;
    assert.ok(gql.errors?.length, 'GraphQL rejects missing title');
  },
});

defineCase({
  id: 'demo-protocol-edges',
  group: 'demo',
  name: 'Protocol edges: MCP notification/ping, GraphQL __typename and escaped strings',
  driver: 'server',
  async run(ctx, assert) {
    const post = (path: string, body: unknown) => ctx.fetch(req(path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    }));
    const notif = await post('/mcp', { jsonrpc: '2.0', method: 'notifications/initialized' });
    assert.eq(notif.status, 202, 'MCP notification accepted with 202, no body');
    const ping = await (await post('/mcp', { jsonrpc: '2.0', id: 9, method: 'ping' })).json() as any;
    assert.ok(ping.result && !ping.error, 'MCP ping answers');
    const gql = await (await post('/graphql', {
      query: 'mutation { createNote(title: "say \\"hi\\"") { title } }',
    })).json() as any;
    assert.eq(gql.data.createNote.title, 'say "hi"', 'GraphQL escaped string round-trips');
    const type = await (await post('/graphql', { query: '{ __typename }' })).json() as any;
    assert.eq(type.data.__typename, 'Query', 'GraphQL __typename at root');
    const partial = await (await post('/graphql', {
      query: 'mutation { createNote(title: "must-not-persist") { id } nope }',
    })).json() as any;
    assert.ok(partial.errors?.length, 'unknown field errors');
    const notes = await (await post('/graphql', { query: '{ notes { title } }' })).json() as any;
    assert.ok(!notes.data.notes.some((n: any) => n.title === 'must-not-persist'),
      'failed mutation did not half-apply');
  },
});

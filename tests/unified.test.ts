import { describe, expect, test } from 'bun:test';
import {
  createEnrichedServerContext,
  createEvent,
  createInitialRequestor,
  createUnifiedStores,
  defineEndpoint,
  emit,
  endGO,
  executeEffects,
  extractRouteKey,
  reply,
  resolveEnvelopeRoute,
  sdepMetaCapabilities,
  setSession,
  UnifiedDispatcher,
  type ServerContext,
} from '../src/index.js';
import { evaluateStreamPolicy } from '../src/ws/policy.js';

const silentLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
};

function fakeServer(): ServerContext<any, any> {
  return {
    env: { API_KEY: 'secret-value' },
    config: {},
    logger: silentLogger,
    router: {} as any,
    modules: {},
    services: {},
    cache: new Map(),
    endpoints: [],
    middleware: [],
    end: () => {},
    mid: () => {},
    silence: () => false,
    listen: () => undefined,
    on: () => {},
    emit: async () => {},
    reply: (status: number, payload?: unknown) =>
      new Response(JSON.stringify(payload ?? null), { status }),
  } as ServerContext<any, any>;
}

const actor = createInitialRequestor(new Request('https://example.com/'));

describe('unified envelope router', () => {
  test('resolution order fine > lifecycle > wildcard, routeKey preserved', () => {
    const routes = ['/chat/send', '/chat/$message', '/chat/*', '/*'];
    expect(resolveEnvelopeRoute(routes, '/chat/send')).toEqual({
      matched: '/chat/send',
      via: 'fine',
      routeKey: '/chat/send',
    });
    expect(resolveEnvelopeRoute(routes, '/chat/typing')).toEqual({
      matched: '/chat/$message',
      via: 'lifecycle',
      routeKey: '/chat/typing',
    });
    expect(
      resolveEnvelopeRoute(['/chat/*'], '/chat/typing', 'http.request')
    ).toEqual({
      matched: '/chat/*',
      via: 'wildcard',
      routeKey: '/chat/typing',
    });
    expect(resolveEnvelopeRoute(['/a'], '/b', 'http.request')).toBeUndefined();
  });

  test('shape extraction: json-rpc, cloudevents, vendor, http', () => {
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    expect(
      extractRouteKey(
        'std:json-rpc',
        enc({ jsonrpc: '2.0', method: 'chat.send', params: { x: 1 }, id: 7 }),
        '/ws'
      )
    ).toEqual({ routeKey: '/chat/send', input: { x: 1 }, id: '7' });
    expect(
      extractRouteKey(
        'std:cloudevents',
        enc({ type: 'chat.send', data: { x: 2 }, id: 'e1' }),
        '/ws'
      ).routeKey
    ).toBe('/chat/send');
    expect(
      extractRouteKey('vendor:endgo-v1', enc({ routeKey: '/a/b', input: 3 }), '/ws')
    ).toEqual({ routeKey: '/a/b', input: 3, id: undefined });
    expect(extractRouteKey('std:http-v1', enc({}), '/http/path').routeKey).toBe(
      '/http/path'
    );
  });
});

describe('effects + enriched context', () => {
  test('executeEffects validates batch before applying, first reply wins', async () => {
    const applied: string[] = [];
    await expect(
      executeEffects(
        [emit({ type: 'topic', name: 't' }, 1), { kind: 'close', code: 1.5 } as any],
        { emit: () => applied.push('emit') }
      )
    ).rejects.toThrow();
    expect(applied).toEqual([]);

    const execution = await executeEffects(
      [reply({ ok: true }), reply({ ok: false }), setSession({ a: 1 })],
      { setSession: (patch) => applied.push(JSON.stringify(patch)) }
    );
    expect(execution.reply?.payload).toEqual({ ok: true });
    expect(applied).toEqual(['{"a":1}']);
  });

  test('context scopes: conn, session patch, cache tags/TTL, kv env, secrets', async () => {
    const stores = createUnifiedStores();
    let now = 1000;
    const ctx = createEnrichedServerContext(fakeServer(), {
      stores,
      connId: 'c1',
      sessionId: 's1',
      now: () => now,
    });
    ctx.conn.set('seq', 1);
    expect(ctx.conn.get('seq')).toBe(1);
    expect(ctx.session.get('user')).toBeUndefined();
    ctx.cache.set('k', 'v', 100, ['tag1']);
    expect(ctx.cache.get('k')).toBe('v');
    ctx.cache.invalidate('tag1');
    expect(ctx.cache.get('k')).toBeUndefined();
    ctx.cache.set('k2', 'v2', 50);
    now += 100;
    expect(ctx.cache.get('k2')).toBeUndefined();
    ctx.kv.set('shared', 42);
    expect(ctx.kv.get('shared')).toBe(42);
    expect(ctx.secrets.get('API_KEY')).toBe('secret-value');
    expect(ctx.telemetry.env()).toBe('LIVE');
    await expect(ctx.invoke('/nope', null)).rejects.toThrow('invoke dispatcher');
  });

  test('META CAPABILITIES descriptor advertises unified model', () => {
    const caps = sdepMetaCapabilities();
    expect(caps.sdep_version).toBe('0.2');
    expect(caps.signatures).toContain('ACTOR_EVT_SRV');
    expect(caps.signatures).toContain('ACTOR_STREAM_BIDI');
    expect(caps.context_extensions).toHaveLength(8);
    expect(caps.shapes.default).toBe('vendor:endgo-v1');
  });
});

describe('stream policy', () => {
  test('dedicated requirements and auto promotion only past thresholds', () => {
    expect(evaluateStreamPolicy(undefined).allocation).toBe('multiplex');
    expect(
      evaluateStreamPolicy(undefined, {}, 'ACTOR_STREAM_BIDI').allocation
    ).toBe('dedicated');
    expect(
      evaluateStreamPolicy({ mode: 'auto', maxMultiplexPayloadBytes: 10 }, { payloadBytes: 5 })
        .allocation
    ).toBe('multiplex');
    const promoted = evaluateStreamPolicy(
      { mode: 'auto', maxMultiplexPayloadBytes: 10 },
      { payloadBytes: 11 }
    );
    expect(promoted.allocation).toBe('dedicated');
    expect(promoted.promotionHint).toBe(true);
  });
});

describe('unified dispatcher + endpoint migration', () => {
  test('dispatch: policy gate, invoke, setSession persistence', async () => {
    const dispatcher = new UnifiedDispatcher(fakeServer());
    dispatcher.register('/reports/get', {
      handler: (_actor, event, ctx) => {
        ctx.session.get('seen');
        return [setSession({ seen: true }), reply({ id: (event.input as any).id })];
      },
    });
    dispatcher.register('/admin', {
      authorize: () => false,
      handler: () => reply({ secret: true }),
    });
    const invoke = dispatcher.invokeFor(actor);
    await expect(invoke('/reports/get', { id: 'r1' })).resolves.toEqual({ id: 'r1' });
    await expect(invoke('/admin', null)).rejects.toThrow('denied');
    await expect(invoke('/missing', null)).rejects.toThrow('no operation');
  });

  test('defineEndpoint ACTOR_EVT_SRV end-to-end via app.fetch, metadata carried', async () => {
    const app = new endGO({ logger: silentLogger });
    const endpoint = defineEndpoint({
      id: 'chat.send',
      path: '/chat/send',
      signature: 'ACTOR_EVT_SRV',
      streamPolicy: { mode: 'multiplex', affinity: 'SESSION' },
      mcp: { name: 'chat_send' },
      eventHandler: async (_actor, event) => {
        const body = JSON.parse(new TextDecoder().decode(event.payload));
        return reply({ echo: body.text, routeKey: event.routeKey });
      },
    });
    expect(endpoint.signature).toBe('ACTOR_EVT_SRV');
    expect(endpoint.streamPolicy?.affinity).toBe('SESSION');
    expect(endpoint.mcp).toEqual({ name: 'chat_send' });
    app.register(endpoint);
    const res = await app.fetch(
      new Request('https://example.com/chat/send', {
        method: 'POST',
        body: JSON.stringify({ text: 'hi' }),
        headers: { 'content-type': 'application/json' },
      })
    );
    expect(res.status).toBe(200);
    await expect(res.json()).resolves.toEqual({
      echo: 'hi',
      routeKey: '/chat/send',
    });
  });

  test('legacy endpoint metadata defaults to REQ_CTX_RES in every branch', () => {
    const eager = defineEndpoint({
      id: 'a',
      path: '/a',
      actions: { GET: ({ server }) => server.reply(200, {}) },
    });
    expect(eager.signature).toBe('REQ_CTX_RES');
    const lazy = defineEndpoint({
      id: 'b',
      path: '/b',
      load: async () => ({ GET: ({ server }: any) => server.reply(200, {}) }),
      mcp: true,
    });
    expect(lazy.signature).toBe('REQ_CTX_RES');
    expect(lazy.mcp).toBe(true);
  });

  test('createEvent defaults', () => {
    const event = createEvent({ routeKey: '/x' });
    expect(event.kind).toBe('msg.received');
    expect(event.transport).toBe('internal');
    expect(event.shape).toBe('vendor:endgo-v1');
  });
});

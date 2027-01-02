import { describe, expect, test } from 'bun:test';
import {
  AgenticAiError,
  createAgentRunner,
  createAiGateway,
  createDemoAiProvider,
  createFileRegistry,
  createLocalProvider,
  createMcpProxy,
  createOpenAiCompatibleProvider,
  createTemplateRegistry,
  type AiProvider,
} from '../src/agentic-ai/index.js';
import { gatewayFromEnv } from '../examples/ai-gateway/app.js';

// Adversarial regressions: each case here reproduced a hole in the
// probe pass before its fix (design §5 invariants under hostile input).

async function expectCode(promise: Promise<unknown>, code: string): Promise<void> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(AgenticAiError);
    expect((err as AgenticAiError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}, but the call succeeded`);
}

describe('adversarial: SSRF base-URL spellings', () => {
  test('cloud refuses encoded loopback/private spellings', () => {
    for (const url of [
      'https://0x7f.0.0.1/v1',
      'https://2130706433/v1',
      'https://0177.0.0.1/v1',
      'https://[0:0:0:0:0:ffff:127.0.0.1]/v1',
      'https://[::ffff:7f00:1]/v1',
      'https://[::ffff:a9fe:a9fe]/v1', // mapped 169.254.169.254
      'https://localhost./v1',
      'https://sub.localhost/v1',
      'https://0.0.0.0/v1',
      'https://[::]/v1',
      'https://2852039166/v1',
      'https://printer.local/v1',
      'https://100.64.1.1/v1',
      'https://[fd00::1]/v1',
      'https://[2002:7f00:1::]/v1', // 6to4 embedding 127.0.0.1
    ]) {
      expect(
        () => createOpenAiCompatibleProvider({ baseUrl: url, apiKey: 'sk-x' }),
        url,
      ).toThrow(AgenticAiError);
    }
    // Mapped public address is still public.
    expect(() => createOpenAiCompatibleProvider({
      baseUrl: 'https://[::ffff:808:808]/v1', apiKey: 'sk-x',
    })).not.toThrow();
    // Local provider: encoded loopback normalizes to loopback.
    expect(() => createLocalProvider({ baseUrl: 'http://2130706433:11434/v1' })).not.toThrow();
    expect(() => createLocalProvider({ baseUrl: 'http://[::ffff:7f00:1]:11434/v1' })).not.toThrow();
  });

  test('model alias cannot steer the request (no URL, no passthrough)', async () => {
    const gateway = createAiGateway({
      providers: [createDemoAiProvider()],
      routes: [{ alias: 'default', primary: { provider: 'demo', model: 'demo-echo' } }],
    });
    await expectCode(
      gateway.chat({ model: '../../admin', messages: [{ role: 'user', content: 'hi' }] }),
      'INVALID_PARAMS',
    );
    await expectCode(
      gateway.chat({ model: 'https://evil.example', messages: [{ role: 'user', content: 'hi' }] }),
      'INVALID_PARAMS',
    );
  });
});

describe('adversarial: ledger privacy', () => {
  test('provider error echoing the prompt does not put prompt in the ledger', async () => {
    const gateway = createAiGateway({
      providers: [{
        id: 'cloud', label: 'c', demo: false, locality: 'cloud',
        chat: async () => {
          throw new AgenticAiError(
            'PROVIDER_REQUEST_REJECTED',
            'content policy: "my secret prompt words here" rejected',
            400,
          );
        },
        async *chatStream() { yield { delta: {} }; },
      }],
      routes: [{ alias: 'default', primary: { provider: 'cloud', model: 'c1' } }],
    });
    await expectCode(
      gateway.chat({
        model: 'default',
        messages: [{ role: 'user', content: 'my secret prompt words here' }],
      }),
      'PROVIDER_REQUEST_REJECTED',
    );
    expect(JSON.stringify(gateway.ledger())).not.toContain('my secret prompt');
    expect(gateway.ledger()[0].detail).toContain('[prompt redacted]');
  });

  test('unknown-model and stream-misuse refusals are ledgered', async () => {
    const gateway = createAiGateway({
      providers: [createDemoAiProvider()],
      routes: [{ alias: 'default', primary: { provider: 'demo', model: 'demo-echo' } }],
    });
    await expectCode(
      gateway.chat({ model: 'nope', messages: [{ role: 'user', content: 'hi' }] }),
      'UNKNOWN_MODEL',
    );
    await expectCode(
      gateway.chat({ model: 'default', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      'INVALID_PARAMS',
    );
    expect(gateway.ledger().map((e) => e.outcome)).toEqual(['refused', 'refused']);
    expect(await gateway.verifyLedger()).toBe(true);
  });
});

describe('adversarial: streaming lifecycle', () => {
  test('consumer break cancels the provider stream; pull-based', async () => {
    let pulls = 0;
    let cancelled = false;
    const provider: AiProvider = {
      id: 'cloud', label: 'c', demo: false, locality: 'cloud',
      chat: async () => ({ id: 'x', content: 'ok', finishReason: 'stop' }),
      async *chatStream() {
        try {
          for (let i = 0; i < 100; i++) {
            pulls++;
            yield { delta: { content: `c${i} ` } };
          }
        } finally {
          cancelled = true;
        }
      },
    };
    const gateway = createAiGateway({
      providers: [provider],
      routes: [{ alias: 'default', primary: { provider: 'cloud', model: 'c1' } }],
    });
    let seen = 0;
    for await (const _chunk of gateway.chatStream({
      model: 'default', messages: [{ role: 'user', content: 'hi' }],
    })) {
      if (++seen === 2) break;
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(cancelled).toBe(true);
    expect(pulls).toBeLessThanOrEqual(3);
  });

  test('first-byte timeout is fallback-eligible under on-unavailable', async () => {
    const hanging: AiProvider = {
      id: 'local', label: 'l', demo: false, locality: 'local',
      chat: async () => ({ id: 'x', content: 'ok', finishReason: 'stop' }),
      async *chatStream(_req, opts) {
        await new Promise((_res, rej) => {
          opts?.signal?.addEventListener('abort', () =>
            rej(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
        yield { delta: {} };
      },
    };
    const gateway = createAiGateway({
      providers: [hanging, createDemoAiProvider()],
      routes: [{
        alias: 'default',
        primary: { provider: 'local', model: 'l1' },
        fallbacks: [{ provider: 'demo', model: 'demo-echo' }],
      }],
      policy: { fallbackMode: 'on-unavailable', requestTimeoutMs: 100 },
    });
    const chunks: string[] = [];
    for await (const chunk of gateway.chatStream({
      model: 'default', messages: [{ role: 'user', content: 'hi' }],
    })) chunks.push(chunk.delta.content ?? '');
    expect(chunks.join('')).toContain('[demo]');
  });
});

describe('adversarial: tool routing', () => {
  const mkProxy = (id: string, tool: string) => createMcpProxy({
    id, url: 'https://mcp.example.com/mcp', allowTools: [tool],
    fetch: (async (_u: string, init: any) => {
      const body = JSON.parse(init.body);
      const reply = (result: unknown, status = 200) => ({
        ok: status < 300, status,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ jsonrpc: '2.0', id: body.id, result }),
        body: null,
      });
      if (body.method === 'initialize') return reply({});
      if (body.method === 'notifications/initialized') return reply({}, 202);
      if (body.method === 'tools/list') {
        return reply({ tools: [{ name: tool, inputSchema: { type: 'object' } }] });
      }
      return reply({ content: [{ type: 'text', text: `${id}/${tool} ran` }] });
    }) as never,
  });

  test('namespaced tool collision fails closed, never silently reroutes', async () => {
    const gateway = createAiGateway({
      providers: [createDemoAiProvider()],
      routes: [{ alias: 'default', primary: { provider: 'demo', model: 'demo-echo' } }],
    });
    const templates = createTemplateRegistry();
    templates.registerTemplate({
      id: 't', version: 1, model: 'default', user: 'go', variables: [],
    });
    const agent = createAgentRunner({
      gateway, templates,
      mcpProxies: [mkProxy('a__b', 'c'), mkProxy('a', 'b__c')],
    });
    await expectCode(agent.run({ templateId: 't' }), 'MCP_TOOL_NAME_COLLISION');
  });

  test('agent run ledgered even when output FILE conflicts', async () => {
    const gateway = createAiGateway({
      providers: [createDemoAiProvider()],
      routes: [{ alias: 'default', primary: { provider: 'demo', model: 'demo-echo' } }],
    });
    const files = createFileRegistry();
    await files.register({
      name: 'out', version: 1, mediaType: 'text/plain',
      content: 'pre-existing different', source: 'sourced',
    });
    const templates = createTemplateRegistry({ files });
    templates.registerTemplate({
      id: 't', version: 1, model: 'default', user: 'hello', variables: [],
    });
    const agent = createAgentRunner({ gateway, templates, files });
    await expectCode(
      agent.run({ templateId: 't', saveOutputAsFile: { name: 'out', version: 1 } }),
      'FILE_CONFLICT',
    );
    expect(gateway.ledger().some((e) => e.kind === 'agent' && e.outcome === 'error')).toBe(true);
  });
});

describe('adversarial: validation and gate variants', () => {
  test('empty content parts refused; concurrent ledger chain verifies', async () => {
    const gateway = createAiGateway({
      providers: [createDemoAiProvider()],
      routes: [{ alias: 'default', primary: { provider: 'demo', model: 'demo-echo' } }],
    });
    await expectCode(
      gateway.chat({ model: 'default', messages: [{ role: 'user', content: [] }] }),
      'INVALID_PARAMS',
    );
    await Promise.all(Array.from({ length: 20 }, (_, i) =>
      gateway.chat({ model: 'default', messages: [{ role: 'user', content: `m${i}` }] })));
    expect(await gateway.verifyLedger()).toBe(true);
    expect(new Set(gateway.ledger().map((e) => e.seq)).size).toBe(21);
  });

  test('token gate holds on route variants; stream error keeps status', async () => {
    const { app } = gatewayFromEnv({
      ENDGO_AI_GATEWAY_TOKEN: 'probe-token-123', ENDGO_AI_DEMO: '1',
    });
    for (const [method, path] of [
      ['GET', '//v1/models'], ['GET', '/v1/models/'], ['GET', '/V1/MODELS'],
      ['GET', '/v1%2fmodels'], ['GET', '/./v1/models'], ['GET', '/v1/../status'],
      ['POST', '/health'], ['GET', '/health/../status'], ['GET', '/ledger/'],
      ['POST', '/agent/trigger/'], ['GET', '/%2e%2e/status'],
    ] as const) {
      const res = await app.fetch(new Request(`http://127.0.0.1${path}`, { method }));
      const text = await res.text();
      expect(
        res.status !== 200 || !/demo-echo|entries|templates/.test(text),
        `${method} ${path} -> ${res.status}`,
      ).toBe(true);
    }
    const streamed = await app.fetch(new Request('http://127.0.0.1/v1/chat/completions', {
      method: 'POST',
      headers: { authorization: 'Bearer probe-token-123', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'nope', stream: true,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    }));
    expect(streamed.status).toBe(404);
  });

  test('MCP protocol abuse: id mismatch refused, error token redacted', async () => {
    const mkFetch = (mode: string) => (async (_u: string, init: any) => {
      const body = JSON.parse(init.body);
      const reply = (payload: unknown, status = 200) => ({
        ok: status < 300, status,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify(payload), body: null,
      });
      if (body.method === 'initialize') {
        return reply({ jsonrpc: '2.0', id: body.id, result: {} });
      }
      if (body.method === 'notifications/initialized') return reply({}, 202);
      if (mode === 'id-mismatch') {
        return reply({ jsonrpc: '2.0', id: 9999, result: { tools: [] } });
      }
      return reply({
        jsonrpc: '2.0', id: body.id,
        error: { code: -1, message: 'auth failed for mcp-canary-token' },
      });
    }) as never;
    const p1 = createMcpProxy({
      id: 't', url: 'https://mcp.example.com/mcp',
      allowTools: ['search'], fetch: mkFetch('id-mismatch'),
    });
    await expectCode(p1.listTools(), 'MCP_PROTOCOL_ERROR');
    const p2 = createMcpProxy({
      id: 't', url: 'https://mcp.example.com/mcp',
      allowTools: ['search'], authToken: 'mcp-canary-token', fetch: mkFetch('error'),
    });
    let message = '';
    try {
      await p2.listTools();
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toContain('[redacted]');
    expect(message).not.toContain('mcp-canary-token');
  });
});

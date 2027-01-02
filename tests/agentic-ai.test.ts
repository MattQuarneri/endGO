import { describe, expect, test } from 'bun:test';
import {
  AgenticAiError,
  createAgentRunner,
  createAiGateway,
  createAnthropicProvider,
  createDemoAiProvider,
  createFileRegistry,
  createLocalProvider,
  createMcpProxy,
  createOpenAiCompatibleProvider,
  createTemplateRegistry,
  DEFAULT_AGENTIC_AI_POLICY,
  type AiFetch,
  type AiProvider,
  type ProviderChatRequest,
} from '../src/agentic-ai/index.js';
import { gatewayFromEnv } from '../examples/ai-gateway/app.js';

// ---------------------------------------------------------------------------
// Fake fetch plumbing
// ---------------------------------------------------------------------------

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
  redirect?: string;
}

function fakeResponse(
  body: string,
  init: { status?: number; headers?: Record<string, string>; chunkBytes?: number } = {},
) {
  const bytes = new TextEncoder().encode(body);
  const chunkBytes = init.chunkBytes ?? Math.max(1, bytes.length);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += chunkBytes) {
        controller.enqueue(bytes.slice(i, i + chunkBytes));
      }
      controller.close();
    },
  });
  const headers = new Map(
    Object.entries(init.headers ?? { 'content-type': 'application/json' })
      .map(([k, v]) => [k.toLowerCase(), v]),
  );
  return {
    ok: (init.status ?? 200) >= 200 && (init.status ?? 200) < 300,
    status: init.status ?? 200,
    headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
    text: async () => body,
    body: stream,
  };
}

function recordingFetch(
  handler: (call: RecordedCall) => unknown,
): { fetch: AiFetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchSeam = (async (url: string, init: any) => {
    const call: RecordedCall = {
      url,
      method: init.method,
      headers: init.headers,
      body: init.body ? JSON.parse(init.body) : undefined,
      redirect: init.redirect,
    };
    calls.push(call);
    return handler(call);
  }) as AiFetch;
  return { fetch: fetchSeam, calls };
}

const chatOk = (content = 'hello back') =>
  fakeResponse(JSON.stringify({
    id: 'chatcmpl-1',
    choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  }));

async function expectCode(promise: Promise<unknown>, code: string): Promise<AgenticAiError> {
  try {
    await promise;
  } catch (err) {
    expect(err).toBeInstanceOf(AgenticAiError);
    expect((err as AgenticAiError).code).toBe(code);
    return err as AgenticAiError;
  }
  throw new Error(`expected ${code}, but the call succeeded`);
}

function expectThrowCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AgenticAiError);
    expect((err as AgenticAiError).code).toBe(code);
    return;
  }
  throw new Error(`expected ${code}, but the call succeeded`);
}

// ---------------------------------------------------------------------------
// Providers
// ---------------------------------------------------------------------------

describe('agentic-ai: OpenAI-compatible provider', () => {
  test('request shape pinned: fixed path, bearer key, snake_case body, manual redirect', async () => {
    const { fetch, calls } = recordingFetch(() => chatOk());
    const provider = createOpenAiCompatibleProvider({
      baseUrl: 'https://api.example.com/v1',
      apiKey: 'sk-test-key',
      fetch,
    });
    const result = await provider.chat({
      model: 'some-model',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'hi' },
      ],
      temperature: 0.5,
      maxTokens: 64,
      tools: [{ name: 'search', description: 'search', parameters: { type: 'object' } }],
      toolChoice: 'auto',
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.example.com/v1/chat/completions');
    expect(calls[0].headers.authorization).toBe('Bearer sk-test-key');
    expect(calls[0].redirect).toBe('manual');
    expect(calls[0].body).toMatchObject({
      model: 'some-model',
      temperature: 0.5,
      max_tokens: 64,
      stream: false,
      tool_choice: 'auto',
    });
    expect(calls[0].body.tools[0]).toEqual({
      type: 'function',
      function: { name: 'search', description: 'search', parameters: { type: 'object' } },
    });
    expect(result.content).toBe('hello back');
    expect(result.usage).toEqual({ promptTokens: 11, completionTokens: 7, totalTokens: 18 });
    expect(provider.locality).toBe('cloud');
    expect(provider.demo).toBe(false);
  });

  test('tool calls and embeddings map field-picked', async () => {
    const { fetch } = recordingFetch((call) =>
      call.url.endsWith('/embeddings')
        ? fakeResponse(JSON.stringify({
            data: [
              { index: 1, embedding: [0, 1] },
              { index: 0, embedding: [1, 0] },
            ],
            usage: { prompt_tokens: 3, total_tokens: 3 },
          }))
        : fakeResponse(JSON.stringify({
            id: 'chatcmpl-2',
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'call_1', type: 'function',
                  function: { name: 'search', arguments: '{"q":"x"}' },
                }],
              },
              finish_reason: 'tool_calls',
            }],
          })));
    const provider = createOpenAiCompatibleProvider({
      baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', fetch,
    });
    const chat = await provider.chat({ model: 'm', messages: [{ role: 'user', content: 'go' }] });
    expect(chat.toolCalls).toEqual([{ id: 'call_1', name: 'search', arguments: '{"q":"x"}' }]);
    expect(chat.finishReason).toBe('tool_calls');
    const embed = await provider.embed!({ model: 'e', input: ['a', 'b'] });
    expect(embed.embeddings).toEqual([[1, 0], [0, 1]]); // index order restored
  });

  test('streaming SSE: split frames, usage chunk, [DONE] required', async () => {
    const sse =
      'data: {"id":"c1","choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}\n\n' +
      ': heartbeat\n\n' +
      'data: {"id":"c1","choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}\n\n' +
      'data: {"id":"c1","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}\n\n' +
      'data: [DONE]\n\n';
    const { fetch, calls } = recordingFetch(() =>
      fakeResponse(sse, {
        headers: { 'content-type': 'text/event-stream' },
        chunkBytes: 7, // split mid-line, mid-JSON
      }));
    const provider = createOpenAiCompatibleProvider({
      baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', fetch,
    });
    const chunks = [];
    for await (const chunk of provider.chatStream({
      model: 'm', messages: [{ role: 'user', content: 'hi' }],
    })) chunks.push(chunk);
    expect(calls[0].body.stream).toBe(true);
    expect(calls[0].body.stream_options).toEqual({ include_usage: true });
    expect(chunks.map((c) => c.delta.content ?? '').join('')).toBe('Hello');
    expect(chunks.at(-1)?.usage?.totalTokens).toBe(7);

    const truncated = createOpenAiCompatibleProvider({
      baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test',
      fetch: recordingFetch(() =>
        fakeResponse('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })).fetch,
    });
    await expectCode(
      (async () => {
        for await (const _ of truncated.chatStream({
          model: 'm', messages: [{ role: 'user', content: 'hi' }],
        })) { /* drain */ }
      })(),
      'PROVIDER_STREAM_TRUNCATED',
    );
  });

  test('provider errors: status mapped, body not echoed raw, key redacted', async () => {
    const canary = 'sk-canary-1234567890';
    const { fetch } = recordingFetch(() =>
      fakeResponse(
        JSON.stringify({ error: { message: `bad key ${canary}`, code: 'invalid_api_key' } }),
        { status: 401 },
      ));
    const provider = createOpenAiCompatibleProvider({
      baseUrl: 'https://api.example.com/v1', apiKey: canary, fetch,
    });
    const err = await expectCode(
      provider.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
      'PROVIDER_AUTH_FAILED',
    );
    expect(err.message).not.toContain(canary);
    expect(err.httpStatus).toBe(401);
  });

  test('redirects refused, never followed with the key', async () => {
    const { fetch } = recordingFetch(() =>
      fakeResponse('', { status: 302, headers: { location: 'https://evil.example/' } }));
    const provider = createOpenAiCompatibleProvider({
      baseUrl: 'https://api.example.com/v1', apiKey: 'sk-test', fetch,
    });
    await expectCode(
      provider.chat({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
      'PROVIDER_REDIRECT_REFUSED',
    );
  });
});

describe('agentic-ai: base-URL pinning (SSRF guard)', () => {
  test('cloud: https only, no private/loopback, no userinfo/query', () => {
    const make = (baseUrl: string) => () =>
      createOpenAiCompatibleProvider({ baseUrl, apiKey: 'sk-test' });
    expectThrowCode(make('http://api.example.com/v1'), 'PROVIDER_BASE_URL_REFUSED');
    expectThrowCode(make('https://127.0.0.1:11434/v1'), 'PROVIDER_BASE_URL_REFUSED');
    expectThrowCode(make('https://192.168.1.10/v1'), 'PROVIDER_BASE_URL_REFUSED');
    expectThrowCode(make('https://169.254.169.254/latest'), 'PROVIDER_BASE_URL_REFUSED');
    expectThrowCode(make('https://localhost/v1'), 'PROVIDER_BASE_URL_REFUSED');
    expectThrowCode(make('https://user:pass@api.example.com/v1'), 'PROVIDER_BASE_URL_REFUSED');
    expectThrowCode(make('https://api.example.com/v1?key=x'), 'PROVIDER_BASE_URL_REFUSED');
    expectThrowCode(make('https://[::1]/v1'), 'PROVIDER_BASE_URL_REFUSED');
    expectThrowCode(make('https://[fe80::1]/v1'), 'PROVIDER_BASE_URL_REFUSED');
    expect(make('https://api.example.com/v1')).not.toThrow();
  });

  test('local: loopback default, LAN opt-in, public always refused', () => {
    expect(() => createLocalProvider()).not.toThrow();
    expect(() => createLocalProvider({ baseUrl: 'http://localhost:1234/v1' })).not.toThrow();
    expectThrowCode(
      () => createLocalProvider({ baseUrl: 'http://192.168.1.20:11434/v1' }),
      'PROVIDER_BASE_URL_REFUSED',
    );
    expect(() => createLocalProvider({
      baseUrl: 'http://192.168.1.20:11434/v1', allowPrivateNetwork: true,
    })).not.toThrow();
    expectThrowCode(
      () => createLocalProvider({ baseUrl: 'http://8.8.8.8:11434/v1', allowPrivateNetwork: true }),
      'PROVIDER_BASE_URL_REFUSED',
    );
    // A named LAN host is allowed only under the explicit opt-in;
    // hostnames are not resolved by the gateway (design §5.3).
    expectThrowCode(
      () => createLocalProvider({ baseUrl: 'http://ollama.home:11434/v1' }),
      'PROVIDER_BASE_URL_REFUSED',
    );
    expect(() => createLocalProvider({
      baseUrl: 'http://ollama.home:11434/v1', allowPrivateNetwork: true,
    })).not.toThrow();
    expect(createLocalProvider().locality).toBe('local');
  });
});

describe('agentic-ai: Anthropic-style translation', () => {
  test('request: system lifted, tool results, headers, max_tokens default', async () => {
    const { fetch, calls } = recordingFetch(() =>
      fakeResponse(JSON.stringify({
        id: 'msg_1',
        content: [
          { type: 'text', text: 'using tool' },
          { type: 'tool_use', id: 'toolu_1', name: 'search', input: { q: 'x' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 20, output_tokens: 9 },
      })));
    const provider = createAnthropicProvider({ apiKey: 'sk-ant-test', fetch });
    const result = await provider.chat({
      model: 'claude-x',
      messages: [
        { role: 'system', content: 'be brief' },
        { role: 'user', content: 'search please' },
        { role: 'assistant', content: null, toolCalls: [{ id: 'toolu_0', name: 'search', arguments: '{"q":"y"}' }] },
        { role: 'tool', toolCallId: 'toolu_0', content: 'result text' },
      ],
      tools: [{ name: 'search', parameters: { type: 'object' } }],
    });
    expect(calls[0].url).toBe('https://api.anthropic.com/v1/messages');
    expect(calls[0].headers['x-api-key']).toBe('sk-ant-test');
    expect(calls[0].headers['anthropic-version']).toBe('2023-06-01');
    expect(calls[0].body.system).toBe('be brief');
    expect(calls[0].body.max_tokens).toBe(4096);
    expect(calls[0].body.messages[1].content[0].type).toBe('tool_use');
    expect(calls[0].body.messages[2].content[0]).toMatchObject({
      type: 'tool_result', tool_use_id: 'toolu_0', content: 'result text',
    });
    expect(result.content).toBe('using tool');
    expect(result.toolCalls).toEqual([{ id: 'toolu_1', name: 'search', arguments: '{"q":"x"}' }]);
    expect(result.finishReason).toBe('tool_calls');
    expect(result.usage).toEqual({ promptTokens: 20, completionTokens: 9, totalTokens: 29 });
    expect(provider.embed).toBeUndefined();
  });

  test('streaming events translate to normalized chunks', async () => {
    const sse = [
      'event: message_start',
      'data: {"type":"message_start","message":{"id":"msg_2","usage":{"input_tokens":10}}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hi "}}',
      '',
      'event: content_block_delta',
      'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"there"}}',
      '',
      'event: message_delta',
      'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":4}}',
      '',
      'event: message_stop',
      'data: {"type":"message_stop"}',
      '',
    ].join('\n');
    const { fetch } = recordingFetch(() =>
      fakeResponse(sse, { headers: { 'content-type': 'text/event-stream' }, chunkBytes: 11 }));
    const provider = createAnthropicProvider({ apiKey: 'sk-ant-test', fetch });
    const chunks = [];
    for await (const chunk of provider.chatStream({
      model: 'claude-x', messages: [{ role: 'user', content: 'hi' }],
    })) chunks.push(chunk);
    expect(chunks.map((c) => c.delta.content ?? '').join('')).toBe('Hi there');
    expect(chunks.at(-1)?.finishReason).toBe('stop');
    expect(chunks.at(-1)?.usage).toEqual({
      promptTokens: 10, completionTokens: 4, totalTokens: 14,
    });
  });
});

describe('agentic-ai: demo provider', () => {
  test('deterministic, labelled, streams, embeds', async () => {
    const demo = createDemoAiProvider();
    expect(demo.demo).toBe(true);
    expect(demo.locality).toBe('demo');
    const a = await demo.chat({ model: 'demo-echo', messages: [{ role: 'user', content: 'ping' }] });
    const b = await demo.chat({ model: 'demo-echo', messages: [{ role: 'user', content: 'ping' }] });
    expect(a.content).toBe('[demo] echo: ping');
    expect(b.content).toBe(a.content);
    const chunks = [];
    for await (const chunk of demo.chatStream({
      model: 'demo-echo', messages: [{ role: 'user', content: 'ping pong' }],
    })) chunks.push(chunk);
    expect(chunks.map((c) => c.delta.content ?? '').join('')).toBe('[demo] echo: ping pong');
    const e1 = await demo.embed!({ model: 'demo-echo', input: ['same'] });
    const e2 = await demo.embed!({ model: 'demo-echo', input: ['same'] });
    expect(e1.embeddings).toEqual(e2.embeddings);
  });
});

// ---------------------------------------------------------------------------
// Gateway routing / policy / ledger
// ---------------------------------------------------------------------------

function stubProvider(
  id: string,
  behavior: (request: ProviderChatRequest) => Promise<any>,
  locality: AiProvider['locality'] = 'cloud',
): AiProvider {
  return {
    id,
    label: id,
    demo: locality === 'demo',
    locality,
    chat: behavior,
    async *chatStream(request) {
      const result = await behavior(request);
      yield { delta: { content: result.content ?? '' }, finishReason: 'stop', usage: result.usage };
    },
  };
}

const okResult = (content = 'ok') => ({
  id: 'x', content, finishReason: 'stop',
  usage: { promptTokens: 1, completionTokens: 1, totalTokens: 2 },
});

describe('agentic-ai: gateway routing and fallback policy', () => {
  test('unknown alias fails closed; no unmapped passthrough', async () => {
    const gateway = createAiGateway({
      providers: [createDemoAiProvider()],
      routes: [{ alias: 'default', primary: { provider: 'demo', model: 'demo-echo' } }],
    });
    await expectCode(
      gateway.chat({ model: 'gpt-whatever', messages: [{ role: 'user', content: 'hi' }] }),
      'UNKNOWN_MODEL',
    );
    expect(gateway.listModels().map((m) => m.id)).toEqual(['default']);
  });

  test('route naming unknown provider is a construction error', () => {
    expectThrowCode(
      () => createAiGateway({
        providers: [createDemoAiProvider()],
        routes: [{ alias: 'x', primary: { provider: 'nope', model: 'm' } }],
      }),
      'ROUTE_INVALID',
    );
  });

  test('fallback never (shipped default): error surfaces, fallback untouched', async () => {
    let fallbackCalls = 0;
    const gateway = createAiGateway({
      providers: [
        stubProvider('local', async () => {
          throw new AgenticAiError('PROVIDER_UNAVAILABLE', 'down', 503);
        }, 'local'),
        stubProvider('cloud', async () => { fallbackCalls++; return okResult('cloud'); }),
      ],
      routes: [{
        alias: 'default',
        primary: { provider: 'local', model: 'l1' },
        fallbacks: [{ provider: 'cloud', model: 'c1' }],
      }],
    });
    expect(gateway.policy.fallbackMode).toBe('never');
    await expectCode(
      gateway.chat({ model: 'default', messages: [{ role: 'user', content: 'hi' }] }),
      'PROVIDER_UNAVAILABLE',
    );
    expect(fallbackCalls).toBe(0);
  });

  test('fallback on-unavailable: 5xx falls back + ledgered; 401 does not', async () => {
    const make = (status: number, code: string) => createAiGateway({
      providers: [
        stubProvider('local', async () => {
          throw new AgenticAiError(code, 'nope', status);
        }, 'local'),
        stubProvider('cloud', async () => okResult('from cloud')),
      ],
      routes: [{
        alias: 'default',
        primary: { provider: 'local', model: 'l1' },
        fallbacks: [{ provider: 'cloud', model: 'c1' }],
      }],
      policy: { fallbackMode: 'on-unavailable' },
    });
    const gateway = make(503, 'PROVIDER_UNAVAILABLE');
    const result = await gateway.chat({
      model: 'default', messages: [{ role: 'user', content: 'secret prompt text' }],
    });
    expect(result.content).toBeUndefined();
    expect(result.message.content).toBe('from cloud');
    expect(result.provider).toBe('cloud');
    expect(result.attempts).toHaveLength(2);
    const ledger = gateway.ledger();
    expect(ledger.map((e) => e.outcome)).toEqual(['error', 'fallback']);
    expect(JSON.stringify(ledger)).not.toContain('secret prompt text');
    expect(await gateway.verifyLedger()).toBe(true);
    expect(gateway.usageTotals()).toEqual([
      { provider: 'cloud', providerModel: 'c1', requests: 1, totalTokens: 2 },
    ]);

    await expectCode(
      make(401, 'PROVIDER_AUTH_FAILED').chat({
        model: 'default', messages: [{ role: 'user', content: 'hi' }],
      }),
      'PROVIDER_AUTH_FAILED',
    );
  });

  test('streaming fallback only before first chunk', async () => {
    const failingStream: AiProvider = {
      id: 'local', label: 'local', demo: false, locality: 'local',
      chat: async () => okResult(),
      async *chatStream() {
        yield { delta: { content: 'partial ' } };
        throw new AgenticAiError('PROVIDER_UNAVAILABLE', 'died mid-stream', 503);
      },
    };
    const gateway = createAiGateway({
      providers: [failingStream, stubProvider('cloud', async () => okResult('cloud whole'))],
      routes: [{
        alias: 'default',
        primary: { provider: 'local', model: 'l1' },
        fallbacks: [{ provider: 'cloud', model: 'c1' }],
      }],
      policy: { fallbackMode: 'on-unavailable' },
    });
    const seen: string[] = [];
    await expectCode(
      (async () => {
        for await (const chunk of gateway.chatStream({
          model: 'default', messages: [{ role: 'user', content: 'hi' }],
        })) seen.push(chunk.delta.content ?? '');
      })(),
      'PROVIDER_UNAVAILABLE',
    );
    expect(seen).toEqual(['partial ']); // no silent provider switch mid-stream
  });

  test('request + policy validation fails closed', async () => {
    const gateway = createAiGateway({
      providers: [createDemoAiProvider()],
      routes: [{ alias: 'default', primary: { provider: 'demo', model: 'demo-echo' } }],
    });
    await expectCode(
      gateway.chat({ model: 'default', messages: [{ role: 'user', content: 'hi' }], bogus: 1 } as never),
      'INVALID_PARAMS',
    );
    await expectCode(
      gateway.chat({ model: 'default', messages: [{ role: 'user', content: 'hi' }], temperature: Number.NaN }),
      'INVALID_PARAMS',
    );
    await expectCode(
      gateway.chat({ model: 'default', messages: [{ role: 'user', content: 'hi' }], maxTokens: 999_999 }),
      'INVALID_PARAMS',
    );
    await expectCode(
      gateway.chat({
        model: 'default',
        messages: [{ role: 'user', content: [{ type: 'image_url', image_url: 'x' }] as never }],
      }),
      'INVALID_PARAMS',
    );
    expectThrowCode(
      () => createAiGateway({ providers: [], routes: [], policy: { fallbackMode: 'sometimes' as never } }),
      'POLICY_INVALID',
    );
    expectThrowCode(
      () => createAiGateway({ providers: [], routes: [], policy: { maxAgentSteps: Number.NaN } }),
      'POLICY_INVALID',
    );
    expectThrowCode(
      () => createAiGateway({ providers: [], routes: [], policy: { typoKey: 1 } as never }),
      'POLICY_INVALID',
    );
    expect(DEFAULT_AGENTIC_AI_POLICY.recordPromptContent).toBe(false);
    expect(DEFAULT_AGENTIC_AI_POLICY.fallbackMode).toBe('never');
  });

  test('embeddings unsupported provider refuses coded, not faked', async () => {
    const gateway = createAiGateway({
      providers: [createAnthropicProvider({ apiKey: 'sk-ant-test' })],
      routes: [{ alias: 'claude', primary: { provider: 'anthropic', model: 'claude-x' } }],
    });
    await expectCode(
      gateway.embed({ model: 'claude', input: 'hi' }),
      'EMBEDDINGS_UNSUPPORTED',
    );
  });

  test('canary secret never reaches result, error, or ledger', async () => {
    const canary = 'sk-canary-abcdef123456';
    const gateway = createAiGateway({
      providers: [stubProvider('cloud', async () => ({
        id: 'x', content: `leaked ${canary} here`, finishReason: 'stop',
      }))],
      routes: [{ alias: 'default', primary: { provider: 'cloud', model: 'c1' } }],
      secretsToRedact: [canary],
    });
    const result = await gateway.chat({
      model: 'default', messages: [{ role: 'user', content: 'hi' }],
    });
    expect(result.message.content).not.toContain(canary);
    expect(JSON.stringify(gateway.ledger())).not.toContain(canary);
  });
});

// ---------------------------------------------------------------------------
// Templates / contexts / FILEs
// ---------------------------------------------------------------------------

describe('agentic-ai: templates, contexts, FILEs', () => {
  test('FILE: formal id, hash, idempotent, immutable, size cap', async () => {
    const files = createFileRegistry({ maxFileBytes: 1024 });
    const registered = await files.register({
      name: 'rules', version: 1, mediaType: 'text/plain',
      content: 'be brief', source: 'sourced',
    });
    expect(registered.id).toBe('endgo-file:rules@v1');
    expect(registered.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(registered.bytes).toBe(8);
    const again = await files.register({
      name: 'rules', version: 1, mediaType: 'text/plain',
      content: 'be brief', source: 'sourced',
    });
    expect(again.contentHash).toBe(registered.contentHash);
    await expectCode(
      files.register({
        name: 'rules', version: 1, mediaType: 'text/plain',
        content: 'different', source: 'sourced',
      }),
      'FILE_CONFLICT',
    );
    await expectCode(
      files.register({
        name: 'big', version: 1, mediaType: 'text/plain',
        content: 'x'.repeat(2048), source: 'generated',
      }),
      'FILE_TOO_LARGE',
    );
    await expectCode(files.get('endgo-file:nope@v1'), 'FILE_NOT_FOUND');
    await expectCode(files.get('../../etc/passwd'), 'INVALID_PARAMS');
  });

  test('render: precedence, context FILE provenance, single-pass injection guard', async () => {
    const files = createFileRegistry();
    await files.register({
      name: 'rules', version: 1, mediaType: 'text/plain',
      content: 'RULES-CONTENT', source: 'sourced',
    });
    const templates = createTemplateRegistry({ files });
    templates.registerContext({
      id: 'home', version: 1, system: 'home system',
      fileIds: ['endgo-file:rules@v1'], defaults: { tone: 'warm' },
    });
    templates.registerTemplate({
      id: 'greet', version: 1, model: 'default', contextId: 'home',
      user: 'Say {{greeting}} in a {{tone}} tone',
      variables: [
        { name: 'greeting', required: true },
        { name: 'tone', default: 'flat' },
      ],
    });
    const rendered = await templates.render({
      templateId: 'greet',
      variables: { greeting: '{{tone}}' }, // value is data, never re-expanded
    });
    expect(rendered.messages[0].content).toContain('home system');
    expect(rendered.messages[0].content).toContain('endgo-file:rules@v1');
    expect(rendered.messages[0].content).toContain('RULES-CONTENT');
    expect(rendered.messages[1].content).toBe('Say {{tone}} in a warm tone');
    expect(rendered.fileRefs[0].contentHash).toMatch(/^[a-f0-9]{64}$/);

    await expectCode(templates.render({ templateId: 'greet' }), 'TEMPLATE_VARIABLE_MISSING');
    await expectCode(
      templates.render({ templateId: 'greet', variables: { greeting: 'hi', extra: 'x' } }),
      'TEMPLATE_VARIABLE_UNDECLARED',
    );
    expectThrowCode(
      () => templates.registerTemplate({
        id: 'bad', version: 1, model: 'default',
        user: 'uses {{undeclared}}', variables: [],
      }),
      'TEMPLATE_VARIABLE_UNDECLARED',
    );
    expectThrowCode(
      () => templates.registerTemplate({
        id: 'greet', version: 1, model: 'default',
        user: 'changed', variables: [],
      }),
      'TEMPLATE_CONFLICT',
    );
  });

  test('event fields reach template only as declared event.* variables', async () => {
    const templates = createTemplateRegistry();
    templates.registerTemplate({
      id: 'on-event', version: 1, model: 'default',
      user: 'Event {{event.type}} from {{event.source}}',
      variables: [
        { name: 'event.type', required: true },
        { name: 'event.source', default: 'unknown' },
      ],
    });
    const rendered = await templates.render({
      templateId: 'on-event',
      event: { type: 'doorbell', secret: 'not-exposed' },
    });
    expect(rendered.messages.at(-1)?.content).toBe('Event doorbell from unknown');
  });
});

// ---------------------------------------------------------------------------
// MCP proxy + agent loop
// ---------------------------------------------------------------------------

function mcpFakeFetch(tools: { name: string }[]) {
  const calls: RecordedCall[] = [];
  const fetchSeam = (async (url: string, init: any) => {
    const body = JSON.parse(init.body);
    calls.push({ url, method: init.method, headers: init.headers, body });
    if (body.method === 'initialize') {
      return fakeResponse(
        JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { protocolVersion: '2025-03-26' } }),
        { headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-1' } },
      );
    }
    if (body.method === 'notifications/initialized') {
      return fakeResponse('', { status: 202 });
    }
    if (body.method === 'tools/list') {
      return fakeResponse(JSON.stringify({
        jsonrpc: '2.0', id: body.id,
        result: {
          tools: tools.map((t) => ({
            name: t.name, description: `${t.name} tool`,
            inputSchema: { type: 'object', properties: {} },
          })),
        },
      }));
    }
    if (body.method === 'tools/call') {
      // SSE-framed response, exercising the streamable-HTTP shape.
      return fakeResponse(
        `event: message\ndata: ${JSON.stringify({
          jsonrpc: '2.0', id: body.id,
          result: { content: [{ type: 'text', text: `ran ${body.params.name}` }], isError: false },
        })}\n\n`,
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }
    throw new Error(`unexpected MCP method ${body.method}`);
  }) as AiFetch;
  return { fetch: fetchSeam, calls };
}

describe('agentic-ai: MCP client proxy', () => {
  test('handshake + session, allowlist-filtered list, SSE call result', async () => {
    const { fetch, calls } = mcpFakeFetch([{ name: 'search' }, { name: 'delete_all' }]);
    const proxy = createMcpProxy({
      id: 'tools', url: 'https://mcp.example.com/mcp',
      allowTools: ['search'], authToken: 'mcp-secret-token', fetch,
    });
    const listed = await proxy.listTools();
    expect(listed.map((t) => t.name)).toEqual(['search']); // delete_all filtered
    const result = await proxy.callTool('search', { q: 'x' });
    expect(result.content[0].text).toBe('ran search');
    expect(calls.map((c) => c.body.method)).toEqual([
      'initialize', 'notifications/initialized', 'tools/list', 'tools/call',
    ]);
    expect(calls[3].headers['mcp-session-id']).toBe('sess-1');
    expect(calls[3].headers.authorization).toBe('Bearer mcp-secret-token');
    expect(proxy.describe()).toEqual({
      id: 'tools', origin: 'https://mcp.example.com', allowTools: ['search'],
    });
  });

  test('non-allowlisted call refused before any network traffic', async () => {
    const { fetch, calls } = mcpFakeFetch([{ name: 'search' }]);
    const proxy = createMcpProxy({
      id: 'tools', url: 'https://mcp.example.com/mcp',
      allowTools: ['search'], fetch,
    });
    await expectCode(proxy.callTool('delete_all', {}), 'MCP_TOOL_NOT_ALLOWED');
    expect(calls).toHaveLength(0);
    expectThrowCode(
      () => createMcpProxy({ id: 't', url: 'https://mcp.example.com/mcp', allowTools: ['*'] }),
      'MCP_ALLOWLIST_WILDCARD_REFUSED',
    );
    expectThrowCode(
      () => createMcpProxy({ id: 't', url: 'http://192.168.1.5/mcp', allowTools: ['search'] }),
      'PROVIDER_BASE_URL_REFUSED',
    );
    expect(() => createMcpProxy({
      id: 't', url: 'http://127.0.0.1:8080/mcp', allowTools: ['search'],
    })).not.toThrow();
  });
});

describe('agentic-ai: agent runs', () => {
  function agentSetup(
    providerBehavior: (request: ProviderChatRequest, call: number) => Promise<any>,
    policy?: Parameters<typeof createAiGateway>[0]['policy'],
  ) {
    let call = 0;
    const gateway = createAiGateway({
      providers: [stubProvider('cloud', (req) => providerBehavior(req, ++call))],
      routes: [{ alias: 'default', primary: { provider: 'cloud', model: 'c1' } }],
      policy,
    });
    const files = createFileRegistry();
    const templates = createTemplateRegistry({ files });
    templates.registerTemplate({
      id: 'task', version: 1, model: 'default',
      user: 'Do {{thing}}',
      variables: [{ name: 'thing', required: true }],
    });
    const { fetch, calls: mcpCalls } = mcpFakeFetch([{ name: 'search' }]);
    const proxy = createMcpProxy({
      id: 'tools', url: 'https://mcp.example.com/mcp',
      allowTools: ['search'], fetch,
    });
    const agent = createAgentRunner({ gateway, templates, files, mcpProxies: [proxy] });
    return { gateway, files, templates, agent, mcpCalls };
  }

  test('tool loop: namespaced tool executes via allowlist, then final answer', async () => {
    const { agent, gateway } = agentSetup(async (_req, call) =>
      call === 1
        ? {
            id: 'x', content: null, finishReason: 'tool_calls',
            toolCalls: [{ id: 'c1', name: 'tools__search', arguments: '{"q":"x"}' }],
            usage: { promptTokens: 5, completionTokens: 5, totalTokens: 10 },
          }
        : okResult('final answer'));
    const result = await agent.run({
      templateId: 'task', variables: { thing: 'research' },
      saveOutputAsFile: { name: 'answer', version: 1 },
    });
    expect(result.content).toBe('final answer');
    expect(result.stoppedReason).toBe('final');
    expect(result.steps.map((s) => s.kind)).toEqual(['render', 'completion', 'tool', 'completion']);
    expect(result.outputFile?.id).toBe('endgo-file:answer@v1');
    expect(gateway.ledger().some((e) => e.kind === 'mcp-tool' && e.outcome === 'ok')).toBe(true);
    expect(gateway.ledger().some((e) => e.kind === 'agent')).toBe(true);
  });

  test('model naming a non-allowlisted tool: refused, fed back, never executed', async () => {
    const { agent, mcpCalls } = agentSetup(async (_req, call) =>
      call === 1
        ? {
            id: 'x', content: null, finishReason: 'tool_calls',
            toolCalls: [{ id: 'c1', name: 'tools__delete_all', arguments: '{}' }],
          }
        : okResult('recovered'));
    const result = await agent.run({ templateId: 'task', variables: { thing: 'x' } });
    expect(result.content).toBe('recovered');
    expect(result.steps.some((s) => s.kind === 'tool' && s.outcome === 'refused')).toBe(true);
    expect(mcpCalls.some((c) => c.body.method === 'tools/call')).toBe(false);
  });

  test('bounded steps and reported-token cap stop the loop', async () => {
    const alwaysTool = async () => ({
      id: 'x', content: null, finishReason: 'tool_calls',
      toolCalls: [{ id: 'c1', name: 'tools__search', arguments: '{}' }],
      usage: { promptTokens: 50, completionTokens: 50, totalTokens: 100 },
    });
    const capped = agentSetup(alwaysTool, { maxAgentSteps: 2 });
    const cappedResult = await capped.agent.run({
      templateId: 'task', variables: { thing: 'loop' },
    });
    expect(cappedResult.stoppedReason).toBe('max-steps');

    const tokenCapped = agentSetup(alwaysTool, { maxAgentTotalTokens: 50 });
    const tokenResult = await tokenCapped.agent.run({
      templateId: 'task', variables: { thing: 'loop' },
    });
    expect(tokenResult.stoppedReason).toBe('token-cap');
  });
});

// ---------------------------------------------------------------------------
// Example gateway app
// ---------------------------------------------------------------------------

describe('agentic-ai: example gateway', () => {
  const demoEnv = { ENDGO_AI_GATEWAY_TOKEN: 'test-gateway-token', ENDGO_AI_DEMO: '1' };
  const call = async (
    app: { fetch: (r: Request) => Promise<Response> },
    method: string, path: string, body?: unknown, token: string | null = 'test-gateway-token',
  ) => {
    const res = await app.fetch(new Request(`http://127.0.0.1${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    }));
    const text = await res.text();
    let parsed: any = null;
    try { parsed = JSON.parse(text); } catch { /* SSE */ }
    return { status: res.status, body: parsed, text };
  };

  test('demo mode: OpenAI shapes, agent trigger, FILEs, ledger privacy', async () => {
    const { app, mode } = gatewayFromEnv(demoEnv);
    expect(mode).toBe('demo');
    const health = await call(app, 'GET', '/health', undefined, null);
    expect(health.body).toMatchObject({ ok: true, mode: 'demo', demo: true });
    expect((await call(app, 'GET', '/v1/models', undefined, null)).status).toBe(401);
    expect((await call(app, 'GET', '/v1/models', undefined, 'wrong-token')).status).toBe(401);

    const chat = await call(app, 'POST', '/v1/chat/completions', {
      model: 'default',
      messages: [{ role: 'user', content: 'hello wire' }],
      user: 'person-123',
    });
    expect(chat.status).toBe(200);
    expect(chat.body.object).toBe('chat.completion');
    expect(chat.body.choices[0].message.content).toContain('[demo] echo: hello wire');
    expect(chat.body.usage.total_tokens).toBeGreaterThan(0);
    expect(chat.body.endgo.demo).toBe(true);

    const streamed = await call(app, 'POST', '/v1/chat/completions', {
      model: 'demo', stream: true,
      messages: [{ role: 'user', content: 'stream wire' }],
    });
    expect(streamed.status).toBe(200);
    expect(streamed.text).toContain('chat.completion.chunk');
    expect(streamed.text.trimEnd().endsWith('data: [DONE]')).toBe(true);

    const unknownField = await call(app, 'POST', '/v1/chat/completions', {
      model: 'demo', response_format: { type: 'json_object' },
      messages: [{ role: 'user', content: 'hi' }],
    });
    expect(unknownField.status).toBe(400);
    expect(unknownField.body.error.code).toBe('INVALID_PARAMS');

    const agent = await call(app, 'POST', '/agent/trigger', {
      templateId: 'demo-echo', variables: { prompt: 'wire agent' },
    });
    expect(agent.status).toBe(200);
    expect(agent.body.content).toContain('[demo] echo: wire agent');

    const ledger = await call(app, 'GET', '/ledger');
    expect(JSON.stringify(ledger.body)).not.toContain('hello wire');
    expect(JSON.stringify(ledger.body)).not.toContain('person-123');
  });

  test('env wiring fails closed: token, demo ambiguity, partial cloud, remote bind', () => {
    expectThrowCode(() => gatewayFromEnv({ ENDGO_AI_DEMO: '1' }), 'GATEWAY_TOKEN_NOT_CONFIGURED');
    expectThrowCode(
      () => gatewayFromEnv({ ...demoEnv, OPENAI_API_KEY: 'sk-x' }),
      'DEMO_AMBIGUOUS',
    );
    expectThrowCode(
      () => gatewayFromEnv({
        ENDGO_AI_GATEWAY_TOKEN: 'test-gateway-token', OPENAI_API_KEY: 'sk-x',
      }),
      'PROVIDER_NOT_CONFIGURED',
    );
    expectThrowCode(
      () => gatewayFromEnv({ ...demoEnv, ENDGO_AI_GATEWAY_HOST: '0.0.0.0' }),
      'REMOTE_BIND_REFUSED',
    );
    const unconfigured = gatewayFromEnv({ ENDGO_AI_GATEWAY_TOKEN: 'test-gateway-token' });
    expect(unconfigured.mode).toBe('unconfigured');
  });
});

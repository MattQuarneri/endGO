/**
 * endGO Agentic AI gateway — local Bun app factory.
 *
 *   POST /v1/chat/completions  OpenAI-compatible (streaming + not)
 *   GET  /v1/models            alias table as an OpenAI model list
 *   POST /v1/embeddings        OpenAI-compatible embeddings
 *   POST /agent/trigger        event-triggered agent run
 *   GET|POST /templates        prompt template registry
 *   GET|POST /contexts         context registry
 *   GET|POST /files            FILE resources (formally identified)
 *   GET  /files/content?id=…   FILE content + metadata
 *   GET  /status               mode/providers/policy (no credentials)
 *   GET  /ledger               hash-chained usage ledger
 *   GET  / , GET /health       public-minimal {ok, mode, demo}
 *
 * Every other route requires `Authorization: Bearer
 * <ENDGO_AI_GATEWAY_TOKEN>` and fails closed when no token is
 * configured. Provider keys are never accepted over HTTP (unknown
 * fields are rejected) and never appear in responses. Design:
 * docs/agentic-ai.design.md.
 */
import { endGO } from '../../src/index.js';
import {
  AgenticAiError,
  anthropicProviderFromEnv,
  createAgentRunner,
  createAiGateway,
  createDemoAiProvider,
  createFileRegistry,
  createTemplateRegistry,
  localProviderFromEnv,
  mcpProxyFromEnv,
  openAiProviderFromEnv,
  type AgentRunner,
  type AiGateway,
  type AiProvider,
  type ChatMessage,
  type ChatRequest,
  type FallbackMode,
  type FileRegistry,
  type ModelRoute,
  type TemplateRegistry,
  type ToolChoice,
  type ToolDefinition,
} from '../../src/agentic-ai/index.js';

export interface AiGatewayApp {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly gateway: AiGateway;
  readonly templates: TemplateRegistry;
  readonly files: FileRegistry;
  readonly agent: AgentRunner;
  readonly mode: 'demo' | 'live' | 'unconfigured';
}

const MAX_BODY_BYTES = 4 * 1024 * 1024;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

/** OpenAI-shaped error: {error: {message, type, code}} everywhere. */
function errorJson(err: unknown): Response {
  if (err instanceof AgenticAiError) {
    return json(err.httpStatus, {
      error: {
        message: err.message,
        type: err.httpStatus >= 500 ? 'server_error' : 'invalid_request_error',
        code: err.code,
      },
    });
  }
  return json(500, {
    error: {
      message: err instanceof Error ? err.message : String(err),
      type: 'server_error',
      code: 'INTERNAL_ERROR',
    },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new AgenticAiError('BODY_TOO_LARGE', `request body exceeds ${MAX_BODY_BYTES} bytes`, 413);
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    throw new AgenticAiError('BODY_TOO_LARGE', `request body exceeds ${MAX_BODY_BYTES} bytes`, 413);
  }
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new AgenticAiError('BAD_JSON', 'request body is not valid JSON', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new AgenticAiError('BAD_JSON', 'request body must be a JSON object', 400);
  }
  return parsed as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// OpenAI wire -> KIND translation (unknown fields refused, design §9)
// ---------------------------------------------------------------------------

const OPENAI_CHAT_KEYS = new Set([
  'model', 'messages', 'stream', 'temperature', 'top_p', 'max_tokens',
  'max_completion_tokens', 'stop', 'seed', 'presence_penalty',
  'frequency_penalty', 'tools', 'tool_choice', 'stream_options', 'user',
]);

function chatRequestFromWire(body: Record<string, unknown>): ChatRequest {
  for (const key of Object.keys(body)) {
    if (!OPENAI_CHAT_KEYS.has(key)) {
      throw new AgenticAiError(
        'INVALID_PARAMS',
        `unknown field '${key}' (vendor extensions are refused until deliberately added)`,
        400,
      );
    }
  }
  if (body.stream_options !== undefined) {
    const opts = body.stream_options as Record<string, unknown>;
    if (!opts || typeof opts !== 'object' || Array.isArray(opts) ||
        Object.keys(opts).some((k) => k !== 'include_usage')) {
      throw new AgenticAiError('INVALID_PARAMS', 'stream_options may only carry include_usage', 400);
    }
  }
  // `user` is accepted for client compatibility and deliberately not
  // stored or ledgered (it can identify a person).
  const messages = Array.isArray(body.messages)
    ? body.messages.map((raw, i) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
          throw new AgenticAiError('INVALID_PARAMS', `messages[${i}] must be an object`, 400);
        }
        const m = raw as Record<string, unknown>;
        for (const key of Object.keys(m)) {
          if (!['role', 'content', 'name', 'tool_call_id', 'tool_calls'].includes(key)) {
            throw new AgenticAiError('INVALID_PARAMS', `messages[${i}] unknown field '${key}'`, 400);
          }
        }
        const message: ChatMessage = {
          role: m.role as ChatMessage['role'],
          content: m.content as ChatMessage['content'],
        };
        if (m.name !== undefined) message.name = m.name as string;
        if (m.tool_call_id !== undefined) message.toolCallId = m.tool_call_id as string;
        if (m.tool_calls !== undefined) {
          if (!Array.isArray(m.tool_calls)) {
            throw new AgenticAiError('INVALID_PARAMS', `messages[${i}].tool_calls must be an array`, 400);
          }
          message.toolCalls = m.tool_calls.map((rawCall, j) => {
            const call = (rawCall ?? {}) as Record<string, unknown>;
            const fn = (call.function ?? {}) as Record<string, unknown>;
            if (call.type !== undefined && call.type !== 'function') {
              throw new AgenticAiError('INVALID_PARAMS', `messages[${i}].tool_calls[${j}].type must be 'function'`, 400);
            }
            return {
              id: call.id as string,
              name: fn.name as string,
              arguments: fn.arguments as string,
            };
          });
        }
        return message;
      })
    : (body.messages as ChatMessage[]);
  const tools: ToolDefinition[] | undefined = Array.isArray(body.tools)
    ? body.tools.map((raw, i) => {
        const tool = (raw ?? {}) as Record<string, unknown>;
        const fn = (tool.function ?? {}) as Record<string, unknown>;
        if (tool.type !== undefined && tool.type !== 'function') {
          throw new AgenticAiError('INVALID_PARAMS', `tools[${i}].type must be 'function'`, 400);
        }
        return {
          name: fn.name as string,
          description: fn.description as string | undefined,
          parameters: fn.parameters as Record<string, unknown> | undefined,
        };
      })
    : (body.tools as ToolDefinition[] | undefined);
  let toolChoice: ToolChoice | undefined;
  if (typeof body.tool_choice === 'string') {
    toolChoice = body.tool_choice as ToolChoice;
  } else if (body.tool_choice && typeof body.tool_choice === 'object') {
    const fn = ((body.tool_choice as Record<string, unknown>).function ?? {}) as Record<string, unknown>;
    toolChoice = { name: fn.name as string };
  } else if (body.tool_choice !== undefined) {
    throw new AgenticAiError('INVALID_PARAMS', 'tool_choice must be a string or {type:function,function:{name}}', 400);
  }
  return {
    model: body.model as string,
    messages,
    stream: body.stream as boolean | undefined,
    temperature: body.temperature as number | undefined,
    topP: body.top_p as number | undefined,
    maxTokens: (body.max_completion_tokens ?? body.max_tokens) as number | undefined,
    stop: body.stop as string | string[] | undefined,
    seed: body.seed as number | undefined,
    presencePenalty: body.presence_penalty as number | undefined,
    frequencyPenalty: body.frequency_penalty as number | undefined,
    tools,
    toolChoice,
  };
}

function usageWire(usage: { promptTokens?: number; completionTokens?: number; totalTokens?: number } | undefined) {
  if (!usage) return undefined;
  return {
    prompt_tokens: usage.promptTokens ?? 0,
    completion_tokens: usage.completionTokens ?? 0,
    total_tokens: usage.totalTokens ?? 0,
  };
}

// ---------------------------------------------------------------------------
// App factory
// ---------------------------------------------------------------------------

export function createAiGatewayApp(options: {
  gateway: AiGateway;
  templates: TemplateRegistry;
  files: FileRegistry;
  agent: AgentRunner;
  authToken?: string;
  mode: AiGatewayApp['mode'];
}): AiGatewayApp {
  const { gateway, templates, files, agent, authToken, mode } = options;
  const app = new endGO();

  const authorized = (request: Request): boolean => {
    if (!authToken) return false;
    const header = request.headers.get('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    return presented.length > 0 && constantTimeEqual(presented, authToken);
  };

  app.mid('*', async ({ request }, next) => {
    const url = new URL(request.raw.url);
    const isPublic = request.raw.method === 'GET' &&
      (url.pathname === '/' || url.pathname === '/health');
    if (!isPublic) {
      if (!authToken) {
        return json(503, {
          error: {
            message: 'gateway API is disabled: set ENDGO_AI_GATEWAY_TOKEN (fail closed)',
            type: 'server_error',
            code: 'GATEWAY_TOKEN_NOT_CONFIGURED',
          },
        });
      }
      if (!authorized(request.raw)) {
        return json(401, {
          error: {
            message: 'gateway API requires the local bearer token',
            type: 'invalid_request_error',
            code: 'UNAUTHORIZED',
          },
        });
      }
    }
    const response = await next();
    const headers = new Headers(response.headers);
    headers.set('cache-control', 'no-store');
    headers.set('x-content-type-options', 'nosniff');
    headers.set('referrer-policy', 'no-referrer');
    return new Response(response.body, { status: response.status, headers });
  });

  const health = () => json(200, {
    ok: true,
    name: 'endGO Agentic AI gateway',
    mode,
    demo: mode === 'demo',
  });
  app.end('/', { GET: health });
  app.end('/health', { GET: health });

  app.end('/v1/models', {
    GET: () => json(200, {
      object: 'list',
      data: gateway.listModels().map((m) => ({
        id: m.id,
        object: 'model',
        owned_by: m.provider,
        endgo: {
          provider: m.provider,
          provider_model: m.providerModel,
          locality: m.locality,
          demo: m.demo,
          fallbacks: m.fallbacks,
        },
      })),
    }),
  });

  app.end('/v1/chat/completions', {
    POST: async ({ request }) => {
      try {
        const body = await readJsonBody(request.raw);
        const chatRequest = chatRequestFromWire(body);
        if (chatRequest.stream) {
          return await streamChat(gateway, chatRequest, request.raw.signal);
        }
        const result = await gateway.chat(chatRequest, { signal: request.raw.signal });
        return json(200, {
          id: result.id,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: result.model,
          choices: [{
            index: 0,
            message: {
              role: 'assistant',
              content: result.message.content,
              ...(result.message.toolCalls
                ? {
                    tool_calls: result.message.toolCalls.map((c) => ({
                      id: c.id,
                      type: 'function',
                      function: { name: c.name, arguments: c.arguments },
                    })),
                  }
                : {}),
            },
            finish_reason: result.finishReason,
          }],
          ...(usageWire(result.usage) ? { usage: usageWire(result.usage) } : {}),
          endgo: {
            provider: result.provider,
            provider_model: result.providerModel,
            demo: result.demo,
            attempts: result.attempts,
          },
        });
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/v1/embeddings', {
    POST: async ({ request }) => {
      try {
        const body = await readJsonBody(request.raw);
        for (const key of Object.keys(body)) {
          if (!['model', 'input', 'encoding_format', 'user'].includes(key)) {
            throw new AgenticAiError('INVALID_PARAMS', `unknown field '${key}'`, 400);
          }
        }
        if (body.encoding_format !== undefined && body.encoding_format !== 'float') {
          throw new AgenticAiError('INVALID_PARAMS', "encoding_format must be 'float'", 400);
        }
        const result = await gateway.embed(
          { model: body.model as string, input: body.input as string | string[] },
          { signal: request.raw.signal },
        );
        return json(200, {
          object: 'list',
          model: result.model,
          data: result.embeddings.map((embedding, index) => ({
            object: 'embedding',
            index,
            embedding,
          })),
          ...(usageWire(result.usage) ? { usage: usageWire(result.usage) } : {}),
          endgo: {
            provider: result.provider,
            provider_model: result.providerModel,
            demo: result.demo,
            attempts: result.attempts,
          },
        });
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/agent/trigger', {
    POST: async ({ request }) => {
      try {
        const body = await readJsonBody(request.raw);
        const result = await agent.run(body as never, { signal: request.raw.signal });
        return json(200, result);
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/templates', {
    GET: () => json(200, { templates: templates.listTemplates() }),
    POST: async ({ request }) => {
      try {
        const body = await readJsonBody(request.raw);
        return json(201, { template: templates.registerTemplate(body as never) });
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/contexts', {
    GET: () => json(200, { contexts: templates.listContexts() }),
    POST: async ({ request }) => {
      try {
        const body = await readJsonBody(request.raw);
        return json(201, { context: templates.registerContext(body as never) });
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/files', {
    GET: async () => json(200, { files: await files.list() }),
    POST: async ({ request }) => {
      try {
        const body = await readJsonBody(request.raw);
        return json(201, { file: await files.register(body as never) });
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/files/content', {
    GET: async ({ request }) => {
      try {
        const id = request.resolved.query.id;
        if (!id) throw new AgenticAiError('INVALID_PARAMS', 'id query param is required', 400);
        return json(200, { file: await files.get(id) });
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/status', {
    GET: () => json(200, {
      name: 'endGO Agentic AI gateway',
      mode,
      demo: mode === 'demo',
      providers: gateway.describeProviders(),
      models: gateway.listModels(),
      mcpServers: agent.describeMcpServers(),
      policy: gateway.publicPolicy(),
      ledger: gateway.ledgerInfo(),
      usageTotals: gateway.usageTotals(),
      ...(mode === 'unconfigured'
        ? {
            hint: 'No provider configured. Set ENDGO_AI_LOCAL=1 + ENDGO_AI_LOCAL_MODEL, ' +
              'or OPENAI_API_KEY + ENDGO_AI_CLOUD_MODEL, or ENDGO_AI_DEMO=1, then restart.',
          }
        : {}),
    }),
  });

  app.end('/ledger', {
    GET: () => json(200, { entries: gateway.ledger(), info: gateway.ledgerInfo() }),
  });

  return {
    fetch: (request) => app.fetch(request),
    gateway,
    templates,
    files,
    agent,
    mode,
  };
}

async function streamChat(
  gateway: AiGateway,
  chatRequest: ChatRequest,
  signal: AbortSignal,
): Promise<Response> {
  const iterator = gateway.chatStream(chatRequest, { signal })[Symbol.asyncIterator]();
  // Peek the first chunk before committing to a 200 SSE response, so
  // pre-stream errors (unknown model, provider down, fallback) keep
  // their real HTTP status.
  const first = await iterator.next();
  const encoder = new TextEncoder();
  let pending: IteratorResult<unknown> | undefined = first as IteratorResult<unknown>;
  let usage: ReturnType<typeof usageWire>;
  let chunkId = 'chatcmpl-stream';
  const frame = (chunk: {
    id?: string;
    delta: { content?: string; toolCalls?: { index: number; id?: string; name?: string; argumentsDelta?: string }[] };
    finishReason?: string;
    usage?: { promptTokens?: number; completionTokens?: number; totalTokens?: number };
    model: string;
  }): string => {
    if (chunk.id) chunkId = chunk.id;
    if (chunk.usage) usage = usageWire(chunk.usage);
    return `data: ${JSON.stringify({
      id: chunkId,
      object: 'chat.completion.chunk',
      created: Math.floor(Date.now() / 1000),
      model: chunk.model,
      choices: [{
        index: 0,
        delta: {
          ...(chunk.delta.content !== undefined ? { content: chunk.delta.content } : {}),
          ...(chunk.delta.toolCalls
            ? {
                tool_calls: chunk.delta.toolCalls.map((c) => ({
                  index: c.index,
                  ...(c.id ? { id: c.id } : {}),
                  type: 'function',
                  function: {
                    ...(c.name ? { name: c.name } : {}),
                    ...(c.argumentsDelta !== undefined ? { arguments: c.argumentsDelta } : {}),
                  },
                })),
              }
            : {}),
        },
        finish_reason: chunk.finishReason ?? null,
      }],
    })}\n\n`;
  };
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const next = pending ?? (await iterator.next());
        pending = undefined;
        if (next.done) {
          if (usage) {
            controller.enqueue(encoder.encode(`data: ${JSON.stringify({
              id: chunkId,
              object: 'chat.completion.chunk',
              created: Math.floor(Date.now() / 1000),
              model: chatRequest.model,
              choices: [],
              usage,
            })}\n\n`));
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'));
          controller.close();
          return;
        }
        controller.enqueue(encoder.encode(frame(next.value as never)));
      } catch (err) {
        const coded = err instanceof AgenticAiError
          ? err
          : new AgenticAiError('INTERNAL_ERROR', String(err), 500);
        controller.enqueue(encoder.encode(`data: ${JSON.stringify({
          error: { message: coded.message, type: 'server_error', code: coded.code },
        })}\n\n`));
        controller.close();
      }
    },
    async cancel() {
      // Consumer went away: stop pulling the provider stream.
      await iterator.return?.(undefined as never).catch(() => undefined);
    },
  });
  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream',
      'cache-control': 'no-store',
      'x-accel-buffering': 'no',
    },
  });
}

// ---------------------------------------------------------------------------
// Env wiring (server.ts). Credentials from environment variables only.
// ---------------------------------------------------------------------------

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

export interface GatewayEnvConfig {
  app: AiGatewayApp;
  host: string;
  port: number;
  mode: AiGatewayApp['mode'];
}

export function gatewayFromEnv(
  env: Record<string, string | undefined>,
): GatewayEnvConfig {
  const authToken = env.ENDGO_AI_GATEWAY_TOKEN;
  if (!authToken || authToken.length < 8) {
    throw new AgenticAiError(
      'GATEWAY_TOKEN_NOT_CONFIGURED',
      'Refusing to start: set ENDGO_AI_GATEWAY_TOKEN to a long random value you choose (fail closed)',
      503,
    );
  }
  const host = env.ENDGO_AI_GATEWAY_HOST ?? '127.0.0.1';
  if (!isLoopbackHost(host) && env.ENDGO_AI_GATEWAY_ALLOW_REMOTE !== '1') {
    throw new AgenticAiError(
      'REMOTE_BIND_REFUSED',
      `Refusing to bind non-loopback host '${host}': the gateway holds provider keys. ` +
      'Set ENDGO_AI_GATEWAY_ALLOW_REMOTE=1 only if you understand the exposure.',
      503,
    );
  }
  const port = Number(env.ENDGO_AI_GATEWAY_PORT ?? '3211');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new AgenticAiError('INVALID_PARAMS', 'ENDGO_AI_GATEWAY_PORT must be an integer 0..65535');
  }
  const fallback = env.ENDGO_AI_FALLBACK ?? 'never';
  if (!['never', 'on-unavailable', 'on-error'].includes(fallback)) {
    throw new AgenticAiError(
      'INVALID_PARAMS',
      "ENDGO_AI_FALLBACK must be 'never' | 'on-unavailable' | 'on-error'",
    );
  }

  const demo = env.ENDGO_AI_DEMO === '1';
  const hasLocal = env.ENDGO_AI_LOCAL === '1' || Boolean(env.ENDGO_AI_LOCAL_BASE_URL) ||
    Boolean(env.ENDGO_AI_LOCAL_MODEL) || Boolean(env.ENDGO_AI_LOCAL_API_KEY);
  const hasCloud = Boolean(env.OPENAI_API_KEY) || Boolean(env.ENDGO_AI_CLOUD_MODEL) ||
    Boolean(env.ENDGO_AI_CLOUD_BASE_URL);
  const hasAnthropic = Boolean(env.ANTHROPIC_API_KEY) ||
    Boolean(env.ENDGO_AI_ANTHROPIC_MODEL);
  const hasMcp = Boolean(env.ENDGO_AI_MCP_URL) || Boolean(env.ENDGO_AI_MCP_TOKEN);
  if (demo && (hasLocal || hasCloud || hasAnthropic || hasMcp)) {
    throw new AgenticAiError(
      'DEMO_AMBIGUOUS',
      'ENDGO_AI_DEMO=1 with real provider configuration also present: refusing to start. ' +
      'Demo and real must never be ambiguous — unset one side.',
      503,
    );
  }

  const providers: AiProvider[] = [];
  const routes: ModelRoute[] = [];
  const secrets: string[] = [authToken];
  const targets: { alias: string; provider: string; model: string }[] = [];

  if (demo) {
    providers.push(createDemoAiProvider());
    targets.push({ alias: 'demo', provider: 'demo', model: 'demo-echo' });
  } else {
    if (hasLocal) {
      if (!env.ENDGO_AI_LOCAL_MODEL) {
        throw new AgenticAiError(
          'PROVIDER_NOT_CONFIGURED',
          'Local provider needs ENDGO_AI_LOCAL_MODEL (no silent model default is invented)',
          503,
        );
      }
      providers.push(localProviderFromEnv(env));
      targets.push({ alias: 'local', provider: 'local', model: env.ENDGO_AI_LOCAL_MODEL });
      if (env.ENDGO_AI_LOCAL_API_KEY) secrets.push(env.ENDGO_AI_LOCAL_API_KEY);
    }
    if (hasCloud) {
      if (!env.OPENAI_API_KEY || !env.ENDGO_AI_CLOUD_MODEL) {
        throw new AgenticAiError(
          'PROVIDER_NOT_CONFIGURED',
          `Cloud provider needs both OPENAI_API_KEY and ENDGO_AI_CLOUD_MODEL; ` +
          `${env.OPENAI_API_KEY ? 'ENDGO_AI_CLOUD_MODEL' : 'OPENAI_API_KEY'} is missing (fail closed)`,
          503,
        );
      }
      providers.push(openAiProviderFromEnv(env));
      targets.push({ alias: 'cloud', provider: 'openai', model: env.ENDGO_AI_CLOUD_MODEL });
      secrets.push(env.OPENAI_API_KEY);
    }
    if (hasAnthropic) {
      if (!env.ANTHROPIC_API_KEY || !env.ENDGO_AI_ANTHROPIC_MODEL) {
        throw new AgenticAiError(
          'PROVIDER_NOT_CONFIGURED',
          `Anthropic provider needs both ANTHROPIC_API_KEY and ENDGO_AI_ANTHROPIC_MODEL; ` +
          `${env.ANTHROPIC_API_KEY ? 'ENDGO_AI_ANTHROPIC_MODEL' : 'ANTHROPIC_API_KEY'} is missing (fail closed)`,
          503,
        );
      }
      providers.push(anthropicProviderFromEnv(env));
      targets.push({ alias: 'claude', provider: 'anthropic', model: env.ENDGO_AI_ANTHROPIC_MODEL });
      secrets.push(env.ANTHROPIC_API_KEY);
    }
  }

  // Alias 'default': local-first shipped default shape (design §6) —
  // primary is the first configured target in local/cloud/claude/demo
  // order; the rest are declared fallbacks, used only when
  // ENDGO_AI_FALLBACK policy says so.
  if (targets.length) {
    routes.push({
      alias: 'default',
      primary: { provider: targets[0].provider, model: targets[0].model },
      fallbacks: targets.slice(1).map((t) => ({ provider: t.provider, model: t.model })),
    });
    for (const target of targets) {
      routes.push({
        alias: target.alias,
        primary: { provider: target.provider, model: target.model },
      });
    }
  }

  const gateway = createAiGateway({
    providers,
    routes,
    policy: { fallbackMode: fallback as FallbackMode },
    secretsToRedact: secrets,
  });
  const files = createFileRegistry({ maxFileBytes: gateway.policy.maxFileBytes });
  const templates = createTemplateRegistry({
    files,
    maxTemplateBytes: gateway.policy.maxTemplateBytes,
  });
  if (demo) {
    // Labelled demo seed so /agent/trigger works with zero setup.
    templates.registerTemplate({
      id: 'demo-echo',
      version: 1,
      model: 'demo',
      system: 'You are the endGO Agentic AI demo (no real model connected).',
      user: '{{prompt}}',
      variables: [{ name: 'prompt', required: true }],
    });
  }
  const mcpProxies = !demo && hasMcp ? [mcpProxyFromEnv(env)] : [];
  if (env.ENDGO_AI_MCP_TOKEN) secrets.push(env.ENDGO_AI_MCP_TOKEN);
  const agent = createAgentRunner({
    gateway,
    templates,
    files,
    mcpProxies,
    secretsToRedact: secrets,
  });

  const mode: AiGatewayApp['mode'] = demo
    ? 'demo'
    : providers.length
      ? 'live'
      : 'unconfigured';
  return {
    app: createAiGatewayApp({ gateway, templates, files, agent, authToken, mode }),
    host,
    port,
    mode,
  };
}

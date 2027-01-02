/**
 * Scripted end-to-end story for the Agentic AI gateway, headless:
 *
 *   bun examples/ai-gateway/smoke.ts
 *
 * Demo provider only (no keys, no network): health -> models ->
 * chat -> streaming chat -> embeddings -> template + agent trigger ->
 * FILE output -> ledger verify -> unauthenticated refusal. Exits
 * non-zero on any unexpected stage.
 */
import { gatewayFromEnv } from './app.js';

const TOKEN = 'smoke-gateway-token';
const { app } = gatewayFromEnv({
  ENDGO_AI_GATEWAY_TOKEN: TOKEN,
  ENDGO_AI_DEMO: '1',
});

function check(label: string, condition: boolean): void {
  console.log(`  ${condition ? 'ok' : 'FAIL'}  ${label}`);
  if (!condition) process.exitCode = 1;
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  token: string | null = TOKEN,
): Promise<{ status: number; body: any; text: string }> {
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
  try {
    parsed = JSON.parse(text);
  } catch {
    // SSE bodies land here; callers inspect text.
  }
  return { status: res.status, body: parsed, text };
}

console.log('endGO Agentic AI gateway smoke (demo provider)');

const health = await call('GET', '/health', undefined, null);
check('public health, demo labelled', health.status === 200 && health.body.demo === true);

const unauth = await call('GET', '/v1/models', undefined, null);
check('models without token refused', unauth.status === 401);

const models = await call('GET', '/v1/models');
check(
  'model list carries default + demo aliases',
  models.status === 200 &&
    models.body.data.some((m: any) => m.id === 'default') &&
    models.body.data.some((m: any) => m.id === 'demo' && m.endgo.demo === true),
);

const chat = await call('POST', '/v1/chat/completions', {
  model: 'default',
  messages: [{ role: 'user', content: 'hello gateway' }],
});
check(
  'chat completion echoes via demo provider',
  chat.status === 200 &&
    chat.body.choices[0].message.content.includes('[demo] echo: hello gateway') &&
    chat.body.endgo.demo === true,
);

const streamed = await call('POST', '/v1/chat/completions', {
  model: 'demo',
  stream: true,
  messages: [{ role: 'user', content: 'stream please' }],
});
check(
  'streaming chat is SSE with [DONE]',
  streamed.status === 200 &&
    streamed.text.includes('chat.completion.chunk') &&
    streamed.text.includes('[demo]') &&
    streamed.text.trimEnd().endsWith('data: [DONE]'),
);

const embeddings = await call('POST', '/v1/embeddings', {
  model: 'demo',
  input: ['hello', 'gateway'],
});
check(
  'embeddings return one vector per input',
  embeddings.status === 200 && embeddings.body.data.length === 2 &&
    embeddings.body.data[0].embedding.length === 16,
);

const agent = await call('POST', '/agent/trigger', {
  templateId: 'demo-echo',
  variables: { prompt: 'agent hello' },
  event: { type: 'smoke' },
  saveOutputAsFile: { name: 'smoke-output', version: 1 },
});
check(
  'agent trigger renders, completes, saves FILE',
  agent.status === 200 &&
    agent.body.content.includes('[demo] echo: agent hello') &&
    agent.body.outputFile.id === 'endgo-file:smoke-output@v1' &&
    typeof agent.body.outputFile.contentHash === 'string',
);

const file = await call(
  'GET',
  `/files/content?id=${encodeURIComponent('endgo-file:smoke-output@v1')}`,
);
check(
  'FILE content round-trips with hash',
  file.status === 200 && file.body.file.content.includes('agent hello'),
);

const unknown = await call('POST', '/v1/chat/completions', {
  model: 'no-such-model',
  messages: [{ role: 'user', content: 'hi' }],
});
check('unknown model fails closed', unknown.status === 404 &&
  unknown.body.error.code === 'UNKNOWN_MODEL');

const ledger = await call('GET', '/ledger');
check(
  'ledger recorded attempts without prompt content',
  ledger.status === 200 && ledger.body.entries.length >= 4 &&
    !JSON.stringify(ledger.body).includes('hello gateway'),
);
check('ledger hash chain verifies', await app.gateway.verifyLedger());

console.log(process.exitCode ? 'SMOKE FAILED' : 'SMOKE OK');

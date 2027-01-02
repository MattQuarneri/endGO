/**
 * Serve the endGO Agentic AI gateway on Bun (loopback default).
 *
 * Demo (no keys, clearly labelled demo provider):
 *   ENDGO_AI_GATEWAY_TOKEN=<redacted>
 *   ENDGO_AI_DEMO=1 bun examples/ai-gateway/server.ts
 *
 * Local model (Ollama or any OpenAI-compatible local endpoint):
 *   ENDGO_AI_GATEWAY_TOKEN=<redacted>
 *   ENDGO_AI_LOCAL=1 ENDGO_AI_LOCAL_MODEL=llama3.1 \
 *   bun examples/ai-gateway/server.ts
 *
 * Cloud (keys from env only, sent only to the provider's origin):
 *   ENDGO_AI_GATEWAY_TOKEN=<redacted>
 *   OPENAI_API_KEY=<redacted> ENDGO_AI_CLOUD_MODEL=<model> \
 *   bun examples/ai-gateway/server.ts
 *
 * Fails closed: no gateway token, demo+real ambiguity, partial
 * provider configuration, or a non-loopback bind without the explicit
 * ENDGO_AI_GATEWAY_ALLOW_REMOTE=1 opt-in all refuse to start.
 * See README.md in this folder.
 */
import { gatewayFromEnv } from './app.js';

let config;
try {
  config = gatewayFromEnv(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  fetch: (request) => config.app.fetch(request),
});

console.log(`endGO Agentic AI gateway at ${server.url} (mode: ${config.mode})`);
if (config.mode === 'demo') {
  console.log('DEMO MODE: deterministic demo provider, no real model connected.');
}
if (config.mode === 'unconfigured') {
  console.log(
    'No provider configured: set ENDGO_AI_LOCAL=1 + ENDGO_AI_LOCAL_MODEL, ' +
    'or OPENAI_API_KEY + ENDGO_AI_CLOUD_MODEL, or ENDGO_AI_DEMO=1, then restart.',
  );
}
console.log('Models: GET /v1/models with your ENDGO_AI_GATEWAY_TOKEN bearer token.');
console.log('Scripted headless story: bun examples/ai-gateway/smoke.ts');

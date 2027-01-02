/**
 * Serve the endGO Cloud Management dashboard on Bun (loopback default).
 *
 * Demo (no keys, clearly labelled demo data):
 *   ENDGO_CLOUD_DASHBOARD_TOKEN=<choose-a-long-random-value> \
 *   ENDGO_CLOUD_DEMO=1 bun examples/cloud-dashboard/server.ts
 *
 * Cloudflare (credentials from env only, sent only to api.cloudflare.com):
 *   ENDGO_CLOUD_DASHBOARD_TOKEN=<choose-a-long-random-value> \
 *   CLOUDFLARE_API_TOKEN=<scoped-api-token> \
 *   CLOUDFLARE_ACCOUNT_ID=<account-id> \
 *   bun examples/cloud-dashboard/server.ts
 *
 * Fails closed: no dashboard token, demo+real ambiguity, partial
 * Cloudflare credentials, or a non-loopback bind without the explicit
 * ENDGO_CLOUD_DASHBOARD_ALLOW_REMOTE=1 opt-in all refuse to start.
 * See README.md in this folder.
 */
import { dashboardFromEnv } from './app.js';

let config;
try {
  config = dashboardFromEnv(process.env);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const server = Bun.serve({
  hostname: config.host,
  port: config.port,
  fetch: (request) => config.dashboard.fetch(request),
});

console.log(`endGO Cloud Management dashboard at ${server.url} (mode: ${config.mode}${config.readOnly ? ', read-only' : ''})`);
if (config.mode === 'demo') {
  console.log('DEMO MODE: in-memory demo provider, no real cloud account connected.');
}
if (config.mode === 'unconfigured') {
  console.log('No provider configured: set CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, or ENDGO_CLOUD_DEMO=1, then restart.');
}
console.log('Open the URL, paste your ENDGO_CLOUD_DASHBOARD_TOKEN, and Connect.');
console.log('Scripted headless story: bun examples/cloud-dashboard/smoke.ts');

/**
 * Serve the deployment example on Bun.
 *
 *   ENDGO_DEPLOY_TOKEN=choose-a-secret bun examples/deployment/server.ts
 *   ENDGO_PORT=3200 ENDGO_DEPLOY_TOKEN=... bun examples/deployment/server.ts
 *
 * Fails closed: without ENDGO_DEPLOY_TOKEN the server refuses to
 * start, unless ENDGO_DEPLOY_ALLOW_UNAUTHENTICATED=1 is set
 * explicitly (local smoke only — anyone who can reach /deploy/* can
 * upload code that runs in this process).
 */
import { createDeploymentApp } from './app.js';

const port = Number(process.env.ENDGO_PORT ?? '3200');
const authToken = process.env.ENDGO_DEPLOY_TOKEN;
const allowUnauthenticated = process.env.ENDGO_DEPLOY_ALLOW_UNAUTHENTICATED === '1';

if (!authToken && !allowUnauthenticated) {
  console.error(
    'Refusing to start: set ENDGO_DEPLOY_TOKEN, or explicitly ' +
      'ENDGO_DEPLOY_ALLOW_UNAUTHENTICATED=1 for a local smoke.',
  );
  process.exit(1);
}

const app = createDeploymentApp({
  ...(authToken ? { authToken } : {}),
  allowUnauthenticated,
});

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  fetch: (request) => app.fetch(request),
});

console.log(`endGO deployment example at ${server.url}`);
console.log(`- Deploy API (bearer token): ${server.url}deploy/status`);
console.log(`- Data plane (LIVE via SDEP): ${server.url}api/notes`);
console.log('- Scripted story: bun examples/deployment/smoke.ts');

/**
 * Container entry server: the same endGO app shape as every other
 * materialization, served by the existing Bun adapter on $PORT.
 *
 *   bun examples/container/server.ts          # local process kind
 *   docker build -f examples/container/Dockerfile -t endgo-container-example .
 *   docker run --rm -p 8080:8080 endgo-container-example
 *
 * Port contract: Cloud Run injects $PORT (default 8080); ECS and
 * Azure Container Apps route to the declared container/target port.
 * The shipped default port is 8080 (docs/deployment-targets.design.md
 * §8). Environment values are injected by the platform at run time;
 * this file names no secret and reads only PORT.
 */
import { endGO } from '../../src/index.js';
import { serveBun } from '../../src/adapters/bun.js';

export function createContainerApp(): endGO {
  const app = new endGO();
  app.end('/health', ({ server }) => server.reply(200, { status: 'ok' }));
  app.end('/', ({ server }) =>
    server.reply(200, {
      service: 'endgo-container-example',
      materialization: 'container',
      health: '/health',
    }),
  );
  return app;
}

export function containerPort(env: Record<string, string | undefined>): number {
  const raw = env.PORT;
  if (raw === undefined || raw === '') return 8080;
  if (!/^[0-9]+$/.test(raw)) {
    throw new Error('PORT must be an integer 1-65535 (value not echoed)');
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new Error('PORT must be an integer 1-65535 (value not echoed)');
  }
  return port;
}

if (import.meta.main) {
  const port = containerPort(process.env);
  // Containers must bind all interfaces; the platform ingress is the
  // exposure boundary (unlike the local dashboard's loopback default).
  serveBun(createContainerApp(), { port, hostname: '0.0.0.0' });
  console.log(`endGO container example listening on 0.0.0.0:${port} (GET /health)`);
}

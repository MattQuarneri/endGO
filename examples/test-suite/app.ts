/**
 * The test suite as an endGO app: endGO testing endGO.
 *
 * The page, the agent CLI, and `bun test` all drive the same case
 * registry. Server-driver cases execute here, where Bun/Node can force
 * transports; the page is a view that calls the run API. Boot goes
 * through probeRuntime + reconcileCapabilities, so every run
 * re-verifies the capability manifest against reality.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { endGO } from '../../src/index.js';
import {
  probeRuntime,
  reconcileCapabilities,
  operatorConfigFromEnv,
} from '../../src/capabilities.js';
import { createSdep } from '../../src/sdep.js';
import { listCases, runCases, summarize, type CaseContext } from './harness.js';
import './cases.js';
import { seedDemo } from './demo/domain.js';
import { mountRestDemo } from './demo/rest.js';
import { mountMcpDemo } from './demo/mcp.js';
import { mountGrpcDemo } from './demo/grpc.js';
import { mountGraphQLDemo } from './demo/graphql.js';

export const SUITE_TOKEN = 'suite-token';
const EXAMPLE_DIR = fileURLToPath(new URL('.', import.meta.url));

export interface SuiteApp {
  fetch: (request: Request) => Promise<Response>;
  context: (baseUrl: string | null) => CaseContext;
}

export async function createSuiteApp(env: Record<string, string | undefined> = {}): Promise<SuiteApp> {
  const manifest = probeRuntime();
  const deployment = reconcileCapabilities(
    [{ endpoint: '/echo', require: ['http1'] }],
    manifest,
    operatorConfigFromEnv(env),
  );

  const sdep = createSdep({ authToken: SUITE_TOKEN, deployment });
  sdep.plane.registerHandler('sha256:suite-hello', {
    signature: 'REQ_RES',
    handler: () => new Response('hello from sdep'),
  });

  seedDemo();
  const app = new endGO();
  mountRestDemo(app);
  await mountMcpDemo(app);
  mountGrpcDemo(app, manifest);
  mountGraphQLDemo(app);

  app.end('/', () => new Response(
    readFileSync(join(EXAMPLE_DIR, 'page.html'), 'utf8'),
    { headers: { 'content-type': 'text/html; charset=utf-8' } },
  ));

  app.end('/echo', {
    GET: ({ request, server }) => {
      const url = new URL(request.resolved.url);
      return server.reply(200, { msg: url.searchParams.get('msg') ?? '' });
    },
    POST: async ({ request, server }) => {
      const body = await request.resolved.body?.json<{ msg?: string }>();
      return server.reply(200, { msg: body?.msg ?? '' });
    },
  });

  app.end('/protected', ({ request, server }) => {
    const auth = request.resolved.headers.get('authorization') ?? '';
    if (auth !== `Bearer ${SUITE_TOKEN}`) {
      return server.reply(401, { error: 'unauthorized' });
    }
    return server.reply(200, { ok: true });
  });

  app.end('/tests', ({ server }) => server.reply(200, {
    adapter: manifest.adapter,
    cases: listCases().map((c) => ({
      id: c.id, group: c.group, name: c.name, driver: c.driver,
      requires: c.requires ?? [],
    })),
  }));

  const suiteFetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (url.pathname === '/v1/sdep') return sdep.control(request);
    if (url.pathname.startsWith('/suite/')) return sdep.dispatch(request);
    return app.fetch(request);
  };

  const context = (baseUrl: string | null): CaseContext => ({
    baseUrl,
    manifest,
    fetch: suiteFetch,
    token: SUITE_TOKEN,
  });

  app.end('/tests/run', {
    POST: async ({ request, server }) => {
      const body = await request.resolved.body?.json<{ filter?: string; baseUrl?: string }>()
        .catch(() => undefined);
      const results = await runCases(context(body?.baseUrl ?? null), { filter: body?.filter });
      return server.reply(200, { summary: summarize(results), results });
    },
  });

  return { fetch: suiteFetch, context };
}

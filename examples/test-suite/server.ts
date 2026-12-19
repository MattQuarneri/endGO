/**
 * Serve the suite app on Bun (WebSocket echo included).
 *   bun run examples/test-suite/server.ts
 * Node: use serveNode from src/adapters/node.ts with createSuiteApp().fetch;
 * the /ws echo is Bun-only in this scaffold.
 */
import { createSuiteApp } from './app.js';

const port = Number(process.env.ENDGO_PORT ?? '3100');
const suite = await createSuiteApp(process.env as Record<string, string | undefined>);

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  fetch(request, srv) {
    const url = new URL(request.url);
    if (url.pathname === '/ws') {
      if (srv.upgrade(request)) return undefined;
      return new Response('websocket upgrade failed', { status: 400 });
    }
    return suite.fetch(request);
  },
  websocket: {
    message(ws, message) {
      ws.send(`echo:${String(message)}`);
    },
  },
});

console.log(`endGO test suite at ${server.url}`);
console.log(`- Page: ${server.url}`);
console.log(`- Registry: ${server.url}tests`);
console.log(`- Run (agent): POST ${server.url}tests/run`);

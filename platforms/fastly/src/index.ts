import { endGO } from 'endgo';
import { serveFastly } from 'endgo/adapters/fastly';

type Env = {
  // Add your Fastly bindings here
  // Example:
  // CONFIG: Dictionary;
  // API_SECRET: string;
};

const app = new endGO<Env>();

// Global middleware
app.mid('*', async (ctx, next) => {
  const start = performance.now();
  const res = await next();
  const headers = new Headers(res.headers);
  headers.set('X-Response-Time', `${(performance.now() - start).toFixed(2)}ms`);
  return new Response(res.body, {
    status: res.status,
    statusText: res.statusText,
    headers,
  });
});

// Health check endpoint
app.end('/health', ({ server }) =>
  server.reply(200, { status: 'ok', platform: 'fastly-compute' })
);

// Example API endpoint
app.end('/api/echo', {
  POST: async ({ request, server }) => {
    if (!request.resolved.body) {
      return server.reply(400, { error: 'Body required' });
    }

    const data = await request.resolved.body.json<Record<string, unknown>>();
    return server.reply(200, { echo: data, timestamp: new Date().toISOString() });
  },
});

// Fastly Compute dispatches a fetch event; it does not use the
// modules-style default export, so `export default app` would receive
// no requests. serveFastly registers the fetch listener.
serveFastly(app);

![endGO](endGO.svg)
# endGO: the endpoint oriented API framework

Zero-dependency, IoC-driven Web Standard HTTP serving framework for Cloudflare Workers, Fastly Compute, Bun, Deno, and Node.js.

> **🚀 Deploy to the edge in 5 minutes!** See [PLATFORMS_QUICKREF.md](./PLATFORMS_QUICKREF.md) or [platforms/GETTING_STARTED.md](./platforms/GETTING_STARTED.md)

So why endGO over Hono? 
1. endGO emphasizes endpoint-oriented design.
   While Hono does `app.get('/path', handler)` and similar verb-mapped routes, endGO does `app.end('/path', handler)` focusing on endpoint-oriented design with immutable requestor context and IoC-driven dependency injection. That's fundamentally why we made endGO; clear endpoints.
2. Immutable requestor context, lazy body parsing, and IoC-driven dependency injection.
   Hono does not provide immutable requestor context or IoC-driven dependency injection out of the box, which can make managing complex request lifecycles more challenging.

For these two simple reasons we think endGO is ideal for building scalable and maintainable HTTP microservices.

Every handler receives an immutable tripartite context (`{ request, requestor, server }`):
- **`request`** — raw `Request` plus a lazy `resolved` Proxy (`url`, `params`, `query`, `cookies`, `accepts`, `ip`, `protocol`, `fresh`) and memoized pure-callback `body` accessors.
- **`requestor`** — frozen identity snapshot (`user`, `tenant`, `roles`, `permissions`, `locale`, `timezone`) with a lazy `device` Proxy that avoids parsing `User-Agent` until accessed.
- **`server`** — per-request scoped `env` and `ctx` (`ExecutionContext`), DI containers (`modules`, `services`, `cache`), `logger`, `router`, `reply()`, and lifecycle events.

## Unified Event Model (canonical)

As of 2026-12-17 the SDEP **Unified Event Model** is endGO's canonical core: every transport (HTTP, WebSockets, typed RPC, MCP, SDEP-deployed services) is a shell feeding the same envelope router, policy gate, and handler contract. The tripartite handler above is one execution binding of that core — `REQ_CTX_RES`, the HTTP binding — and existing `app.end()` / verb-map code is unchanged.

The five handler signatures (execution bindings) are:

| Signature | Shape | Role |
| --- | --- | --- |
| `REQ_RES` | `(Request) => Response` | Unary adapter |
| `REQ_CTX_RES` | `({ request, requestor, server }) => Response` | Legacy tripartite HTTP binding |
| `ACTOR_PAY_SRV` | `(actor, payload, server) => …` | Unary adapter |
| `ACTOR_EVT_SRV` | `(actor, event, ctx) => Effect \| Effect[]` | **Default** for new multi-transport operations |
| `ACTOR_STREAM_BIDI` | `(actor, inputStream, ctx) => outputStream` | Stream-pinned opt-in (see `streamPolicy`) |

An `ACTOR_EVT_SRV` handler receives the frozen actor (requestor), a normalized `EndGOEvent` (`kind`, `transport`, `shape`, shape-extracted `routeKey`, `params`, `query`, `headers`, reassembled `payload`, decoded `input`, `signal`), and an enriched server context. Instead of mutating sockets it returns declarative **effects**, executed atomically by the shell (validate all, then apply in order; the first `reply` fulfills a unary response, `close` applies after delivery). The effect constructors `reply()`, `emit()`, `setSession()`, and `close()` are exported from the package root.

The enriched context extends the tripartite `server` pillar with eight capabilities: `conn`, `session`, `cache` (TTL + tag invalidation), `sideChannel`, `kv`, `secrets`, `invoke` (internal unified-event RPC preserving actor/trace/policy), and `telemetry`.

`defineEndpoint()` declares the binding explicitly — `signature`, `eventHandler` / `streamHandler`, `streamPolicy`, `mcp`, and Standard Schema `input` / `output` shared by the HTTP, RPC, and MCP bindings. With only `eventHandler` (or `streamHandler`) it defaults to `ACTOR_EVT_SRV` (or `ACTOR_STREAM_BIDI`) and adapts to HTTP dispatch automatically; legacy `actions` / `load` / `versions` default to `REQ_CTX_RES`.

```ts
import { defineEndpoint, reply } from 'endgo';

export const chatSend = defineEndpoint({
  id: 'chat.send',
  path: '/chat/send',
  signature: 'ACTOR_EVT_SRV',
  eventHandler: (actor, event, ctx) => reply({ routeKey: event.routeKey }),
});
```

Transport shells are explicit subpath exports, never imported by the root entry:

- **`endgo/ws`** — portable WebSocket shell: `StreamMultiplexer` (multiplexed `{ id, routeKey, shape, payload }` frames, envelope routing, policy gate, atomic effects, dedicated `ACTOR_STREAM_BIDI` streams), `StreamPolicy` evaluation, and the injectable frame codec. Bun and Cloudflare upgrade seams live in `src/adapters/ws-bun.ts` / `src/adapters/ws-cloudflare.ts`.
- **`endgo/rpc`** — typed RPC over the same operations: `createRpcClient<typeof routes>()` infers params/input/output from a route manifest; `createRpcHandler` / `registerRpcRoutes` serve it; transports are HTTP unary, multiplexed WebSocket frames, internal invoke, or `auto` (WS with HTTP fallback on connection failure).
- **`endgo/sdep`** — the SDEP deployment control plane (`POST /v1/sdep`) and data-plane dispatch over the unified core. See [docs/sdep.implementation.md](./docs/sdep.implementation.md) and [docs/sdep.openAPI.json](./docs/sdep.openAPI.json).
- **`endgo/mcp`** — MCP **catalog seam only** for now: operation-descriptor projection, provider/transform interfaces, hidden-means-uncallable enforcement via `evaluateMcpAccess`, and the `ACTOR_EVT_SRV` event binding. There is no MCP wire server yet; the entry-point/naming/schema decisions (meta-MCP D1–D9) are still open.

## Quickstart (Cloudflare Workers)

```ts
import { endGO } from 'endGO';

type Env = {
  API_SECRET: string;
  TASK_NAMESPACE: KVNamespace;
};

const app = new endGO<Env>();

// Global middleware
app.mid('*', async (_ctx, next) => {
  const start = performance.now();
  const res = await next();
  const headers = new Headers(res.headers);
  headers.set('X-Response-Time', `${(performance.now() - start).toFixed(2)}ms`);
  return new Response(res.body, { status: res.status, statusText: res.statusText, headers });
});

// Scoped auth middleware + immutable Requestor hydration
app.mid('/api/*', async (context, next) => {
  const token = context.request.resolved.headers.get('authorization')?.replace('Bearer ', '');
  if (!token || token !== context.server.env.API_SECRET) {
    return context.server.reply(401, { error: 'Unauthorized' });
  }

  context.requestor = Object.freeze({
    ...context.requestor,
    user: { id: 'usr_1' },
    tenant: { id: 'acme' },
    roles: ['member'],
    authProvider: 'bearer',
  });

  return next();
});

// Public route
app.end('/health', ({ server }) =>
  server.reply(200, { status: 'ok' })
);

// Verb-mapped route with lazy pure-callback body parsing & lazy device inspection
app.end('/api/tasks', {
  GET: async ({ requestor, server }) =>
    server.reply(200, { tenant: requestor.tenant, tasks: [] }),

  POST: async ({ request, requestor, server }) => {
    if (!request.resolved.body) {
      return server.reply(400, { error: 'Body required' });
    }

    const task = await request.resolved.body.json<{ title: string }, Record<string, unknown>>(
      (data) => ({
        id: crypto.randomUUID(),
        title: data?.title ?? 'Untitled',
        mobile: requestor.device.isMobile,
      })
    );

    return server.reply(201, { task });
  },
});

export default app;
```

## Runtime Adapters

For session authentication middleware, see the runnable [Better Auth example](./examples/better-auth/README.md).
Before publishing, run the [package consumer smoke demo](./examples/package-consumer/README.md) against a packed tarball.

### Cloudflare Workers / Fastly Compute / Deno
`app.fetch` is bound as an arrow property, so `export default app` (or `Deno.serve(app.fetch)`) preserves `this` and isolates per-request `env` and `ExecutionContext`.

**Quick Start:** See [platforms/cloudflare/](./platforms/cloudflare/) and [platforms/fastly/](./platforms/fastly/) for ready-to-deploy configurations.

### Bun
```ts
// Either call app.listen() directly in Bun:
app.listen(3000, () => console.log('Listening on :3000'));

// Or use the explicit Bun adapter:
import { serveBun } from 'endGO/adapters/bun';
serveBun(app, { port: 3000, hostname: '0.0.0.0' });
```

### Node.js
```ts
import { serveNode } from 'endGO/adapters/node';

serveNode(app, { port: 3000 }, () => {
  console.log('Node server listening on :3000');
});
```

## Platform-Specific Deployments

endGO includes pre-configured launch scripts and boilerplate for rapid deployment:

| Platform | Path | Status |
|----------|------|--------|
| **Cloudflare Workers** | [platforms/cloudflare/](./platforms/cloudflare/) | ✅ Ready |
| **Fastly Compute** | [platforms/fastly/](./platforms/fastly/) | ✅ Ready |
| Deno Deploy | Use `.fetch` directly | ✅ Supported |
| Bun | Use `app.listen()` or `serveBun()` | ✅ Supported |
| Node.js | Use `serveNode()` adapter | ✅ Supported |

See the `platforms/` directory README for quick-start guides.

## Lazy Body & IoC Routers

- **Pure-callback body parsing**: `body.literal(cb)`, `body.json(cb)`, `body.object(cb)`, `body.form(cb)`, `body.files(cb)`, `body.blob(cb)`, plus unbuffered `body.stream`. Repeated or cross-accessor reads on the same request share a single memoized `arrayBuffer()` read.
- **Pluggable routers**: `TrieRouter` (default, `static > :param > *` priority) or `RegExRouter` from `endGO/routers` via `new endGO({ Router: new RegExRouter() })`.
- **Dynamic route removal**: `app.silence('/path')` unregisters a route at runtime.

## Scripts

```bash
bun run check   # TypeScript typecheck (tsc --noEmit)
bun run build   # Compile dist/
bun test        # Run test suite
```

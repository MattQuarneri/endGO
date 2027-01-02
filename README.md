![endGO](endGO.svg)
# endGO: the endpoint oriented API framework

Zero-dependency, IoC-driven Web Standard HTTP serving framework for Cloudflare Workers, Fastly Compute, Bun, Deno, and Node.js.

> Naming: the project is **endGO**; the npm package specifier is
> lowercase **`endgo`** in every import (`from 'endgo'`,
> `from 'endgo/adapters/deno'`) because npm names are lowercase and
> module resolution is case-sensitive. The agent skill
> (`skills/endgo/SKILL.md`) and guide (`docs/agent-guide.md`) ship
> inside the npm package.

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

- **`endgo/ws`** — portable WebSocket shell: `StreamMultiplexer` (multiplexed `{ id, routeKey, shape, payload }` frames, envelope routing, policy gate, atomic effects, dedicated `ACTOR_STREAM_BIDI` streams), `StreamPolicy` evaluation, and the injectable frame codec. Upgrade seams are package exports: `endgo/adapters/ws-bun`, `endgo/adapters/ws-cloudflare`, `endgo/adapters/ws-deno` (Node/Fastly have no WebSocket shell).
- **`endgo/rpc`** — typed RPC over the same operations: `createRpcClient<typeof routes>()` infers params/input/output from a route manifest; `createRpcHandler` / `registerRpcRoutes` serve it; transports are HTTP unary, multiplexed WebSocket frames, internal invoke, or `auto` (WS with HTTP fallback on connection failure).
- **`endgo/sdep`** — the SDEP deployment control plane (`POST /v1/sdep`) and data-plane dispatch over the unified core. See [docs/sdep.implementation.md](./docs/sdep.implementation.md) and [docs/sdep.openAPI.json](./docs/sdep.openAPI.json).
- **`endgo/connections`** — TCP/UDP connection shells:
  `defineConnectionEndpoint()`, `serveTcp()`, `serveUdp()` with
  explicit structural host/seam options, finite caps, atomic
  effects, feeding the same unified core. Node/Bun/Deno hosts ship
  (Bun/Deno UDP manifest `beta`), Cloudflare inbound TCP is a beta
  platform path, not implemented (manifest `none`), and
  Cloudflare/Fastly UDP + Fastly TCP none — fail
  closed. Contract, shell obligations, and the platform matrix
  (HTTP/1.1/2/3, WebSockets, TCP, UDP ×
  Bun/Node/Deno/Cloudflare/Fastly):
  [docs/connection-adapters.design.md](./docs/connection-adapters.design.md).
- **`endgo/mcp`** — MCP **catalog seam only** for now: operation-descriptor projection, provider/transform interfaces, hidden-means-uncallable enforcement via `evaluateMcpAccess`, and the `ACTOR_EVT_SRV` event binding. There is no MCP wire server yet; the entry-point/naming/schema decisions (meta-MCP D1–D9) are still open.
- **`endgo/agentic-ai`** — Agentic AI home gateway package: KIND layer (chat completions, embeddings, agent runs, contexts+templates, FILE resources) over TYPE providers (OpenAI-compatible cloud, loopback-pinned local, Anthropic-style translation, labelled demo) plus an MCP **client** proxy with exact-name tool allowlists (distinct from the `endgo/mcp` catalog seam; D1–D9 untouched). Example: `examples/ai-gateway/` (OpenAI-compatible Bun app, loopback + token gate). Design: [docs/agentic-ai.design.md](./docs/agentic-ai.design.md); live local/cloud/MCP verification pending (truths 37–40).

## Quickstart (Cloudflare Workers)

```ts
import { endGO } from 'endgo';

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

### Cloudflare Workers
`app.fetch` is bound as an arrow property, so `export default app` preserves `this` and isolates per-request `env` and `ExecutionContext`.

**Quick Start:** See [platforms/cloudflare/](./platforms/cloudflare/) for a ready-to-deploy configuration.

### Fastly Compute
Fastly dispatches a `fetch` event rather than using the modules-style default export, so `export default app` receives no requests there. Use the adapter:
```ts
import { serveFastly } from 'endgo/adapters/fastly';
serveFastly(app);
```
See [platforms/fastly/](./platforms/fastly/) for the example service (adapter dispatch is tested locally; a Fastly CLI build/deploy has not been run from this repo yet).

### AWS Lambda
Lambda invokes a handler with an API Gateway / Function URL event, not a web `Request`. Use the adapter (buffered bodies, no WebSocket or response streaming — the capability manifest says so and the deployment-target check fails closed):

```ts
import { lambdaHandler } from 'endgo/adapters/lambda';
export const handler = lambdaHandler(app);
```

Synthetic-event tested; a live Lambda deploy is pending truth 34. See [deployment-targets.design.md](./docs/deployment-targets.design.md).

### Containers (ECS / Cloud Run / Azure Container Apps)
The same app packaged as an OCI image whose entry is the Bun adapter on `$PORT`: see [examples/container/](./examples/container/README.md) (Dockerfile, health endpoint, registry push commands labelled unverified-live; image build/deploy is pending truth 35).

### Deno
Deno passes per-request handler info (`remoteAddr`, `completed`) where `app.fetch` expects `workerEnv`, so `Deno.serve(app.fetch)` does not type-check. Use the adapter, which keeps handler info out of `server.env`:
```ts
import { serveDeno } from 'endgo/adapters/deno';
serveDeno(app, { port: 3000 });

// Or, for Deno Deploy's default-export shape:
import { denoFetchHandler } from 'endgo/adapters/deno';
export default { fetch: denoFetchHandler(app) };
```

### Bun
```ts
// Either call app.listen() directly in Bun:
app.listen(3000, () => console.log('Listening on :3000'));

// Or use the explicit Bun adapter:
import { serveBun } from 'endgo/adapters/bun';
serveBun(app, { port: 3000, hostname: '0.0.0.0' });
```

### Node.js
```ts
import { serveNode } from 'endgo/adapters/node';

serveNode(app, { port: 3000 }, () => {
  console.log('Node server listening on :3000');
});
```

## Platform-Specific Deployments

endGO includes pre-configured launch scripts and boilerplate for rapid deployment:

| Platform | Path | Status |
|----------|------|--------|
| **Cloudflare Workers** | [platforms/cloudflare/](./platforms/cloudflare/) | ✅ Ready |
| **Fastly Compute** | [platforms/fastly/](./platforms/fastly/) | 🧪 Adapter + example; CLI build/deploy unverified |
| Deno / Deno Deploy | Use `serveDeno()` / `denoFetchHandler()` adapter | ✅ Supported |
| Bun | Use `app.listen()` or `serveBun()` | ✅ Supported |
| Node.js | Use `serveNode()` adapter | ✅ Supported |
| AWS Lambda | Use `lambdaHandler()` adapter | 🧪 Adapter, synthetic-event tested; live deploy pending (truth 34) |
| Containers (ECS/Cloud Run/Container Apps) | [examples/container/](./examples/container/README.md) | 🧪 Packaging example; image build/deploy unverified (truth 35) |

See the `platforms/` directory README for quick-start guides.

## Lazy Body & IoC Routers

- **Pure-callback body parsing**: `body.literal(cb)`, `body.json(cb)`, `body.object(cb)`, `body.form(cb)`, `body.files(cb)`, `body.blob(cb)`, plus unbuffered `body.stream`. Repeated or cross-accessor reads on the same request share a single memoized `arrayBuffer()` read.
- **Pluggable routers**: `TrieRouter` (default, `static > :param > *` priority) or `RegExRouter` from `endgo/routers` via `new endGO({ Router: new RegExRouter() })`.
- **Dynamic route removal**: `app.silence('/path')` unregisters a route at runtime.

## Documentation

- [docs/README.md](./docs/README.md) — documentation index with reading
  paths and honest status (implemented / design / plan / spec) per doc.
- [docs/agent-guide.md](./docs/agent-guide.md) — comprehensive guide:
  mental model, per-runtime entry shapes, endpoints, capability
  manifest, transports, auth, cache, portability, testing, pitfalls,
  and what's not built yet.
- [docs/connection-adapters.design.md](./docs/connection-adapters.design.md) —
  connection- and platform-agnostic adapter abstractions: shell
  contract, per-connection/per-platform matrix,
  `endgo/connections`, capability-manifest integration, cloudC
  provider/catalog/plan abstractions, honest limits.
- [skills/endgo/SKILL.md](./skills/endgo/SKILL.md) — agent skill file:
  workflow, recipes, and guardrails for agents building on or
  modifying endGO.

## Scripts

```bash
bun run check   # TypeScript typecheck (tsc --noEmit)
bun run build   # Compile dist/
bun test        # Run test suite
```

## What we're building, and why

endGO's bet: **declare intent, manifest it on any platform, prove it
with tests.** One endpoint definition serves HTTP/1.1/2/3, WebSocket,
gRPC-style, MCP, and REST bindings over a unified event core — the
transport is a shell, the operation is the product.

- **Capability manifest** (`docs/capability-manifest.design.md`):
  reflect to discover, declare to decide, reconcile at boot, fail
  closed. The manifest declares intent; boot must deliver it or error
  with guidance on what went wrong manifesting the intention. Env
  enables, links, and narrows — never widens.
- **CloudC platform model**: stateful services declared as intent
  (`persistent: true, fast: true`, searchable, ttl) compile per
  platform — Database→SQLite on cloudland, D1 on Cloudflare; Cache as
  a composable in-memory object with pluggable persistence backing
  (append-log, SQLite, S3 snapshot, KV, Durable Object). Lego for the
  platform, intent for the developer; multi-cloud is a parity test,
  not a rewrite.
- **Identity & zero-trust** (`docs/identity.design.md`,
  `docs/zero-trust.design.md`, `docs/cloudc-auth.design.md`):
  visitor/user/service principals, WebAuthn-native passkey-first auth
  (Better Auth as optional binding, root stays dependency-free),
  JWT and SSC (Secret Signed Cookie) accepted per-endpoint via
  accessControl, AuthAuthority issuing Ed25519 credentials with
  policy + audit, hybrid revocation. No operator inside the trust
  path; identity resolved per request, never ambient.
- **TDD as the clarifier** (`docs/test-plan.design.md`): endGO testing
  endGO — the suite is code, the webpage is a view, agents and humans
  run the same registry. The manifest is the oracle (skip-with-reason,
  never silent pass), negative cases are the zero-trust proof, and
  feature spec ↔ test case traceability means "matches the docs" is
  checkable. Design decisions are walked, recorded, then proven by
  cases before codegen treats them as settled.

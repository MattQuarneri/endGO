# endGO agent guide

The comprehensive guide to getting the most out of endGO, for agents
and humans. Claims here describe this checkout; where something is
designed but not built, §11 says so plainly. Start with the
[documentation index](./README.md) for reading paths and doc status.

Naming: the project is **endGO** in prose; the npm package specifier
is lowercase **`endgo`** in every import (`from 'endgo'`,
`from 'endgo/adapters/deno'` — module resolution is case-sensitive,
so the project casing does not resolve). The class stays `endGO`;
env vars stay `ENDGO_*`. This guide and the agent skill
(`skills/endgo/SKILL.md`) ship inside the npm package.
Subpath exports are `endgo/middleware`, `endgo/routers`, `endgo/cloudC`,
`endgo/sdep`, `endgo/ws`, `endgo/rpc`, `endgo/mcp`,
`endgo/capabilities`, `endgo/auth`, `endgo/cache`, `endgo/structures`,
`endgo/commerce`, `endgo/commerce/paddle`, `endgo/EandE` (exact case;
§8.5),
`endgo/connections` (TCP/UDP shells, §5),
`endgo/adapters/{bun,cloudflare,cloudland,deno,fastly,lambda,node}`, and
the WebSocket upgrade seams `endgo/adapters/ws-{bun,cloudflare,deno}`.
Zero runtime dependencies; platform type packages are devDependencies
only and never reach shipped `.d.ts` files.

## 1. Mental model

endGO is **endpoint-oriented**: you declare operations (endpoints), not
verb routes. `app.end('/path', handler)` registers an endpoint; a verb
map (`{ GET: ..., POST: ... }`) is one handler shape among several.

The **Unified Event Model** is canonical
([spec](./SDEP_Unified_Event_model_implemented_by_endGO.md)): every
transport is a shell feeding the same envelope router, policy gate, and
handler contract. The five handler signatures (execution bindings):

| Signature | Shape | Role |
| --- | --- | --- |
| `REQ_RES` | `(Request) => Response` | Unary adapter |
| `REQ_CTX_RES` | `({ request, requestor, server }) => Response` | Tripartite HTTP binding; what `app.end()` handlers use |
| `ACTOR_PAY_SRV` | `(actor, payload, server) => …` | Unary adapter |
| `ACTOR_EVT_SRV` | `(actor, event, ctx) => Effect \| Effect[]` | **Default** for new multi-transport operations |
| `ACTOR_STREAM_BIDI` | `(actor, inputStream, ctx) => outputStream` | Stream-pinned opt-in (`streamPolicy`) |

The **tripartite context** every HTTP handler receives:

- `request` — raw web-standard `Request` (`request.raw` is
  unadulterated; returned `Response`s pass through untouched) plus a
  lazy `resolved` proxy (`url`, `params`, `query`, `cookies`,
  `accepts`, `ip`, `protocol`, `fresh`, `headers`) and memoized
  pure-callback `body` accessors.
- `requestor` — frozen identity snapshot (`user`, `tenant`, `session`,
  `token`, `roles`, `permissions`, `device`, `locale`, `timezone`,
  `authProvider`). Middleware may replace it wholesale
  (`context.requestor = Object.freeze({ ... })`); it is never mutated
  in place. `device` is a lazy proxy — User-Agent is parsed only on
  access.
- `server` — per-request `env` and `ctx` (ExecutionContext), DI
  containers (`modules`, `services`, `cache`), `logger`, `router`,
  `reply(status, body)`, lifecycle events.

`ACTOR_EVT_SRV` handlers return declarative **effects** instead of
mutating sockets: `reply()`, `emit()`, `setSession()`, `close()`
(exported from the package root), executed atomically by the shell —
validate all, then apply in order; the first `reply` fulfills a unary
response, `close` applies after delivery. The enriched context adds
`conn`, `session`, `cache` (TTL + tag invalidation), `sideChannel`,
`kv`, `secrets`, `invoke` (internal unified-event RPC preserving
actor/trace/policy), and `telemetry`.

## 2. Quickstart per runtime — entry shapes matter

Each runtime dispatches differently; using the wrong shape fails
silently (no requests) or at type-check. This is the single most
common endGO mistake.

**Cloudflare Workers** — modules-style default export:

```ts
import { endGO } from 'endgo';
const app = new endGO<Env>();
app.end('/health', ({ server }) => server.reply(200, { status: 'ok' }));
export default app;
```

`app.fetch` is bound as an arrow property, so `export default app`
preserves `this` and isolates per-request `env`/`ExecutionContext`.
Starter: [platforms/cloudflare/](../platforms/cloudflare/README.md).

**Deno** — adapter, *not* `Deno.serve(app.fetch)` (Deno passes handler
info — `remoteAddr`, `completed` — where `app.fetch` expects
`workerEnv`; it does not type-check and would pollute `server.env`):

```ts
import { serveDeno } from 'endgo/adapters/deno';
serveDeno(app, { port: 3000 });

// Deno Deploy default-export shape:
import { denoFetchHandler } from 'endgo/adapters/deno';
export default { fetch: denoFetchHandler(app) };
```

**Fastly Compute** — fetch-event adapter, *not* `export default app`
(Fastly dispatches a `fetch` event; a default export receives no
requests):

```ts
import { serveFastly } from 'endgo/adapters/fastly';
serveFastly(app);
```

Example service: [platforms/fastly/](../platforms/fastly/README.md).
Adapter dispatch is simulation-tested; a Fastly CLI build/deploy has
not been run from this repo (§11).

**AWS Lambda** — event adapter, *not* a listening server (Function
URL / API Gateway HTTP API payload 2.0 and REST API payload 1.0;
buffered bodies, no WebSocket, no response streaming):

```ts
import { lambdaHandler } from 'endgo/adapters/lambda';
export const handler = lambdaHandler(app);
```

Synthetic-event tested; live deploy pending (truth 34).
**Containers** (ECS/Cloud Run/Azure Container Apps) run the Bun
adapter on `$PORT` from an OCI image: `examples/container/`
(unverified-live, truth 35). Intent → target compatibility
(materialization kinds, fail-closed guidance) is
`checkDeploymentCompatibility` in `endgo/cloud-management`;
see `docs/deployment-targets.design.md`.

**Bun:**

```ts
app.listen(3000, () => console.log('Listening on :3000'));
// or explicitly:
import { serveBun } from 'endgo/adapters/bun';
serveBun(app, { port: 3000, hostname: '0.0.0.0' });
```

**Node:**

```ts
import { serveNode } from 'endgo/adapters/node';
serveNode(app, { port: 3000 }, () => console.log('Node server listening on :3000'));
```

Adapters shape-validate their host global before trusting it and fail
closed with a clear error on the wrong runtime. `serveFastly` refuses
a second registration on the same host (double-dispatch guard).

## 3. Writing endpoints

```ts
app.end('/api/tasks', {
  GET: async ({ requestor, server }) =>
    server.reply(200, { tenant: requestor.tenant, tasks: [] }),
  POST: async ({ request, requestor, server }) => {
    if (!request.resolved.body) return server.reply(400, { error: 'Body required' });
    const task = await request.resolved.body.json<{ title: string }, Record<string, unknown>>(
      (data) => ({ id: crypto.randomUUID(), title: data?.title ?? 'Untitled',
                   mobile: requestor.device.isMobile }));
    return server.reply(201, { task });
  },
});
```

- **Body accessors** are pure-callback and memoized:
  `body.literal(cb)`, `body.json(cb)`, `body.object(cb)`,
  `body.form(cb)`, `body.files(cb)`, `body.blob(cb)`, plus unbuffered
  `body.stream`. Repeated/cross-accessor reads share one
  `arrayBuffer()` read. Nothing is parsed until you ask.
- **Middleware:** `app.mid('*', handler)` global, `app.mid('/api/*',
  handler)` scoped; `(context, next) => …`. Auth middleware hydrates
  the requestor by replacing the frozen snapshot (README quickstart
  shows the pattern). Builtins (cors, secureHeaders, requestId,
  validate, accessControl, …) come from `endgo/middleware`.
- **`defineEndpoint()`** declares the binding explicitly for
  multi-transport operations — `signature`, `eventHandler` /
  `streamHandler`, `streamPolicy`, `mcp`, and Standard Schema
  `input` / `output` shared by HTTP, RPC, and MCP bindings:

  ```ts
  import { defineEndpoint, reply } from 'endgo';
  export const chatSend = defineEndpoint({
    id: 'chat.send', path: '/chat/send', signature: 'ACTOR_EVT_SRV',
    eventHandler: (actor, event, ctx) => reply({ routeKey: event.routeKey }),
  });
  ```

  With only `eventHandler` it defaults to `ACTOR_EVT_SRV` and adapts
  to HTTP dispatch automatically; legacy `actions`/`load`/`versions`
  default to `REQ_CTX_RES`.
- **DI:** pass `modules` / `services` at construction; handlers reach
  them via `server.modules` / `server.services`; `server.cache` is the
  per-request cache map (distinct from the composable `endgo/cache`,
  §8).
- **Routers:** `TrieRouter` (default) or `RegExRouter` from
  `endgo/routers` via `new endGO({ Router: new RegExRouter() })`.
  `app.silence('/path')` unregisters a route at runtime.

## 4. Declare intent first: the capability manifest

endGO's bet: **declare intent, manifest it on any platform, prove it
with tests.** The manifest declares what the app requires; boot must
deliver it or error with guidance on what went wrong manifesting the
intention. Reflect to discover, declare to decide, reconcile at boot,
fail closed ([design](./capability-manifest.design.md), implemented in
`src/capabilities.ts`, exported from the root and `endgo/capabilities`).

```ts
import { probeRuntime, reconcileCapabilities, operatorConfigFromEnv } from 'endgo';

const manifest = probeRuntime();               // probed facts over declared profile
const deployment = reconcileCapabilities(
  [{ endpoint: '/echo', require: ['http1'] }], // declared requirements
  manifest,
  operatorConfigFromEnv(env),                  // operator env, parsed fail-closed
);
```

- **Provenance** is tracked per fact: `probed` (reflected from the
  runtime), `declared` (the adapter profile), `configured` (operator
  env). `reconcileCapabilities` returns the reconciled manifest,
  enabled set, gRPC modes, and a human-readable `decisions` list.
- **Env vars** (operator's voice at boot, never branches in core
  logic): `ENDGO_TRANSPORTS` (allowlist), `ENDGO_CAPABILITY_<NAME>=on|off`,
  `ENDGO_BIND_<SLOT>=<name>`. Env **enables, links, and narrows —
  never widens**: `=on` for a capability the runtime lacks is a boot
  error, and an unknown/typo'd name (`ENDGO_CAPABILITY_WEBSOKET`) is a
  boot error, not a silently ignored line.
- **Fail closed:** `probeRuntime()` throws on an unrecognized runtime
  rather than inheriting another profile. There is no
  `fastly-compute` profile yet, so Fastly must declare its adapter
  explicitly or boot fails (§11).
- **META CAPABILITIES:** pass the reconciled deployment to SDEP
  (`createSdep({ deployment })`) and the `META CAPABILITIES` statement
  advertises it; `sdepMetaCapabilities()` builds the descriptor.
  Binding *names* are surfaced, never secret values.

## 5. Transports — connection- and platform-agnostic shells

Every connection type (HTTP/1.1, HTTP/2, HTTP/3, WebSockets, TCP,
UDP; gRPC as an HTTP/2 binding) is a shell feeding the same Unified
Event Model envelope router, policy gate, and effects execution, on
every platform (Bun, Node, Deno, Cloudflare, Fastly) reached through
structural seams. The full contract — shell obligations, the
platform matrix, and honest limits — is
[connection-adapters.design.md](./connection-adapters.design.md);
the summary below matches its matrix. Transport shells are explicit
subpath exports, never imported by the root entry:

- **HTTP/1.1** — the core `app.fetch` binding above: native serve on
  Bun/Node/Deno, ingress-terminated on Cloudflare/Fastly.
- **HTTP/2** — runtime/ingress-terminated on Bun (1.4 line without
  trailers or WS-over-h2), Deno (`Deno.serve`, no trailers), and
  Cloudflare/Fastly ingress; those events are labeled `http1`
  because the fetch surface exposes no version. Node terminates
  HTTP/2 in process behind the explicit opt-in
  `serveNode(app, { port, http2: true })` (cleartext h2c, default
  stays HTTP/1.1; TLS/ALPN is the ingress's job) and labels events
  `http2`. Request targets are origin-form only (`//authority`
  paths and absolute-form are 400, `:authority` surfaces as `host`),
  and request bodies stream pull-based (a present-but-empty
  `Host:` is 400, not a localhost fallback). gRPC rides translated
  `grpc-web`/`connect` modes on Node and the container profiles
  (ECS/ALB, Cloud Run, Azure — manifest `trailers: false`, no
  native claim until step (c), though their ingress could carry
  it); binding-mode implementation is capability step (c), still
  ahead (§11).
- **HTTP/3** — **ingress-only, never a native claim** (Cloudflare
  ingress; Bun experimental, manifest-declared `beta`). Node/Deno:
  none. Capability claims come from the manifest, §4.
- **`endgo/ws`** — portable WebSocket shell: `StreamMultiplexer`
  (multiplexed `{ id, routeKey, shape, payload }` frames, envelope
  routing, policy gate, atomic effects, dedicated
  `ACTOR_STREAM_BIDI` streams), `StreamPolicy`, injectable frame
  codec. Upgrade seams are package exports:
  `endgo/adapters/ws-bun`, `endgo/adapters/ws-cloudflare`, and
  `endgo/adapters/ws-deno` (`denoUpgradeHandler`, HTTP/1.1 upgrade,
  fail-closed without `Deno.upgradeWebSocket`, `binaryType:
  'arraybuffer'` + Blob-safe binary frames, attach-gate/pending
  buffering capped at 64 messages / 1 MiB default, reserved at
  message-event time behind slow Blob reads, close 1009 past it;
  `adaptWebSocket` carries the same pending cap).
  Node and Fastly
  have no WebSocket shell (gaps — Node manifest `websocket: none`,
  so a `websocket` requirement there fails reconciliation).
- **`endgo/connections`** — TCP/UDP shells (contract in
  [connection-adapters.design.md](./connection-adapters.design.md) §4):
  `defineConnectionEndpoint({ id, transport, framing?,
  maxMessageBytes? /* TCP */ , maxDatagramBytes? /* UDP */,
  authorize?, actor?/actorFor?, eventHandler })`,
  `serveTcp(endpoint, { port, hostname?, host?, manifest?,
  operator?, onTelemetry? })`, `serveUdp(...)` likewise. Finite
  caps everywhere (defaults in `CONNECTION_DEFAULTS`, including
  10 s open gate, 300 s idle, 10 s close-handler budget, per-event
  emit budget shared across the `ctx.invoke` tree), atomic effect
  batches with `ctx.sideChannel` queued into the batch,
  authorize-gated emit fan-out, salted UDP session ids kept out of
  telemetry, sequential dispatch per connection/socket,
  reconcile-before-bind, lying-host bind-scope refusal with
  listener cleanup, bounded drain-then-close, fail-closed startup
  where no seam exists. Node/Bun/Deno hosts ship (Bun/Deno UDP
  manifest `beta` — loopback unverified in sandbox; Deno UDP needs
  `--unstable-net`; default bind family is platform truth — Bun
  TCP `0.0.0.0`, Node UDP `udp4`); Cloudflare inbound TCP is a beta
  platform path, not implemented, manifest `none`,
  Cloudflare/Fastly UDP and Fastly TCP are none — all fail closed,
  never silently degrade. Undeclared `authorize` means public to
  the visitor actor: declare it.
- **`endgo/rpc`** — typed RPC over the same operations:
  `createRpcClient<typeof routes>()` infers params/input/output from a
  route manifest; `createRpcHandler` / `registerRpcRoutes` serve it;
  transports HTTP unary, multiplexed WS frames, internal invoke, or
  `auto` (WS with HTTP fallback on connection failure).
- **`endgo/sdep`** — SDEP deployment control plane (`POST /v1/sdep`)
  and data-plane dispatch over the unified core. Canonical form:
  `defineSdepControlEndpoint()` / `mountSdep()` endpoint module +
  middleware (`sdepErrorEnvelope`/`sdepParse`/`sdepAuth`/
  `sdepIdempotency`), `SdepPolicy`/`DEFAULT_SDEP_POLICY` policy
  object, `createSdep()` standalone facade on the same pipeline.
  See [sdep.implementation.md](./sdep.implementation.md) and
  [sdep-canonical.design.md](./sdep-canonical.design.md).
- **`endgo/mcp`** — **catalog seam only**: descriptor projection
  (`toMcpDescriptor`, `buildMcpCatalog`), provider/transform
  interfaces, hidden-means-uncallable enforcement
  (`evaluateMcpAccess` via accessControl, `filterMcpCatalogForCaller`),
  `invokeMcpOperation` through the unified dispatcher. There is **no
  MCP wire server yet**; entry-point/naming/schema decisions
  (meta-MCP D1–D9) are open (§11). The test-suite demo mounts a
  JSON-RPC `/mcp` on this seam as an example, not as the product wire
  protocol.

## 6. CloudC and Cloudflare bindings

`endgo/cloudC` is the platform model: stateful services declared as
intent (`persistent: true, fast: true`, searchable, ttl) compile per
platform — Database→SQLite on cloudland, D1 on Cloudflare; Cache as a
composable object with pluggable backing (§8). Multi-cloud is a parity
test, not a rewrite.

`endgo/adapters/cloudflare` binds real Workers resources through
structural `*Like` interfaces, so the package never depends on a
`@cloudflare/workers-types` version: D1 (`D1DatabaseLike`), KV
(`KVNamespaceLike`), R2 (`R2BucketLike`), Vectorize
(`VectorizeIndexLike`), Workers AI (`WorkersAILike`), Queue
(`QueueLike`), Workflow (`WorkflowLike`), and Durable Objects
(`DurableObjectNamespaceLike`). Conformance against the real types is
checked in `type-tests/platform-workers.ts` (`check:platform-workers`).

**Durable Object requirement:** the DO class must expose `run(plan)`
via RPC — in Workers types, `DurableObjectNamespace<YourObjectClass>`
where the class implements `CloudObjectStubLike`. A plain
`DurableObjectNamespace` stub is not assignable, by design.

`endgo/adapters/cloudland` is the local/cloudland provider binding
(SQLite-first). The portable-storage example
(`examples/portable-storage/`, `npm run dev:storage`) shows one app
over local and D1 storage. The adapter abstractions underneath —
`CloudProvider`/`CloudAdapter`, the capability catalog
(`CapabilityCatalog`/`CapabilityDescriptor`), plans/verbs
(`CloudPlan`, Init vs runtime), declared provider capabilities, and
fail-closed validation (`validateCapabilities`) — are documented in
[connection-adapters.design.md](./connection-adapters.design.md) §7.

## 7. Auth, identity, Guard

Implemented in `endgo/auth` (`src/auth/`); design in
[identity.design.md](./identity.design.md),
[zero-trust.design.md](./zero-trust.design.md) (§7 records the nine
decisions), [cloudc-auth.design.md](./cloudc-auth.design.md).

- **Principals:** visitor / user / service. Visitor is pre-account
  state and cannot carry roles/permissions — enforced at issuance and
  at verify. Identity is resolved per request, never ambient; no
  operator inside the trust path.
- **AuthAuthority** issues Ed25519 credentials (ES256 verify also
  supported), with issuer-kind authorization, issuance policy, kid
  rotation with key retirement, and hybrid revocation (revocation
  check for user/service, ttl-only for visitor).
- **Credentials per endpoint:** both JWT and SSC (Secret Signed
  Cookie) are supported, selected per endpoint via accessControl
  (`endgo/middleware`; [guide](./Adding%20accessControl.json%20to%20endGO.md)).
  Undeclared means deny. SSCs are `__Host-` HttpOnly Secure cookies
  over hash-keyed server state, so retirement is immediate.
  Visitor→user claim is single-winner and CSRF-protected.
- **Guard** (`src/auth/guard.ts`): active auth-hack signals flag the
  account `sus`/`suspended` until a security review completes — no
  auto-clear. The victim-lockout rule means unauthenticated attempts
  naming an account do not suspend it; suspension requires actions
  taken while authorized. The user is emailed at their registered
  address and asked to explain; a fresh incident invalidates a prior
  explanation. Sus visitors get extra guarding (activity/geo
  tracking); service-principal sus pages an operator. Seam failures
  never unflag or unsuspend — obligations are recorded and retried
  (`retryPending()`).
- **Passkey-first** (WebAuthn-native, UV required) is the decided
  direction, with Better Auth as an optional structural binding
  keeping the root dependency-free. **The Better Auth binding is not
  built yet** — design plus a runnable example
  ([examples/better-auth/](../examples/better-auth/README.md)) only.

## 8. Cache and structures

`endgo/cache` is a composable in-memory Cache object with a pluggable
persistence backing and write policy (`through` / `back` / `behind`):

```ts
import { createCache, appendLogBacking, sqliteBacking, snapshotHooksBacking, noneBacking } from 'endgo/cache';

const cache = await createCache({
  backing: appendLogBacking('./cache.log'), // or sqliteBacking(path) on Bun,
                                            // snapshotHooksBacking({ onBoot, onWrite }),
                                            // noneBacking() for ephemeral
  require: { persistent: true, fast: true }, // boot fails if backing can't deliver
  coherentReads: true,                       // point-read backing on every get
});
await cache.set('k', 'v', 60);               // ttl seconds
await cache.getAndDelete('k');               // atomic redeem
await cache.increment('counter');
cache.manifest();                            // honest backing/coherence declaration
```

- Backings: append-log (fs), SQLite (`bun:sqlite`, Bun/cloudland;
  fails closed elsewhere), snapshot hooks (S3-class last-snapshot
  restore), none; KV/D1/Durable Object backings plug into the same
  `CacheBacking` interface. Intent (`require`) is reconciled at
  creation: ask for persistence an ephemeral backing can't deliver
  and creation throws `CacheManifestError` with the remedy.
- **Coherence is declared, not implied.** Default miss-only
  read-through may serve stale values for already-cached keys until
  ttl; `manifest().coherence` states the window.
  `coherentReads: true` point-reads the backing (requires
  `backing.read`) so redeems/counters never use a stale base.
- Corrupt/shape-invalid backing rows are skipped on load/read/take;
  the atomic increment path fails closed over them. The default
  miss-only increment may overwrite a corrupt row — whether it should
  instead fail closed is an open decision (§11).

`endgo/structures` is the cloudC LEGO set, each with snapshot/restore
over a Cache backing: `LruTable`, `Dag` (idempotent workflows),
`RingDht`, `BstMap`, `MinQueue`, `Cursor`, `Scheduler`.

## 8.5 Digital commerce + EandE (engage & entitle)

Packaged digital commerce: `endgo/commerce` (core),
`endgo/commerce/paddle` (Paddle provider), and `endgo/EandE`
(engage & entitle service; exact-case subpath). Design:
[commerce.design.md](./commerce.design.md) and
[eande.design.md](./eande.design.md). Decisions baked in (2026-12-28):
Paddle is digital-only (merchant of record for digital
goods/services/subscriptions — a physical catalog item bound to
**any** provider is a **boot error** in v1), Shopify is parked for physical goods
behind a documented seam with no fake implementation, Stripe is the
second provider as a documented seam only, focus is digital
goods/services.

```ts
import { createCommerce } from 'endgo/commerce';
import { createPaddleProvider, mountPaddleWebhook } from 'endgo/commerce/paddle';
import { createEandEService, mountEandE } from 'endgo/EandE';

const commerce = createCommerce({
  catalog: [{
    sku: 'app.pro', kind: 'digital', provider: 'paddle',
    providerPriceId: 'pri_01k9boundpriceid', grants: ['app.pro'],
    priceMinor: 2000, currency: 'USD', agentPurchasable: true,
  }],
  providers: { paddle: createPaddleProvider({ apiKey }) },
  // store: cloudC-shaped CommerceStore; in-memory reference by default
});
mountPaddleWebhook(app, '/commerce/webhooks/paddle', {
  secrets: webhookSecrets, // rotation list; empty fails closed
  store: commerce.store,
});
const eande = createEandEService({ commerce, provider, mailer });
mountEandE(app, eande, { resolveUid, resolveVid }); // missing resolvers = 401 (fail closed)
```

Invariants:

- **Webhooks are the only grant/revoke path.** Browser checkout
  events are UX hints. The webhook handler is thin: raw body →
  verify `Paddle-Signature` (ts/h1 HMAC-SHA256, rotation list,
  300s replay window) → append to the ledger → 200. Entitlements
  are a pure replayable derivation over the append-only,
  event-id-deduplicated ledger; out-of-order delivery converges
  because derivation orders by provider `occurredAt`.
- **Catalog is truth.** Mandate caps and amount-tamper checks price
  from the catalog; unmapped provider prices, below-catalog or
  unverifiable amounts, and currency mismatches grant nothing
  (ledger-recorded, noted). Kind/event matching is strict: a
  subscription SKU in a one-time transaction grants nothing (never
  lifetime), a digital SKU in a subscription event grants nothing.
  Identity conflicts (uid/vid/email hints disagreeing, a source
  re-presented under another uid) quarantine — grant nothing, record
  the conflict. Product → capability mapping lives in catalog
  `grants`.
- **Subscription policy is explicit:** active/trialing grant;
  `past_due` revokes immediately by default (`policy.pastDue:
  'grace'` grants to period end); scheduled cancel keeps access to
  period end; refund/chargeback revoke source-scoped (partial
  refund keeps grants until ≥100% cumulative); chargeback flags the
  buyer disputed, reversal restores.
- **Agents never hold credentials.** `commerce.createIntent(mandate,
  { sku })` checks the human-granted mandate (per-purchase/period
  caps, SKU allowlist, recurring opt-in, expiry/revocation, currency)
  and returns a human-approved checkout link. Mandates/intents persist
  in the store; period spend derives from persisted intents + the
  purchase ledger (never a caller total). Above the approval
  threshold, approval is a separate recorded step
  (`approveIntent` by the mandate owner, never the agent) followed by
  `checkoutIntent`, which re-evaluates the stored intent/mandate.
  Register mandates via `registerMandate` (owner action);
  `requireRegisteredMandate: true` refuses first-seen mandates.
  `customData` (Paddle.js, camelCase) carries vid/uid/order_ref;
  the API/webhook spelling is `custom_data` — pinned by tests.
- **EandE engagement is consent-gated server-side:** no stored
  consent, no tracking (categories: tracking/personalization); usage
  ingest is bounded, optionally event-allowlisted, timestamp-clamped,
  and PII-minimized; offers are deterministic and explainable
  (reasons, no randomness). Mounted VID endpoints require a
  `resolveVid` binding (signed VID cookie/token seam) and refuse
  claimed vids that do not match. Purchase recovery links VID → UID
  (conflicting links refused) or redeems a hashed, single-use email
  claim token via a mailer seam (cooldown + wrong-guess invalidation);
  subscription initiate/cancel (ledger-ownership, past_due/paused
  included) and idempotent policy-checked refunds go through the
  provider seam with an audit ledger.
- **Storage seam, no fakes:** `CommerceStore` is cloudC-shaped
  (append/list ledger + named records); the in-memory reference
  ships, durable D1/KV/SQLite bindings implement the same interface.


## 8.6 Agentic AI home gateway

`endgo/agentic-ai` packages endGO as a home AI gateway (design:
[agentic-ai.design.md](./agentic-ai.design.md); example:
`examples/ai-gateway/`). KIND (Keeps Intentions Notionally Declared):
chat completions, embeddings, event-triggered agent runs,
contexts+templates, FILE resources (Formally Identified Logical
Entities). TYPE (Text Yielding Procedural Execution) providers:
OpenAI-compatible cloud (https-pinned), local (loopback-pinned,
LAN opt-in), Anthropic-style messages translation, deterministic
labelled demo. Model aliases resolve through a declared route table
or fail closed; fallback only per policy (`fallbackMode`, shipped
default `'never'`), always ledgered; usage ledger is hash-chained
with no prompt content by default. The MCP support is a **client**
proxy to operator-configured MCP servers with exact-name tool
allowlists — it does not decide meta-MCP D1–D9 and `endgo/mcp`
remains a catalog seam. Live local/cloud/MCP verification is pending
(truths 37–40); stdio MCP is truth 40.

```ts
import {
  createAiGateway, createLocalProvider, createOpenAiCompatibleProvider,
} from 'endgo/agentic-ai';

const gateway = createAiGateway({
  providers: [
    createLocalProvider(), // http://127.0.0.1:11434/v1
    createOpenAiCompatibleProvider({
      baseUrl: 'https://api.openai.com/v1', apiKey, // from env, never a request
    }),
  ],
  routes: [{
    alias: 'default',
    primary: { provider: 'local', model: 'llama3.1' },
    fallbacks: [{ provider: 'openai', model: '<cloud-model>' }],
  }],
  policy: { fallbackMode: 'on-unavailable' }, // shipped default: 'never'
});
const result = await gateway.chat({
  model: 'default',
  messages: [{ role: 'user', content: 'hello' }],
});
```

## 9. Portability discipline (modifying endGO itself)

Full treatment: [portability-types.design.md](./portability-types.design.md).
The rules that keep the core generic:

- **Core compiles with `types: []`** — no Node/Bun/Deno/Workers
  globals can leak in; a stray `process` or `Bun` in `src/` fails the
  core check. Host modules are named only through type-only stubs
  (`src/platform/*.d.ts` + tsconfig `paths`); emitted JS keeps real
  specifiers, and cache host modules stay guarded dynamic imports.
- **Structural seams:** endGO-owned `*Like` interfaces in
  `src/platform/seams.ts` (function-typed members, no platform types,
  no `any`), with runtime shape validation before first use, captured
  function references, and fail-closed errors. Shape validation is
  not honesty: a correctly-shaped lying host (no-op `appendFile`)
  passes — documented, not papered over.
- **Scoped conformance programs**, one runtime per program, asserting
  real platform types are assignable to the seams:
  `check:platform-node`, `check:platform-bun`,
  `check:platform-workers`, `check:platform-deno` (`deno check`).
  Loading two platforms' types into one program is what caused the
  collisions this design replaces.
- **Zero runtime dependencies**, no peerDependencies; shipped
  `dist/**/*.d.ts` contains no `node:`/`bun:`/`@types`/`@cloudflare`
  type references. Verify with a grep before claiming it.
- Adding a seam: follow the five steps at the end of
  portability-types.design.md. If core code wants
  `if (runtime === 'bun')`, that is a missing seam, not a flag.

## 10. Testing

```bash
npm run check:all     # core + Node + Bun + Workers + Deno conformance
npm run build         # tsc -> dist/
bun test              # full suite (also: npm test)
npm run smoke:package # packed-tarball consumer smoke
```

- **endGO testing endGO:** `examples/test-suite/` is one case registry
  with three drivers — page (`bun run examples/test-suite/server.ts`),
  agent CLI (`bun run examples/test-suite/run.ts [--filter auth]`,
  JSON out, non-zero exit on failure), and CI (`bun test` wraps it).
  The capability manifest is the oracle: a case whose capability the
  target lacks skips *with the manifest's reason*, never silently
  passes. Negative cases are the zero-trust proof.
- The suite doubles as an educational demo: one notes domain behind
  REST, MCP-seam, gRPC-style, and GraphQL bindings.
- Before merging a batch: adversarial-review the batch's own
  invariants (reproduce holes, don't just read), then `check:all` +
  build + `bun test` + smoke in a full checkout of the exact branch
  tip, and compare-verify the branch (N ahead / 0 behind, only
  intended files). Merged is not live — check the live endpoint.

## 11. What's not built yet (honest list)

- **Data-first codegen** — plan only, generation ~0% built
  ([plan](./data-first-codegen.plan.md)).
- **MCP wire server** — `endgo/mcp` is a catalog seam; meta-MCP
  decisions D1–D9 are open ([plan](./meta-mcp.implementation.plan.md)).
- **Agentic AI live verification** — `endgo/agentic-ai` is
  fake-fetch/demo tested; live local model, live cloud, live MCP
  proxy, and stdio MCP are pending truths 37–40
  ([design](./agentic-ai.design.md) §2).
- **Better Auth binding** — design + example only (§7).
- **Fastly capability profile** — none; `probeRuntime` fail-closes on
  Fastly. **Fastly CLI build/deploy unverified** end-to-end.
- **Trusted client address** — Deno `remoteAddr` / Fastly
  `client.address` are not surfaced to handlers (no core surface yet;
  forwarding-header-derived `request.resolved.ip` is what exists).
- **Connection gaps** — WebSocket shells exist for
  Bun/Cloudflare/Deno (Node/Fastly gaps); TCP shells ship for
  Node/Bun/Deno, UDP for Node (`native`) and Bun/Deno (`beta`,
  loopback unverified in sandbox, Deno needs `--unstable-net`);
  Cloudflare TCP beta platform path/not implemented (manifest
  `none`), Cloudflare/Fastly UDP and Fastly TCP none, fail closed;
  Node/container gRPC translated-only (no trailers/native claim)
  until step (c); HTTP/3 is ingress-only, never
  native; runtime/ingress HTTP/2 events are labeled `http1`.
  Matrix:
  [connection-adapters.design.md](./connection-adapters.design.md) §5.
- **SDEP vs SDP placement** — where SDEP sits against SDP (and SDDL
  convergence) is an open call.
- **Miss-only corrupt-row increment semantics** — open decision (§8).
- Capability step (c) gRPC binding modes and (d) live verification
  harness are still ahead; beta opt-in semantics and binding values
  in META CAPABILITIES (names-only is safer) remain open calls.

## 12. Pitfalls checklist

- `export default app` is **Workers only**. Fastly needs
  `serveFastly(app)`; Deno needs `serveDeno`/`denoFetchHandler`;
  `Deno.serve(app.fetch)` does not type-check.
- Deno handler info and the Fastly fetch event are **not env** —
  never forward them as `workerEnv`.
- Env **never widens**: `ENDGO_CAPABILITY_*=on` cannot create a
  capability; unknown env names are boot errors. Read env once at the
  composition root; core logic never branches on it.
- Undeclared credential policy means **deny** (JWT/SSC per endpoint).
- Shape validation ≠ honesty: a correctly-shaped lying host passes.
  State what checking cannot prove.
- Fastly outbound `fetch()` must target backends declared in
  `fastly.toml`; the example declares none.
- A Durable Object binding must be RPC-typed with `run(plan)` (§6).
- SQLite cache backing is Bun-only; on Node/Workers/Deno it fails
  closed at open — declare append-log/KV/D1/snapshot instead.
- Verify live state before claiming pushed/merged/live; a green
  suite does not prove `tsc` passes (run `check:all`), and merged
  does not prove deployed.

# SDEP implementation in endGO

Status: SDEP checked in at `905eaa9c` (OpenAPI spec, control plane, wire
handler, tests) on top of `af7f9d5` (Unified Event Model documentation),
plus the unified-core slice. On 2026-12-17 Matthew made the SDEP **Unified
Event Model canonical/ultimate**: it is endGO's functional core, every
transport is a shell over it, and the legacy tripartite handler is its
`REQ_CTX_RES` HTTP binding. `ACTOR_EVT_SRV` is the default signature for
new multi-transport operations. On 2026-12-30 the canonical-model slice
(`docs/sdep-canonical.design.md`) rebuilt the control plane from endGO's
own composable parts (endpoint module + middleware), added the
`SdepPolicy` object, and closed the audit findings classified (a) there;
pending truths are failing tests in `pending-tests/sdep.pending.ts`.

Wire contract: [`docs/sdep.openAPI.json`](./sdep.openAPI.json) (OpenAPI 3.1).
Code: `src/sdep.ts` facade (exported as `endgo/sdep`) over
`src/sdep/{parser,policy,store,engine,control}.ts` and the shared unified
core (`src/types.ts`, `src/effects.ts`, `src/context.ts`,
`src/routers/envelope.ts`, `src/unified.ts`), `src/ws/` (`endgo/ws`),
`src/rpc/` (`endgo/rpc`), `src/mcp/` (`endgo/mcp`, catalog seam only).
Tests: `tests/sdep.test.ts`, `tests/sdep-canonical.test.ts`,
`tests/sdep-deployment-proof.test.ts`, `tests/unified.test.ts`,
`tests/ws.test.ts`, `tests/rpc.test.ts`, `tests/mcp-seam.test.ts`;
`check:all` clean.

Sources, newest first — where they conflict, the newest wins (resolutions
recorded below):

1. `docs/SDEP extensions.md` — execution bindings (Share & Compare cases).
2. `docs/SDEP_Unified_Event_model_implemented_by_endGO.md` — v0.2 Unified
   Event Model: `ACTOR_EVT_SRV` / `ACTOR_STREAM_BIDI`, Event/Effect,
   envelope routing, enriched `ServerContext`, `AFFINITY`.
3. `docs/unified-sdep-event-plan.md` — unified plan (phases, StreamPolicy,
   MCP/RPC/WS unification).
4. `docs/SDEP RCF.md` — SDEP v0.1 RFC: grammar, wire, errors, idempotency.
5. `docs/SDEP Spec.md` — v0.1 spec: semantics, META, guards, webhooks, ABI.

## What is implemented

### SDEP control plane and data-plane dispatch (`endgo/sdep`)

| Spec area | Implementation |
| --- | --- |
| Grammar (RCF §4 + v0.2 §5.1) | `parseSdepStatement`: all 8 verbs, `SHAPE`, `AFFINITY`, `HEALTH`/`GUARD … ON_BREACH`, `FORCE`, split keys `REQUESTOR`/`HEADER("…")`/`RANDOM`, heartbeat/alert subscriptions, `--` comments, case-insensitive keywords; durations and `FAILURES` validated > 0. `SYNTAX_ERROR` carries line/column/offset. |
| Immutable `@timestamp` versions, STAGE/LIVE | Server-assigned authoritative version on DEPLOY (1s bump on collision; explicit duplicate `VERSION` rejected); per-environment route state, generation/ETag; audit history via the `SdepStore` seam. |
| Flow control (RCF §5) | `IMMEDIATE` atomic swap; `ROLLED(STEP, INTERVAL)` progression with injectable clock (lazy advance + `plane.tick()`); `DELAYED(duration\|timestamp)` activation; weighted `ROUTE` splits (duplicate versions and 0% weights rejected), deterministic FNV-1a bucketing BY REQUESTOR/HEADER, injectable RANDOM; `ROLLBACK` incl. `PREVIOUS` (toggle or consume per policy), always preempts; `DROP` service/version/environment (clears dangling PREVIOUS, returns ETag); `plane.resume()` un-pauses in-process. |
| Concurrency (RCF §7) | Per-service async mutex (both environments) around execute; tick-advance locks per environment and skips envs an execute currently holds, so a slow guard/probe never blocks dispatch; one active ROLLED/DELAYED transition, else `CONFLICT_ACTIVE_ROLLOUT` unless `FORCE`; `ROUTE` during a transition conflicts; ETag/`If-Match` on DEPLOY/PROMOTE/ROUTE/DROP → `STALE_FLOW_STATE` (ROLLBACK spec-exempt); ETags are `"<incarnation>:<generation>"` so a dropped+recreated service never reissues one. |
| Canonical endpoint | `defineSdepControlEndpoint(planeOrOptions, {path, middleware})` → `EndpointModule` via `defineEndpoint` (ANY terminal: non-POST stays 400 `SYNTAX_ERROR`); `mountSdep(app, …)` structural (register or end, no app-class import); middleware factories `sdepErrorEnvelope` / `sdepParse` / `sdepAuth` / `sdepIdempotency` as real `endGOMiddleware`, locals via `sdepLocals(request)`; `createSdep` rebuilt on `composePipeline`, same `{fetch, control, dispatch, plane}`. Pipeline: envelope → parse → auth+scopes → user middleware → idempotency → execute. |
| Policy | `SdepPolicy` pure data + `DEFAULT_SDEP_POLICY` (= shipped behavior, snapshot-tested) + `resolveSdepPolicy` (unknown keys boot-error, config narrows never widens): `deploy.allowToLive`, `promote.requireStaged`, `dispatch.stageHeader`, `idempotency.ttlMs` (24h floor), `retention.{keepVersions,historyMaxEntries}`, `guard.{threatRatio,minSamples}`, `telemetry.maxSamples`, `rollback.previousMode`, `webhook.allowedHosts`. Seams (`promoteGuard`, `authorize`, `artifactResolver`, `eventSink`, `store`) stay in options. Defaults are shipped defaults awaiting ratification, not decisions. |
| Wire (RCF §2, §7) | `POST /v1/sdep`, `application/sdep` enforced, bearer verification via injectable `authorize` (or `authToken` — constant-time compare, actor scopes `['sdep:admin']` — or explicit `allowUnauthenticated`), scope checks (`sdep:read/write/live/admin` when scopes present, enforced in the auth middleware **and** `plane.execute`; DROP-without-env and SUBSCRIBE IN LIVE require `sdep:live`; UNSUBSCRIBE is owner-or-admin), required `Idempotency-Key` on mutations, actor-scoped keys, policy-TTL replay (`X-SDEP-Idempotent-Replay`), `IDEMPOTENCY_MISMATCH`, `REQUEST_IN_FLIGHT`, uniform envelopes, full RFC error-code → HTTP table. |
| META (RCF §2, §6; v0.2 §5.2) | `META CAPABILITIES` (v0.2 shape: all five signatures, all eight `context_extensions`, shapes, extensions-doc lists, deployment summary when provided, effective `policy` values); `HISTORY` (incl. audited `<VERB>_REFUSED` entries), `FLOW` (incl. `previous_version` and transition detail), `THROUGHPUT`, `LATENCY(p50/p95/p99)`, `ALL`, `WINDOW`, version filter; effective per-version `bindings` (incl. `digest` when carried) in every META response. |
| Telemetry | Injectable `SdepTelemetryStore`; in-memory default (cap `policy.telemetry.maxSamples`) records every dispatched request (service/env/version/latency/error), feeding META and GUARD evaluation. |
| Handler registry + dispatch | `plane.registerHandler(source, binding)` and injectable `artifactResolver`; unknown SOURCE → `ARTIFACT_INVALID` (or `allowUnboundArtifacts`, dispatch then 503). Signature mismatch at DEPLOY → `ARTIFACT_INVALID`; binding `digest` vs `SOURCE sha256:<64 hex>` mismatch → `ARTIFACT_INVALID`. `options.promoteGuard` seam, when configured, is consulted on every LIVE-entry path (PROMOTE, ROUTE IN LIVE per split version, ROLLBACK IN LIVE, DEPLOY TO LIVE) and re-consulted when a DELAYED LIVE transition activates. Retention pruning on DEPLOY protects routed/PREVIOUS/transition versions. `plane.dispatch(request)` resolves exact → `$message/$connect/$disconnect` → parent wildcard, selects version through the flow controller, invokes per SIGNATURE, stamps `X-SDEP-Version/Environment/Service`; STAGE header selection is `policy.dispatch.stageHeader`. For `ACTOR_EVT_SRV`, the event's `routeKey` is extracted per the deployed SHAPE (Thin Envelope Rule) and preserved alongside the resolved `servicePath`. |
| Unified Event Model (v0.2 §2–§5) | The shared core types/effects from `src/types.ts` / `src/effects.ts`, re-exported from `endgo/sdep` for compatibility — SDEP is the deployment control plane over that core, not a parallel copy. Effect execution via the core executor (first reply = HTTP response; emit → event outbox with payload preserved; setSession → session store; close → `x-sdep-close-code`), `ACTOR_STREAM_BIDI` streamed back without full buffering, enriched context (all eight capabilities) with in-memory defaults. Per-event version shifts for `ACTOR_EVT_SRV`; BY REQUESTOR pins a requestor to one revision. |
| Subscriptions/events (Spec §3, RCF §6) | Lifecycle/heartbeat/alert `SUBSCRIBE`/`UNSUBSCRIBE` state (owner recorded), pattern matching (`*`, `/prefix/*`, environment), webhook URL validation (https, or http on localhost; `policy.webhook.allowedHosts`), emission to injectable `eventSink` per matching subscription plus an in-memory outbox (`plane.events`); sink errors logged, never swallowed; heartbeat on `tick()` carries subscribed metrics (throughput/latency/flow). Signed HTTP webhook delivery is a pending truth. |
| HEALTH/GUARD (Spec §2, RCF §5) | Evaluated before the first ROLLED step, at each step boundary, and at DELAYED activation, against telemetry since rollout start (error rate, latency percentile; `GUARD_THREAT` at `policy.guard.threatRatio` of threshold; `policy.guard.minSamples` floor) and the binding's `health()` probe racing `TIMEOUT` (missing probe while HEALTH declared fails closed; consecutive-failure count, `HEALTH_DEGRADED`). `ON_BREACH ROLLBACK/PAUSE/NOTIFY` executed in the injectable-clock model. IMMEDIATE has no watch window yet (pending truth). |

### Unified core and transport shells

| Area | Implementation |
| --- | --- |
| Core types (`src/types.ts`) | `HandlerSignature` (the five signatures), `EndGOEvent`, `Effect` / `EmitTarget`, `StreamMessage`, `StreamPolicy`, `AffinityMode`, `EnvelopeShape`, `EventHandler` (`ACTOR_EVT_SRV`), `BidiStreamHandler` (`ACTOR_STREAM_BIDI`), and `EnrichedServerContext` with the eight capability interfaces (`conn`, `session`, `cache`, `sideChannel`, `kv`, `secrets`, `invoke`, `telemetry`). |
| Effects (`src/effects.ts`) | Root-exported constructors `reply` / `emit` / `setSession` / `close`, plus `isEffect`, `normalizeEffects`, and the atomic executor `executeEffects` (validate all, then apply in order; first `reply` fulfills a unary response, `close` applies after delivery; effects with no sink method are recorded, not dropped). |
| Enriched context (`src/context.ts`) | `createEnrichedServerContext` / `createUnifiedStores` with zero-dependency in-memory defaults and pluggable stores/secrets/invoke; `applySetSession`, `disposeConnection`, `subscribeTopic`; `sdepMetaCapabilities()` builds the META CAPABILITIES descriptor (five signatures, eight context extensions, four shapes). The capability `cache` (TTL + tag invalidation) is separate from the legacy raw `server.cache` Map, which existing handlers keep. |
| Envelope router (`src/routers/envelope.ts`) | `EnvelopeRouter`, `resolveEnvelopeRoute`, `extractRouteKey`, `lifecycleHookFor`. Resolution: fine-grained route → lifecycle hook (`$connect`/`$message`/`$disconnect`) → nearest parent wildcard; original `routeKey` preserved. Shape extraction for `vendor:endgo-v1`, `std:json-rpc`, `std:cloudevents`, `std:http-v1` (Thin Envelope Rule: connection path + lightweight routing key only, never arbitrary business payloads). Policy evaluation stays with the shell, between resolution and invocation. |
| Dispatch + bridges (`src/unified.ts`) | `UnifiedDispatcher` (envelope resolution → `authorize` policy gate → `ACTOR_EVT_SRV` handler → atomic effects; `invokeFor` backs `ctx.invoke`), `createEvent`, and the signature bridges: `fromHttpHandler` (legacy `REQ_CTX_RES` → event handler), `toHttpHandler` (event handler → HTTP, first reply = Response, 204 when none), `bidiToHttpHandler` / `streamMessagesToBytes` (streaming, no full buffering). Existing `app.end()` / verb-map behavior is untouched. |
| Endpoint declaration (`src/endpoint.ts`) | `defineEndpoint()` gains `signature`, `eventHandler`, `streamHandler`, `streamPolicy`, `mcp`, and Standard Schema `input` / `output` (shared by the HTTP/RPC/MCP bindings), carried on the frozen module. Defaults: `streamHandler` → `ACTOR_STREAM_BIDI`, `eventHandler` → `ACTOR_EVT_SRV`, legacy `actions`/`load`/`versions` → `REQ_CTX_RES`; event/stream-only endpoints adapt to HTTP dispatch automatically. |
| WebSockets (`endgo/ws`) | `StreamMultiplexer`: one connection carries multiplexed `{ id, routeKey, shape, payload }` frames; demux → envelope routing → policy gate → handler → atomic effects (reply → correlated frame, emit → connection/session/topic fan-out, setSession → durable session store, close → socket close); dedicated `ACTOR_STREAM_BIDI` routes pin a stream per connection. Handshake `authorize` gate on `conn.open` (rejection closes 4403). `evaluateStreamPolicy` decides multiplex vs dedicated (`auto` promotes only past host-configured thresholds — no invented defaults). Injectable frame codec (`vendorEndgoFrameCodec` default; binary payloads base64, logical JSON in `input`). Bun and Cloudflare upgrade seams in `src/adapters/ws-bun.ts` / `src/adapters/ws-cloudflare.ts` (handshake authorization/origin checks before upgrade commits; Workers `WebSocketPair` + 101, Hibernation-compatible stateless dispatch; hosts may back `UnifiedStores` with Durable Objects). |
| Typed RPC (`endgo/rpc`) | `createRpcClient<typeof routes>()` infers params/input/output per route key from a route manifest (`RpcManifest` of `RpcRouteDefinition`s carrying Standard Schema `input`/`output`, `streamPolicy`, and an `ACTOR_EVT_SRV` handler); `createRpcHandler` / `registerRpcRoutes` serve the same manifest through the unified dispatcher with input/output validation and structured `RpcError` codes. Transports: HTTP unary, multiplexed WebSocket frames, internal invoke, and `auto` (WS preferred, HTTP fallback on connection-level failure only — never on a structured RPC error). Calls carry params, headers, `AbortSignal`, and timeout. |
| MCP (`endgo/mcp`) — seam only | Operation-descriptor projection (`toMcpDescriptor`), `McpProvider` interface (metadata-only `list()`, lazy `resolve()`, optional change subscription) with `inlineMcpProvider`, catalog transforms and collision-checked `buildMcpCatalog`, hidden-means-uncallable enforcement (`mcpAccessAllowed` / `filterMcpCatalogForCaller` via `evaluateMcpAccess`; hidden and unknown are externally indistinguishable), and `invokeMcpOperation`, which executes a call as a unified event through the shared dispatcher. **No wire server**: `createMcp()`, the SDK facade, naming policy, schema-validator choice, CLI home, BetaBug fixture vendoring, legacy protocol scope, and deployed-route visibility are meta-MCP decisions D1–D9, still Matthew's parked calls. |

### Unified-plan phases: implemented vs gated

| Phase | State |
| --- | --- |
| Phase 0 — baseline hygiene | **Not done.** The cloudland stale import (`tests/cloudland.test.ts` imports the old `landcloud` adapter path) still fails/errors; left as-is per instruction. This is the suite's only fail+error (129 pass / 1 fail / 1 error). |
| Phase 1 — core signatures, envelope router, effect runtime | Implemented (core types/effects/context/envelope router/dispatcher/bridges, `defineEndpoint` unified fields, root exports, META CAPABILITIES helper). |
| Phase 2 — stream multiplexer + portable WS adapters (`endgo/ws`) | Implemented (multiplexer, `StreamPolicy` evaluator, frame codec, Bun/Cloudflare seams). |
| Phase 3 — typed RPC client + transport negotiation (`endgo/rpc`) | Implemented (manifest-typed client/server, HTTP/WS/internal/`auto` transports). |
| Phase 4 — unified `endgo/mcp` core & authoring | **Gated on D1–D9.** Catalog seam only (above); no `createMcp()`, no wire protocol, no SDK facade. |
| Phase 5 — providers, code-first SDK, rollout parity | **Gated on D1–D9.** Not started beyond the provider interface the seam already exposes. |

### SDEP parity fixes in the unified slice

Bringing `src/sdep.ts` onto the shared core (instead of its earlier parallel
copies) fixed these divergences, covered by the parity tests in
`tests/sdep.test.ts`:

- **Emit payload preserved:** `emit` effects and `sideChannel.publish`/`send`
  now record the target object and payload as-is in the event outbox,
  instead of a JSON-stringified target with the payload dropped/stringified.
- **Cache tags:** the SDEP context `cache.set(key, value, ttlMs, tags)` now
  records tags, so `cache.invalidate(tag)` actually evicts tagged entries.
- **Shape-extracted `routeKey`:** `ACTOR_EVT_SRV` dispatch extracts the
  routing key (and logical `input` / correlation id) from the payload per
  the deployed SHAPE, preserving the original key on the event alongside
  the resolved `servicePath`; the event also carries `params`, `query`,
  and `signal`. Previously `routeKey` was just the service path.
- **Streaming bidi:** `ACTOR_STREAM_BIDI` output is streamed back via
  `streamMessagesToBytes` instead of being fully buffered before responding.
- **Eight context extensions:** `META CAPABILITIES` now advertises all
  eight (`conn`, `session`, `cache`, `side_channel`, `kv`, `secrets`,
  `invoke`, `telemetry`); previously only the first four were listed, in
  both the implementation and `docs/sdep.openAPI.json`.
- Effect execution, `reply`/`emit`/`setSession`/`close` constructors, and
  the signature/affinity/event-kind/transport types are the core ones,
  re-exported from `endgo/sdep` for compatibility. Dispatch also accepts
  explicit `connId`/`sessionId` so connection/session state can outlive a
  single dispatch (per-dispatch connection state is discarded otherwise).

## Decisions and ambiguity resolutions

- **GUARD_BREACHED vs GUARD_TRIGGERED.** Spec §3 lists `GUARD_BREACHED` as a
  lifecycle event; RCF §6 lists `GUARD_TRIGGERED` as the alert. Both are
  emitted for one breach, on their respective channels, with identical
  details.
- **Signatures/shapes/vendor.** v0.2 wins over v0.1: five signatures,
  `sdep_version: "0.2"`, vendor `endgo`, default shape `vendor:endgo-v1`,
  all eight context extensions advertised. Runtimes default to the v0.2
  example list (`wasm`, `go1.23`, `node22`, `python3.12`) — a shipped
  default awaiting ratification: the JS binding cannot execute wasm/go/
  python artifacts, and DEPLOY validation checks against the advertised
  list, so hosts should narrow `options.runtimes` to what they can run.
  All capability lists are host-configurable.
- **Handler binding.** SDEP deploys artifacts by SOURCE reference; endGO v1
  binds JS handlers to sources in-process (`registerHandler` /
  `artifactResolver`). An unbound source is `ARTIFACT_INVALID` by default —
  the control plane never pretends an artifact it cannot run is live.
- **Auth default.** No verifier configured ⇒ `UNAUTHORIZED`, never silently
  open. `allowUnauthenticated` is an explicit local-dev opt-in. SDEP bearer
  auth is its own hook, separate from the accessControl evaluator that
  gates unified dispatch / WS handshake / the MCP seam.
- **ROUTE default split key** is `RANDOM` (grammar makes `BY` optional);
  weights must sum to exactly 100% (`ARTIFACT_INVALID` otherwise).
- **META default environment** is `LIVE`, default window `1h`.
- **ROLLED first step** is health/guard-checked, then applies at commit
  (progress starts at STEP%), then one step per INTERVAL with evaluation
  before each step. DELAYED evaluates at activation. With no prior
  routes, ROLLED/DELAYED collapse to IMMEDIATE (no evaluation).
- **PREVIOUS** is the version displaced by the last flow change, including
  the target of a preempted rollout; exposed as META FLOW
  `previous_version`. `policy.rollback.previousMode: 'consume'` clears it
  after a rollback-to-previous (default `'toggle'` preserves shipped
  behavior; both are shipped defaults).
- **Data-plane environment selection** defaults to LIVE;
  `X-SDEP-Environment: STAGE` selects STAGE per
  `policy.dispatch.stageHeader` (default `'allow'` preserves documented
  behavior — shipped default; the deployment manager sets `'deny'`). An
  explicit dispatch option always wins. STAGE is never served by default.
- **Idempotency fingerprint** is SHA-256 of the whitespace-normalized
  statement; keys are scoped by actor subject; failed mutations release
  the key so they can be retried.
- **StreamPolicy thresholds** are host-configured; the runtime invents no
  defaults — `auto` promotes a stream to dedicated only past configured
  rate/payload thresholds (or when `requiresBackpressure` / the
  `ACTOR_STREAM_BIDI` signature requires pinning).

## Deferred (documented second slices)

- Phase 0 baseline hygiene: the cloudland stale import (above).
- MCP Phases 4–5: everything behind meta-MCP decisions D1–D9 (entry point,
  SDK facade, naming, schema validator, CLI, fixture vendoring, legacy
  protocol scope, deployed-route visibility). The catalog seam is built so
  those decisions can land without retrofitting; no wire server is faked.
- Polyglot artifact fetching/execution: wasm/python/go SOURCE provisioning,
  checksum verification, sandboxing. The resolver seam is where it plugs in.
- Real webhook HTTP delivery: HMAC signing (`X-SDEP-Signature`/
  `X-SDEP-Timestamp`), exponential backoff, at-least-once retries —
  pending truth in `pending-tests/sdep.pending.ts`. Events and
  subscription state work now; delivery consumes `plane.events`/sink.
- Persistent storage: versions/flow/subscriptions are in-memory behind
  the control-plane object; idempotency + audit-history records go
  through the `SdepStore` seam (in-memory default). A durable binding
  (D1/KV/R2 via CloudC) and restart survival are pending truths.
  Multi-replica coordination likewise waits on the durable store.
- IMMEDIATE guard watch, AFFINITY pinning enforcement, RESUME grammar
  verb, META POLICY provenance: pending truths in
  `pending-tests/sdep.pending.ts`.
- Execution-binding manifest (extensions doc): method/route-template/actor
  policy descriptors pinned by digest alongside SOURCE, invocation-level
  idempotency/replay policy, shared-state dependency declaration. META
  already exposes effective bindings; the manifest grammar is future work.
- Timer-driven progression: ROLLED/DELAYED/heartbeat advance lazily on
  control/dispatch calls and on explicit `tick()`; hosts wanting wall-clock
  progression should call `tick()` from a timer/alarm.
- Rate limiting (`RATE_LIMITED` is in the error table/envelope but no
  limiter is built in; pending truth, OpenAPI 429 marked pending).

## Usage sketch

SDEP control plane + data-plane dispatch:

```ts
import { createSdep, reply } from 'endgo/sdep';

const sdep = createSdep({ authToken: process.env.SDEP_TOKEN });
sdep.plane.registerHandler('sha256:9f86…', {
  signature: 'ACTOR_EVT_SRV',
  handler: (actor, event, ctx) => reply({ hello: actor.subject }),
});
export default { fetch: sdep.fetch }; // POST /v1/sdep + data-plane dispatch
```

Canonical composable form — the control plane as an endGO endpoint
module, with policy and user middleware:

```ts
import { endGO } from 'endgo';
import { mountSdep } from 'endgo/sdep';

const app = new endGO();
const { plane } = mountSdep(app, {
  authToken: process.env.SDEP_TOKEN,
  policy: { deploy: { allowToLive: false }, dispatch: { stageHeader: 'deny' } },
}, { path: '/v1/sdep' });
plane.registerHandler('sha256:9f86…', { handler: () => new Response('hi') });
export default app;
```

WebSockets (`endgo/ws`) — the same `ACTOR_EVT_SRV` handlers, multiplexed
frames; `server` is the host app's `ServerContext`, and the Bun/Cloudflare
upgrade seams hand sockets to `mux.attach`:

```ts
import { reply, emit } from 'endgo';
import { StreamMultiplexer } from 'endgo/ws';

const mux = new StreamMultiplexer(server);
mux.register('/chat/send', {
  handler: (actor, event, ctx) => [
    emit({ type: 'topic', name: 'chat' }, event.input),
    reply({ delivered: true }),
  ],
});
// Bun: bunUpgradeHandler(mux, { actorFor, authorize }) + bunWebSocketHandlers(mux)
// Cloudflare: cloudflareUpgradeHandler(mux, { actorFor, authorize })
```

Typed RPC (`endgo/rpc`) — one manifest serves the server handler and the
inferred client; `input`/`output` are Standard Schema contracts:

```ts
import { reply } from 'endgo';
import { createRpcClient, createRpcHandler, type RpcManifest } from 'endgo/rpc';

const routes = {
  '/reports/get': {
    path: '/reports/get',
    input: reportIdSchema,   // Standard Schema
    output: reportSchema,    // Standard Schema
    handler: async (actor, event, ctx) => reply(await loadReport(event.input.id)),
  },
} satisfies RpcManifest;

const rpcFetch = createRpcHandler(server, { routes, actorFor });
// mount rpcFetch at /rpc in the host app

const client = createRpcClient<typeof routes>({
  url: 'https://example.com/rpc',
  transport: 'auto', // WS when a socket is provided, HTTP fallback
});
const report = await client['/reports/get']({ id: 'r1' });
```

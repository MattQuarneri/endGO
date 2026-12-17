# Unified Architecture & Implementation Plan: SDEP Unified Event Model in `endGO`

**Status:** Implemented in `endGO` (locally, on top of main `905eaa9c`) —
Phase 1 implemented; Phase 2 implemented as portable
multiplexer/adapters; Phase 3 implemented against a route manifest;
Phase 4 catalog seam only; Phase 5 not started. Phase 0 was explicitly
**not** done in this slice (see its status note). Per-phase status
annotations are dated 2026-12-17; the original phase text is preserved
below them.  
**Date:** December 15, 2026; status updated December 17, 2026  
**Unifies:**
- [SDEP Unified Event Model](./SDEP_Unified_Event_model_implemented_by_endGO.md) (SDEP v0.2)
- [Making endGO a real Hono alternative](./Making%20endGO%20a%20real%20Hono%20alternative.md)
- [Dynamic MCP in endGO](./dynamic.mcp.md)
- [MCP Authoring & Generation](./mcp-authoring.plan.md)
- [Meta-MCP Implementation Plan](./meta-mcp.implementation.plan.md)
- [endGO Implementation Plan — December 2026](./endGO%20Implementation%20Plan%20-%20202612.md)

---

## 1. Why Unify Now

Before SDEP v0.2, four parallel abstractions were emerging in `endGO`:
1. **HTTP Endpoints:** `({ request, requestor, server }) => Response`
2. **WebSocket Adapters:** runtime-specific upgrade/socket callbacks that risked leaking socket handles into app code
3. **Typed RPC:** HTTP-centric RPC client/server wrappers
4. **MCP (`endgo/mcp`):** `(input, ctx) => Output` over Streamable HTTP / JSON-RPC / stdio

Implementing these as four separate dispatch pipelines muddies the framework. By adopting the **SDEP Unified Event Model** as `endGO`'s single **Functional Core**, every protocol—HTTP/1.1, WebSockets, Typed RPC, MCP (Streamable HTTP & stdio), and later HTTP/2 (gRPC) / HTTP/3 (QUIC)—becomes an **Imperative Shell (Transport Adapter)** feeding the exact same router, policy evaluator (`accessControl.json`), and handler contract.

```mermaid
flowchart LR
  subgraph Shell["Imperative Shell (endGO Transports & Stream Engine)"]
    HTTP["HTTP/1.1 Fetch"]
    WS["WebSocket (Bun / Workers)"]
    MCP["MCP Wire (Streamable HTTP / stdio)"]
    MUX["Stream Multiplexer & StreamPolicy"]
    HTTP --> MUX
    WS --> MUX
    MCP --> MUX
  end

  subgraph Core["Functional Core (Transport-Agnostic)"]
    ENV["Thin Envelope Normalizer (SHAPE)"]
    RTR["Envelope Router (fine > $lifecycle > *)"]
    ACL["accessControl.json Evaluator"]
    H1["ACTOR_EVT_SRV: (actor, evt, ctx) -> Effect[]"]
    H2["ACTOR_STREAM_BIDI: (actor, Stream<In>, ctx) -> Stream<Out>"]
    EFF["Atomic Effect Executor (reply / emit / setSession / close)"]
  end

  MUX --> ENV --> RTR --> ACL
  ACL -->|"Multiplexed (default)"| H1 --> EFF --> Shell
  ACL -->|"Dedicated Stream (policy)"| H2 --> Shell
```

---

## 2. Core Functional Signature Changes

Moving to SDEP v0.2 requires changing `endGO`'s canonical handler signatures while providing a clean migration bridge for existing HTTP handlers.

### 2.1 Canonical Handler Signatures (`src/types.ts`)

#### 1. `ACTOR_EVT_SRV` — Stateless Event Mode (New Default)
Used for HTTP/1.1, WebSockets, Typed RPC, MCP tools/resources/prompts, and lazy-loaded FaaS.

```ts
export type EventKind =
  | 'http.request'
  | 'conn.open'
  | 'msg.received'
  | 'conn.close';

export type TransportKind =
  | 'http1'
  | 'ws'
  | 'grpc'
  | 'http3'
  | 'stdio'
  | 'internal';

export type EnvelopeShape =
  | 'vendor:endgo-v1'
  | 'std:http-v1'
  | 'std:json-rpc'
  | 'std:cloudevents';

export interface EndGOEvent<
  TInput = unknown,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
> {
  readonly id: string;
  readonly kind: EventKind;
  readonly transport: TransportKind;
  readonly shape: EnvelopeShape;
  readonly routeKey: string;
  readonly method?: string;
  readonly params: Readonly<TParams>;
  readonly query: Readonly<TQuery>;
  readonly headers: Headers;
  readonly payload: Uint8Array;
  /** Lazily decoded & schema-validated logical input (for RPC / MCP / validated HTTP). */
  readonly input: TInput;
  readonly signal: AbortSignal;
  /** Optional raw HTTP Request when transport === 'http1' (kept out of pure event code). */
  readonly rawRequest?: Request;
}

export type EmitTarget =
  | { readonly type: 'connection'; readonly id: string }
  | { readonly type: 'session'; readonly id: string }
  | { readonly type: 'topic'; readonly name: string };

export type Effect<TOutput = unknown> =
  | { readonly kind: 'reply'; readonly payload: TOutput; readonly status?: number; readonly headers?: ReplyHeaders }
  | { readonly kind: 'emit'; readonly target: EmitTarget; readonly payload: unknown }
  | { readonly kind: 'setSession'; readonly patch: Readonly<Record<string, unknown>> }
  | { readonly kind: 'close'; readonly code: number; readonly reason?: string };

export type EventHandler<
  TEnv = DefaultEnv,
  TInput = unknown,
  TOutput = unknown,
  TParams = Record<string, string>,
  TQuery = Record<string, string>,
  TServices = Record<string, unknown>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
> = (
  actor: Requestor<TUser, TTenant, TSession>,
  event: EndGOEvent<TInput, TParams, TQuery>,
  ctx: EnrichedServerContext<TEnv, TServices>
) =>
  | Effect<TOutput>
  | readonly Effect<TOutput>[]
  | void
  | Promise<Effect<TOutput> | readonly Effect<TOutput>[] | void>;
```

Ergonomic effect constructors exported from `endgo`:
- `reply(payload, init?)` → `{ kind: 'reply', payload, ...init }`
- `emit(target, payload)` → `{ kind: 'emit', target, payload }`
- `setSession(patch)` → `{ kind: 'setSession', patch }`
- `close(code, reason?)` → `{ kind: 'close', code, reason }`

#### 2. `ACTOR_STREAM_BIDI` — Stream-Pinned Mode (Opt-In)
Used for high-frequency streams (audio, telemetry, bulk data) requiring native backpressure and connection-pinned revisions.

```ts
export interface StreamMessage<T = unknown> {
  readonly id?: string;
  readonly routeKey: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly payload: Uint8Array;
  readonly data?: T;
}

export type BidiStreamHandler<
  TEnv = DefaultEnv,
  TIn = unknown,
  TOut = unknown,
  TServices = Record<string, unknown>,
  TUser = unknown,
  TTenant = unknown,
  TSession = unknown,
> = (
  actor: Requestor<TUser, TTenant, TSession>,
  input: ReadableStream<StreamMessage<TIn>>,
  ctx: EnrichedServerContext<TEnv, TServices>
) =>
  | ReadableStream<StreamMessage<TOut>>
  | AsyncIterable<StreamMessage<TOut>>
  | Promise<ReadableStream<StreamMessage<TOut>> | AsyncIterable<StreamMessage<TOut>>>;
```

### 2.2 Enriched `ServerContext` (`src/types.ts`)

Expand `ServerContext` to expose logical state scopes and host capabilities while keeping physical sockets, affinity tables, and backing store URIs opaque inside the runtime:

| Capability | Scope | API | Notes |
| --- | --- | --- | --- |
| `conn` | Connection-local (node-affine RAM) | `id`, `get(k)`, `set(k, v)`, `del(k)` | Ephemeral per-socket state; discarded on `conn.close`. |
| `session` | Reconnect-safe (durable read view) | `id`, `get(k)` | Read-only in handler; mutated atomically via `setSession(...)` effect. |
| `cache` | Standardized cache pointer | `get(k)`, `set(k, v, ttlMs?)`, `del(k)`, `invalidate(tag)` | Replaces raw `Map<string, unknown>` (keep an in-memory default implementation). |
| `sideChannel` | Out-of-band mesh / broker | `publish(topic, msg)`, `send(target, msg)`, `rpc(target, req)` | Powers cross-node `emit` forwarding via internal `session_id -> node_id` affinity table. |
| `kv` | Environment-scoped KV | `get(k)`, `set(k, v, ttlMs?)`, `del(k)` | Optional provider binding (CloudC / D1 / KV / in-memory). |
| `secrets` | Environment-scoped vault | `get(key)` | Wraps `env` / secret bindings without leaking raw env maps. |
| `invoke` | Internal SDEP RPC | `invoke<TOut>(routeKey, payload, opts?)` | Preserves verified `actor`, trace ID, deadline, and `accessControl.json` enforcement. |
| `telemetry` | Runtime introspection | `log(level, msg, fields?)`, `version()`, `env()`, `traceId()` | Structured telemetry tagged with `routeKey` and `@timestamp`. |

### 2.3 Backwards Compatibility for Existing HTTP Handlers (`REQ_CTX_RES`)

Existing `app.end(path, ({ request, requestor, server }) => Response)` and verb maps continue to work via an internal compatibility adapter (`fromHttpHandler` / SDEP `REQ_CTX_RES` signature) that maps `kind === 'http.request'` into `reply(response)`. New endpoints and multi-transport operations use `defineEndpoint()` with `signature: 'ACTOR_EVT_SRV' | 'ACTOR_STREAM_BIDI'`.

---

## 3. Multiplexing & Stream Policy Architecture

To support transparent multiplexing alongside dedicated streams without pushing transport decisions into business logic:

### 3.1 `StreamPolicy` Contract
Declared on an endpoint (or as an app-level default policy):

```ts
export type StreamAllocationMode =
  | 'multiplex'       // Default: share one multiplexed transport stream (ACTOR_EVT_SRV)
  | 'dedicated'       // Always open/pin a dedicated stream (ACTOR_STREAM_BIDI or isolated WS)
  | 'auto';           // Runtime evaluates policy thresholds to promote/demote

export interface StreamPolicy {
  readonly mode: StreamAllocationMode;
  /** Promote to dedicated stream when sustained rate exceeds threshold (msg/sec). */
  readonly maxMultiplexRatePerSec?: number;
  /** Promote to dedicated stream when message payload exceeds threshold (bytes). */
  readonly maxMultiplexPayloadBytes?: number;
  /** Require dedicated stream for strict backpressure or head-of-line isolation. */
  readonly requiresBackpressure?: boolean;
  /** Pin revision for the lifetime of the stream vs. hot-swap per event. */
  readonly affinity?: 'NONE' | 'SESSION' | 'REQUESTOR';
  /** Maximum concurrent in-flight multiplexed events per connection. */
  readonly maxInFlight?: number;
  /** Drain timeout (ms) for dedicated streams during rollout/rollback. */
  readonly drainTimeoutMs?: number;
}
```

### 3.2 Runtime Enforcement Rules
1. **Default (`multiplex`):** A single WebSocket (or HTTP/2 / QUIC) connection carries frames tagged with `{ id, routeKey, shape, payload }`. `endGO` demuxes frames, resolves the route via the Thin Envelope Rule (`/chat/send` → `/chat/$message` → `/chat/*`), runs `accessControl.json`, invokes the `ACTOR_EVT_SRV` handler, and executes returned `Effect[]` atomically.
2. **Dedicated Stream Justification (`dedicated` or `auto` promotion):**
   - Any endpoint with `signature: 'ACTOR_STREAM_BIDI'` or `requiresBackpressure: true` requires a dedicated stream.
   - Under `mode: 'auto'`, the Imperative Shell tracks per-route payload size, message rate, and queue depth. When a route crosses `maxMultiplexPayloadBytes` or `maxMultiplexRatePerSec`, the runtime signals a stream-promotion hint (or opens a dedicated channel/sub-stream on QUIC/HTTP2/WS) so bulky or chatty streams never cause head-of-line blocking for multiplexed RPCs.
3. **Rollout & Rollback Semantics:**
   - **Multiplexed (`ACTOR_EVT_SRV`):** Version shifts (`versions` / `selectVersion` / rollback) apply **per event** on live connections (or pinned per `REQUESTOR` when configured).
   - **Dedicated (`ACTOR_STREAM_BIDI`):** Version shifts apply **per stream**; active streams stay pinned to their opening revision until close or `drainTimeoutMs`.

---

## 4. How HTTP, WebSockets, Typed RPC, and MCP Unify

| Surface | Wire Protocol / Shape | Handler Model | Policy & Schema |
| --- | --- | --- | --- |
| **HTTP API** | `http1` / `std:http-v1` | `ACTOR_EVT_SRV` (or legacy `REQ_CTX_RES` adapter) | `defineEndpoint` Standard Schema + `accessControl.json` |
| **WebSockets** | `ws` / `vendor:endgo-v1` or `std:json-rpc` | `ACTOR_EVT_SRV` (multiplexed default, Workers Hibernation-ready) or `ACTOR_STREAM_BIDI` (dedicated) | Handshake (`conn.open`) + per-message (`msg.received`) via `accessControl.json` |
| **Typed RPC** | `http1` (unary) or `ws` (multiplexed frames) via `endgo/rpc` | Same `defineEndpoint` `ACTOR_EVT_SRV` / `ACTOR_STREAM_BIDI` handlers | Same Standard Schema `input`/`output` → end-to-end TS inference in `createRpcClient<typeof app>()` |
| **MCP (`endgo/mcp`)** | `http1` Streamable HTTP (`/mcp`) or `stdio` / `std:json-rpc` | Same `defineEndpoint` with `mcp: true \| { ... }` + `McpProvider`s | Same `accessControl.json` (`evaluateMcpAccess`) + `~standard.jsonSchema` / `t` builder |

### Resolving the MCP Plan Seams
- **No duplicate dispatch logic:** `mcp.fetch` and `mcp.stdio()` become thin transport adapters that parse MCP 2026-07-28 JSON-RPC envelopes (`server/discover`, `tools/list`, `tools/call`, batching) and invoke registered `ACTOR_EVT_SRV` operations via `ctx.invoke()` with `actor = requestor`.
- **Single schema source:** `defineEndpoint({ id, path, input, output, mcp, streamPolicy, ... })` carries Standard Schema v1 (`~standard.validate` + `~standard.jsonSchema`) so HTTP validation, Typed RPC client inference, and MCP `tools/list` JSON Schema all derive from one declaration.
- **Keep `endgo` core zero-dependency:** `endgo/rpc`, `endgo/ws`, and `endgo/mcp` remain explicit subpath exports in `package.json`, never imported by the root `endgo` entry point.

---

## 5. Unified Implementation Phases

### Phase 0 — Baseline Hygiene (Immediate)

> **Status (2026-12-17): NOT done in this slice**, by task instruction.
> The pre-existing `cloudland` test failure/error remains: the suite
> stands at 129 pass / 1 fail / 1 error, with `tsc` clean. This phase is
> still open exactly as written below.

- Fix `tests/cloudland.test.ts` import (`../src/adapters/landcloud.js` → `../src/adapters/cloudland.js`) and keep deprecated `./adapters/landcloud` alias pointing to the canonical module so `bun test` returns to 100% green.
- Verify shared gate: `npm run check`, `npm run build`, `bun test`, `npm run smoke:package`, `npm run test:worker`.

### Phase 1 — SDEP Core Signatures, Envelope Router, & Effect Runtime

> **Status (2026-12-17): Implemented.** Core unified
> types/effects/context/envelope router (`src/types.ts`, `src/effects.ts`,
> `src/context.ts`, `src/routers/envelope.ts`, `src/unified.ts`);
> `defineEndpoint` carries `signature`/`streamPolicy`/`mcp`/`input`/
> `output`/`eventHandler`/`streamHandler`; the three unary signatures are
> bindings onto the `ACTOR_EVT_SRV` core and `ACTOR_STREAM_BIDI` is
> stream-pinned; `META CAPABILITIES` advertises `sdep_version: "0.2"`,
> the five signatures, and all eight context extensions. SDEP parity
> fixes landed with it (incl. one guard breach emitting both
> `GUARD_BREACHED` on the lifecycle channel and `GUARD_TRIGGERED` on the
> alert channel, with identical details).

- **Files:** `src/types.ts`, `src/effects.ts`, `src/context.ts`, `src/routers/envelope.ts`, `src/endpoint.ts`, `src/endGO.ts`, `src/index.ts`.
- Implement `EndGOEvent`, `Effect` (`reply`, `emit`, `setSession`, `close`), `EventHandler` (`ACTOR_EVT_SRV`), `BidiStreamHandler` (`ACTOR_STREAM_BIDI`), and `StreamPolicy`.
- Implement `EnrichedServerContext` (`conn`, `session`, `cache`, `sideChannel`, `kv`, `secrets`, `invoke`, `telemetry`) with zero-dependency in-memory defaults and pluggable adapters.
- Implement Envelope Router resolution order: fine-grained route (`/chat/send`) → lifecycle hook (`/chat/$message`, `/chat/$connect`, `/chat/$disconnect`) → parent wildcard (`/chat/*`).
- Wrap existing `REQ_CTX_RES` HTTP handlers automatically so all existing 87+ tests remain green without breaking callers.
- Add `META CAPABILITIES` descriptor helper (`sdep_version: "0.2"`, supported signatures, context extensions, and shapes).

### Phase 2 — Stream Multiplexer & Portable WebSocket Adapters (`endgo/ws`)

> **Status (2026-12-17): Implemented as portable multiplexer/adapters.**
> `endgo/ws` ships the multiplexer, `StreamPolicy` evaluation, and frame
> codec, with Bun and Cloudflare adapter seams
> (`src/adapters/ws-bun.ts`, `src/adapters/ws-cloudflare.ts`). Promotion
> under `mode: 'auto'` is signalled with a promotion hint frame;
> rate/payload thresholds are host-configured — no default thresholds
> were decided or invented. A live `workerd`/Bun harness run is still
> unverified, so on-runtime behavior (hibernation, upgrade rejection,
> backpressure) is not yet proven against either runtime.

- **Files:** `src/ws/multiplexer.ts`, `src/ws/policy.ts`, `src/ws/envelope.ts`, `src/adapters/ws-bun.ts`, `src/adapters/ws-cloudflare.ts`, `src/ws/index.ts`.
- Implement the `StreamMultiplexer` and `StreamPolicy` evaluator (enforcing `multiplex` vs. `dedicated` allocation, `maxInFlight`, payload/rate promotion hints, and per-event vs. per-stream revision pinning).
- Implement portable WebSocket adapters:
  - **Bun:** `server.upgrade()` committing handshakes after `accessControl.json` + `conn.open` authorization.
  - **Cloudflare Workers:** `WebSocketPair` returning `101` + Hibernation-compatible stateless `ACTOR_EVT_SRV` dispatch and Durable Object `sideChannel` bridge.
- Test origins, subprotocols, auth rejection before upgrade, multiplexed RPC frames, `emit` fan-out across connections, `setSession` persistence, `close(code, reason)`, and dedicated `ACTOR_STREAM_BIDI` backpressure on both Bun and `workerd`.

### Phase 3 — Typed RPC Client & Transport Negotiation (`endgo/rpc`)

> **Status (2026-12-17): Implemented.** Typed client/server over HTTP,
> multiplexed WebSocket frames, and internal invocation. The route
> **manifest is the contract**: `InferAppRoutes<TApp>` extraction from an
> app type is still open, so callers declare the manifest explicitly
> rather than deriving it from `typeof app`.

- **Files:** `src/rpc/client.ts`, `src/rpc/types.ts`, `src/rpc/transport-http.ts`, `src/rpc/transport-ws.ts`, `src/rpc/index.ts`.
- Extract a typed route manifest from `endGO` / `defineEndpoint` (`InferAppRoutes<TApp>`).
- Ship `createRpcClient<typeof app>({ url, transport: 'http' | 'ws' | 'auto', ... })`:
  - Unary calls work over HTTP or multiplexed WebSocket frames transparently.
  - Dedicated/streaming calls (`ACTOR_STREAM_BIDI`) negotiate a dedicated stream per `StreamPolicy`.
  - Carries typed `params`, `input`, `output`, `AbortSignal`, canary headers, and structured error codes.
- Add compile-time type tests and runtime tests over both Bun HTTP/WS and `workerd`.

### Phase 4 — Unified `endgo/mcp` Core & Authoring (Meta-MCP Phases 2–3)

> **Status (2026-12-17): Catalog seam only.** `endgo/mcp` provides the
> descriptor/provider/transform interfaces, hidden-means-uncallable
> enforcement, and event binding — and no wire server. The rest of this
> phase is gated on the parked meta-MCP decisions **D1, D2, D4, D5, D8,
> and D9**; nothing here should be built past the seam until those are
> decided. The `stdio` transport is unscheduled.

- **Files:** `src/mcp/index.ts`, `src/mcp/catalog.ts`, `src/mcp/wire.ts`, `src/mcp/schema.ts`, `src/mcp/providers.ts`, `src/mcp/transforms.ts`.
- Build `createMcp({ name, version, policy })`, `defineTool()`, zero-dep `t` schema builder (`~standard.validate` + `~standard.jsonSchema`), `McpProvider` (inline, filesystem, endpoint `mcp: true`), and `McpTransform` (incl. `bind()` and hidden-means-uncallable).
- Execute every `tools/call` through the SDEP `ACTOR_EVT_SRV` pipeline (`ctx.invoke()`) and `evaluateMcpAccess()`.
- Ship MCP 2026-07-28 Streamable HTTP (`server/discover`, `tools/list`, `tools/call`, batching) and port `examples/mcp-hello-world/` to delete its hand-rolled JSON-RPC switch.

### Phase 5 — Providers, Code-First SDK, & Rollout Parity (Meta-MCP Phases 4–6)

> **Status (2026-12-17): Not started; gated** on the parked meta-MCP
> decisions **D3, D6, and D7**. Open question carried with this phase:
> whether the `endgo` CLI item below displaces, or is displaced by, the
> meta-MCP plan's own tooling — unresolved, so no CLI surface is built
> until that is settled.

- OpenAPI provider (`openApiProvider` + `RouteMap` + `mcp.overlay.json`, tested against BetaBug fixture).
- Resources, prompts, `input_required` continuations, and `ctx.mcp.call()`.
- Per-caller Code-First SDK facade (`/mcp/sdk.js` + `/mcp/sdk.d.ts`) and `mcp.mount()` / `mountMcpUpstream()`.
- `endgo` CLI (`endgo mcp inspect|call|curate|build`).

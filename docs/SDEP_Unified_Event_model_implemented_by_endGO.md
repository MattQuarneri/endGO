# SDEP Unified Event Model (Implemented by `endGO`)

**Status:** Canonical SDEP v0.2 handler model — implemented in `endGO`
(core + `endgo/ws` + `endgo/rpc` + `endgo/mcp` catalog seam)  
**Date:** December 15, 2026; canonical/implemented status updated
December 17, 2026  
**Sponsor:** endGO Engineering Team @ MENTIC Cognitive Systems  
**Applies To:** SDEP (`application/sdep`); supersedes the v0.1 handler
model in the [Spec](./SDEP%20Spec.md) and [RCF](./SDEP%20RCF.md) where
they conflict

> **Canonical-model decision (2026-12-17):** This Unified Event Model is
> the canonical, ultimate handler model for SDEP. `ACTOR_EVT_SRV` is the
> core and the default; `REQ_RES`, `REQ_CTX_RES`, and `ACTOR_PAY_SRV` are
> legacy unary execution bindings/adapters onto that core, and
> `ACTOR_STREAM_BIDI` is stream-pinned. Implementation status in `endGO`
> is summarized in §7; the phased record is the
> [implementation plan](./unified-sdep-event-plan.md).

---

## 1. Abstract & Architectural Philosophy

This specification defines the canonical handler model of the **Service Deployment & Execution Protocol (SDEP)**: a **Unified Event Model** that subsumes the original unary request–response handlers as bindings onto one event core, capable of serving **HTTP/1.1, WebSockets, HTTP/2 (gRPC), and HTTP/3 (QUIC)** through a single functional programming paradigm.

In the `endGO` reference implementation, the server operates on a **Functional Core, Imperative Shell** architecture:
* **The Imperative Shell (`endGO` Runtime):** Owns TCP/QUIC sockets, TLS termination, wire framing, flow control, connection/session lifecycles, and lazy-loading of function artifacts from buckets or mounted storage.
* **The Functional Core (Deployed Services):** Pure, stateless logical functions that receive normalized events and host context, and return declarative effects.

By keeping wire framing and socket pointers out of user logic, services remain transport-agnostic, trivially testable, scale-to-zero capable, and hot-swappable between individual messages on live connections.

---

## 2. Execution Modes & Handler Signatures

SDEP has five signatures. `ACTOR_EVT_SRV` is the core and the default.
The three v0.1 unary contracts (`REQ_RES`, `REQ_CTX_RES`, `ACTOR_PAY_SRV`)
are legacy execution bindings/adapters onto that core: the runtime
normalizes the call into an `Event`, invokes the handler, and turns its
`Response` into the `reply` effect — they are not separate dispatch
pipelines. `ACTOR_STREAM_BIDI` is the stream-pinned mode for dedicated
bidirectional streams.

| SDEP Signature | Canonical Entry Point | Execution Model | Best Used For |
| :--- | :--- | :--- | :--- |
| **`ACTOR_EVT_SRV`** | `handle(actor: Requestor, evt: Event, ctx: ServerContext) -> list<Effect>` | **Stateless Event Mode (Core/Default).** `endGO` holds the socket and invokes the function per logical event. | HTTP/1.1, WebSockets, chat, notifications, sporadic RPCs, MCP operations, and lazy-loaded FaaS. |
| **`REQ_RES`** | `handle(req: Request) -> Response` | **Unary binding** onto `ACTOR_EVT_SRV`. | Pure, stateless transforms, proxies, and webhooks. |
| **`REQ_CTX_RES`** | `handle(req: Request, ctx: ServerContext) -> Response` | **Unary binding** onto `ACTOR_EVT_SRV`. | Standard APIs needing secrets, KV state, or logging. |
| **`ACTOR_PAY_SRV`** | `handle(actor: Requestor, payload: bytes, srv: Server) -> Response` | **Unary binding** onto `ACTOR_EVT_SRV`; the verified actor stays outside the caller-controlled payload. | Authenticated domain RPCs where the gateway handles auth and framing. |
| **`ACTOR_STREAM_BIDI`** | `handle(actor: Requestor, in: Stream<Message>, ctx: ServerContext) -> Stream<Message>` | **Stream-Pinned Mode (Opt-in).** `endGO` invokes the function once on `stream.open` and pipes messages directly. | High-frequency gRPC/QUIC streams (audio, telemetry, bulk data) requiring native backpressure. |

### 2.1 The Unified `Event` Envelope
Under `ACTOR_EVT_SRV`, all transport inputs—including HTTP/1.1 requests—are normalized into a single `Event` record. Wire-level frames (WebSocket fragmentation, `PING`/`PONG`, HTTP/2 `WINDOW_UPDATE`) are handled exclusively by `endGO` and never leak into the handler.

```wit
record event {
  id: string,                          // Unique event or correlation ID
  kind: event-kind,                    // http.request | conn.open | msg.received | conn.close
  transport: string,                   // http1 | ws | grpc | http3
  route_key: string,                   // Resolved path or operation (e.g., "/chat/send")
  headers: list<tuple<string, string>>,
  payload: list<u8>,                   // Complete, reassembled logical message body
}
```

### 2.2 Declarative `Effect` Return Values
Instead of mutating sockets directly, `ACTOR_EVT_SRV` handlers return zero, one, or many `Effect` intents for `endGO` to execute atomically:

```wit
variant effect {
  reply(list<u8>),                     // Send payload back to the originating caller/request
  emit(emit-target, list<u8>),         // Push payload to another connection, session, or topic
  set-session(list<tuple<string, list<u8>>>), // Patch durable session state held by the runtime
  close(u16, string),                  // Cleanly terminate the connection or stream with code/reason
}
```

* **HTTP/1.1 Mapping:** An HTTP request arrives as `kind: http.request`. The first `reply` effect fulfills the HTTP response.
* **WebSocket / Stream Mapping:** A single `msg.received` event may return `0` effects (ack/state update), `1` `reply` effect (RPC), or `N` `emit`/`reply` effects (fan-out/pub-sub).

---

## 3. Envelope-Based Routing & Granularity

To allow developers to choose their preferred level of modularity without forcing `endGO` to parse arbitrary business payloads, routing follows the **Thin Envelope Rule**: the runtime inspects only the connection path and a lightweight routing key (extracted according to the SDEP `SHAPE`, such as `std:http-v1`, `std:json-rpc`, `std:cloudevents`, or `vendor:endgo-v1`).

Developers register handlers along a granularity spectrum:

| Granularity | Registered Path Pattern | Runtime Dispatch Behavior |
| :--- | :--- | :--- |
| **Coarse (Catch-all)** | `/chat/*` | Routes all lifecycle and message events (`conn.open`, `msg.received`, `conn.close`) to a single handler. |
| **Lifecycle-Split** | `/chat/$connect`<br>`/chat/$message`<br>`/chat/$disconnect` | Separates handshake/auth from message processing so `$message` can lazy-load independently. |
| **Fine-Grained (RPC)** | `/chat/send`<br>`/chat/typing` | Extracts the envelope `op`/`method` and dispatches directly to a dedicated micro-function. |

**Resolution Order:** `endGO` matches the most specific registered path first (e.g., `/chat/send`), falling back to lifecycle hooks (`$message`) and finally to the nearest parent wildcard (`/chat/*`).

---

## 4. Standardized Enriched `ServerContext`

To preserve function purity and SDEP portability across cloud vendors, `ServerContext` exposes **logical state scopes and host capabilities** while keeping physical infrastructure pointers (node affinity tables, socket descriptors, backing store URIs) completely opaque inside the runtime.

### 4.1 Core & Enriched Capabilities

| Capability | Logical Scope / Pointer | Standard API | Purpose |
| :--- | :--- | :--- | :--- |
| **`conn`** | Connection-local (Node-affine RAM) | `conn.id()`, `conn.get(k)`, `conn.set(k, v)`, `conn.del(k)` | Fast, ephemeral per-socket state (sequence numbers, local subscriptions). Zero network hops; discarded on close. |
| **`session`** | Reconnect-safe (Durable + Write-through) | `session.id()`, `session.get(k)` | Read-only view of durable user/session state (mutated via `SetSession` effects). Survives reconnects across nodes. |
| **`cache`** *(Enriched)* | Standardized Cache Pointer | `cache.get(k)`, `cache.set(k, v, ttl, tags)`, `cache.del(k)`, `cache.invalidate(tag)` | Standardized high-speed cache API backed by local node RAM with optional cluster write-through/invalidation. Entries carry the `tags` given at `set` time; `invalidate(tag)` deletes every entry carrying that tag. |
| **`side_channel`** *(Enriched)* | Out-of-Band Mesh / Broker Pointer | `side_channel.publish(topic, msg)`, `side_channel.send(node_or_session, msg)`, `side_channel.rpc(target, req)` | Out-of-band control-plane and cross-node messaging channel. Used for cross-node `Emit` forwarding, distributed locks, and coordination without polluting the client data plane. |
| **`kv`** | Environment-scoped Store | `kv.get(k)`, `kv.set(k, v, ttl)`, `kv.del(k)` | Shared persistent key-value store scoped to `STAGE` or `LIVE`. |
| **`secrets`** | Environment-scoped Vault | `secrets.get(key)` | Scoped secret lookup. |
| **`invoke`** | Internal SDEP RPC | `invoke(service_path, payload)` | Service-to-service SDEP invocation with automatic trace propagation. |
| **`telemetry`** | Runtime Introspection | `log(level, msg, fields)`, `version()`, `env()`, `trace_id()` | Structured logging and metadata tagged with service path and `@timestamp`. |

### 4.2 Opaque Affinity & State Resolution in `endGO`
Inside `endGO`, the runtime maintains two internal pointer tables that are never exposed to user code:
1. **Affinity Pointer (`session_id -> node_id`):** Tracks which `endGO` node currently holds an active WebSocket or QUIC socket. When a handler on Node A returns `Emit(target_session, payload)` or calls `side_channel.send(...)`, `endGO` resolves the affinity pointer and forwards the payload over the internal side-channel to Node B.
2. **Cache/Store Pointer (`namespace -> store_uri`):** Binds `ctx.cache` and `ctx.session` to the configured backing store (e.g., local LRU + Redis/NATS/S3), allowing identical SDEP functions to run locally in development and distributed in production.

---

## 5. SDEP Protocol & Grammar Extensions

### 5.1 EBNF Updates
Extend `<handler_sig>` and add optional `AFFINITY` metadata to `DEPLOY` so runtimes can optimize edge routing for stateful or cache-heavy services:

```ebnf
<handler_sig>      ::= "REQ_RES"
                     | "REQ_CTX_RES"
                     | "ACTOR_PAY_SRV"
                     | "ACTOR_EVT_SRV"
                     | "ACTOR_STREAM_BIDI" ;

<deploy_stmt>      ::= "DEPLOY" <service_path>
                       "RUNTIME" <runtime_id>
                       "SIGNATURE" <handler_sig>
                       [ "SHAPE" <shape_id> ]
                       [ "AFFINITY" <affinity_mode> ]
                       "SOURCE" <artifact_ref>
                       "TO" <env_target>
                       "FLOW" <flow_strategy>
                       [ "VERSION" <timestamp> ]
                       [ <health_clause> ]
                       [ <guard_clause> ]
                       [ "FORCE" ] ;

<affinity_mode>    ::= "NONE" | "SESSION" | "REQUESTOR" ;
```

### 5.2 Capability Discovery (`META CAPABILITIES`)
Servers implementing this model advertise their supported signatures, all eight enriched `ServerContext` extensions, and the execution-binding fields from [SDEP extensions](./SDEP%20extensions.md) (`actor_policies`, `payload_encodings`, `host_interface_versions`). Capability lists are host-configurable — a server advertises only what it actually supports — and every service `META` response carries its effective per-version `bindings`:

```json
{
  "status": "OK",
  "command": "META",
  "sdep_version": "0.2",
  "vendor": "endgo",
  "runtimes": ["wasm", "go1.23", "node22", "python3.12"],
  "signatures": [
    "REQ_RES", "REQ_CTX_RES", "ACTOR_PAY_SRV",
    "ACTOR_EVT_SRV", "ACTOR_STREAM_BIDI"
  ],
  "context_extensions": [
    "conn", "session", "cache", "side_channel",
    "kv", "secrets", "invoke", "telemetry"
  ],
  "actor_policies": ["verified-profile", "service", "public"],
  "payload_encodings": ["application/json", "application/octet-stream"],
  "host_interface_versions": ["sdep-host-v1"],
  "shapes": {
    "default": "vendor:endgo-v1",
    "supported": ["vendor:endgo-v1", "std:http-v1", "std:json-rpc", "std:cloudevents"]
  }
}
```

### 5.3 Rollout & Rollback Semantics for Long-Lived Connections
* **Stateless Event Mode (`ACTOR_EVT_SRV`):** Traffic shifts (`ROLLED`, `ROUTE`, `ROLLBACK`) apply **per-event** by default, enabling zero-downtime hot-swapping on live WebSocket connections. If `ROUTE ... BY REQUESTOR` is active, all events for a given requestor remain pinned to their assigned `@timestamp` revision.
* **Stream-Pinned Mode (`ACTOR_STREAM_BIDI`):** Traffic shifts apply **per-connection/stream**. Existing streams remain pinned to their starting `@timestamp` until they close naturally or reach the server's configured drain timeout; new streams route to the updated revision.

---

## 6. End-to-End `endGO` Example

```sql
-- 1. Deploy a fine-grained, stateless WebSocket/HTTP event handler
DEPLOY /chat/send
  RUNTIME wasm
  SIGNATURE ACTOR_EVT_SRV
  SHAPE std:json-rpc
  AFFINITY SESSION
  SOURCE s3://endgo-functions/chat-send-v2.wasm
  TO STAGE
  FLOW IMMEDIATE;

-- 2. Deploy a high-throughput, stream-pinned gRPC/QUIC audio handler
DEPLOY /voice/stream
  RUNTIME go1.23
  SIGNATURE ACTOR_STREAM_BIDI
  SHAPE vendor:endgo-v1
  AFFINITY SESSION
  SOURCE s3://endgo-functions/voice-stream.so
  TO STAGE
  FLOW IMMEDIATE;

-- 3. Promote the event handler to LIVE with a guarded rollout pinned by Requestor
PROMOTE /chat/send@2026-12-15T12:00:00Z
  TO LIVE
  FLOW ROLLED(STEP 20%, INTERVAL 5m)
  HEALTH (INTERVAL 10s, TIMEOUT 2s, FAILURES 3)
  GUARD (ERROR_RATE < 1%, LATENCY(p99) < 100ms)
  ON_BREACH ROLLBACK;
```

---

## 7. Implementation Status in `endGO` (2026-12-17)

Implemented:

* **SDEP control plane** (`endgo/sdep`, first slice checked in at
  `905eaa9c`): grammar incl. `SHAPE`/`AFFINITY` and all five signatures,
  flow control, `META` (incl. effective per-version `bindings`), guards,
  subscriptions. One guard breach emits both `GUARD_BREACHED` (lifecycle
  channel) and `GUARD_TRIGGERED` (alert channel) with identical details.
* **Unified core**: canonical types/effects/context/envelope router
  (`src/types.ts`, `src/effects.ts`, `src/context.ts`,
  `src/routers/envelope.ts`, `src/unified.ts`), with
  `defineEndpoint({ signature, streamPolicy, mcp, input, output,
  eventHandler, streamHandler })` as the authoring surface and the three
  unary signatures as bindings onto the `ACTOR_EVT_SRV` core.
* **`endgo/ws`**: portable stream multiplexer, `StreamPolicy` evaluation,
  frame codec, and Bun/Cloudflare adapter seams.
* **`endgo/rpc`**: typed client/server over HTTP, WebSocket, and internal
  invocation, against a route manifest.
* **`endgo/mcp`**: catalog seam only — descriptor/provider/transform
  interfaces, hidden-means-uncallable enforcement, and event binding.
  The meta-MCP decisions D1–D9 remain parked; there is no MCP wire server
  yet.

Deferred: polyglot artifact fetching/execution, real webhook HTTP
delivery, persistent storage for control-plane state, and the
execution-binding manifest grammar (see
[SDEP extensions](./SDEP%20extensions.md)).

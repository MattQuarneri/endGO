# RFC Extension: SDEP Unified Event Model (Implemented by `endGO`)

**Status:** Draft Specification (SDEP v0.2 Extension)  
**Date:** December 15, 2026  
**Sponsor:** endGO Engineering Team @ MENTIC Cognitive Systems  
**Applies To:** SDEP v0.1 (`application/sdep`)  

---

## 1. Abstract & Architectural Philosophy

This specification extends the **Service Deployment & Execution Protocol (SDEP)** from unary request–response handlers to a **Unified Event Model** capable of serving **HTTP/1.1, WebSockets, HTTP/2 (gRPC), and HTTP/3 (QUIC)** through a single functional programming paradigm.

In the `endGO` reference implementation, the server operates on a **Functional Core, Imperative Shell** architecture:
* **The Imperative Shell (`endGO` Runtime):** Owns TCP/QUIC sockets, TLS termination, wire framing, flow control, connection/session lifecycles, and lazy-loading of function artifacts from buckets or mounted storage.
* **The Functional Core (Deployed Services):** Pure, stateless logical functions that receive normalized events and host context, and return declarative effects.

By keeping wire framing and socket pointers out of user logic, services remain transport-agnostic, trivially testable, scale-to-zero capable, and hot-swappable between individual messages on live connections.

---

## 2. Execution Modes & Handler Signatures

SDEP v0.1 defines three unary contracts (`REQ_RES`, `REQ_CTX_RES`, `ACTOR_PAY_SRV`). To support full-duplex messaging and streaming without exposing transport-level frames, this extension introduces two additional signatures:

| SDEP Signature | Canonical Entry Point | Execution Model | Best Used For |
| :--- | :--- | :--- | :--- |
| **`ACTOR_EVT_SRV`** | `handle(actor: Requestor, evt: Event, ctx: ServerContext) -> list<Effect>` | **Stateless Event Mode (Default).** `endGO` holds the socket and invokes the function per logical event. | HTTP/1.1, WebSockets, chat, notifications, sporadic RPCs, and lazy-loaded FaaS. |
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
| **`conn`** | Connection-local (Node-affine RAM) | `conn.id()`, `conn.get(k)`, `conn.set(k, v)` | Fast, ephemeral per-socket state (sequence numbers, local subscriptions). Zero network hops; discarded on close. |
| **`session`** | Reconnect-safe (Durable + Write-through) | `session.id()`, `session.get(k)` | Read-only view of durable user/session state (mutated via `SetSession` effects). Survives reconnects across nodes. |
| **`cache`** *(Enriched)* | Standardized Cache Pointer | `cache.get(k)`, `cache.set(k, v, ttl)`, `cache.del(k)`, `cache.invalidate(tag)` | Standardized high-speed cache API backed by local node RAM with optional cluster write-through/invalidation. |
| **`side_channel`** *(Enriched)* | Out-of-Band Mesh / Broker Pointer | `side_channel.publish(topic, msg)`, `side_channel.send(node_or_session, msg)`, `side_channel.rpc(target, req)` | Out-of-band control-plane and cross-node messaging channel. Used for cross-node `Emit` forwarding, distributed locks, and coordination without polluting the client data plane. |
| **`kv`** | Environment-scoped Store | `kv.get(k)`, `kv.set(k, v, ttl)` | Shared persistent key-value store scoped to `STAGE` or `LIVE`. |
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
Servers implementing this extension advertise their supported streaming signatures and enriched `ServerContext` extensions:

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
  "context_extensions": ["conn", "session", "cache", "side_channel"],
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
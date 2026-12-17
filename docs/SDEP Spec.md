> **Status / canonical model (2026-12-17):** The SDEP v0.2
> [Unified Event Model](./SDEP_Unified_Event_model_implemented_by_endGO.md)
> is the canonical, ultimate handler model for SDEP; where this document's
> original v0.1 text conflicts with it, the Unified Event Model wins. There
> are five handler signatures. `ACTOR_EVT_SRV` — `(actor, event, ctx) ->
> Effect[]` — is the core and the default. `REQ_RES`, `REQ_CTX_RES`, and
> `ACTOR_PAY_SRV` are unary execution bindings/adapters onto that core, not
> separate dispatch pipelines. `ACTOR_STREAM_BIDI` is the stream-pinned
> mode for dedicated bidirectional streams. SDEP is implemented in `endGO`:
> the first slice (control plane, wire handler, META, guards) was checked
> in at `905eaa9c`, and the unified core (types/effects/context/envelope
> router, `endgo/ws`, `endgo/rpc`, and the `endgo/mcp` catalog seam) is
> implemented on top of it. See the
> [Unified Event Model](./SDEP_Unified_Event_model_implemented_by_endGO.md),
> the [implementation plan](./unified-sdep-event-plan.md), and the
> [implementation notes](./sdep.implementation.md).

SDEP models service lifecycle management as a declarative, SQL-like command language. Every mutation produces an immutable, timestamp-versioned revision, and every endpoint can be inspected through the same grammar using `META`.

## Core Protocol Verbs

| Verb | Purpose | Target Scope |
| --- | --- | --- |
| **`DEPLOY`** | Register and provision a polyglot handler | `STAGE` or `LIVE` |
| **`PROMOTE`** | Move a verified timestamp version from `STAGE` to `LIVE` | `LIVE` |
| **`ROUTE`** | Attach or update a flow controller (A/B splits, weighted routing) | `STAGE` or `LIVE` |
| **`ROLLBACK`** | Revert active traffic to a previous timestamp version | `STAGE` or `LIVE` |
| **`DROP`** | Decommission an endpoint or purge a specific timestamp version | Endpoint or Version |
| **`META`** | Query change history, active flow state, throughput, and latency | Endpoint or Version |

---

## Formal Grammar (EBNF)

```ebnf
<statement>       ::= <deploy_stmt>
                    | <promote_stmt>
                    | <route_stmt>
                    | <rollback_stmt>
                    | <drop_stmt>
                    | <meta_stmt> ;

/* 1. DEPLOY */
<deploy_stmt>     ::= "DEPLOY" <service_path>
                      "RUNTIME" <runtime_id>
                      "SIGNATURE" <handler_sig>
                      [ "SHAPE" <shape_id> ]
                      [ "AFFINITY" <affinity_mode> ]
                      "SOURCE" <artifact_ref>
                      "TO" <env_target>
                      "FLOW" <flow_strategy>
                      [ "VERSION" <timestamp> ] ;

/* 2. PROMOTE */
<promote_stmt>    ::= "PROMOTE" <service_path> "@" <timestamp>
                      "TO" "LIVE"
                      "FLOW" <flow_strategy> ;

/* 3. ROUTE (Flow Controller / A-B Testing) */
<route_stmt>      ::= "ROUTE" <service_path> "IN" <env_target>
                      "SPLIT" <route_rule> { "," <route_rule> }
                      [ "BY" <split_key> ] ;

<route_rule>      ::= "@" <timestamp> "WEIGHT" <percentage> ;
<split_key>       ::= "REQUESTOR" | "HEADER" "(" <string> ")" | "RANDOM" ;

/* 4. ROLLBACK */
<rollback_stmt>   ::= "ROLLBACK" <service_path> "IN" <env_target>
                      "TO" ( "@" <timestamp> | "PREVIOUS" )
                      "FLOW" <flow_strategy> ;

/* 5. DROP */
<drop_stmt>       ::= "DROP" <service_path> [ "@" <timestamp> ]
                      [ "IN" <env_target> ] ;

/* 6. META */
<meta_stmt>       ::= "META" "CAPABILITIES"
                    | "META" <meta_metric> { "," <meta_metric> }
                      "FOR" <service_path> [ "@" <timestamp> ]
                      [ "IN" <env_target> ]
                      [ "WINDOW" <duration> ] ;

<meta_metric>     ::= "HISTORY"
                    | "THROUGHPUT"
                    | "LATENCY" [ "(" <percentile_list> ")" ]
                    | "FLOW"
                    | "ALL" ;

/* Primitives & Contracts */
<env_target>      ::= "STAGE" | "LIVE" ;

<flow_strategy>   ::= "IMMEDIATE"
                    | "ROLLED" "(" "STEP" <percentage> "," "INTERVAL" <duration> ")"
                    | "DELAYED" "(" ( <duration> | <timestamp> ) ")" ;

<handler_sig>     ::= "REQ_RES"          /* unary binding: Request -> Response */
                    | "REQ_CTX_RES"      /* unary binding: Request, ServerContext -> Response */
                    | "ACTOR_PAY_SRV"    /* unary binding: Requestor, Payload, Server -> Response */
                    | "ACTOR_EVT_SRV"    /* core/default: Requestor, Event, ServerContext -> Effect[] */
                    | "ACTOR_STREAM_BIDI" ; /* stream-pinned: Requestor, Stream<Message>, ServerContext -> Stream<Message> */

<shape_id>        ::= ( "vendor" | "std" ) ":" <ident> ;
<affinity_mode>   ::= "NONE" | "SESSION" | "REQUESTOR" ;

<service_path>    ::= "/" <ident> { "/" <ident> } ;
<runtime_id>      ::= "wasm" | "python3.12" | "node22" | "go1.23" | <ident> ;
<timestamp>       ::= <iso8601_utc> ;    /* e.g., 2026-12-12T08:50:00Z */
<duration>        ::= <integer> ( "s" | "m" | "h" | "d" ) ;
<percentage>      ::= <integer> "%" ;    /* 0% to 100% */
<percentile_list> ::= "p50" | "p95" | "p99" { "," ( "p50" | "p95" | "p99" ) } ;

```

---

## Protocol Examples

```sql
-- 1. Deploy a new polyglot handler to STAGE immediately
DEPLOY /payments/charge
  RUNTIME wasm
  SIGNATURE ACTOR_PAY_SRV
  SOURCE sha256:9f86d081884c7d659a2feaa0c55ad015
  TO STAGE
  FLOW IMMEDIATE;
-- Server returns: OK @2026-12-12T08:50:00Z

-- 2. Promote that exact timestamped version to LIVE with a gradual rollout
PROMOTE /payments/charge@2026-12-12T08:50:00Z
  TO LIVE
  FLOW ROLLED(STEP 10%, INTERVAL 5m);

-- 3. Run an A/B test in LIVE, pinning traffic by Requestor identity
ROUTE /payments/charge IN LIVE
  SPLIT @2026-12-10T14:00:00Z WEIGHT 80%,
        @2026-12-12T08:50:00Z WEIGHT 20%
  BY REQUESTOR;

-- 4. Schedule a delayed cutover for a maintenance window
DEPLOY /reports/export
  RUNTIME python3.12
  SIGNATURE REQ_CTX_RES
  SOURCE s3://builds/export-v4.zip
  TO LIVE
  FLOW DELAYED(2026-12-13T00:00:00Z);

-- 5. Inspect change history, throughput, and tail latency
META HISTORY, THROUGHPUT, LATENCY(p50, p95, p99)
  FOR /payments/charge
  IN LIVE
  WINDOW 1h;

```

---

## Key Semantic Rules

* **Timestamp Versioning:** If `VERSION` is omitted on `DEPLOY`, the server assigns an authoritative UTC timestamp (`@YYYY-MM-DDTHH:MM:SSZ`) upon commit. Versions are strictly immutable—re-deploying identical code creates a new timestamp so `META HISTORY` remains a complete audit log.
* **Flow Control Guarantees:**
* `IMMEDIATE` swaps the active pointer atomically on commit.
* `ROLLED` shifts traffic incrementally; if error rates breach a runtime threshold, the flow controller halts progression automatically.
* `DELAYED` provisions and warms the handler in the target environment, then activates routing at the specified duration or UTC timestamp.


* **Signature Binding:** Declaring `SIGNATURE` at `DEPLOY` time lets the SDEP runtime validate the polyglot handler's entry point before accepting traffic—preventing runtime mismatches between contracts. The three unary signatures (`REQ_RES`, `REQ_CTX_RES`, `ACTOR_PAY_SRV`) are execution bindings/adapters onto the `ACTOR_EVT_SRV` core: the runtime normalizes the call into an `Event`, and the handler's `Response` becomes the `reply` effect. `ACTOR_STREAM_BIDI` handlers are pinned to their stream for its lifetime (see the Unified Event Model §5.3).


## 1. Wire Format & `META` Response Schema

SDEP runs over **HTTP/2 or HTTP/3** using a single control endpoint (`POST /v1/sdep`) with `Content-Type: application/sdep` for raw grammar statements. This keeps the protocol firewall-friendly and curl-testable while supporting multiplexing.

### Request & Response Envelope

```http
POST /v1/sdep HTTP/2
Host: control.sdep.internal
Authorization: Bearer <token>
Content-Type: application/sdep
Idempotency-Key: 7c9e6679-7425-40de-944b-e07fc1f90ae7

META HISTORY, THROUGHPUT, LATENCY(p50, p95, p99), FLOW
  FOR /payments/charge IN LIVE WINDOW 1h;

```

Every SDEP response returns a uniform JSON envelope:

```json
{
  "status": "OK",
  "command": "META",
  "service": "/payments/charge",
  "environment": "LIVE",
  "timestamp": "2026-12-12T09:05:00Z",
  "data": {
    "flow": {
      "strategy": "ROLLED",
      "state": "IN_PROGRESS",
      "split_by": "REQUESTOR",
      "routes": [
        { "version": "@2026-12-10T14:00:00Z", "weight": 80 },
        { "version": "@2026-12-12T08:50:00Z", "weight": 20 }
      ]
    },
    "throughput": {
      "window": "1h",
      "requests_total": 142800,
      "rps_avg": 39.67,
      "error_rate_pct": 0.04
    },
    "latency_ms": {
      "window": "1h",
      "p50": 14.2,
      "p95": 41.8,
      "p99": 89.5
    },
    "history": [
      {
        "version": "@2026-12-12T08:50:00Z",
        "action": "PROMOTE",
        "actor": "ci-bot@company.com",
        "runtime": "wasm",
        "signature": "ACTOR_PAY_SRV",
        "source": "sha256:9f86d081884c7d659a2feaa0c55ad015"
      }
    ]
  }
}

```

### Capability Discovery (`META CAPABILITIES`)

Clients inspect a server's supported runtimes, signatures, context
extensions, and shapes before deploying. Capability lists are
host-configurable; the `endGO` defaults are:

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

Every `META` response for a service also carries its effective per-version
`bindings` (version, runtime, signature, shape, affinity, source,
environments, and whether a handler is bound).

---

## 2. Automated Rollback, Thresholds & Health Checks

To make `ROLLED` and `IMMEDIATE` deployments self-healing, extend `DEPLOY` and `PROMOTE` with optional `HEALTH` and `GUARD` clauses.

### Grammar Extension (EBNF)

```ebnf
<deploy_stmt>     ::= ... [ <health_clause> ] [ <guard_clause> ] ;
<promote_stmt>    ::= ... [ <health_clause> ] [ <guard_clause> ] ;

<health_clause>   ::= "HEALTH" "("
                        "INTERVAL" <duration> ","
                        "TIMEOUT" <duration> ","
                        "FAILURES" <integer>
                      ")" ;

<guard_clause>    ::= "GUARD" "(" <threshold_rule> { "," <threshold_rule> } ")"
                      "ON_BREACH" <breach_action> ;

<threshold_rule>  ::= "ERROR_RATE" "<" <percentage>
                    | "LATENCY" "(" <percentile> ")" "<" <duration_ms> ;

<breach_action>   ::= "ROLLBACK" | "PAUSE" | "NOTIFY" ;

```

### Example

```sql
PROMOTE /payments/charge@2026-12-12T08:50:00Z
  TO LIVE
  FLOW ROLLED(STEP 10%, INTERVAL 5m)
  HEALTH (INTERVAL 10s, TIMEOUT 2s, FAILURES 3)
  GUARD (ERROR_RATE < 1%, LATENCY(p99) < 250ms)
  ON_BREACH ROLLBACK;

```

* **`HEALTH`:** Runs synthetic readiness/liveness probes against the handler's reserved health hook before shifting each traffic step.
* **`GUARD`:** Evaluates live telemetry from the `META` pipeline at the end of every `ROLLED` interval.
* **`ON_BREACH`:** `ROLLBACK` atomically reverts the flow controller to the prior stable timestamp; `PAUSE` freezes the current traffic split for manual inspection.

---

## 3. Pub/Sub & Webhook Subscriptions

External systems (CI/CD, Slack, audit logs, dashboards) can subscribe to lifecycle mutations using two new verbs: `SUBSCRIBE` and `UNSUBSCRIBE`.

### Grammar Extension (EBNF)

```ebnf
<subscribe_stmt>   ::= "SUBSCRIBE" <event_list>
                       "FOR" ( <service_path> | "*" )
                       [ "IN" <env_target> ]
                       "TO" <webhook_url>
                       [ "SECRET" <secret_ref> ] ;

<unsubscribe_stmt> ::= "UNSUBSCRIBE" <subscription_id> ;

<event_list>       ::= <event_type> { "," <event_type> } | "ALL" ;
<event_type>       ::= "DEPLOYED" | "PROMOTED" | "ROUTED"
                     | "ROLLED_BACK" | "GUARD_BREACHED" | "DROPPED" ;

```

### Example

```sql
SUBSCRIBE PROMOTED, ROLLED_BACK, GUARD_BREACHED
  FOR /payments/*
  IN LIVE
  TO "https://hooks.company.com/sdep-events"
  SECRET vault://sdep/webhook-hmac-key;

```

### Webhook Delivery Contract

* **Security:** Every POST includes `X-SDEP-Signature: sha256=<hmac>` computed over the raw body plus `X-SDEP-Timestamp` to prevent replay attacks.
* **Reliability:** At-least-once delivery with exponential backoff and a unique `event_id` for consumer idempotency.
* **`GUARD_BREACHED` vs `GUARD_TRIGGERED`:** One guard breach emits **both** names — `GUARD_BREACHED` on the lifecycle channel (this section) and `GUARD_TRIGGERED` on the alert channel (RCF §6) — with identical `details`. They are two channel views of the same breach, not two breaches; subscribing to both channels delivers both.

```json
{
  "event_id": "evt_01JFC9X2K8M4Q",
  "event_type": "GUARD_BREACHED",
  "occurred_at": "2026-12-12T09:10:02Z",
  "service": "/payments/charge",
  "environment": "LIVE",
  "version": "@2026-12-12T08:50:00Z",
  "details": {
    "rule": "LATENCY(p99) < 250ms",
    "observed": "312ms",
    "action_taken": "ROLLBACK",
    "reverted_to": "@2026-12-10T14:00:00Z"
  }
}

```

---

## 4. Polyglot Handler ABI & `ServerContext`

To support Wasm, Python, Node, and Go without tying SDEP to one language's memory model, define a canonical interface (modeled on **WIT / Protobuf** types) that each language SDK binds to natively.

### Core Data Types

```wit
record request {
  id: string,
  method: string,
  path: string,
  headers: list<tuple<string, string>>,
  query: list<tuple<string, string>>,
  body: list<u8>,
}

record response {
  status: u16,
  headers: list<tuple<string, string>>,
  body: list<u8>,
}

record requestor {
  subject: string,          // Verified user/service ID
  tenant: option<string>,
  scopes: list<string>,
  claims: list<tuple<string, string>>,
}

```

### `ServerContext` / `Server` Host Capabilities

The runtime injects `ServerContext` (or `Server`) as a host-provided object so polyglot handlers never manage raw sockets or credentials directly:

| Capability | Method | Purpose |
| --- | --- | --- |
| **Connection** (`conn`) | `conn.id()`, `conn.get(k)`, `conn.set(k, v)`, `conn.del(k)` | Ephemeral per-connection state; discarded on close |
| **Session** (`session`) | `session.id()`, `session.get(k)` | Reconnect-safe read view; mutated via `setSession` effects |
| **Cache** (`cache`) | `cache.get(k)`, `cache.set(k, v, ttl, tags)`, `cache.del(k)`, `cache.invalidate(tag)` | TTL cache; `invalidate(tag)` deletes every entry carrying that tag |
| **Side channel** (`side_channel`) | `side_channel.publish(topic, msg)`, `side_channel.send(target, msg)`, `side_channel.rpc(target, req)` | Out-of-band cross-node messaging and `emit` forwarding |
| **Telemetry** | `log(level, msg, fields)` | Structured logs automatically tagged with service + `@timestamp` |
| **Secrets** | `secret(key) -> string` | Scoped secret lookup bound to `STAGE` or `LIVE` |
| **State / KV** | `kv_get(k)`, `kv_set(k, v, ttl)` | Fast, environment-isolated key-value store |
| **Service Call** | `invoke(path, req) -> res` | Internal SDEP-to-SDEP RPC with automatic trace propagation |
| **Metadata** | `version()`, `env()`, `trace_id()` | Runtime introspection for the currently executing handler |

### The Five Handler Signatures

Each language SDK exports one entry point matching the `SIGNATURE` declared at `DEPLOY` time, plus an optional `health()` hook. `ACTOR_EVT_SRV` is the canonical core and default; the three unary signatures are execution bindings/adapters onto it (the runtime normalizes the call into an `Event` and turns the returned `Response` into the `reply` effect), and `ACTOR_STREAM_BIDI` is stream-pinned:

| SDEP Signature | Canonical Entry Point | Best Used For |
| --- | --- | --- |
| **`ACTOR_EVT_SRV`** *(core/default)* | `handle(actor: Requestor, evt: Event, ctx: ServerContext) -> Effect[]` | HTTP, WebSockets, RPC, MCP operations, lazy-loaded FaaS — one event in, declarative effects out |
| **`REQ_RES`** *(unary binding)* | `handle(req: Request) -> Response` | Pure, stateless transforms, proxies, and webhooks |
| **`REQ_CTX_RES`** *(unary binding)* | `handle(req: Request, ctx: ServerContext) -> Response` | Standard APIs needing secrets, KV state, or logging |
| **`ACTOR_PAY_SRV`** *(unary binding)* | `handle(actor: Requestor, payload: bytes, srv: Server) -> Response` | Authenticated domain RPCs where the gateway handles auth and framing; the verified actor stays outside the caller-controlled payload |
| **`ACTOR_STREAM_BIDI`** *(stream-pinned)* | `handle(actor: Requestor, in: Stream<Message>, ctx: ServerContext) -> Stream<Message>` | High-frequency bidirectional streams needing native backpressure; pinned to the opening revision |
| **`HEALTH`** | `health() -> Response` | Optional health check endpoint for readiness and liveness probes |
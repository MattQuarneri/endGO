# RFC: Service Deployment & Execution Protocol (SDEP) v0.1

**Status:** Draft Specification

**Date:** December 12, 2026

**Sponsor:** endGO Engineering Team @ MENTIC cognitive systems

**Content-Type:** `application/sdep`

> **Status / canonical model (2026-12-17):** The SDEP v0.2
> [Unified Event Model](./SDEP_Unified_Event_model_implemented_by_endGO.md)
> is the canonical, ultimate handler model for SDEP; where this v0.1 RFC's
> original text conflicts with it, the Unified Event Model wins. There are
> five handler signatures. `ACTOR_EVT_SRV` — `(actor, event, ctx) ->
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

---

## Abstract

The **Service Deployment & Execution Protocol (SDEP)** is a lightweight, declarative wire protocol for provisioning, routing, observing, and decommissioning polyglot API endpoint handlers. Whereas REST, gRPC, and GraphQL act as the DML (Data Manipulation Language) for querying and mutating application state, SDEP serves as the **DDL (Data Definition Language)** for the services themselves.

SDEP is intentionally decoupled from any single runtime or binary ABI. Any web server, edge platform, or FaaS provider can implement SDEP over standard HTTP while retaining its own native handler types, while optionally advertising support for portable standard shapes.

---

## 1. Core Concepts

* **Immutable Timestamp Versioning:** Every `DEPLOY` produces an immutable revision identified by an authoritative UTC ISO-8601 timestamp (`@YYYY-MM-DDTHH:MM:SSZ`, with optional millisecond precision for tie-breaking). Re-deploying identical code creates a new timestamp so audit history remains complete.
* **Environments:** Every service path (e.g., `/payments/charge`) supports two isolated target environments: `STAGE` and `LIVE`.
* **Handler Signatures:** SDEP standardizes five logical endpoint contracts (v0.2 Unified Event Model). `ACTOR_EVT_SRV` is the core and default; the three unary signatures are execution bindings/adapters onto it, and `ACTOR_STREAM_BIDI` is stream-pinned:
* `ACTOR_EVT_SRV` *(core/default)*: `(Requestor, Event, ServerContext) -> Effect[]` — HTTP, WebSockets, RPC, and MCP operations as normalized events with declarative effects.
* `REQ_RES` *(unary binding)*: `(Request) -> Response` — Pure transforms, proxies, webhooks.
* `REQ_CTX_RES` *(unary binding)*: `(Request, ServerContext) -> Response` — Standard APIs requiring host-injected logging, secrets, or state.
* `ACTOR_PAY_SRV` *(unary binding)*: `(Requestor, Payload, Server) -> Response` — Authenticated domain RPCs where the gateway handles auth and framing; the verified actor stays outside the caller-controlled payload.
* `ACTOR_STREAM_BIDI` *(stream-pinned)*: `(Requestor, Stream<Message>, ServerContext) -> Stream<Message>` — High-frequency bidirectional streams, pinned to the opening revision.


* **Vendor-Native Shapes:** By default, the concrete structure of `Request`, `Requestor`, `Payload`, and `ServerContext` matches the implementing vendor's native types (`vendor:<id>`). Clients may optionally request a portable standard shape (`std:<id>`, e.g., `std:http-v1`) if supported by the server.

---

## 2. Wire Transport & Envelopes

SDEP operates over **HTTP/2 or HTTP/3** using a single control-plane endpoint.

* **Endpoint:** `POST /v1/sdep`
* **Request Headers:**
* `Content-Type: application/sdep`
* `Authorization: Bearer <token>`
* `Idempotency-Key: <uuid-or-ulid>` *(Required on all mutating verbs)*
* `If-Match: "<etag>"` *(Optional/Recommended on `ROUTE`)*


* **Response Headers:**
* `Content-Type: application/json`
* `ETag: "<flow-generation>"` *(Returned on `META FLOW` and mutating commands)*
* `X-SDEP-Idempotent-Replay: true` *(Included when serving a cached idempotent response)*



### Standard Success Envelope

```json
{
  "status": "OK",
  "command": "DEPLOY",
  "service": "/payments/charge",
  "environment": "STAGE",
  "version": "@2026-12-12T08:50:00Z",
  "timestamp": "2026-12-12T08:50:00Z",
  "data": {}
}

```

### Capability Discovery (`META CAPABILITIES`)

Clients inspect a server's supported runtimes, signatures, context extensions, and shapes before deploying. Capability lists are host-configurable; a server advertises only what it actually supports:

```json
{
  "status": "OK",
  "command": "META",
  "sdep_version": "0.2",
  "vendor": "acme-edge",
  "runtimes": ["node22", "python3.12", "wasm"],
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
    "default": "vendor:acme-v2",
    "supported": ["vendor:acme-v2", "std:http-v1", "std:json-rpc", "std:cloudevents"]
  }
}

```

---

## 3. Core Protocol Verbs

| Verb | Mutating | Purpose |
| --- | --- | --- |
| **`DEPLOY`** | Yes | Register and provision a polyglot handler artifact to `STAGE` or `LIVE`. |
| **`PROMOTE`** | Yes | Move a verified `@timestamp` version from `STAGE` to `LIVE`. |
| **`ROUTE`** | Yes | Attach or update weighted traffic splits (A/B testing) on the flow controller. |
| **`ROLLBACK`** | Yes | Preemptively revert active traffic to a prior `@timestamp` or `PREVIOUS`. |
| **`DROP`** | Yes | Decommission a service path or purge a specific `@timestamp` revision. |
| **`META`** | No | Query server capabilities, change history, active flow state, throughput, and latency. |
| **`SUBSCRIBE`** | Yes | Register a webhook for Lifecycle events, periodic `HEARTBEAT` metrics, or `ALERT` incidents. |
| **`UNSUBSCRIBE`** | Yes | Remove an active webhook subscription by ID. |

---

## 4. Consolidated Grammar (EBNF)

```ebnf
<statement>        ::= <deploy_stmt>
                     | <promote_stmt>
                     | <route_stmt>
                     | <rollback_stmt>
                     | <drop_stmt>
                     | <meta_stmt>
                     | <subscribe_stmt>
                     | <unsubscribe_stmt> ;

/* 1. DEPLOY */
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

/* 2. PROMOTE */
<promote_stmt>     ::= "PROMOTE" <service_path> "@" <timestamp>
                       "TO" "LIVE"
                       "FLOW" <flow_strategy>
                       [ <health_clause> ]
                       [ <guard_clause> ]
                       [ "FORCE" ] ;

/* 3. ROUTE */
<route_stmt>       ::= "ROUTE" <service_path> "IN" <env_target>
                       "SPLIT" <route_rule> { "," <route_rule> }
                       [ "BY" <split_key> ] ;

<route_rule>       ::= "@" <timestamp> "WEIGHT" <percentage> ;
<split_key>        ::= "REQUESTOR" | "HEADER" "(" <string> ")" | "RANDOM" ;

/* 4. ROLLBACK */
<rollback_stmt>    ::= "ROLLBACK" <service_path> "IN" <env_target>
                       "TO" ( "@" <timestamp> | "PREVIOUS" )
                       "FLOW" <flow_strategy> ;

/* 5. DROP */
<drop_stmt>        ::= "DROP" <service_path> [ "@" <timestamp> ]
                       [ "IN" <env_target> ] ;

/* 6. META */
<meta_stmt>        ::= "META" "CAPABILITIES"
                     | "META" <meta_metric> { "," <meta_metric> }
                       "FOR" <service_path> [ "@" <timestamp> ]
                       [ "IN" <env_target> ]
                       [ "WINDOW" <duration> ] ;

<meta_metric>      ::= "HISTORY"
                     | "THROUGHPUT"
                     | "LATENCY" [ "(" <percentile_list> ")" ]
                     | "FLOW"
                     | "ALL" ;

/* 7. SUBSCRIBE & UNSUBSCRIBE */
<subscribe_stmt>   ::= <sub_lifecycle> | <sub_heartbeat> | <sub_alert> ;

<sub_lifecycle>    ::= "SUBSCRIBE" <lifecycle_events>
                       "FOR" ( <service_path> | "*" )
                       [ "IN" <env_target> ]
                       "TO" <webhook_url>
                       [ "SECRET" <secret_ref> ] ;

<sub_heartbeat>    ::= "SUBSCRIBE" "HEARTBEAT"
                       "INTERVAL" <duration>
                       [ "METRICS" <meta_metric> { "," <meta_metric> } ]
                       "FOR" ( <service_path> | "*" )
                       [ "IN" <env_target> ]
                       "TO" <webhook_url>
                       [ "SECRET" <secret_ref> ] ;

<sub_alert>        ::= "SUBSCRIBE" "ALERT"
                       [ "(" <alert_events> ")" ]
                       "FOR" ( <service_path> | "*" )
                       [ "IN" <env_target> ]
                       "TO" <webhook_url>
                       [ "SECRET" <secret_ref> ] ;

<unsubscribe_stmt> ::= "UNSUBSCRIBE" <subscription_id> ;

/* Health & Guard Clauses */
<health_clause>    ::= "HEALTH" "("
                         "INTERVAL" <duration> ","
                         "TIMEOUT" <duration> ","
                         "FAILURES" <integer>
                       ")" ;

<guard_clause>     ::= "GUARD" "(" <threshold_rule> { "," <threshold_rule> } ")"
                       "ON_BREACH" <breach_action> ;

<threshold_rule>   ::= "ERROR_RATE" "<" <percentage>
                     | "LATENCY" "(" <percentile> ")" "<" <duration_ms> ;

<breach_action>    ::= "ROLLBACK" | "PAUSE" | "NOTIFY" ;

/* Primitives */
<env_target>       ::= "STAGE" | "LIVE" ;
<flow_strategy>    ::= "IMMEDIATE"
                     | "ROLLED" "(" "STEP" <percentage> "," "INTERVAL" <duration> ")"
                     | "DELAYED" "(" ( <duration> | <timestamp> ) ")" ;
<handler_sig>      ::= "REQ_RES" | "REQ_CTX_RES" | "ACTOR_PAY_SRV"
                     | "ACTOR_EVT_SRV" | "ACTOR_STREAM_BIDI" ;
<affinity_mode>    ::= "NONE" | "SESSION" | "REQUESTOR" ;
<shape_id>         ::= ( "vendor" | "std" ) ":" <ident> ;
<lifecycle_events> ::= <lifecycle_event> { "," <lifecycle_event> } | "ALL" ;
<lifecycle_event>  ::= "DEPLOYED" | "PROMOTED" | "ROUTED" | "ROLLED_BACK" | "GUARD_BREACHED" | "DROPPED" ;
<alert_events>     ::= <alert_event> { "," <alert_event> } | "ALL" ;
<alert_event>      ::= "POLICY_VIOLATION" | "GUARD_THREAT" | "GUARD_TRIGGERED" | "HEALTH_DEGRADED" ;
<service_path>     ::= "/" <ident> { "/" <ident> } ;
<timestamp>        ::= <iso8601_utc> ;
<duration>         ::= <integer> ( "s" | "m" | "h" | "d" ) ;
<duration_ms>      ::= <integer> "ms" ;
<percentage>       ::= <integer> "%" ;
<percentile_list>  ::= <percentile> { "," <percentile> } ;
<percentile>       ::= "p50" | "p95" | "p99" ;

```

---

## 5. Flow Control, Health Checks & Guards

* **`IMMEDIATE`:** Atomically swaps the active pointer in the target environment on commit.
* **`ROLLED(STEP p%, INTERVAL d)`:** Incrementally shifts traffic by `p%` every `d`. Before each step, the server verifies `HEALTH` probes and evaluates `GUARD` thresholds against live `META` telemetry.
* **`DELAYED(d | timestamp)`:** Provisions and warms the handler, then activates routing at the specified offset or UTC timestamp.
* **`ON_BREACH`:**
* `ROLLBACK`: Atomically reverts traffic to the prior stable `@timestamp`.
* `PAUSE`: Freezes the current traffic split for manual inspection.
* `NOTIFY`: Emits an `ALERT` event without altering traffic.



---

## 6. Observability (`META`) & Webhook Subscriptions

### `META` Response Schema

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
    "latency_ms": { "window": "1h", "p50": 14.2, "p95": 41.8, "p99": 89.5 },
    "history": [
      {
        "version": "@2026-12-12T08:50:00Z",
        "action": "PROMOTE",
        "actor": "ci-bot@company.com",
        "runtime": "wasm",
        "signature": "ACTOR_PAY_SRV",
        "shape": "vendor:acme-v2"
      }
    ]
  }
}

```

### Webhook Channels & Delivery Contract

All webhook deliveries use **at-least-once** delivery with exponential backoff, a unique `event_id` for consumer idempotency, and HMAC signing via `X-SDEP-Signature: sha256=<hmac>` and `X-SDEP-Timestamp`.

1. **Lifecycle Channel:** Fires on state mutations (`DEPLOYED`, `PROMOTED`, `ROUTED`, `ROLLED_BACK`, `GUARD_BREACHED`, `DROPPED`).
2. **`HEARTBEAT` Channel:** Pushes a `META` snapshot on a fixed `INTERVAL` for continuous monitoring.
3. **`ALERT` Channel:** Pushes urgent policy notifications:
* `GUARD_THREAT`: Metric entered a warning band (e.g., 80% of threshold or 2 of 3 consecutive health failures) *before* automated intervention.
* `GUARD_TRIGGERED`: Threshold breached and `ON_BREACH` action executed. One breach emits **both** names — `GUARD_BREACHED` on the lifecycle channel and `GUARD_TRIGGERED` on this alert channel — with identical `details`. They are two channel views of the same breach, not two breaches; subscribing to both channels delivers both.
* `POLICY_VIOLATION` / `HEALTH_DEGRADED`: Out-of-band SLA or liveness failures.



---

## 7. Error Codes, Idempotency & Concurrency

### Standard Error Envelope

```json
{
  "status": "ERROR",
  "command": "PROMOTE",
  "service": "/payments/charge",
  "environment": "LIVE",
  "timestamp": "2026-12-12T09:20:00Z",
  "error": {
    "code": "CONFLICT_ACTIVE_ROLLOUT",
    "message": "A ROLLED deployment is already IN_PROGRESS for /payments/charge in LIVE.",
    "retryable": false,
    "details": { "active_version": "@2026-12-12T08:50:00Z", "progress_pct": 30 }
  }
}

```

### Wire Error Codes & HTTP Status Mappings

| SDEP Error Code | HTTP Status | Retryable | Meaning |
| --- | --- | --- | --- |
| **`SYNTAX_ERROR`** | `400` | No | Malformed SDEP statement or invalid EBNF token. |
| **`UNAUTHORIZED`** | `401` | No | Missing, expired, or invalid bearer token. |
| **`FORBIDDEN`** | `403` | No | Actor lacks permission for verb, service, or `LIVE` env. |
| **`VERSION_NOT_FOUND`** | `404` | No | Referenced `service_path` or `@timestamp` does not exist. |
| **`CONFLICT_ACTIVE_ROLLOUT`** | `409` | No | Another `ROLLED` or `DELAYED` transition is active in this env. |
| **`REQUEST_IN_FLIGHT`** | `409` | Yes | A request with the same `Idempotency-Key` is still executing. |
| **`STALE_FLOW_STATE`** | `412` | No | `If-Match` ETag did not match current flow controller state. |
| **`UNSUPPORTED_CAPABILITY`** | `422` | No | Requested `RUNTIME`, `SIGNATURE`, or `SHAPE` is unsupported. |
| **`IDEMPOTENCY_MISMATCH`** | `422` | No | `Idempotency-Key` reused with a different statement body. |
| **`ARTIFACT_INVALID`** | `422` | No | Checksum mismatch, unreachable `SOURCE`, or failed health probe. |
| **`RATE_LIMITED`** | `429` | Yes | Control-plane rate limit exceeded (see `Retry-After`). |
| **`INTERNAL_ERROR`** | `500` | Yes | Unexpected runtime or control-plane failure. |
| **`BACKEND_UNAVAILABLE`** | `503` | Yes | Data plane or telemetry store temporarily unreachable. |

### Idempotency & Concurrency Rules

* **Idempotency Fingerprinting:** Servers cache `(Idempotency-Key, SHA-256(normalized_statement)) -> response` for at least **24 hours**. Exact replays return the cached response; mismatched payloads return `422 IDEMPOTENCY_MISMATCH`; concurrent duplicates return `409 REQUEST_IN_FLIGHT`.
* **Per-Environment Scoping:** Concurrency locks are scoped to `(service_path, environment)`. `STAGE` never blocks `LIVE`.
* **Optimistic Locking (`ROUTE`):** Clients pass `If-Match: "<etag>"` from `META FLOW`. Stale writes fail with `412 STALE_FLOW_STATE`.
* **Active Rollout Protection:** Only one `ROLLED` or `DELAYED` transition may be `IN_PROGRESS` per `(service_path, environment)`. Conflicting `DEPLOY` or `PROMOTE` commands fail with `409 CONFLICT_ACTIVE_ROLLOUT` unless `FORCE` is specified.
* **`ROLLBACK` Preemption:** Manual or `GUARD`-triggered `ROLLBACK` commands always preempt active rollouts without requiring `FORCE` or `If-Match`.

---

## 8. End-to-End Example

```sql
-- 1. Subscribe to continuous telemetry and incident alerts
SUBSCRIBE HEARTBEAT INTERVAL 30s METRICS THROUGHPUT, LATENCY(p95, p99), FLOW
  FOR /payments/charge IN LIVE
  TO "https://metrics.company.com/sdep/heartbeat"
  SECRET vault://sdep/metrics-hmac;

SUBSCRIBE ALERT (GUARD_THREAT, GUARD_TRIGGERED, POLICY_VIOLATION)
  FOR /payments/* IN LIVE
  TO "https://alerts.company.com/sdep/incidents"
  SECRET vault://sdep/alerts-hmac;

-- 2. Deploy a new handler to STAGE using the vendor's native shape
DEPLOY /payments/charge
  RUNTIME wasm
  SIGNATURE ACTOR_PAY_SRV
  SOURCE sha256:9f86d081884c7d659a2feaa0c55ad015
  TO STAGE
  FLOW IMMEDIATE;

-- 3. Promote to LIVE with a guarded, self-healing rollout
PROMOTE /payments/charge@2026-12-12T08:50:00Z
  TO LIVE
  FLOW ROLLED(STEP 10%, INTERVAL 5m)
  HEALTH (INTERVAL 10s, TIMEOUT 2s, FAILURES 3)
  GUARD (ERROR_RATE < 1%, LATENCY(p99) < 250ms)
  ON_BREACH ROLLBACK;

```
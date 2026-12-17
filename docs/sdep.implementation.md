# SDEP implementation in endGO

Status: implemented locally against main `af7f9d5`; not yet checked in.
Wire contract: [`docs/sdep.openAPI.json`](./sdep.openAPI.json) (OpenAPI 3.1).
Code: `src/sdep.ts` (exported as `endgo/sdep`), tests: `tests/sdep.test.ts`.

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

| Spec area | Implementation |
| --- | --- |
| Grammar (RCF §4 + v0.2 §5.1) | `parseSdepStatement`: all 8 verbs, `SHAPE`, `AFFINITY`, `HEALTH`/`GUARD … ON_BREACH`, `FORCE`, split keys `REQUESTOR`/`HEADER("…")`/`RANDOM`, heartbeat/alert subscriptions, `--` comments, case-insensitive keywords. `SYNTAX_ERROR` carries line/column/offset. |
| Immutable `@timestamp` versions, STAGE/LIVE | Server-assigned authoritative version on DEPLOY (1s bump on collision; explicit duplicate `VERSION` rejected); per-environment route state, history, generation/ETag. |
| Flow control (RCF §5) | `IMMEDIATE` atomic swap; `ROLLED(STEP, INTERVAL)` progression with injectable clock (lazy advance + `plane.tick()`); `DELAYED(duration\|timestamp)` activation; weighted `ROUTE` splits, deterministic FNV-1a bucketing BY REQUESTOR/HEADER, injectable RANDOM; `ROLLBACK` incl. `PREVIOUS`, always preempts; `DROP` service/version/environment. |
| Concurrency (RCF §7) | Per-(service, environment) state; one active ROLLED/DELAYED transition, else `CONFLICT_ACTIVE_ROLLOUT` unless `FORCE`; `ROUTE` during a transition conflicts; ETag/`If-Match` → `STALE_FLOW_STATE`. |
| Wire (RCF §2, §7) | `createSdep().control` / `.fetch`: `POST /v1/sdep`, `application/sdep` enforced, bearer auth via injectable `authorize` (or `authToken`, or explicit `allowUnauthenticated`), scope checks (`sdep:read/write/live/admin` when scopes present), required `Idempotency-Key` on mutations with 24h replay (`X-SDEP-Idempotent-Replay`), `IDEMPOTENCY_MISMATCH`, `REQUEST_IN_FLIGHT`, uniform success/error envelopes, full RFC error-code → HTTP table. |
| META (RCF §2, §6; v0.2 §5.2) | `META CAPABILITIES` (v0.2 shape: signatures incl. event/stream, `context_extensions`, shapes, plus extensions-doc `actor_policies`/`payload_encodings`/`host_interface_versions`); `HISTORY`, `FLOW`, `THROUGHPUT`, `LATENCY(p50/p95/p99)`, `ALL`, `WINDOW`, version filter; effective per-version `bindings` in every META response (extensions doc). |
| Telemetry | Injectable `SdepTelemetryStore`; in-memory default records every dispatched request (service/env/version/latency/error), feeding META and GUARD evaluation. |
| Handler registry + dispatch | `plane.registerHandler(source, binding)` and injectable `artifactResolver`; unknown SOURCE → `ARTIFACT_INVALID` (or `allowUnboundArtifacts`, dispatch then 503). Signature mismatch at DEPLOY → `ARTIFACT_INVALID`. `plane.dispatch(request)` resolves exact → `$message/$connect/$disconnect` → parent wildcard, selects version through the flow controller, invokes per SIGNATURE, stamps `X-SDEP-Version/Environment/Service`. |
| Unified Event Model (v0.2 §2–§5) | `SdepUnifiedEvent`, `Effect` + `reply/emit/setSession/close` constructors, effect execution (first reply = HTTP response; emit → event outbox; setSession → session store; close → `x-sdep-close-code`), `ACTOR_STREAM_BIDI` over Web Streams/async iterables, enriched context (`conn`, `session`, `cache`, `sideChannel`, `kv`, `secrets`, `invoke`, `telemetry`) with in-memory defaults. Per-event version shifts for `ACTOR_EVT_SRV`; BY REQUESTOR pins a requestor to one revision. |
| Subscriptions/events (Spec §3, RCF §6) | Lifecycle/heartbeat/alert `SUBSCRIBE`/`UNSUBSCRIBE` state, pattern matching (`*`, `/prefix/*`, environment), emission to injectable `eventSink` per matching subscription plus an in-memory outbox (`plane.events`); heartbeat emission on `tick()`. |
| HEALTH/GUARD (Spec §2, RCF §5) | Parsed and stored; evaluated at each ROLLED step boundary against telemetry since rollout start (error rate, latency percentile; `GUARD_THREAT` alert at 80% of error-rate threshold) and the binding's optional `health()` probe (consecutive-failure count, `HEALTH_DEGRADED`). `ON_BREACH ROLLBACK/PAUSE/NOTIFY` executed in the injectable-clock model. |

## Decisions and ambiguity resolutions

- **GUARD_BREACHED vs GUARD_TRIGGERED.** Spec §3 lists `GUARD_BREACHED` as a
  lifecycle event; RCF §6 lists `GUARD_TRIGGERED` as the alert. Both are
  emitted for one breach, on their respective channels, with identical
  details.
- **Signatures/shapes/vendor.** v0.2 wins over v0.1: five signatures,
  `sdep_version: "0.2"`, vendor `endgo`, default shape `vendor:endgo-v1`,
  context extensions advertised. Runtimes default to the v0.2 example list
  (`wasm`, `go1.23`, `node22`, `python3.12`); all capability lists are
  host-configurable.
- **Handler binding.** SDEP deploys artifacts by SOURCE reference; endGO v1
  binds JS handlers to sources in-process (`registerHandler` /
  `artifactResolver`). An unbound source is `ARTIFACT_INVALID` by default —
  the control plane never pretends an artifact it cannot run is live.
- **Auth default.** No verifier configured ⇒ `UNAUTHORIZED`, never silently
  open. `allowUnauthenticated` is an explicit local-dev opt-in.
- **ROUTE default split key** is `RANDOM` (grammar makes `BY` optional);
  weights must sum to exactly 100% (`ARTIFACT_INVALID` otherwise).
- **META default environment** is `LIVE`, default window `1h`.
- **ROLLED first step** applies at commit (progress starts at STEP%), then
  one step per INTERVAL; guard/health are evaluated before each subsequent
  step. With no prior routes, ROLLED/DELAYED collapse to IMMEDIATE.
- **PREVIOUS** is the version displaced by the last flow change, including
  the target of a preempted rollout.
- **Data-plane environment selection** defaults to LIVE;
  `X-SDEP-Environment: STAGE` (or the dispatch option) selects STAGE.
  STAGE is never served by default.
- **Idempotency fingerprint** is SHA-256 of the whitespace-normalized
  statement; failed mutations release the key so they can be retried.
- **Unified plan phases.** This slice implements the SDEP control plane +
  event-model dispatch inside `endgo/sdep` without changing core
  `src/types.ts` handler signatures or existing endpoints (zero breakage to
  the current suite). The plan's Phase 1 core-signature migration, Phase 2
  WS adapters/multiplexer, Phase 3 typed RPC, and Phase 4–5 MCP remain
  future work; `StreamPolicy` is not yet implemented (affinity is recorded
  and advertised, stream pinning is per-dispatch).

## Deferred (documented second slices)

- Polyglot artifact fetching/execution: wasm/python/go SOURCE provisioning,
  checksum verification, sandboxing. The resolver seam is where it plugs in.
- Real webhook HTTP delivery: HMAC signing (`X-SDEP-Signature`/
  `X-SDEP-Timestamp`), exponential backoff, at-least-once retries. Events
  and subscription state work now; delivery consumes `plane.events`/sink.
- Persistent storage: versions/flow/history/subscriptions/idempotency are
  in-memory behind the control-plane object; a durable store (D1/KV/R2 via
  CloudC) is the natural next slice. Multi-replica affinity/side-channel
  forwarding is likewise stubbed to in-process emission.
- Execution-binding manifest (extensions doc): method/route-template/actor
  policy descriptors pinned by digest alongside SOURCE, invocation-level
  idempotency/replay policy, shared-state dependency declaration. META
  already exposes effective bindings; the manifest grammar is future work.
- Timer-driven progression: ROLLED/DELAYED/heartbeat advance lazily on
  control/dispatch calls and on explicit `tick()`; hosts wanting wall-clock
  progression should call `tick()` from a timer/alarm.
- Rate limiting (`RATE_LIMITED` is in the error table/envelope but no
  limiter is built in).

## Usage sketch

```ts
import { createSdep, reply } from 'endgo/sdep';

const sdep = createSdep({ authToken: process.env.SDEP_TOKEN });
sdep.plane.registerHandler('sha256:9f86…', {
  signature: 'ACTOR_EVT_SRV',
  handler: (actor, event, ctx) => reply({ hello: actor.subject }),
});
export default { fetch: sdep.fetch }; // POST /v1/sdep + data-plane dispatch
// app.mount('/', sdep.fetch) also works inside an endGO app.
```

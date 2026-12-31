# SDEP canonical model — audit, intention, design

Status: intention document (step 1 of the TDD procedure), 2026-12-30.
Commission (Matthew): audit the SDEP API for comprehensiveness without
overengineering; implement SDEP in endGO using a canonical model that
demonstrates the composability of the framework.

Principles carried through every step:

- **Configuration over codification.** Choices are policy fields with
  shipped defaults. Config narrows, never widens (security invariants
  stay unconfigurable). Unknown policy keys are a boot error.
- **Shipped defaults are labelled defaults**, not Matthew's decisions,
  until he ratifies a value.
- **TDD order:** this intention doc → true tests + pending tests
  (pending must fail) → design (here) → code → known issues.
- **Backward compatibility:** existing tests pass unmodified unless a
  test pins a bug; any such case is flagged, not silently changed.
- Zero runtime dependencies; core `types: []` typed portability;
  `check:all` clean.

Baseline at commission: local main `7c3a6e8`, 567 tests pass, pending
0 pass / 16 fail as designed, deployment-example smoke OK.
`src/sdep.ts` is 2,217 lines: a hand-rolled monolith that does not use
`defineEndpoint` or endGO middleware at all. That is the core finding:
SDEP is endGO's deployment control plane, yet it is not itself built
from endGO's composable parts. This slice fixes that and the audit
findings below, without growing the protocol surface beyond what the
findings justify.

## 1. Audit table

Classification: **(a)** add now, **(b)** pending truth (failing test
checked in, documented), **(c)** explicitly not now (documented, no
test), **(d)** already true / preserve as-is.

| # | Finding | Class | Disposition |
| --- | --- | --- | --- |
| 1 | META FLOW omits `previousVersion` and transition target/detail; the deployment manager keeps its own `previousLiveDigest` because the plane will not say | (a) | `flowData` exposes `previous_version` and `transition {kind,to_version,progress_pct,paused,action,activate_at?}` |
| 2 | `If-Match` honored on ROUTE only; DROP returns no ETag | (a) | `If-Match` on DEPLOY/PROMOTE/DROP too (checked against the target environment's generation before mutation; any `If-Match` on DEPLOY of a not-yet-existing service is `STALE_FLOW_STATE` — omit it for a new service); DROP returns the affected environment's ETag (LIVE when no env named). ROLLBACK stays spec-exempt; SUBSCRIBE/UNSUBSCRIBE exempt (no flow state) |
| 3 | HEALTH `INTERVAL`/`TIMEOUT` parsed but unused; a hanging probe hangs the step; a missing `health()` silently passes | (a) | Probe races `TIMEOUT`; HEALTH declared with no probe is a failure (fail-closed), counted like a failed probe; `INTERVAL`/`TIMEOUT`/`FAILURES` validated > 0 at parse. `INTERVAL` remains the declared cadence; evaluation still happens at step boundaries (no built-in timer, see (c)) |
| 4 | GUARD on DELAYED stored, never evaluated; first ROLLED step unchecked (guard first evaluated at second step) | (a) | DELAYED evaluates health/guard at activation time before swapping (breach → breach action, no swap on ROLLBACK/PAUSE); first ROLLED step evaluates before applying (no telemetry yet for a fresh version, so in practice this is the health probe; telemetry rules apply once samples exist). IMMEDIATE has no watch window — (b) |
| 5 | No practice-gate seam in the protocol; PROMOTE has no precondition hook | (a) | `options.promoteGuard` callback seam enforced on every LIVE-entry verb (PROMOTE, ROUTE, ROLLBACK, DEPLOY TO LIVE, DELAYED activation — adversarial wave) when configured; absent = current behavior. The deployment manager wires it by default, so a direct PROMOTE through the manager's plane is gated by the same practice rules as `manager.promote()`. The pending test that expected refusal with *no* gate configured is amended to the manager-wired gate with a comment (the gate is configured, not magic); it graduates to the true suite |
| 6 | DEPLOY straight TO LIVE always allowed; a manager wanting STAGE-first cannot say so in policy | (a) | `policy.deploy.allowToLive` (default `true`, spec-conformant shipped default); the deployment manager sets `false`. Refusal is `FORBIDDEN` and emits a `POLICY_VIOLATION` alert event |
| 7 | Data-plane `x-sdep-environment: STAGE` header honored by default; the manager strips it by hand | (a) | `policy.dispatch.stageHeader`: `'allow' \| 'deny' \| 'authenticated'`, default `'allow'` (preserves documented behavior; labelled shipped default). The manager sets `'deny'` instead of stripping. `'authenticated'` honors the header only when the dispatch actor has non-empty scopes |
| 8 | Artifact integrity: resolver result carries no digest; a `SOURCE sha256:<hex>` naming different bytes than resolved is not detected | (a) | Binding may carry `digest`; when SOURCE is `sha256:<hex>` (64 hex) and a digest is present (registered or resolved), mismatch is `ARTIFACT_INVALID`. Short/non-hex `sha256:` labels in existing tests are names, not digests, and are not checked |
| 9 | Refusals leave no audit trace; history unbounded | (a) | Failed mutating statements against an existing service record a `<VERB>_REFUSED` history entry with the error code; `policy.retention.historyMaxEntries` bounds history (default `0` = unlimited, labelled shipped default) |
| 10 | Versions accumulate forever; DROP can leave a dangling `previousVersion` | (a) | `policy.retention.keepVersions` (default `0` = unlimited, labelled shipped default) enforced on DEPLOY, protecting routed / PREVIOUS / transition-target / transition-`fromRoutes` versions in both environments; DROP clears `previousVersion` (and routes/transition) pointing at dropped versions, and refuses (`CONFLICT_ACTIVE_ROLLOUT`, shipped behavior) DROP of a version in an active transition's `fromRoutes` until the transition resolves — scrubbing instead would change breach-restore semantics and is Matthew's call to override |
| 11 | RCF promises per-(service,env) locks; none exist — concurrent execute/tick can interleave | (a) | Per-service async mutex (both environments; adversarial wave — tick/retention races) in the plane around execute and tick-advance. Statements without a service/environment (META CAPABILITIES, UNSUBSCRIBE) take a plane-wide key. Dispatch does not take the lock (data plane must not serialize behind control mutations; it reads route state atomically per request) |
| 12 | Idempotency keys are global (one actor can replay/collide another's), expired records never evicted, TTL hardcoded | (a) | Key scoped by actor subject; expired records evicted on access; `policy.idempotency.ttlMs` with a 24h floor (config may lengthen, never shorten below the RCF floor) |
| 13 | Scope holes: DROP with no env deletes LIVE but needs only `sdep:write`; UNSUBSCRIBE has no ownership; SUBSCRIBE … IN LIVE needs no live scope; scope checks live only in the wire handler, not `plane.execute` | (a) | DROP touching LIVE (env LIVE or no env) requires `sdep:live`; SUBSCRIBE IN LIVE requires `sdep:live`; subscriptions record their owner subject and UNSUBSCRIBE requires the owner (or `sdep:admin`); scope check also runs in `plane.execute` when the actor has non-empty scopes. Empty scopes stay unrestricted (compatibility; hosts that scope get enforcement everywhere). The `authToken` actor gets explicit `['sdep:admin']` instead of empty scopes |
| 14 | Validation gaps: zero durations accepted, ROUTE duplicate versions and 0% weights accepted | (a) | Durations must be > 0 wherever a duration is parsed (flow interval/delay, health, guard latency, heartbeat interval, META window); ROUTE rejects duplicate versions and weights ≤ 0 (weights already must sum to 100) |
| 15 | Bearer token compared with `===` | (a) | Constant-time comparison (length-checked XOR fold, same shape as the deployment example) |
| 16 | Heartbeat payload carries no metrics despite `METRICS …`; webhook URL unvalidated; sink errors swallowed (`void sink(...)`) | (a) | Heartbeat event details include throughput/latency/flow per subscribed metrics; SUBSCRIBE validates the webhook URL (https, or http on localhost/127.0.0.1; `policy.webhook.allowedHosts` allowlist when non-empty); sink rejections are logged via `options.logger`, never unhandled |
| 17 | OpenAPI honesty: `bindings` returned but not declared in `MetaData`; `FlowState` lacks previous/transition; If-Match wording vague; 429 documented as if a limiter exists | (a) | Declare `bindings` + `Binding` schema, `FlowState.previous_version`/`transition`, precise If-Match scope, 429 marked pending (error code reserved, no limiter — (b)) |
| 18 | No policy object: thresholds/TTLs are constants in control logic | (a) | `SdepPolicy` pure data + `DEFAULT_SDEP_POLICY` (= today's behavior, snapshot-tested) + `resolveSdepPolicy` (unknown-key boot error, range validation), following the deployment manager's `DeploymentPolicy` pattern. Seams (`promoteGuard`, `authorize`, `artifactResolver`, `eventSink`, `store`) stay in options, not policy |
| 19 | SDEP not composable: no endpoint module, no middleware, `createSdep` hand-rolls its pipeline | (a) | Canonical model, §3 below |
| 20 | `plane.resume()` for a PAUSEd transition does not exist in-process | (a) | Small: `plane.resume(service, environment)` clears `paused` under the env lock; no RESUME grammar verb (that is (b)) |
| 21 | Store seam for idempotency + audit/history records | (a) if clean | `SdepStore` interface (idempotency get/put/delete + history append/list) with in-memory default, used by the idempotency middleware and history recording. Full state persistence is **not** attempted — (b). If the seam contorts the engine, it is documented as pending design instead |
| 22 | Webhook delivery engine (HMAC signing, retries, backoff) | (b) | Pending test: a subscription's webhook receives a signed POST. Today events go to the sink/outbox only |
| 23 | IMMEDIATE guard watch (post-swap observation window with breach action) | (b) | Pending test |
| 24 | AFFINITY pinning (SESSION/REQUESTOR affinity actually pinning dispatch) | (b) | Pending test. Today affinity is recorded/exposed, not enforced |
| 25 | Rate limiting (`RATE_LIMITED`/429) | (b) | Pending test |
| 26 | RESUME grammar verb | (b) | Pending test (parse + execute). In-process `plane.resume()` is (a), #20 |
| 27 | META POLICY provenance (effective policy + where each value came from) | (b) | Pending test |
| 28 | Durable persistence (restart survival) | (b) | Existing pending truths (deployment store, durable PREVIOUS) stay failing |
| 29 | Signed uploads | (b) | Existing pending truth stays failing |
| 30 | Wasm/polyglot execution | (b) | Existing pending truth stays failing |
| 31 | Dry-run verb | (c) | Not now: no spec basis; would invent grammar |
| 32 | Service/subscription LIST verbs | (c) | Not now: META + `listSubscriptions()` cover in-process need; grammar invention |
| 33 | Rollback history stack (multi-level PREVIOUS) | (c) | Not now: `policy.rollback.previousMode` covers toggle-vs-consume; a stack is a bigger semantic |
| 34 | Per-verb scopes | (c) | Not now: read/write/live/admin is the spec's grain |
| 35 | Tenant isolation | (c) | Not now: actor carries `tenant`, nothing enforces it; multi-tenancy is a design of its own |
| 36 | Binding manifest / invocation idempotency (extensions doc) | (c) | Not now: META already exposes effective bindings; manifest grammar is future work |
| 37 | Built-in timer for tick progression | (c) | Not now: hosts call `tick()` from their timer/alarm; a library timer fights Workers/Fastly models |
| 38 | Multi-replica coordination | (c) | Not now: needs the durable store + CAS first |
| 39 | Durable store binding (D1/KV/R2) | (c) for this slice | The seam (#21) is the deliverable; a binding is its own slice. Durability truth stays (b) |
| 40 | Polyglot artifact fetching | (c) | Resolver seam is where it plugs in |
| 41 | Capability defaults advertise runtimes (`wasm`, `go1.23`, `python3.12`) the JS binding cannot execute; execDeploy validation depends on the advertised list | (d) for now | Trimming defaults breaks existing tests and the spec example list; keep defaults, label them shipped defaults to ratify, and make META CAPABILITIES reflect policy/deployment honestly (policy summary included; deployment capability summary already merged when provided). Hosts narrow via `options.runtimes` |
| 42 | Empty-scopes actor = unrestricted | (d) | Compatibility: existing tests and the manager's internal actor rely on scoped-or-unrestricted; enforcement applies whenever scopes are present (#13). Changing this would be a breaking decision for Matthew, not a fix |
| 43 | ROLLBACK ignores If-Match / preempts rollouts | (d) | Spec-explicit; preserved |
| 44 | Non-POST to the control plane is 400 `SYNTAX_ERROR`, not 405 | (d) | Wire behavior today; preserved through the ANY terminal (see §3 traps) |
| 45 | Failed mutations release their idempotency key for retry | (d) | Preserved |

## 2. Policy object

`SdepPolicy` is pure data. `DEFAULT_SDEP_POLICY` reproduces today's
behavior exactly (snapshot test pins it). `resolveSdepPolicy(input)`
deep-merges over defaults, rejects unknown keys at any level (boot
error naming the key), and range-validates. Config narrows, never
widens: floors/ceilings in code (e.g. idempotency TTL ≥ 24h) cannot be
configured away.

Fields (all shipped defaults labelled as defaults, not decisions):

- `deploy.allowToLive: boolean` — default `true` (#6).
- `promote.requireStaged: boolean` — default `false` (today PROMOTE
  accepts any existing version). When `true`, PROMOTE requires the
  version to be present in STAGE.
- `dispatch.stageHeader: 'allow' | 'deny' | 'authenticated'` —
  default `'allow'` (#7).
- `idempotency.ttlMs: number` — default 24h, floor 24h (#12).
- `retention.keepVersions: number` — default `0` = unlimited (#10).
- `retention.historyMaxEntries: number` — default `0` = unlimited (#9).
- `guard.threatRatio: number` — default `0.8` (GUARD_THREAT at 80% of
  threshold; today a literal).
- `guard.minSamples: number` — default `1` (today: any sample counts).
  Below this many samples, telemetry guard rules do not breach.
- `telemetry.maxSamples: number` — default `100000` (today's literal
  in `InMemoryTelemetryStore`; applied when the plane creates the
  default store).
- `rollback.previousMode: 'toggle' | 'consume'` — default `'toggle'`
  (today PREVIOUS toggles). `'consume'` clears PREVIOUS after a
  rollback to it, so a second rollback-to-previous cannot drag the
  pulled version back (the deployment manager's big-hook semantics,
  available to the protocol).
- `webhook.allowedHosts: readonly string[]` — default `[]` = any
  https host (plus http localhost) (#16). Non-empty = allowlist.

Seams stay in `SdepOptions`, not policy: `promoteGuard`, `authorize`,
`artifactResolver`, `eventSink`, `store`, `telemetry`, clock/random.

## 3. Canonical composable model (core deliverable)

Split the monolith under `src/sdep/` with `src/sdep.ts` as a facade
preserving **all** existing exports; the package export map
(`endgo/sdep` → `dist/sdep.js`) is unchanged.

- `src/sdep/parser.ts` — core types, errors, statements, parser,
  telemetry/event/subscription types.
- `src/sdep/policy.ts` — `SdepPolicy`, defaults, resolver.
- `src/sdep/store.ts` — `SdepStore` seam + in-memory default (#21).
- `src/sdep/engine.ts` — `SdepControlPlane` (execute, flow, dispatch),
  `SdepOptions`, scope checks.
- `src/sdep/control.ts` — the canonical endpoint + middleware +
  `createSdep` facade rebuilt on the composed pipeline.
- `src/sdep.ts` — facade re-exporting everything above plus the
  unified-core effect constructors, as today.

New exports (all from `endgo/sdep`):

- `defineSdepControlEndpoint(planeOrOptions, { path = '/v1/sdep',
  middleware? })` → `EndpointModule` via `defineEndpoint`, actions
  `{ ANY: terminal }` so non-POST reaches the pipeline and stays
  400 `SYNTAX_ERROR` (never the router's 405).
- `mountSdep(app, planeOrOptions, options?)` — structural
  `SdepMountableApp` (EandE precedent: no import of the `endGO` app
  class; an app with `register(endpoint)` is preferred, an app with
  only `end(path, verbMap)` gets the same pipeline run manually).
  Returns `{ endpoint, plane }`.
- Middleware factories, each a real `endGOMiddleware`, independently
  testable and reusable outside the endpoint:
  - `sdepErrorEnvelope({ now? })` — outermost; turns `SdepError` (and
    unknown throws) into the SDEP error envelope, so `app.fetch`
    never flattens it to a generic 500.
  - `sdepParse()` — method/content-type checks, single body read,
    parse; statement/body/actor live in a `WeakMap<Request, locals>`
    (`sdepLocals(request)` exposes them to user middleware).
  - `sdepAuth(planeOrOptions)` — bearer verification + scope checks.
  - `sdepIdempotency(planeOrOptions)` — replay/mismatch/in-flight,
    actor-scoped keys, policy TTL, store seam.
- Pipeline order preserves today's wire semantics:
  error envelope → parse (method/content-type/body) → auth+scopes →
  user middleware → idempotency (auth strictly before replay) →
  terminal execute. User middleware therefore sees the parsed
  statement and authenticated actor, runs on replay attempts too, and
  its errors are enveloped.
- `createSdep(options)` rebuilt on `composePipeline` with the same
  middleware + terminal, identical return `{ fetch, control,
  dispatch, plane }` and behavior. No `endGO` app-class import
  (bundle coupling); structural mount only.
- Wire traps honored: ANY terminal (non-POST = 400), body read once
  (parse middleware owns it; a second `sdepParse()` is a no-op),
  error envelope not flattened, `ETag` and
  `X-SDEP-Idempotent-Replay` headers preserved through composition
  and through `app.fetch`.

META CAPABILITIES reflects the deployment: existing capability lists
(host-configurable shipped defaults, #41), the reconciled deployment
summary when provided, and a `policy` summary of the effective SDEP
policy (values only; provenance is pending, #27).

## 4. Composability proof

The SDEP control plane must be deployable **as a package** through the
deployment example — SDEP deploying SDEP:

- Host injection widened additively:
  `{ endGO, defineEndpoint, sdep: { createSdep,
  defineSdepControlEndpoint, parseSdepStatement } }`. Existing
  packages destructuring `{ endGO }` are unaffected.
- `PracticeCheck` gains optional `headers` and `rawBody` (small,
  general: rehearsal checks that need a content-type or a non-JSON
  body). Existing checks are unaffected.
- Test: upload a package whose entry mounts an inner SDEP control
  endpoint under `/api/*` (inner service `/inner/hello`), practice it
  (health self-test check POSTs `META CAPABILITIES;` to the inner
  control plane), promote, then against LIVE: POST inner DEPLOY with
  auth + idempotency key, replay it (replay header), inner service
  serves, big hook restores the previous package.
- The manager also adopts the new seams: `promoteGuard` wired by
  default (#5), `policy.deploy.allowToLive = false` (#6),
  `policy.dispatch.stageHeader = 'deny'` instead of header stripping
  (#7). Manager behavior otherwise unchanged; its own practice/
  quarantine/ledger logic stays (the guard callback consults the same
  rules, so direct-plane and manager promotes agree).

## 5. Compatibility notes

- All existing exports preserved; new exports are additive.
- Behavior changes are exactly the (a) fixes above. The ones a caller
  could observe: stricter validation (#3, #14, #16), scope holes
  closed (#13), idempotency keys actor-scoped (#12), META FLOW grows
  fields (#1), DROP returns an ETag (#2), refusal history entries
  (#9), `authToken` actor scopes `['sdep:admin']` (#13). Adversarial
  wave additions: ETag format `"<incarnation>:<generation>"`,
  idempotency store-key format (pre-upgrade durable records orphan;
  replay window resets once), practice gate on every LIVE-entry
  verb, DROP of a `fromRoutes` version refused mid-transition,
  middleware cannot swap the executing actor via locals.
- The one amended pending test is #5's, with the reason in its
  comment; it graduates into `tests/` in the same commit as the
  manager wiring. No existing true test is modified unless it pins a
  bug — flagged in the commit and the final report if so.

## 6. Decisions remaining for Matthew (labelled, not decided here)

- Ratify or replace shipped defaults: capability lists (#41),
  `dispatch.stageHeader: 'allow'`, `retention` unlimited,
  `rollback.previousMode: 'toggle'`, guard threat ratio/min samples,
  webhook host policy.
- Whether empty-scopes-unrestricted (#42) should ever tighten.
- Pending truths (#22–#30) ordering; not-now list (#31–#40)
  confirmation.

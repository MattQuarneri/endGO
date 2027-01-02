# endGO known issues

Step 5 of the Truth-Driven Development procedure: known issues (with defaults and
non-working/underspecified work) and next steps bridging documented
intention ([policy.design.md](./policy.design.md),
[deployment.design.md](./deployment.design.md), step 1) and code
(step 4). Pending truths are specified by failing tests in
`pending-tests/policy.pending.ts`,
`pending-tests/deployment.pending.ts`,
`pending-tests/sdep.pending.ts`, and
`pending-tests/paddle-cloudflare.pending.ts`,
`pending-tests/dynamic-worker-loader.pending.ts`, and
`pending-tests/cloud-management.pending.ts`,
`pending-tests/deployment-targets.pending.ts`, and
`pending-tests/agentic-ai.pending.ts`
(`npm run test:pending` runs all eight); this file is the prose index
of that gap. Updated 2027-01-02 (Agentic AI slice,
docs/agentic-ai.design.md).

## Pending truths (tests checked in, currently failing)

33 pending tests, 0 passing — by design. Policy truths 1–11 name
their desired truth in policy.design.md §2 (5–6 graduated
2026-12-31); deployment truths 12–16 in deployment.design.md §2/§7
(14 graduated 2026-12-30); SDEP truths 17–22 in
sdep-canonical.design.md §1; Paddle-Cloudflare truths 27–28 in
paddle-cloudflare.design.md §2; Dynamic Worker Loader truth 29 in
dynamic-worker-loader.design.md §2 (29–30); Cloud Management
truths 31–33 in cloud-management.design.md §2; deployment-target
truths 34–36 in deployment-targets.design.md §2; Agentic AI truths
37–40 in agentic-ai.design.md §2:

1. accessControl HTTP defaults allow when `defaultPolicy` omitted; MCP
   defaults deny. Desired: deny both / require explicit. (§2.7)
2. CORS by omission allows `*`. Desired: no allow-origin by omission. (§2.7)
3. Credentialed CORS by omission reflects arbitrary origin. Desired: no
   reflection without explicit origin. (§2.7)
4. Unknown connection option keys silently ignored (`maxMesageBytes`
   defaults to 65536). Desired: boot error naming the key. (§2.4)
5. ~~Paddle `environment` typo selects live API~~ — graduated
   2026-12-31: `createPaddleProvider` requires explicit
   `'sandbox' | 'live'`; typo throws at construction
   (tests/commerce-paddle.test.ts). (§2.8)
6. ~~Paddle `environment` omitted defaults live~~ — graduated
   2026-12-31: omitted throws at construction. (§2.8)
7. Purchase amount verification has zero, unconfigurable tolerance; a
   coupon/discount grants nothing. Desired: `amountToleranceMinor`
   policy field. Purchases only; subscriptions not amount-checked. (§2.9)
8. No `definePolicy` root, no `DEFAULT_*_POLICY` exports. (§2.1–2.2)
9. `definePolicy` unknown-key rejection (follows 8). (§2.4)
10. `timeoutMs: NaN` not rejected at definition; coerces to ~1ms at
    runtime, breaking every request. Desired: boot validation finite
    > 0 or absent. (`timeoutMs <= 0` currently means no timeout.) (§2.10)
11. `timeoutMs: Infinity` likewise unrejected. (§2.10)
12. Deployment example (`examples/deployment/`) is in-memory only:
    restart loses packages, practice reports, ledger, and LIVE.
    Desired: persistent deployment store binding.
    (deployment.design §7)
13. Uploaded packages are unsigned: hash verification proves bytes
    match the manifest, not that the manifest is trusted; uploaded
    code is trusted code execution gated only by the bearer token.
    Desired: signed upload verification before code loads. (§5, §7)
14. ~~SDEP core does not enforce the practice gate~~ — graduated
    2026-12-30: `options.promoteGuard` seam in the protocol, wired
    by the deployment manager by default, so every LIVE-entry verb
    (PROMOTE, ROUTE IN LIVE, ROLLBACK IN LIVE, DEPLOY TO LIVE, and
    DELAYED activation) through the manager's plane is gated
    (tests/sdep-deployment-proof.test.ts, tests/sdep-adversarial.test.ts).
    An unconfigured plane still promotes without a gate, by design.
15. Polyglot/wasm packages do not execute: `RUNTIME wasm` is a
    label SDEP checks against the advertised list; only JS handlers
    run. (§7)
16. PREVIOUS (the big hook's target) is a single in-memory slot:
    lost on restart, remembers only `routes[0]` of a split.
    (Toggle-vs-consume is now `policy.rollback.previousMode`,
    default toggle.) Desired: durable PREVIOUS. (§7)
17. Webhook delivery engine: subscriptions emit to sink/outbox
    only; no signed HTTP delivery, retries, or backoff.
    (sdep-canonical §1 #22)
18. IMMEDIATE guard watch: GUARD on an IMMEDIATE flow is stored,
    never watched after the swap. (#23)
19. AFFINITY pinning: SESSION/REQUESTOR affinity is recorded and
    exposed, not enforced in dispatch. (#24)
20. Rate limiting: `RATE_LIMITED`/429 reserved, no limiter. (#25)
21. RESUME grammar verb: `plane.resume()` exists in-process; the
    wire verb does not parse. (#26)
22. META POLICY provenance: META CAPABILITIES reports effective
    policy values, not where each value came from. (#27)
27. Live Paddle sandbox end-to-end: real sandbox checkout + signed
    webhook grants; past-due/cancel revokes per policy. Needs Paddle
    sandbox credentials + deployed/tunnelled Worker.
    (paddle-cloudflare.design §2)
28. Live Cloudflare deploy: `wrangler deploy`, remote D1 migrations,
    `/health` green on deployed URL. Wrangler was unavailable in the
    build environment; the example is fake-double tested only.
    (paddle-cloudflare.design §2)
29. Live Dynamic Worker execution: paid-plan account, deploy
    `examples/deployment-cloudflare/`, upload → practice → promote →
    live dispatch → big hook against the deployed host. Adapter and
    host are fake-loader tested only; manager state in the host is
    isolate-local (truths 12/16 unchanged), uploads unsigned (13).
    (dynamic-worker-loader.design §2)
30. Live bundle+redeploy ceremony: `bundle-redeploy.sh --execute`
    versions upload → preview practice → deploy @100% → rollback on
    a real account; script dry-run tested only, wrangler unverified
    offline, no in-Worker practice gate on this path.
    (dynamic-worker-loader.design §0/§2)
31. Live Cloudflare verification for Cloud Management
    (`endgo/cloud-management` + `examples/cloud-dashboard/`): real
    account + scoped API token, list → stage → practice → promote
    @100% → big-hook against the live Workers Scripts/Versions/
    Deployments API. Endpoint shapes checked against Cloudflare's
    published docs 2027-01-01; provider is fake-fetch tested only,
    response-field mapping unverified-live. Practice is an
    existence/deployability check (no preview-URL rehearsal on this
    API surface); stage uploads one module, dashboard accepts no
    bindings; ledger/practice/confirmation state in-memory.
    (cloud-management.design §2/§6)
32. GCP provider behind the cloud-management seam (Cloud Run
    services/revisions is the natural first mapping), env
    credentials, fake-fetch then live verification.
    (cloud-management.design §2)
33. AWS provider behind the cloud-management seam (Lambda
    versions/aliases vs ECS services is Matthew's mapping call),
    env credentials, fake-fetch then live verification.
    (cloud-management.design §2/§9)
34. Live Lambda deploy: real AWS account, endGO app behind a
    Function URL and an API Gateway HTTP API; synthetic-event shapes
    (headers, cookies, binary/base64), the 30s API Gateway ingress
    ceiling vs the 15min function ceiling, and cold starts verified
    live. Adapter (`endgo/adapters/lambda`) is synthetic-event
    tested only; buffered bodies, no WebSocket, no response
    streaming (manifest claims none, target check fails closed).
    (deployment-targets.design §2/§6)
35. Live container deploy: build `examples/container/` with a real
    Docker (none in the build environment — image unbuilt, entry
    server verified under Bun only), push to a registry, deploy to
    GCP Cloud Run (first named target, shipped-default order),
    verify $PORT contract, health/startup probe, scale-from-zero,
    WebSocket. ECS/Azure Container Apps follow; no registry API
    client exists (descriptor + documented commands only).
    (deployment-targets.design §2/§7)
36. Azure provider behind the cloud-management seam (Container Apps
    revisions/traffic), env credentials, fake-fetch then live
    verification. (deployment-targets.design §2)
37. Live local model for Agentic AI (`endgo/agentic-ai` +
    `examples/ai-gateway/`): real loopback model server (Ollama or
    other OpenAI-compatible endpoint), chat + streaming + embeddings
    + agent run. Wire shapes follow vendor-documented conventions;
    fake-fetch/demo tested only, field mapping unverified-live.
    (agentic-ai.design §2)
38. Live cloud provider for Agentic AI: real OpenAI-compatible
    and/or Anthropic-style key, completion + streaming + usage and
    401/429/5xx error mapping against the live API. No live call has
    run. (agentic-ai.design §2)
39. Live MCP server proxy: real streamable-HTTP MCP server,
    initialize/session, tools/list, allowlisted tools/call,
    SSE-framed responses, agent loop driving a real tool.
    Fake-fetch tested only. (agentic-ai.design §2)
40. Stdio MCP servers behind the Agentic AI proxy: JSON-RPC over a
    child process's stdio needs a process-spawning seam core
    deliberately lacks; seam placement (example-only vs adapter) is
    Matthew's call. (agentic-ai.design §2/§10)
## Known issues without pending tests yet (SDEP canonical)

23. SDEP seam re-entrancy: `promoteGuard` / `artifactResolver` /
    `eventSink` run under the per-service lock and must not re-enter
    `plane.execute()` for the same service (deadlock; no timeout).
    Health probes may re-enter dispatch. Desired: re-entrancy
    detection or a guard timeout policy.
24. SDEP idempotency across processes: the in-flight claim is
    in-process (shared per store); two processes sharing a durable
    store can both execute a duplicate whose pending record is not
    yet visible. Desired: store compare-and-swap claim.
25. SDEP empty-scopes actor is unrestricted (compatibility,
    sdep-canonical.design.md #42): hosts that scope get enforcement;
    `authorize()` returning `scopes: []` grants full control.
    Tightening is Matthew's call.
26. `ctx.invoke(routeKey, payload, {environment})` lets a handler in
    one environment invoke the other (STAGE code can call LIVE) with
    the caller's actor; no per-environment invoke policy yet.

From the 2026-12-28 policy audit (~88 configurable / 62 hardcoded to
externalize / 46 invariants / 15 doc-code disagreements); pending tests
are added as each wave starts, docs → tests → code:

- **Ceilings/floors missing:** webhook replay `toleranceSec` unbounded,
  auth TTLs/`keyGraceSeconds`/SSC ttl unbounded, Guard threshold can
  effectively disable suspension, negative refund window/claim TTL
  unchecked. Config must narrow within code ceilings, never widen.
- **Docs promise knobs that don't exist:** trialing-grants policy,
  `pastDueGraceMs`, partial-refund threshold (boolean only), refund
  14-day/per-SKU/subscription-current-period (code: 30-day global, full
  amount, purchases only), `cancelSubscription({atPeriodEnd})`
  (hardcoded next period), owner-configured retention (hardcoded 90-day
  clamp + last-1000, no purge, audit unbounded). The commerce design
  doc's "every policy knob is explicit configuration" is not yet true.
- **Hardcoded tail:** intent TTL 30 min, rolling-window spend semantics,
  disputed-buyer blocking, approval `== threshold` semantics, USD
  fallback, refund reservation never expires on
  provider error, consent category set + legacy personalization←tracking
  fallback, offer scoring weights, claim token size, beta capabilities
  satisfy requirements without opt-in, META CAPABILITIES exposes binding
  values (doc says names only), Workers `maxRequestMs: null` (Lambda fixed 2027-01-02: 900000),
  UDP queue cap literal, WS `maxFrameBytes` unbounded by default, cache
  unbounded + miss-only increment default, Guard signal weights/decay,
  resolver precedence unvalidated.
- **Platform gaps (honest, unchanged):** Bun/Deno UDP beta (live
  loopback unverified), Node/Fastly WebSockets none, Cloudflare inbound
  TCP beta unimplemented (fail-closed), Fastly CLI build/deploy
  unverified, no `fastly-compute` capability profile, HTTP/3
  ingress-only, gRPC translated-only, trusted client address not
  surfaced. Lambda adapter buffered-only (no response streaming, no
  WebSocket API event shape, authorizer claims not surfaced);
  container image unbuilt/unverified (truth 35); deployment-target
  declared facts unverified-live until truths 34–36.
- **Commerce gaps:** Stripe seam-only, Shopify physical parked, no
  live Paddle sandbox end-to-end run (pending truth 27; D1 durable
  binding + KV entitlement cache shipped 2026-12-31 as
  `endgo/commerce/cloudflare`, fake-double tested, live-unverified —
  truth 28), MCP projection / unified-event emission / Guard dispute
  wiring designed not built. KV cache staleness is TTL-bounded
  (60s shipped default, 3600s ceiling, unratified; 0 disables);
  webhook invalidation is ledger-resolved (adjustment/lifecycle
  payloads may carry no custom_data). Worker gaps from the
  2026-12-31 adversarial review: anonymous VID/usage ingest has no
  rate limit (per-VID bounded, VID count unbounded — Cloudflare rate
  limiting/WAF is the deployment guard); cross-isolate concurrent
  intents fail closed but can refuse each other (no D1 CAS spend
  reservation yet); sandbox catalog/webhook-secret values carry no
  environment marker, so a partial sandbox→live swap is undetectable
  from values alone; subscription-state events missing
  `occurred_at` sort before timed events and cannot revoke a timed
  activation; empty-items subscription-state events are ignored by
  derivation (partial-payload guard), so an empty-items
  cancel/past_due would not revoke — truth 27 checks whether Paddle
  sends that shape; no VID-secret rotation list (rotating invalidates
  outstanding VID cookies, which reissue unlinking the old vid).

## Shipped defaults awaiting ratification

Built defaults, **not** Matthew's decisions until he ratifies the shipped
value (they become policy fields; see policy.design.md §5): past-due
immediate revoke, agent mandate + approval-above-threshold, refund
window, connection open/close 10s and idle 300s timeouts and caps,
`requireRegisteredMandate` permissive default, amount tolerance zero.
Paddle-Cloudflare Worker: entitlement cache TTL 60s (ceiling 3600s),
default max quantity per order 100 absent a catalog cap,
`requireRegisteredMandate: true`, VID cookie 400 days, service-token
uid assertion shape. Deployment example (`DEFAULT_DEPLOYMENT_POLICY`, deployment.design
§7): practice `minRequests 6`, `maxErrorRate 0`, `maxP95Ms 1000`,
`requiredChecks [health, list-notes, create-note]`,
`maxPracticeAgeMs 15m`, `retention.keepVersions 5`,
`autoRollback {enabled, windowRequests 20, maxErrorRate 0.5}`.
Dynamic Worker Loader (`DEFAULT_DYNAMIC_WORKER_POLICY`,
dynamic-worker-loader.design.md §5): `outbound 'none'`
(globalOutbound null), `compatibilityFlags []`, limits unset
(platform defaults), `maxPackageBytes` 10 MiB, `maxModules` 256;
package `env` empty by default; compatibilityDate required explicit
(no default). Shipped defaults awaiting ratification.
Cloud Management (`DEFAULT_CLOUD_MANAGEMENT_POLICY`,
cloud-management.design.md §5): `confirmBeforeDeploy true`,
`confirmTtlMs 5m`, `requirePractice true`, `maxPracticeAgeMs 15m`,
`cacheTtlSeconds 15`, `cacheCapacity 128`, `ledgerCapacity 1000`,
`maxUploadBytes 10MiB`; Cloudflare provider `timeoutMs 15s`;
dashboard port 3210, loopback bind. Shipped defaults awaiting
ratification. SDEP (`DEFAULT_SDEP_POLICY`, sdep-canonical.design.md §2):
`deploy.allowToLive true`, `promote.requireStaged false`,
`dispatch.stageHeader 'allow'`, `idempotency.ttlMs 24h` (floor),
`retention` unlimited (0/0), `guard {threatRatio 0.8, minSamples 1}`,
`telemetry.maxSamples 100000`, `rollback.previousMode 'toggle'`,
`webhook.allowedHosts []`; capability lists (runtimes incl. wasm/
go/python the JS binding cannot execute) likewise shipped defaults
awaiting ratification — hosts narrow via options.
Deployment targets (deployment-targets.design.md §8): Lambda adapter
6 MiB request/response buffer caps, generic-502 on app error, https
scheme assumption, binary content-type list; Cloud Run first for the
live container truth; container base image `oven/bun:1.4-alpine`,
port 8080, `/health`; ceremony required only when the intent
declares it; descriptor payload/ingress numbers are declared facts
awaiting live correction. Shipped defaults awaiting ratification.
Agentic AI (`DEFAULT_AGENTIC_AI_POLICY`, agentic-ai.design.md §6):
local-first `default` alias shape, `fallbackMode 'never'`,
`recordPromptContent false` (privacy default), `maxMessages 256`,
`maxPromptBytes 1MiB`, `maxOutputTokensCap 32768`,
`requestTimeoutMs 120s` (streaming: first byte), `maxStreamBytes
16MiB`, `maxAgentSteps 4`, `maxToolResultBytes 64KiB`,
`maxAgentTotalTokens 0` (unbounded), `ledgerCapacity 1000`,
`mcpToolsCacheTtlSeconds 60`, `maxFileBytes 4MiB`,
`maxTemplateBytes 256KiB`; Anthropic `anthropic-version 2023-06-01`,
default `max_tokens 4096`; MCP exact-name allowlist (wildcards
refused), timeout 30s; gateway port 3211, loopback bind, token
minimum 8 chars; local base URL default
`http://127.0.0.1:11434/v1`. Hostnames in operator-configured base
URLs are not resolved/pinned by IP (DNS rebinding out of scope);
state (ledger/templates/contexts/FILEs/MCP session) in-memory; chat
content parts text-only; no cost-in-currency (tokens only), no rate
limiting/multi-user auth; agent runs synchronous, no trigger
subscriptions. Shipped defaults awaiting ratification.

## Next steps (sequence)

1. **Validation wave:** make pending tests 1–4 and 10–11 pass
   (5–6 graduated 2026-12-31) —
   unknown-key rejection, ceilings/floors, NaN/negative checks, explicit
   Paddle environment, restrictive omission defaults. Graduate each test
   into `tests/` as it passes.
2. **Policy objects:** `definePolicy` root + per-subsystem
   `DEFAULT_*_POLICY` + snapshot tests against design docs, zero
   behavior change when absent; provenance / `META POLICY`. Pending
   tests 8–9 graduate here.
3. **Docs-promised knobs:** commerce first (trialing, graceMs, refund
   per-SKU/window, cancel timing, retention/purge), each docs → pending
   test → code.
4. **Money-path semantics:** amount tolerance (pending test 7),
   spend-window counting, refund reservation expiry.
5. **Privacy/retention + hardcoded tail:** consent categories, offer
   weights, Guard weights/decay, cache bounds.
6. **Deployment durability:** persistent store binding (pending
   tests 12, 16), signed uploads (13), polyglot execution (15) last.
   (Practice gate graduated 2026-12-30, see 14.)
7. **SDEP pending truths:** webhook delivery (17), IMMEDIATE guard
   watch (18), AFFINITY pinning (19), rate limiting (20), RESUME
   verb (21), META POLICY provenance (22) — order is Matthew's call.
8. **Cloud Management:** live Cloudflare verification (31) when a
   scoped token + account are supplied; preview-URL practice,
   multi-module stage, persistent ledger binding; GCP (32) and AWS
   (33) providers. Dashboard has no Host-header/DNS-rebinding check
   beyond loopback bind + local token gate (token is never embedded
   or stored in the page, and cross-origin callers cannot set the
   auth header without a preflight this server never approves).
9. **Deployment targets:** live Lambda verification (34), container
   image build/push/Cloud Run deploy (35), Azure provider (36);
   AWS mapping for 33 (Lambda vs ECS) and container order for 35
   are Matthew's calls; Lambda response streaming / WebSocket API
   as pending truths vs manifest-none is his call.
10. **Agentic AI:** live local model (37), live cloud (38), live MCP
    proxy (39) when a model server / keys / MCP server are supplied;
    stdio MCP seam placement (40), MCP allowlist wildcards, price
    table for cost ledgering, trigger transports + durable runs,
    persistent store, and whether `recordPromptContent: true` should
    exist are Matthew's calls (agentic-ai.design §10).

Each wave: adversarial review before merge, full gate
(`check:all`, default suite, build, package smoke), compare-verified.

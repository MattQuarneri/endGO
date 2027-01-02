# endGO documentation

endGO is a zero-dependency, endpoint-oriented, web-standards framework:
declare an operation once, manifest what it needs on any platform, and
prove it with tests. Every transport — HTTP, WebSocket, typed RPC, MCP,
SDEP — is a shell feeding the same Unified Event Model core.
It runs on Cloudflare Workers, Fastly Compute, Bun, Deno, and Node,
with the generic core kept free of every runtime's globals.

Status labels below are honest, not aspirational: **implemented** means
code in this checkout does it; **design** means decided or drafted but
not (fully) built; **plan** means sequenced future work; **spec** means
a protocol/format document; **reference** means lookup material.
Several design docs carry status headers older than the code that
followed them; where that happens the table says so.

## Reading paths

- **New human user:** [root README](../README.md) →
  [agent guide](./agent-guide.md) (it reads fine for humans) →
  [PLATFORMS_QUICKREF](../PLATFORMS_QUICKREF.md) for your runtime.
- **Agent building an app on endGO:** load
  [skills/endgo/SKILL.md](../skills/endgo/SKILL.md), then
  [agent guide](./agent-guide.md) §1–§6; keep
  [capability-manifest.design.md](./capability-manifest.design.md) open
  when declaring what the app needs.
- **Agent modifying endGO itself:** [SKILL.md](../skills/endgo/SKILL.md)
  workflow + guardrails first, then
  [portability-types.design.md](./portability-types.design.md) before
  touching any platform seam, and the design doc owning the subsystem
  you are changing (table below).
- **Deployer / operator:** [platforms/GETTING_STARTED.md](../platforms/GETTING_STARTED.md)
  → your platform's guide under [platforms/](../platforms/README.md) →
  [connection-adapters.design.md](./connection-adapters.design.md) §5
  for what each platform actually serves today vs target, and agent
  guide §4 (capability manifest and env vars) before setting any
  `ENDGO_*` variable.

## Start here

| Doc | Purpose | Status |
| --- | --- | --- |
| [README.md](../README.md) | What endGO is, quickstart, runtime adapters, the bet | reference |
| [agent-guide.md](./agent-guide.md) | Comprehensive guide: mental model, per-runtime entry shapes, endpoints, capabilities, transports, auth, cache, portability, testing, pitfalls, what's not built | reference |
| [skills/endgo/SKILL.md](../skills/endgo/SKILL.md) | Agent skill: workflow, recipes, guardrails for building on or modifying endGO | reference |
| [PLATFORMS_QUICKREF.md](../PLATFORMS_QUICKREF.md) | Platform deployment quick-reference card | reference |

## Design and implementation docs

| Doc | Purpose | Status |
| --- | --- | --- |
| [SDEP_Unified_Event_model_implemented_by_endGO.md](./SDEP_Unified_Event_model_implemented_by_endGO.md) | Canonical Unified Event Model: five handler signatures, effects, enriched context | implemented (canonical spec) |
| [unified-sdep-event-plan.md](./unified-sdep-event-plan.md) | Phased plan that built the unified core, ws, rpc | implemented phases 1–3; phase 4 catalog seam only; phase 5 not started |
| [sdep-canonical.design.md](./sdep-canonical.design.md) | SDEP audit + canonical composable model (policy, endpoint/middleware, pending truths) | implemented (a); pending (b) |
| [sdep.implementation.md](./sdep.implementation.md) | What the SDEP control plane in `endgo/sdep` actually does | implemented |
| [sdep.openAPI.json](./sdep.openAPI.json) | OpenAPI description of the SDEP wire surface | spec/reference |
| [SDEP Spec.md](./SDEP%20Spec.md) | Original SDEP v0.1 specification; Unified Event Model wins on conflict | spec |
| [SDEP RCF.md](./SDEP%20RCF.md) | SDEP v0.1 RFC draft | spec (draft) |
| [SDEP extensions.md](./SDEP%20extensions.md) | Proposed execution bindings for a future revision | design (proposed) |
| [endGO SDDL spec.md](./endGO%20SDDL%20spec.md) | Service DDL control-plane design; how SDDL/SDP/SDEP converge is still an open call | spec/design |
| [connection-adapters.design.md](./connection-adapters.design.md) | Connection-agnostic shells (HTTP/1.1/2/3, WebSockets, TCP, UDP; gRPC as HTTP/2 binding) × platform adapters (Bun/Node/Deno/Cloudflare/Fastly), shell contract, platform matrix, `endgo/connections` contract, cloudC adapter abstractions | implemented as marked — TCP/UDP shells, Deno WS seam, Node HTTP/2 opt-in; Bun/Deno UDP beta, Fastly CLI unverified, no `fastly-compute` profile |
| [capability-manifest.design.md](./capability-manifest.design.md) | Reflect/declare/reconcile capability manifest; env narrows, never widens | design — step (a) implemented in `src/capabilities.ts`; header predates the code |
| [portability-types.design.md](./portability-types.design.md) | Generic core (`types: []`), structural seams, scoped conformance programs, runtime matrix | implemented |
| [Adding accessControl.json to endGO.md](./Adding%20accessControl.json%20to%20endGO.md) | Declarative per-endpoint access control, incl. JWT/SSC selection | implemented (`src/builtins/accessControl.ts`) |
| [identity.design.md](./identity.design.md) | Visitor/user/service principals, JWT-as-transport, identity provider layer | design — core implemented in `src/auth/identity.ts`; header predates the code |
| [zero-trust.design.md](./zero-trust.design.md) | Zero-trust principles mapped to mechanisms; §7 records the nine auth decisions | design — AuthAuthority + Guard implemented in `src/auth/`; header predates the code |
| [cloudc-auth.design.md](./cloudc-auth.design.md) | Better Auth on the CloudC abstraction | design — binding not built; runnable example in [examples/better-auth/](../examples/better-auth/README.md) |
| [test-plan.design.md](./test-plan.design.md) | Auth/identity/zero-trust test plan; endGO testing endGO, manifest as oracle | design — suite implemented in [examples/test-suite/](../examples/test-suite/README.md) |
| [policy.design.md](./policy.design.md) | Configuration over codification: `definePolicy` root, per-subsystem policy, never-widens ceilings, unknown keys boot error, provenance; pending truths specified by failing tests in `pending-tests/` (`npm run test:pending`) | design (pending) — intention + failing tests checked in 2026-12-30; policy layer not built |
| [deployment.design.md](./deployment.design.md) | Deployment example: bundle endpoints + middleware as a package, upload changed files to STAGE via endGO APIs, practice-performance gate before PROMOTE to LIVE, big-hook ROLLBACK to PREVIOUS, all over SDEP; pending truths in `pending-tests/deployment.pending.ts` | implemented as example (`examples/deployment/`, default-suite tests) — manager-level gate; persistence/signing/core gate pending |
| [known-issues.md](./known-issues.md) | Known issues, shipped defaults awaiting ratification, and sequenced next steps bridging intention to code | reference — updated 2026-12-30 |
| [commerce.design.md](./commerce.design.md) | Digital commerce core (`endgo/commerce`, `endgo/commerce/paddle`): catalog, provider seam (Paddle first, Stripe second), ledger, entitlement derivation, agent mandates, Paddle webhooks; physical via Shopify parked | design — v1 build contract, 2026-12-28 |
| [paddle-cloudflare.design.md](./paddle-cloudflare.design.md) | Paddle on Cloudflare: D1 commerce store + KV entitlement cache (`endgo/commerce/cloudflare`), deployable Worker example with fail-closed config, explicit Paddle environment | implemented as code+example 2026-12-31 — not pushed/deployed; live sandbox/deploy pending (truths 27–28) |
| [dynamic-worker-loader.design.md](./dynamic-worker-loader.design.md) | SDEP packages on Cloudflare Dynamic Workers: injectable PackageLoader seam, `endgo/sdep/cloudflare` adapter (digest+config isolate IDs, outbound none default, empty env), example host Worker | implemented locally 2027-01-01, fake-loader tested — live execution pending (truth 29) |
| [cloud-management.design.md](./cloud-management.design.md) | Cloud Management (`endgo/cloud-management`): local-first Bun dashboard + provider seam (Cloudflare first, GCP/AWS pending truths 32–33), policy/confirm/practice gates, hash-chained audit ledger, demo provider; example in [examples/cloud-dashboard/](../examples/cloud-dashboard/README.md) | implemented locally 2027-01-01, fake-fetch/demo tested — live Cloudflare pending (truth 31) |
| [deployment-targets.design.md](./deployment-targets.design.md) | Deployment targets: FaaS and container as materialization kinds (function/container/local-process), intent → target compatibility check fail-closed with guidance, Lambda adapter (`endgo/adapters/lambda`), container packaging example; targets in `endgo/cloud-management` | implemented locally 2027-01-02, synthetic-event tested — live Lambda/container/Azure pending (truths 34–36), image unbuilt (no Docker) |
| [agentic-ai.design.md](./agentic-ai.design.md) | Agentic AI (`endgo/agentic-ai`): home AI gateway — KIND layer (chat/embedding/agent-run/context+template/FILE) over TYPE providers (OpenAI-compatible cloud, loopback-pinned local, Anthropic-style, demo), policy-gated routing/fallback, hash-chained usage ledger, MCP client proxy with exact-name allowlists (D1–D9 untouched); example in [examples/ai-gateway/](../examples/ai-gateway/README.md) | implemented locally 2027-01-02, fake-fetch/demo tested — live local/cloud/MCP/stdio pending (truths 37–40) |
| [eande.design.md](./eande.design.md) | endGO/EandE engage & entitle service (`endgo/EandE`): consent-gated tracking, bounded usage ingest, deterministic offers, entitlement checks, purchase recovery, subscription initiate/cancel, refund/chargeback policy | design — v1 build contract, 2026-12-28 |
| [endGO Feature Spec - 202612.md](./endGO%20Feature%20Spec%20-%20202612.md) | December 2026 feature contracts F1–F13, decisions Q1–Q10 | spec (working draft) |
| [endGO Implementation Plan - 202612.md](./endGO%20Implementation%20Plan%20-%20202612.md) | Delivery gates for the feature spec | plan (working draft) |

## Plans for unbuilt work

| Doc | Purpose | Status |
| --- | --- | --- |
| [data-first-codegen.plan.md](./data-first-codegen.plan.md) | Generate endpoints/contracts from SQL + OpenAPI (BetaBug worked example) | plan — generation ~0% built |
| [meta-mcp.implementation.plan.md](./meta-mcp.implementation.plan.md) | Meta-MCP delivery plan; decisions D1–D9 | plan — D1–D9 open; `endgo/mcp` is a catalog seam, no wire server |
| [dynamic.mcp.md](./dynamic.mcp.md) | Dynamic MCP catalog + `/mcp` endpoint design | design (proposed); catalog seam implemented |
| [mcp-authoring.plan.md](./mcp-authoring.plan.md) | How developers get tools into the MCP catalog | plan (proposed) |

## Platform guides

| Doc | Purpose | Status |
| --- | --- | --- |
| [platforms/README.md](../platforms/README.md) | Platform deployment directory overview | reference |
| [platforms/GETTING_STARTED.md](../platforms/GETTING_STARTED.md) | Deploy your first endGO app | reference — Fastly path unverified (adapter + example only) |
| [platforms/DEPLOYMENT.md](../platforms/DEPLOYMENT.md) | Deployment quick start per platform | reference — no CI workflows ship in this repo; Fastly deploy unverified |
| [platforms/PLATFORM_COMPARISON.md](../platforms/PLATFORM_COMPARISON.md) | Platform capability comparison matrix | reference — platform capability vs endGO shell distinguished; authoritative platform matrix is [connection-adapters.design.md](./connection-adapters.design.md) §5 |
| [platforms/cloudflare/README.md](../platforms/cloudflare/README.md) | Cloudflare Workers starter (Wrangler) | reference |
| [platforms/cloudflare/cloudflare.notes.md](../platforms/cloudflare/cloudflare.notes.md) | Cloudflare platform notes | reference |
| [platforms/fastly/README.md](../platforms/fastly/README.md) | Fastly Compute example service via `serveFastly` | reference — CLI build/deploy unverified |

## Assets and external references

`endGO old.svg`, `endGO stylized logo.jpeg` are brand assets. The
`.webloc` files (`Better Auth - Intro`, `Cloudflare Workers - Global
Serverless Functions Platform`, `How a Neon backend fits together`)
are saved external links, not endGO documentation.

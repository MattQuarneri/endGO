---
name: endgo
description: Build, deploy, or modify endGO apps and the endGO framework itself — endpoint-oriented, zero-dependency, web-standards framework running on Cloudflare Workers, Fastly Compute, Bun, Deno, and Node over a Unified Event Model core. Use when writing endpoints, picking a runtime adapter, declaring capabilities, adding transports/auth/cache, adding a platform seam, or reviewing/merging an endGO batch.
---

# endGO

Depth lives in [docs/agent-guide.md](../../docs/agent-guide.md); doc
status (implemented/design/plan/spec) in
[docs/README.md](../../docs/README.md). Read the guide section for the
subsystem you are touching before writing code. Never document or
claim unbuilt things as built — the honest list is agent-guide §11.
This skill ships inside the npm package (`skills/` in `files`), next
to the guide, so an installed package carries both.

**Naming rule:** the project is **endGO** in prose; the npm package
specifier is lowercase **`endgo`** in every import (`from 'endgo'`,
`from 'endgo/adapters/deno'`) — module resolution is case-sensitive
and the project casing does not resolve. Class stays `endGO`, env
vars stay `ENDGO_*`.

## Workflow

1. **Inspect live state first.** Check the actual checkout, branch,
   and HEAD; check live main/remote before declaring anything absent,
   pushed, merged, or live. Merged ≠ live; a green suite ≠ `tsc`
   passes. Verify, then report.
2. **Pick the runtime adapter — entry shapes differ and fail
   silently when wrong:**
   - Workers: `export default app`
   - Deno: `serveDeno(app, { port })` or
     `export default { fetch: denoFetchHandler(app) }` — never
     `Deno.serve(app.fetch)` (handler info is not `workerEnv`)
   - Fastly: `serveFastly(app)` — never `export default app`
     (fetch-event dispatch; default export receives no requests)
   - Bun: `app.listen(port)` or `serveBun(app, { port, hostname })`
   - Node: `serveNode(app, { port }, cb)`; HTTP/2 is the explicit
     opt-in `serveNode(app, { port, http2: true })` (h2c)
   - TCP/UDP: `endgo/connections` — `defineConnectionEndpoint(...)`,
     `serveTcp(endpoint, { port, hostname?, host?, manifest? })`,
     `serveUdp(endpoint, { port, hostname?, host?, manifest? })`
     (explicit structural host/seam options, finite caps, atomic
     effects, reconcile-before-bind; Node/Bun/Deno hosts ship,
     Bun/Deno UDP `beta`, Cloudflare TCP beta platform path/not
     implemented (manifest `none`) and Cloudflare/Fastly UDP +
     Fastly TCP none — fail closed).
     Contract + matrix:
     [connection-adapters.design.md](../../docs/connection-adapters.design.md).
     WebSocket shells: `endgo/adapters/ws-{bun,cloudflare,deno}`
     (Node/Fastly gaps); HTTP/3 is ingress-only, never a native
     claim; gRPC is an HTTP/2 binding, step (c) ahead.
3. **Declare capabilities before code.** State endpoint requirements,
   `probeRuntime()` + `reconcileCapabilities(reqs, manifest,
   operatorConfigFromEnv(env))` at boot. Env
   (`ENDGO_TRANSPORTS`, `ENDGO_CAPABILITY_*`, `ENDGO_BIND_*`) enables,
   links, and narrows — **never widens**; unknown names are boot
   errors. If boot reconciliation fails, fix the declaration or the
   deployment, never bypass the check.
4. **Write the endpoint.** `app.end(path, handler | verbMap)` for
   HTTP (`REQ_CTX_RES` tripartite `{ request, requestor, server }`);
   `defineEndpoint({ signature: 'ACTOR_EVT_SRV', eventHandler, input,
   output, mcp })` for multi-transport operations returning effects
   (`reply`/`emit`/`setSession`/`close`). Body via lazy pure-callback
   accessors (`request.resolved.body.json(cb)`); requestor is a frozen
   snapshot — replace, never mutate.
5. **Validate the exact tip:** `npm run check:all` (core + Node +
   Bun + Workers + Deno conformance), `npm run build`, `bun test`,
   `npm run smoke:package`. Grep `dist/**/*.d.ts` for
   `node:`/`bun:`/`@types`/`@cloudflare` type references — must be
   none.
6. **Adversarial-review invariants before merge.** Reproduce holes by
   running code (fail-open paths, env widening, shape-vs-honesty,
   double registration, stale-cache redeems), fix gated holes, state
   residual limits. Review-before-merge is the owner's chosen gate
   for substantial batches.
7. **Review-branch discipline.** Work on a review branch off current
   main, one batch one branch, compare-verify (N ahead / 0 behind,
   only intended files) before announcing a push. **Never push or
   merge main without the owner's explicit word** for that job; an
   explicit instruction overrides for that job only. Delete the
   branch after merge; rebase the next batch onto new main.

## Recipes

- **Add an endpoint:** declare requirements → `app.end` or
  `defineEndpoint` → accessControl policy if authenticated
  (undeclared credential policy = deny; JWT/SSC selected per
  endpoint) → test case in `examples/test-suite/cases.ts` via
  `defineCase` (manifest is the oracle: skip-with-reason, never
  silent pass) → validate (step 5).
- **Add a runtime adapter / platform seam:** follow the five steps in
  [portability-types.design.md](../../docs/portability-types.design.md):
  structural `*Like` interface in `src/platform/seams.ts`
  (function-typed members, no platform types, no `any`) → type-only
  stub + `paths` entry only if core must name the host module →
  runtime `validate*` shape check, captured references, fail closed →
  scoped `type-tests/platform-*.ts` conformance program (one runtime
  per program) → dist-leakage + zero-runtime-deps check. If core
  wants `if (runtime === 'bun')`, that is a missing seam.
- **Add a capability:** extend the manifest type/profile in
  `src/capabilities.ts`, wire env parsing fail-closed (typo = boot
  error), surface in META CAPABILITIES by name only (never secret
  values), add reconcile tests for narrow/link/refuse-to-widen.
- **Debug a boot reconciliation failure:** read the `decisions` list
  and the error's remedy — it names what manifesting the intention
  failed on. Usual causes: capability `=on` the runtime lacks,
  typo'd `ENDGO_*` name, unrecognized runtime (`probeRuntime`
  fail-closes; Fastly has no profile yet), backing that can't
  deliver declared persistence/coherence. Fix declaration or
  deployment; do not add a bypass flag.

- **Sell digital goods / add entitlements:** `endgo/commerce` core +
  `endgo/commerce/paddle` provider + `endgo/EandE` engage & entitle
  (exact-case subpath; agent-guide §8.5). Paddle is digital-only — a
  physical item bound to Paddle fails at catalog boot; Shopify is
  parked for physical, Stripe is a documented seam only. Webhooks
  are the only grant/revoke path (thin verify → ledger → 200;
  entitlements derive by ledger replay). Agents buy only under a
  mandate (caps, SKU allowlist, approval threshold) and receive a
  human-approved checkout link, never credentials. Mandates/intents
  persist; period spend is ledger-derived; approval above threshold
  is a separate recorded owner step before checkout. EandE tracking
  is consent-gated server-side (mounted VID endpoints need a
  `resolveVid` binding); offers are deterministic/explainable.

## Guardrails

- **Fail closed everywhere:** unknown runtime, unknown env name,
  misshapen host global, undeclared credential policy, corrupt
  backing row on the atomic path — error with guidance, never
  silently degrade.
- **Env never widens** and is read once at the composition root;
  core logic never branches on env or runtime identity.
- **No platform globals in core** (`types: []`); no runtime
  dependencies or peerDependencies; platform types only in scoped
  conformance programs.
- **Security invariants are unflaggable:** auth verification, Guard
  suspension/no-auto-clear, fail-closed reconciliation cannot be
  disabled by flag or env. A flag may select which conforming
  implementation runs, never whether the invariant holds.
- **Shape validation ≠ honesty:** a correctly-shaped lying host
  passes. Document what checking cannot prove; don't overclaim
  (e.g. Fastly CLI build/deploy is unverified; `endgo/mcp` is a
  catalog seam, not a wire server; Better Auth binding and data-first
  codegen are unbuilt).
- **Verify before claiming:** live branch/main state, compare
  counts, test numbers, and deployed behavior come from commands you
  ran on the exact tip — not from memory or a summary. Correct your
  own earlier wrong premise plainly when a check disproves it.
- Record only decisions the owner explicitly made; recommendations
  stay recommendations until picked. Spell out acronyms before
  asking for a decision on them.

## Pointers

- [docs/agent-guide.md](../../docs/agent-guide.md) — full guide
  (mental model, transports, cloudC, auth/Guard, cache/structures,
  pitfalls, not-built list)
- [docs/README.md](../../docs/README.md) — every doc with honest status
- [portability-types.design.md](../../docs/portability-types.design.md) —
  seams and conformance discipline
- [capability-manifest.design.md](../../docs/capability-manifest.design.md) —
  declare/reconcile design
- [connection-adapters.design.md](../../docs/connection-adapters.design.md) —
  connection shells (HTTP/1.1/2/3, WS, TCP, UDP) × platforms, shell
  contract, `endgo/connections`, cloudC adapter abstractions
- [SDEP_Unified_Event_model_implemented_by_endGO.md](../../docs/SDEP_Unified_Event_model_implemented_by_endGO.md) —
  canonical handler model
- [commerce.design.md](../../docs/commerce.design.md) /
  [eande.design.md](../../docs/eande.design.md) — digital commerce +
  engage & entitle design (agent-guide §8.5 for usage)
- [identity.design.md](../../docs/identity.design.md) /
  [zero-trust.design.md](../../docs/zero-trust.design.md) /
  [cloudc-auth.design.md](../../docs/cloudc-auth.design.md) — auth design
  and the nine recorded decisions

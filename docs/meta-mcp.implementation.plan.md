# Meta-MCP implementation plan for endGO

Status: proposed — draft for Matthew's verdict, revised 2026-12-11 after Matthew corrected two current-state errors in the first draft (see §2). Committed to main 2026-12-11 at Matthew's instruction.
Date: 2026-12-10, revised 2026-12-11. Repo: `MattQuarneri/endGO` (fork of `mentic-cognitive-systems/endGO`), based on main `13914a6` ("SDDL ideas", 2026-12-12T04:18Z; MCP authoring plan landed at `140e18d`). BetaBug inputs: `MattQuarneri/taskimatic.com`, `betabug/`.

> **Status note — 2026-12-17.** Matthew has made the SDEP Unified Event Model canonical/ultimate, and the SDEP control plane is implemented on main at `905eaa9c`. The `endgo/mcp` catalog seam is implemented locally (uncommitted): descriptor projection, provider interface, transforms, hidden-means-uncallable, and the `ACTOR_EVT_SRV` event binding (a tool call is a unified event through the same dispatcher/policy as HTTP/WS/RPC). The wire server and entry point are **not** built: decisions D1–D9 below remain parked, and their recommendations stay recommendations — nothing in the seam silently decides them (e.g. tool names are not normalized, pending D4). Baseline tests with the local unified implementation: 129 pass / 1 fail / 1 error (pre-existing cloudland, unchanged).

## What this plan is

This is the delivery plan *over* the three existing endGO plans. It does not replace them; it sequences them, resolves where they disagree, and says what to build first, what to borrow from FastMCP, and what is blocked on something else.

Sources read for this plan (all verified 2026-12-10):

- `docs/dynamic.mcp.md` (17 KB, proposed) — the wire protocol, catalog, Code-First SDK facade, composition, WebConnect demo. Protocol target MCP 2026-07-28.
- `docs/mcp-authoring.plan.md` (21 KB, proposed) — how tools get into the catalog: authoring API, 7 providers, transforms, overlay/curation, dev loop.
- `docs/data-first-codegen.plan.md` (32 KB) — the data-first IR, `Operation`, PostgREST binding, `endgo check`, `packages/gen`, BetaBug worked example. The MCP data provider reads its IR.
- `docs/Adding accessControl.json to endGO.md` (27 KB) — the declarative policy system both MCP plans depend on (`accessControl()`, `evaluateAccessControl()`, `evaluateMcpAccess()`).
- `PRD.md`, `README.md`, `src/endpoint.ts`, `src/endGO.ts`, `src/builtins/validate.ts`, `src/builtins/accessControl.ts` (576 lines, built 2026-12-08 in `d311c1d` — see §2), `examples/mcp-hello-world/` (`app.ts`, `accessControl.json`, `mcp/hello.js`, `mcp/serverSecret.js`, `client.html`/`client.ts`), `tests/access-control.test.ts`.
- BetaBug: `MattQuarneri/taskimatic.com` `betabug/betabug.openAPI.json` (75,587 bytes, OpenAPI 3.1, 10 paths / **25 operations** (3 RPCs + 22 table ops; count corrected 2026-12-17 — earlier drafts said 22 total), no `x-endgo` yet), `betabug/betabug.sql` (23,107 bytes, 6 tables + `poll_results` view, 3 RPC functions, roles `betabug_web`/`betabug_admin`), `betabug/gen_openapi.py`, `betabug/betabug.md`. Note: these are in the `taskimatic.com` fork, not `MattQuarneri/taskimatic`, and are not deployed at taskimatic.com/betabug/ (404 there) — which is why earlier searches missed them.
- `docs/endGO SDDL spec.md` (61,702 bytes, added 2026-12-12 in `13914a6`; read in full 2026-12-11 local) — Service DDL: a Bun-based live-deploy control plane (`/_end/v1/*`), not a data/IR spec. It does **not** change Phase 7's gating; it raises a separate live-catalog question (§13, D9).
- FastMCP: `PrefectHQ/fastmcp`, TypeScript package `@prefecthq/fastmcp-ts` **v1.18.2**, `ts/src/server/FastMCP.ts` (2,659 lines), `tool.ts`, `resource.ts`, `prompt.ts`, `transform.ts`, `context.ts`, `src/server/openapi/`, `src/server/proxy.ts`, `src/cli/commands/`. Read from source, not docs alone.

## 1. The solution, in one paragraph

One operation, declared once, is callable over HTTP and over MCP with identical policy, validation, and ports. A developer writes `mcp.tool()` (or drops a file in `mcp/`, or declares `mcp: true` on an endpoint, or points at an OpenAPI spec, or — later — at the data-first IR), the catalog builder merges every provider into one immutable, per-requestor-filtered snapshot, `accessControl.json` decides what each caller can see and call, and the server answers `server/discover` / `tools/list` / `tools/call` over Streamable HTTP at `/mcp`, plus a per-caller typed `/mcp/sdk.js` facade for Code-First orchestration. FastMCP supplies the ergonomics and the pure-logic patterns (return conversion, transforms, RouteMap, naming, director); endGO supplies the wire core, the policy, the shared operation, and the edge portability. Nothing from FastMCP's protocol layer, Node-only surface, or ambient context is copied.

## 2. Current state — verified, not assumed

Correction (2026-12-11, Matthew): the first draft of this section was wrong in two places, because it was built on a Nov 20 local checkout (`df5b829`) and searched the wrong taskimatic repo. Both are fixed below and the phases that depended on them (1, 4, 7) are revised. The lesson is recorded so it is not repeated: check live main, not a stale checkout, before declaring something missing.

- **Core is real; `accessControl.json` is built; the MCP catalog/wire is not.** `defineEndpoint` (lazy load with dedupe + retry), Standard Schema validation in `validate.ts`, frozen requestor + IoC services, `app.mount()`, Trie/RegEx routers, CloudC core + Cloudflare/LandCloud providers all exist. **`src/builtins/accessControl.ts` exists on main** (576 lines, added 2026-12-08 in `d311c1d` "access control and MCP example", re-exported from `src/builtins/index.ts`): `accessControl(source, options?)` middleware (static policy or getter), pure `evaluateAccessControl()` / `evaluateMcpAccess(policy, target, subject)`, `validateAccessControlPolicy()` (fail-closed at load), `McpOperationTarget` with `httpBinding` inheritance. `tests/access-control.test.ts` (228 lines, 5 tests) covers policy validation, public/roles/domains/users/denyAll, MCP inheritance, middleware integration, and an end-to-end hello-world test. What does **not** exist yet: `src/mcp/`, an `endgo/mcp` export, an `mcp` field on `EndpointDefinition`, a JSON Schema 2020-12 validator, SSE/stdio primitives, any CLI.
- **The hello-world example is in the repo and runs on accessControl.** `examples/mcp-hello-world/` (`app.ts` 256 lines, `accessControl.json`, `mcp/hello.js`, `mcp/serverSecret.js`, `client.html`, `client.ts`, `server.ts`) implements `server/discover`, `tools/list`, `tools/call` with a hand-rolled JSON-RPC switch, per-caller filtering via `evaluateMcpAccess()`, and client-side code delivery gated by `/mcp/code/*` rules (`hello.js` public, `serverSecret.js` deny-all, `tool:server_secret` behind the `adminOnly` policy). Phase 2 ports this to `createMcp()`; it does not start from zero.
- **BetaBug inputs exist.** In `MattQuarneri/taskimatic.com` (the fork of the site assets, not `MattQuarneri/taskimatic`): `betabug/betabug.openAPI.json` (OpenAPI 3.1, 10 paths / **25 operations** (3 RPCs + 22 table ops; corrected 2026-12-17) — `getConfig`/`submitReport`/`submitPollResponse` RPCs plus admin table ops on `apps`, `poll_rules`, `poll_questions`, `status_records`, `reports`, `poll_responses`, `poll_results`; security schemes `bearerAuth` + `anonKey`; no `x-endgo` annotations yet) and `betabug/betabug.sql` (6 tables + `poll_results` view, 3 RPC functions `config`/`report`/`poll_response`, roles `betabug_web`/`betabug_admin` with explicit GRANTs), plus `gen_openapi.py` (the scaffold script the data-first plan mentions) and `betabug.md`. They are not deployed at taskimatic.com/betabug/ (404), so the live site is not the source of truth — the fork is.
- **Data-first codegen is still ~0% built.** No `packages/gen`, no `endgo` CLI, no `gen/ir.json`, no `EndgoIR`, no `endgo/ops` / `endgo/rest`, no CloudC `table` capability, no PGlite/sqlc integration in endGO. The BetaBug *inputs* now exist, which unblocks data-first Phase 0 (hand-written spike) and gives Phases 4 and 7 a real test target — but the generator/IR that Phase 7 projects is still unbuilt, so Phase 7 remains gated on data-first Phases 0–3.
- **Still missing.** `docs/gateway-development-plan.md` (the Metaprogramming goal the authoring plan cites), `docs/cloudC.plan.md`, `docs/cloud.brainstorm.md`, WebConnect sender code in endGO, an OpenAPI loader / `x-endgo.mcp` parser. (`docs/endGO SDDL spec.md` was read 2026-12-11 local — see §13; it is a deploy control plane with no MCP, accessControl, OpenAPI, IR, or BetaBug content, so Phase 7 stays gated exactly as written.)
- **Repo health (re-verify before Phase 0).** Nov 27: `bun test` red on main as committed (81 pass / 1 fail / 1 error — landcloud rename fallout; `package.json` still exports `./adapters/landcloud`) and `tsc` clean on `src` only; a local landcloud fix made the Nov 20 checkout green (82/0) but was uncommitted. Dec 8 added accessControl + hello-world + tests, so the test count and status on current main (`13914a6`) must be re-measured in Phase 0 — do not carry the Nov 27 numbers forward. No root CI, package v1.0.0 not on npm, no `dist/`, no tags/releases.
- **The two MCP plans agree on the shape, disagree on three seams** (detail in §4): entry-point constructor, SDK-facade timing, and tool naming / collision-check ordering. This plan settles them as recommendations in §4; Matthew decides.

## 3. Principles (non-negotiable unless Matthew changes them)

1. **Zero-dependency core, zero cost for non-MCP apps.** `endgo/mcp` is a separate entry (`"./mcp"` in `package.json` exports → `dist/mcp.js`), never imported from `src/index.ts`. Validator, `fetch`, and LLM providers are injected.
2. **Explicit `ctx`, frozen requestor.** No ambient `getContext()` / `AsyncLocalStorage` (FastMCP's design, correctly rejected in the authoring plan). `ctx = { requestor, services, signal, log, progress, mcp.call, elicit }`. Workers have no reliable ambient context; the requestor must stay a visible input.
3. **Hidden means uncallable.** FastMCP's transform-hidden components stay callable by original name. endGO deliberately diverges: discovery and access stay aligned. `discoverable: false` remains the separate internal-only option.
4. **One operation, two bindings.** Generated HTTP endpoint and generated MCP tool for the same operation share the `Operation`, policy, validation, and ports. Policy and business rules live at the operation boundary, never in a binding.
5. **Generation produces a candidate catalog; curation is first-class.** New write candidates default to `expose: false` in `mcp.overlay.json`. "Really easy" means easy to get a *good* catalog, not easy to dump 300 endpoints on a model (FastMCP's own warning, taken seriously).
6. **Bound, not exposed.** Tenant / owner columns and account IDs are filled from `ctx.requestor` by `bind()` and never appear as model-visible arguments. A caller must not be able to supply them.
7. **Fail closed.** Unknown validator, unresolvable schema, missing policy reference, name collision, or policy-load failure fails at registration / load, never silently at first call. `endgo check` semantics extend to the MCP catalog.
8. **Per-requestor filtering, re-enforced on call.** Discovery filtering by `accessControl.json` is not a UI hint; `tools/call`, `resources/read`, and `prompts/get` re-evaluate `evaluateMcpAccess()`.

## 4. Decisions to settle before coding (recommendations in brackets)

| # | Decision | Recommendation | Why / consequence |
|---|---|---|---|
| D1 | Entry point: `createMcp()` + `app.mount('/mcp', mcp.fetch)` (authoring plan) vs `createMcpHandler(app, { authorize })` (accessControl doc §7) | **One constructor: `createMcp({ name, version, policy })`, mounted via `app.mount`.** `createMcpHandler` becomes a thin alias only if a second caller needs it; do not ship two constructors. | Two constructors for one object will diverge. `app.mount` already exists, sorts longest-prefix-first, strips the prefix, and runs middleware for mounts — so `bearerAuth` + `accessControl` apply for free. |
| D2 | `mcp` as separate object vs facet of the app (`app.tool()`) | **Separate object** (authoring plan's assumption). | Keeps core zero-cost, lets one app serve several filtered catalogs (`/mcp`, `/mcp/readonly`). Revisit only if the facet proves simpler after Phase 2. |
| D3 | SDK facade timing: dynamic milestone 1 ships `/mcp/sdk.js` + `/mcp/sdk.d.ts`; authoring step 5 puts `codeMode()` last | **Facade in Phase 6, not Phase 2.** Ship `tools/list`/`call` first; the facade is a projection of a stable catalog, and building it early bakes in an unstable schema shape. Dynamic milestone 1 is therefore split (see §6). | Avoids rework; `codeMode()` and the facade land together over the same catalog. |
| D4 | Tool naming: `snake_case` everywhere vs preserve operation IDs; collision check before or after transforms | **`snake_case` everywhere; collision check runs twice — before transforms (source names) and after (final names) — and a rename may never shadow a policy-protected tool.** | Friendly renames without a security hole. The after-transform check is the one that must fail closed. |
| D5 | JSON Schema 2020-12 validator for the raw-schema path | **Injected, not bundled; recommend one validator by name in docs after a spike** (candidate: a small validator that runs in Workers; do not pick on reputation alone). Core stays zero-dep. | Both plans flag this open. A spike in Phase 0 (validate a 200-line schema in Bun + a Worker) settles it with evidence. |
| D6 | Where the CLI lives: `packages/gen` (data-first), `packages/cli`, or `bin` in the main package | **One `endgo` CLI, `bin` in the main package, with `endgo mcp …` and `endgo gen …` as subcommands sharing option parsing.** Do not build two CLIs. | The MCP CLI (`dev/inspect/call/curate/build`) and the codegen CLI (`ir/check/gen/diff`) share entry-point resolution and `--as` handling. Decide in Phase 0; it affects Phase 3 scaffolding. |
| D7 | OpenAPI test target: authoring step 3 says "test against the BetaBug spec" | **Use the real BetaBug spec** (`MattQuarneri/taskimatic.com` `betabug/betabug.openAPI.json`, **25 operations** = 3 RPCs + 22 table ops; corrected 2026-12-17), vendored as a test fixture with its provenance recorded; add a small synthetic fixture only for edge cases BetaBug lacks (parameter collisions, `x-endgo.mcp` overrides — BetaBug has no `x-endgo` yet). | The spec exists (corrected 2026-12-11); testing against a substitute would waste the worked example. The vendored copy doubles as the snapshot corpus. |
| D8 | Protocol scope: modern 2026-07-28 only, or a 2025-11-25 legacy adapter too | **Modern only in Phases 2–6; legacy adapter is a Phase 8 spike, gated on a real client needing it** (test ChatGPT / tunnel clients first, per dynamic.mcp.md). | FastMCP TS is dual-era and its legacy path is the expensive half (session stores, SSE resumability). Do not pay it before a client demands it. |

## 5. What to borrow from FastMCP TS 1.18.2 — and what not to

Borrow (pure logic, portable to a zero-dep multi-runtime core):

- **Authoring shape:** `tool/resource/prompt(config, handler)` with config and handler as separate arguments (left-to-right generic inference); `ToolConfig`'s two orthogonal schema layers — Standard Schema `input`/`output` for runtime validation, explicit `inputSchema`/`outputSchema` for advertisement.
- **Schema resolution order:** native `~standard.jsonSchema` → Zod v4 `z.toJSONSchema()` (dynamic import in FastMCP; in endGO, via the injected validator / schema lib) → warn-and-degrade to `{ type: 'object' }` — except endGO fails at registration when a validator has no derivable schema (authoring plan §Schemas; stricter than FastMCP, keep it).
- **Return conversion tables** (`tool.ts:35-115`, `resource.ts:82-127`, `prompt.ts:95-122`): string → text; plain object → JSON text + `structuredContent`; array → JSON text only; `Image`/`File` wrappers; `ToolResult` / `ResourceResult` / `PromptResult` as escape hatches. Adapt `Buffer`/base64 to `Uint8Array` + Web-standard base64.
- **Error split:** input-validation failure → protocol `InvalidParams` before the handler runs; output-validation failure → `isError: true`; other throws → `isError: true` with structured error metadata (`code`, `retryable`, `retryAfterMs`); `ProtocolError` from auth/rate-limit middleware re-thrown as a protocol error. Try/catch outside the middleware chain.
- **Transform model:** view types (`ToolView`/`ResourceView`/`PromptView`), `null` = hide, chain in registration order, synthesized tools (`list_resources`, `list_prompts`) checked before registered tools, built-ins (`rename`, `redescribe`, `filter`, `namespace`, `toolSearch`, `codeMode`) — with endGO's hidden-means-uncallable divergence.
- **Mount semantics:** live mirroring into the parent's maps, `${prefix}_` names, scheme-preserving URI prefixing (`data://x` → `data://prefix/x`), collision throws at mirror time, child remains sole validator (`delegatesValidation`).
- **OpenAPI pure functions:** RouteMap first-match semantics, naming (slugify → 56-char truncate → per-type `_2` dedup), flat input schema + parameter map with `name__location` collision suffixes, director serialization (style/explode, path encoding incl. `.` → `%2E`, first-content-type body dispatch), output `{result}` wrapping, `readOnly`/`writeOnly` direction filtering. Assembly shape: parse → route-map → name → register through ordinary `tool()/resource()`, with `routeMapFn` / `componentFn` hooks.
- **CLI shapes:** `inspect` / `list` / `call` / `discover` / `run` / `dev`, the `--url | --command | --file` target triad, `call` with `key=value` args + schema coercion + fuzzy "did you mean" suggestions. Implementation must be re-imagined in-process for `endgo mcp …` (no `tsx` spawn, no `chokidar`).

Do NOT copy:

- The **protocol layer**: `@modelcontextprotocol/*` v2 (wire, dual-era router, session stores, SSE resumability, OAuth server, `server/discover` implementation). endGO's `dynamic.mcp.md` owns this; FastMCP is the reference for *behaviour*, not code.
- **Node-only surface:** `AsyncLocalStorage`, Express, `node:crypto/http/fs/vm/child_process`, `chokidar`, `tsx` spawn, OTEL `TracedServer`, `Buffer`.
- **Ambient context and deprecated push:** `getContext()`, `sample()` / `elicit()` / `listRoots()` — deprecated in FastMCP itself in favour of `inputRequired(...)` returns; endGO uses explicit `ctx` + `input_required` multi-round-trip flow.
- **Python-parity contract:** byte-for-byte snapshots, deliberate quirks (`required: []`, in-place body-schema mutation, `x-fastmcp-top-level-schema` leak), "everything is a tool" OpenAPI default. endGO defines its own snapshots and its safer default (GET-only tools; writes opt-in).
- **Auth breadth:** full OAuth 2.1 server with DCR, JWT/introspection verifiers, `remoteAuth` + RFC 9728 metadata. endGO needs only the seam: verifier → frozen requestor → `accessControl.json`.
- **SSE transport** (FastMCP TS does not support it; neither should endGO — Streamable HTTP + stdio only).
- **Apps/UI providers** (`FastMCPApp`, Approval/Choice/FileUpload/FormInput, GenerativeUI): out of scope for this plan; revisit only if a UI use case is commissioned.

Two source-vs-docs discrepancies found while reading FastMCP (do not propagate them): `ts/AGENTS.md` claims tool `name`/`description` are inferred from the handler — current `tool()` (`FastMCP.ts:1543-1549`) requires both verbatim (only prompts infer); and it claims mount never alters resource URIs — `_mirrorResource` prefixes them after the scheme (`FastMCP.ts:65-69`).

## 6. Delivery phases

Each phase ends with a stated "done when" and a test gate. Do not start the next phase's build work until the previous gate is green — the phases are ordered by dependency, not by numbering in the source plans. Sizes are rough (S < 1 week, M 1–3 weeks, L 3+ weeks of focused work); they are estimates for planning, not commitments.

### Phase 0 — Foundations and hygiene (S)

Goal: a green, trustworthy base and the decisions in §4 settled with evidence, before any MCP code lands.

- Commit the landcloud rename fix (currently uncommitted in the local checkout) and re-run `bun test` + `tsc --noEmit` on main; add root CI (tests + typecheck on push/PR — none exists today).
- Spike D5: validate a representative JSON Schema 2020-12 schema in Bun and in a Cloudflare Worker; recommend one validator by name, with bundle size and cold-start cost.
- Spike D6: pick the CLI home (`bin` in main package, recommended) and sketch `endgo mcp` / `endgo gen` sharing option parsing and entry-point resolution (borrow FastMCP CLI's export-resolution order: explicit export → `default` → `mcp` → `server` → `app`).
- Vendor the BetaBug OpenAPI/SQL inputs as test fixtures with provenance (D7), re-measure `bun test` / `tsc` on current main, and confirm the hello-world example runs as-is before Phase 2 ports it.
- Record D1–D8 decisions in this plan (amend §4) — no code depends on an undecided seam.

Done when: main is green in CI, D1–D8 are recorded, the validator and CLI home are chosen, and the fixtures exist. No MCP code yet.

### Phase 1 — Audit and harden `accessControl.json` (S, was M)

Goal: the policy system both MCP plans depend on **already exists** (`src/builtins/accessControl.ts`, 576 lines, Dec 8; example + 5 tests). This phase is no longer a build — it is an audit of what is there against what Phases 2–6 will require, plus the gaps below. Do not rewrite it.

- Already built and exported from `src/builtins/index.ts` (`endgo/middleware`): `accessControl(source, options?)` (static policy or getter), `evaluateAccessControl()`, `evaluateMcpAccess()`, `validateAccessControlPolicy()`. Audit each against the accessControl doc §5/§7 and the hello-world policy; record any divergence as a fix list, not a rewrite.
- Evaluation order (per the accessControl doc §7): transport gate on `POST /mcp` → `bypass` → `mcp.public` → inherited HTTP `rules` for `target.httpBinding` → named `policy` → `mcp.rules` (wildcards like `tool:admin_*`, `resource:internal://*`) → `mcp.defaultPolicy ?? policy.defaultPolicy ?? 'deny'`.
- Middleware ordering: identity hydration (`bearerAuth` etc.) **before** `accessControl()`; the middleware reads `context.requestor` and never mutates it.
- Per-caller rate/concurrency limits as companion middleware (numbers to be set in Phase 2 when batching lands; the hook must exist now).

Done when: the audit is recorded (what matches the doc, what diverges, what Phases 2–6 still need — rate/concurrency hook, catalog-builder call shape), the existing 5 tests pass on current main, and any divergence fixes are landed or explicitly deferred. `evaluateMcpAccess()` is already callable outside HTTP middleware; Phase 2 consumes it as-is.

### Phase 2 — `endgo/mcp` core + wire, tools only (L)

Goal: dynamic.mcp.md milestone 1, minus the SDK facade (deferred to Phase 6 per D3). The smallest end-to-end slice: a declared endpoint is callable over MCP.

- New `src/mcp/` + `"./mcp"` export. `createMcp({ name, version, policy })`, `mcp.tool()` / `defineTool()`, the `t` zero-dependency schema builder (Standard Schema, emits JSON Schema, infers TS types), Standard JSON Schema resolution (`~standard.jsonSchema` → raw JSON Schema → `t`; fail at registration if no derivable schema — extend `validate.ts`'s `StandardSchemaV1` with `~standard.jsonSchema` and add a directly-callable validation path for `tools/call`).
- Handler signature `(input, ctx) => Output | Promise<Output>` with explicit `ctx` (`requestor`, `services`, `signal`, `log`, `progress`, `mcp.call`, `elicit`). Return normalization and the §5 error split; `McpToolError({ code, retryable, retryAfterMs })` → `isError` with structured metadata; anything else masked by default.
- Endpoint integration: optional `mcp?: { … }` field on `EndpointDefinition`, carried on the frozen `EndpointModule`; one common internal registration path in `app.register()` / `group.register()` that knows the effective group prefix and preserves MCP metadata in every `defineEndpoint()` branch (dynamic.mcp.md's explicit requirement — today `RouteGroup.register` manually re-prefixes). Shorthand `mcp: true` merges the endpoint's `validate({ json, query, params })` schemas; name from operation ID or `METHOD_path` slug (D4).
- Catalog: immutable, deterministically ordered snapshot built from descriptors; discovery independent of lazy handler loading (lazy `load`, same dedupe-and-retry as `defineEndpoint.load`); `silence()` retires catalog entries; per-request filtering via `evaluateMcpAccess()` + re-enforcement on call.
- Wire: MCP 2026-07-28, `server/discover`, Streamable HTTP at `/mcp` via `app.mount('/mcp', mcp.fetch)` (POST, JSON or request-scoped SSE, required headers), `tools/list` + `tools/call` (including JSON-RPC batch arrays), pagination, `ttlMs`/`cacheScope` (private for auth-filtered results), `resultType` on results, structured retryable errors. No resources/prompts wire yet (Phase 5), no stdio yet (Phase 8).
- Port the hello-world example to the new API and delete its hand-rolled JSON-RPC switch; the example should shrink to auth, `accessControl`, and a provider line. Prove: adding a declared endpoint exposes it over HTTP and MCP without editing a separate tool list; root + grouped registration, lazy loading, collisions rejected before registry/routes change, import-graph check for client-allowed `/mcp/*.js` files.

Done when: the ported hello-world serves `server/discover`, `tools/list` (filtered per requestor), and `tools/call` (validated, policy-enforced, structured errors) over Streamable HTTP in Bun and as a Worker `fetch`, with `bun test` green and the example's hand-rolled switch gone.

### Phase 3 — Providers I, transforms, overlay, CLI (L)

Goal: authoring steps 1–2 — how tools get into the catalog, and how a developer inspects them.

- `McpProvider` interface (`list()` metadata-only, `resolve()` lazy) and the catalog builder (merge in registration order, apply transforms, check collisions — twice, per D4 — and policy references, freeze the snapshot).
- Providers: inline (`mcp.tool()` etc., from Phase 2), **filesystem** (generalize the hello-world `mcp/` loader: self-contained files exporting `defineTool()` etc., name defaults to file path, `endgo mcp build` emits `gen/mcp.manifest.ts` with descriptors + `import()` thunks so Workers get static imports and no `node:fs`; Bun/Node scan at boot, `endgo mcp dev` rescans and emits `list_changed`), **endpoint** (`mcp: true` shorthand from Phase 2, hardened).
- Transforms, in the catalog builder, after providers and before the freeze: `rename`, `describe`, `tag`, `hide` (uncallable — §3.3), `args`, `bind` (the security-critical one: fill tenant/owner/account args from `requestor`/`services`/config and hide them), `namespace`, `filter` (e.g. a read-only profile at `/mcp/readonly`), plus the overlay as data (`mcp.overlay.json`, same transforms as JSON — see below).
- `endgo mcp curate`: lists every candidate from every provider with derived name, schema size, annotations, current exposure; sets new write candidates to `expose: false`; on regeneration flags overlay entries whose target disappeared or whose schema changed. Workflow tools are ordinary filesystem tools composing generated ones with `ctx.mcp.call()`.
- CLI (in-process, per §5 — no subprocess spawn): `endgo mcp dev [entry]` (filesystem rescan, prints `/mcp` URL + ready-to-paste client config), `endgo mcp inspect [entry] [--as user-token]` (catalog **as a given requestor would see it**, with schemas, annotations, source provider, and the policy decision for each hidden entry), `endgo mcp call <tool> key=value … [--as …]` (one tool in-process through the full pipeline), `endgo mcp build` (filesystem manifest + import-graph and schema checks). Test helper `mcpTestClient(app, { as: identity })` with `listTools()` / `callTool()`, in-process on every runtime.
- `--as` matters more here than in FastMCP because discovery is filtered per caller; `inspect --as` is how you check that an admin-only tool is actually invisible to a normal user.

Done when: a filesystem tool, an inline tool, and an endpoint tool all appear in one catalog through the builder; `bind()` provably hides a tenant argument (a caller-supplied value is rejected / ignored, never honoured); `inspect --as admin` vs `--as user` differ exactly as the policy says; `curate` writes a correct overlay and flags a stale entry on regeneration.

### Phase 4 — OpenAPI provider (M)

Goal: authoring step 3 — curated generation from a spec you may not own.

- `openApiProvider({ routeMaps })` with FastMCP's ordered first-match semantics and endGO's safer default: GET (with or without path params) → read-only tool; everything else → `exclude` unless an explicit map, `x-endgo.mcp`, or overlay entry says otherwise. Per-operation overrides from `x-endgo.mcp` (shape sketched in dynamic.mcp.md) or the overlay file.
- Two targets: **upstream API** (calls out through injected `fetch`, base URL + explicit credential mode — service credential or token exchange, never blind forwarding, consistent with `mountMcpUpstream`) and **this app** (calls through the shared operation when the endpoint was generated from the same spec — the preferred path — or the explicit HTTP adapter with fixed method/path/input mapping for hand-written routes).
- Tool input flattens path, query, header, and body parameters into one object, records each field's origin, and rejects collisions (FastMCP's `name__location` suffixing is the fallback to consider only if rejection proves unworkable in practice — record the choice). Naming per §5 (slugify → 56-char truncate → per-type dedup). Output `{result}` wrapping; `readOnly`/`writeOnly` direction filtering.
- **No runtime input validation on generated tools** (advertise the raw `inputSchema` verbatim, as FastMCP does — keeps the validator out of the bundle); validate output only where `validateOutput` is set. Own snapshot corpus from the D7 fixture (do not adopt FastMCP's Python-parity snapshots).
- Test against the real BetaBug spec (D7): 3 RPCs + 22 table operations (25 total; corrected 2026-12-17), `bearerAuth`/`anonKey`, no `x-endgo` yet — so curation comes from the overlay, which is exactly the path a spec you don't fully own takes. Add `x-endgo.mcp` to a vendored copy to test the override path; do not edit the taskimatic.com original without Matthew's call.
- **Audit gap — required-ness (2026-12-17):** the BetaBug OpenAPI marks no required fields, so required-ness cannot be read off the spec; it must come from the SQL/IR (column nullability/defaults) when the catalog or generated tools are built. Do not advertise every argument as optional just because the spec omits `required`.
- **Audit gap — unfiltered writes (2026-12-17):** PATCH/DELETE table operations carry an *optional* `idFilter`; a write with no filter would touch every row. Refuse unfiltered PATCH/DELETE writes (in the provider and in any generated tool), consistent with the unfiltered-writes rule in Phase 7.

Done when: the BetaBug spec produces a curated catalog (reads as tools, writes excluded by default, one write explicitly opted in via overlay, one collision rejected, one `x-endgo.mcp` override honoured), upstream calls go out with the declared credential mode and no inbound headers forwarded, and in-app calls go through the shared operation with identical policy/validation to the HTTP endpoint.

### Phase 5 — Resources, prompts, consolidation, discovery (M)

Goal: dynamic.mcp.md milestone 2 — the rest of the catalog surface, and server-side composition.

- Wire: `resources/list`, `resources/templates/list`, `resources/read` (URI templates: `{id}`, `{path*}`, `{?q,lang}` per FastMCP's proven shapes), `prompts/list`, `prompts/get` (required-argument validation before the handler runs), pagination and cache metadata on all three.
- `mcp.resource()` / `mcp.prompt()` APIs (declared in Phase 2's authoring surface, wired here — the sequencing tension in §2: API-first is fine, wire second, but do not assume the wire half done until this phase's gate passes).
- `ctx.mcp.call(name, args, { mode })`: server-side composition, `asCaller` by default (re-evaluates `evaluateMcpAccess()` against the caller's `requestor`, validates arguments, propagates `AbortSignal`); `elevated` requires explicit policy opt-in; internal-only building blocks via `discoverable: false`; `ctx.progress()` over Streamable HTTP SSE for multi-step workflows.
- `input_required` multi-round-trip flow (`resultType: "input_required"` with `inputRequests`, retry with fresh JSON-RPC ID + `inputResponses`, `requestState` bound to caller/operation/expiry) — the replacement for FastMCP's deprecated push-style `sample`/`elicit`/`listRoots`.
- Private discovery verified end-to-end: resource access, prompt filtering via `evaluateMcpAccess()`, schema changes consistent with the callable surface.

Done when: a resource template, a static resource, and a prompt are listed/filtered/called per requestor; a workflow tool composes two tools via `ctx.mcp.call()` as the caller (and fails as the caller when the caller lacks access, even though the workflow itself could do it elevated); an `input_required` round-trip completes and expires correctly.

### Phase 6 — Composition, scale, Code-First SDK (M)

Goal: dynamic.mcp.md milestone 1's deferred half + authoring step 5 — compose catalogs and serve code-first agents.

- `mcp.mount()` for local catalogs (live mirroring per §5, `${prefix}_` names, scheme-preserving URI prefixing, collision throws, child remains sole validator) and `mountMcpUpstream(namespace, url, opts)` (already planned in dynamic.mcp.md): deterministic prefixes (`github__create_issue`), `accessControl.json` wildcards (`tool:github__*`), explicit per-upstream credential mode (never blind forwarding), per-upstream timeouts, graceful degradation in `tools/list`, `list_changed` fan-out, `server-only` default for upstream code delivery.
- `toolSearch()` (replace a large listing with `search_tools` + `call_tool`) and `codeMode()` (discovery + execute meta-tools backed by the SDK facade).
- Per-caller typed SDK facade: `/mcp/sdk.js` + `/mcp/sdk.d.ts` generated from each authorized tool's `inputSchema`/`outputSchema`. For tools whose `/mcp/*.js` file is permitted for client-side delivery in `accessControl.json`, the facade executes the local module directly; for server-only tools it emits an async JSON-RPC proxy to `POST /mcp` carrying the caller's credentials. Import-graph check at boot: a client-runnable module can never import a server-only file. Batching + per-caller rate/concurrency limits (hook from Phase 1, numbers set here); `requiresConfirmation` hint + annotations in `tools/list` and the `.d.ts`.
- `subscriptions/listen` for change notifications (`notifications/tools/list_changed` and resource/prompt equivalents) where the binding can deliver them; advertise change notifications only there. Start with registration at boot + deploy-time refresh; atomic reload / cross-instance notifications are a later addition, explicitly out of this phase.

Done when: two mounted catalogs (one local, one upstream with a stub server) compose without collision and with correct per-requestor filtering; the SDK facade for a test caller contains exactly that caller's tools with correct types, executes a local tool with zero network hop, and proxies a server-only tool; a catalog change emits `list_changed` to a subscriber.

### Phase 7 — Data (SQL) provider (L, gated)

Goal: authoring step 4 — endGO's main advantage over FastMCP. **Do not start until data-first Phases 0–3 land** (readers + IR, binder + checker, runtime kit + CloudC `table` capability). Starting earlier means building against an IR that does not exist yet.

- MCP projection of the data-first IR (`gen/ir.json`): `list_<table>` (typed filters limited to indexed / explicitly allowed columns, `limit` capped), `get_<entity>({ id })` (404 → structured not-found), opt-in `create_<entity>` / `update_<entity>` / `delete_<entity>` (`destructiveHint` on update/delete; unfiltered writes refused, as in the HTTP binding), SQL functions as `<schema>_<fn>` (volatility sets `readOnlyHint`; `SECURITY DEFINER` requires a declared policy), sqlc queries (`-- name: GetOpenBugsByApp :many` → `get_open_bugs_by_app`, parameter/result types from sqlc, the comment above the query as the description).
- **sqlc-query tools first, table tools as fallback** — named queries are the best raw material (question, shape, and cardinality already decided). Generate tools from them by default.
- Generated tools call the same `Operation` as the generated HTTP endpoint, so policy, validation, and ports are identical on both bindings. Tenant/owner columns are bound, not exposed (§3.6).
- Codegen follows the three-layer split: generated MCP bindings sit next to generated HTTP endpoints, both call the hand-written `Operation`; `endgo gen` never overwrites `logic/`, `mcp/`, or `mcp.overlay.json`.

Done when: on the BetaBug IR (built from the real `betabug.sql` + `betabug.openAPI.json` in `MattQuarneri/taskimatic.com`), the generated tool and the generated endpoint for the same operation enforce identical policy and validation, bound tenant arguments cannot be supplied by the caller, and sqlc-query tools outnumber raw table tools in the curated catalog.

### Phase 8 — Transports, legacy, WebConnect demo (M)

Goal: dynamic.mcp.md milestones 3–4 — the remaining bindings and the first real integration.

- stdio as a thin binding over the same core (Bun/Node entry only); `mcp.stdio()`.
- Legacy 2025-11-25 profile as a wire adapter over the same catalog/dispatch **only if** a target client needs it (D8 spike first: test ChatGPT and tunnel clients against the modern endpoint; implement and advertise only the capabilities verified for each profile).
- GraphQL provider (deferred from the authoring plan): introspection → `Query` fields as read-only tools, `Mutation` fields as opt-in tools with `destructiveHint`, generated default selection set (scalar fields, one level of objects) replaceable via overlay. Ship after OpenAPI and SQL agree on descriptor/overlay shapes — do not design a third shape.
- WebConnect demo: register `join_receiver`, `confirm_pairing`, `send_transaction_dataset` against the existing WebRTC sender; short-lived opaque handle owned by the authenticated caller; confirmation code through the peer handshake; explicit user approval bound to receiver + dataset; application-level idempotency for send retries (JSON-RPC ID correlates one RPC only); payload in memory only, cleared on completion/cancellation/expiry, never in catalog entries, continuation tokens, logs, or receipts; synthetic records first; remove the demo receiver's dataset save/restore before real transactions.
- Conformance: verify the modern wire format against the pinned MCP 2026-07-28 spec; test notification scoping, upstream degradation, restart/expiry, continuation/transfer replay.

Done when: the stdio binding serves the same catalog as HTTP; the WebConnect demo pairs and delivers a synthetic dataset to a browser via ChatGPT or the target client (and via a Code-First sandbox script), with mismatched-confirmation, missing-approval, expired/cross-tenant-handle, malformed-payload, and interrupted-receipt retry cases all behaving as specified.

### Phase 9 — Hardening, docs, release (S)

- Port/refresh all examples; docs for every public surface (a feature does not exist unless documented — FastMCP's rule, adopted here); `endgo mcp` CLI help + client-config snippets (`claude mcp add --transport http …`).
- Conformance suite in CI (MCP wire + catalog + policy fixtures), including the FastMCP-derived reference corpus as *tests of behaviour*, not parity snapshots.
- Package the release: `endgo/mcp` export, `dist/`, npm publish decision, versioning (the MCP surface is new — a minor bump on the existing 1.0.0 line, or 1.1.0, is Matthew's call).
- Close the loop on the source plans: mark `dynamic.mcp.md` / `mcp-authoring.plan.md` milestones done with links to the implementing commits, and record any deliberate divergences in those files.

Done when: docs, examples, CI, and the release checklist are all green, and the two source plans are annotated as implemented (or explicitly deferred with reasons).

## 7. Proposed file layout (new files only; existing files listed where they change)

```
src/
  builtins/accessControl.ts        # EXISTS (Dec 8); Phase 1 audits/hardens, does not rebuild
  endpoint.ts                      # Phase 2 (add optional mcp field; carry on EndpointModule)
  endGO.ts                         # Phase 2 (common registration path for app/group.register)
  mcp/                             # Phase 2+ (new package, "./mcp" export; zero runtime deps)
    index.ts                       # createMcp, defineTool, t builder, McpToolError
    catalog.ts                     # descriptor, catalog builder, collision checks, freeze
    wire.ts                        # server/discover, tools/list/call, Streamable HTTP, batch
    providers.ts                   # McpProvider interface + inline/filesystem/endpoint
    openapi.ts                     # Phase 4: openApiProvider, RouteMap, naming, director
    data.ts                        # Phase 7: IR projection (sqlc first, tables fallback)
    transforms.ts                  # Phase 3: transform chain + built-ins incl. bind()
    overlay.ts                     # Phase 3: mcp.overlay.json read/write, staleness flags
    upstream.ts                    # Phase 6: mountMcpUpstream, mount()
    sdk.ts                         # Phase 6: /mcp/sdk.js + /mcp/sdk.d.ts generation
    stdio.ts                       # Phase 8: stdio binding (Bun/Node entry only)
    cli.ts                         # Phase 3+: endgo mcp dev/inspect/call/curate/build
  builtins/validate.ts             # Phase 2 (extend StandardSchemaV1 with ~standard.jsonSchema;
                                   #   add directly-callable validation path)
examples/mcp-hello-world/          # Phase 2 (ported to createMcp; hand-rolled switch deleted)
tests/
  mcp/                             # per-phase suites; mcpTestClient(app, { as }) helper
  fixtures/openapi/                # Phase 4: vendored BetaBug spec (provenance recorded) + own snapshots
docs/
  meta-mcp.implementation.plan.md  # this file
  dynamic.mcp.md / mcp-authoring.plan.md   # annotated done/deferred in Phase 9
```

Keep `src/mcp/` free of `node:` imports, `Buffer`, and SDK imports — the Workers constraint is enforced by keeping those in `stdio.ts` / CLI only, and by a lint/test that greps the package for them.

## 8. Testing strategy (per phase, not an afterthought)

- **Unit:** catalog builder (merge order, collisions before/after transforms, rename-never-shadows-policy), `bind()` (caller-supplied tenant value rejected), return conversion tables, naming/dedup, RouteMap first-match, director serialization, overlay staleness.
- **In-process integration:** `mcpTestClient(app, { as: identity })` — `listTools()` / `callTool()` on every runtime, no network. This is the workhorse; FastMCP's in-process tests are the model, its subprocess CLI tests are not.
- **Wire integration:** Streamable HTTP in Bun + as a Worker `fetch` (same catalog, same policy decisions); JSON-RPC batch; `input_required` round-trip + expiry; `subscriptions/listen` notifications; pagination cursors.
- **Policy matrix:** every phase that touches discovery or calls runs the `--as admin / --as user / --as anonymous` matrix through `inspect --as` and through `call --as`. A test that only checks the admin view is incomplete.
- **Conformance:** pinned MCP 2026-07-28 wire checks in CI from Phase 2 on; legacy-profile checks only if Phase 8 builds the adapter. FastMCP's snapshot corpus is a reference for *behaviour* (e.g. naming edge cases), not a parity target.
- **Golden outputs:** Phase 0 spike output, Phase 4 fixture catalog snapshot, Phase 7 BetaBug IR projection — checked in, regenerated by a command, diffed in CI.
- **Manual / client verification:** MCP Inspector (modern era only — FastMCP's `dev inspector` bundles a legacy client, so do not rely on it for the modern wire), ChatGPT / tunnel clients in Phase 8, before any compatibility claim is made.

## 9. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Data-first Phases 0–3 slip or stall | Phase 7 has no IR to project; the headline "data-first MCP" advantage stays a plan | Phase 7 is explicitly gated; Phases 2–6 deliver a complete, useful MCP server without it. Do not fake an IR. |
| BetaBug inputs drift between the taskimatic.com fork and the vendored fixture | Phases 4/7 test against a stale spec | Vendor with provenance + commit SHA recorded; re-vendor deliberately, never silently. The fork is the source of truth, the live site is not (404). |
| `accessControl.json` design (separate doc) changes mid-build | Catalog filtering and `evaluateMcpAccess()` signatures churn | Phase 1 builds it first and freezes its evaluator interface before Phase 2 consumes it. |
| Legacy-client pressure arrives early | Dual-era support doubles wire work (sessions, SSE resumability) | D8: spike against real clients first; modern-only until a named client requires legacy. |
| OpenAPI "everything is a tool" pressure from users | 300-tool catalogs that perform badly with LLMs | Safer default (GET-only, writes opt-in) + `curate` as a first-class step; document the FastMCP warning, don't just cite it. |
| Transform-hidden vs disabled confusion (FastMCP semantics leak in) | A hidden tool stays callable — a security hole | §3.3 is a stated divergence; test it explicitly (hidden tool → `InvalidParams`, indistinguishable from nonexistent). |
| SDK facade bakes in an unstable catalog shape | Rework when the catalog changes | D3: facade in Phase 6, after the catalog is stable; version the facade with the catalog. |
| Zero-dep rule vs validator choice | Wrong validator pick costs a rewrite or a Worker incompatibility | Phase 0 spike measures bundle size + cold start in a real Worker before choosing. |

## 10. Traceability — where each source-plan requirement lands

| Source requirement | Phase |
|---|---|
| dynamic.mcp.md M1: endpoint descriptor, catalog, `server/discover`, `tools/list`/`call`, batching, structured errors | 2 (facade deferred to 6) |
| dynamic.mcp.md M1: `/mcp/sdk.js` + `/mcp/sdk.d.ts` facade | 6 |
| dynamic.mcp.md M2: OpenAPI-derived operation, `ctx.mcp.call`, resources/templates, prompts, pagination, cache metadata | 4 (OpenAPI), 5 (rest) |
| dynamic.mcp.md M3: `mountMcpUpstream`, stdio, `ctx.progress`, notifications, elicitation/`input_required` | 5 (`input_required`, progress), 6 (upstream, notifications), 8 (stdio) |
| dynamic.mcp.md M4: WebConnect demo | 8 |
| mcp-authoring step 1: `endgo/mcp` core, inline authoring, `t` builder, schema resolution, lazy tools, `mcp.fetch` | 2 |
| mcp-authoring step 2: providers + transforms, `inspect`/`call` | 3 |
| mcp-authoring step 3: OpenAPI provider + overlay, `curate`, test vs BetaBug spec | 4 (real BetaBug spec from `MattQuarneri/taskimatic.com`) |
| mcp-authoring step 4: data provider, sqlc first, shared operations, bound tenant args | 7 (gated on data-first 0–3) |
| mcp-authoring step 5: `mcp.mount`, `toolSearch`, `codeMode`, stdio, GraphQL | 6 (mount/search/codeMode), 8 (stdio, GraphQL) |
| data-first Phases 0–3 (readers/IR, binder/checker, runtime kit + `table`) | Prerequisite to Phase 7, not in this plan's scope |
| accessControl doc: `accessControl()`, `evaluateMcpAccess()`, unifying HTTP + MCP | 1 |

## 11. Open questions (beyond §4 — for Matthew, in priority order)

1. **D1–D8 in §4** — especially the entry-point constructor (D1) and the SDK-facade timing (D3). These gate Phase 2 scaffolding.
2. ~~Where does BetaBug live?~~ **Answered 2026-12-11 (Matthew):** `MattQuarneri/taskimatic.com`, `betabug/` — spec, SQL, and `gen_openapi.py` all there. Remaining question: should endGO vendor a copy as a fixture (recommended, D7), or read it from that repo at test time?
3. **Which JSON Schema 2020-12 validator** do you want recommended, or should the Phase 0 spike choose? (D5.)
4. **CLI home** (D6) — one `endgo` CLI in the main package, or separate?
5. **First real user of the MCP server?** Taskimatic, MonyTyme (MCP draft, Dec 3), WebConnect, or a new demo? The first integration decides which provider gets hardened first and what the Phase 2 demo should be.
6. **Legacy clients:** is there a named client (ChatGPT, Claude, a tunnel client) that must work in Phase 8, or is modern-only acceptable until one appears? (D8.)
7. **Release posture:** when Phases 2–3 land, is `endgo/mcp` published to npm with the main package, or kept as a repo-only export until Phase 9?
8. **D9 — SDDL scope (§13):** are SDDL-deployed routes ever MCP-visible? Recommended: explicitly out of scope for Phases 2–6 (SDDL is a Bun land/server deploy mode; the MCP catalog stays boot/deploy-time), with a live SDDL provider considered only after Phase 6's `list_changed` exists. The alternative — designing the Phase 3 provider interface for live mutation now — costs little if decided before Phase 3 and a lot if retrofitted.

## 12. What this plan deliberately does not include

- A Python-parity contract, SSE transport, full OAuth 2.1 server, FastMCP Apps/UI providers, or GenerativeUI.
- The data-first generator itself (its plan owns Phases 0–6; this plan only consumes its IR in Phase 7).
- `gateway-development-plan.md` — cited but missing from the repo; if it exists elsewhere, it should be read and this plan amended before Phase 2.
- Any change to endGO core semantics for non-MCP apps. If a phase needs one, it is a separate decision, recorded here first.

## 13. Addendum (2026-12-11 local) — `docs/endGO SDDL spec.md`, read in full

SDDL ("Service DDL", 61,702 bytes, 1,889 lines, main `13914a6`) is a **live-deploy control plane**, not a data spec: authorized deploy keys `PUT`/`DELETE` self-describing endpoint files (TS/JS/C/Rust/Go/Python) onto a running Bun server under `/_end/v1/*`, hot-swapped into a Worker pool + `TrieRouter`, persisted as `state/manifest.json` in a POSIX/S3/R2 `StateStore`, and synced across replicas by jittered ETag polling (default 2 s). Control-plane mutations are Ed25519-signed (BYOK, `X-End-Signature` over method/path/timestamp/body-hash, 60 s skew window). It contains **no mention of MCP, accessControl, OpenAPI, the data-first IR, or BetaBug** — so the earlier worry that it might change Phase 7 is answered: **Phase 7's gating on data-first Phases 0–3 is unchanged, and no phase is re-sequenced by SDDL.** What it does affect is earlier and more subtle:

1. **Live mutation vs. immutable catalog.** This plan's catalog is an immutable snapshot rebuilt at boot/deploy (Phase 2), with `list_changed` arriving in Phase 6 for mounted/upstream catalogs and atomic reload explicitly out of scope there. SDDL routes appear, change, and drop at runtime, per replica, on a poll. If SDDL-deployed routes should ever be MCP-visible, that needs a live provider: manifest-delta → catalog rebuild → `tools/list_changed`, plus version pinning so a `tools/call` cannot silently land on a newer handler than the one `tools/list` described (SDDL already versions every `PUT` with a monotonic timestamp / `X-End-Version` — reuse it as the catalog version). Cheapest time to decide is before Phase 3 freezes the `McpProvider` interface (`list()`/`resolve()` currently assume a static set); adding an optional change subscription then is small, retrofitting it is not. Hence D9 (§11.8): recommended out of scope for Phases 2–6, provider interface kept live-capable.
2. **Route metadata is too thin to generate tools from.** An SDDL route declares only `{ method, path, auth: public|optional|required }` (regex-extracted for TS/JS, `//endgo:route` directive for native/Python) — no name, description, input/output schema, or annotations. That is exactly the Phase 4 curation problem in a harder form: an SDDL→MCP projection would need either an extended directive or the `mcp.overlay.json` to supply schemas, and writes would default to `expose: false` per §3.5. Do not auto-expose SDDL routes as tools on metadata this thin.
3. **The reference implementation's auth is a stub — do not merge it as-is.** In `server.ts` as specced, the data plane hardcodes `requestor: { id: "user_123", roles: ["admin"] }` for every request and never enforces `meta.auth`; control-plane `GET` routes/modules are unauthenticated (only `PUT`/`DELETE` are signature-verified), so route/module inventory is public. That is fine for a reference sketch, but it directly contradicts §3.2/§3.8 (frozen real requestor, per-requestor filtering re-enforced on call) and Phase 1's accessControl audit. If SDDL and MCP ever share a server, identity hydration + `accessControl()` must sit in front of both planes, and the hardcoded admin requestor must be deleted, not adapted. Also note `POST /_end/v1/migrations` (atomic multipart batches) is in the wire-protocol table (§1.2) but has no implementation in the reference `server.ts` — spec'd, not built, same status as most of this plan.
4. **Runtime scope differs.** SDDL is Bun-only (`Bun.serve`, `Bun.plugin`, `bun:ffi`, native compilers, POSIX scratch) — a land/server deployment mode. This plan's MCP core must run as a Worker `fetch` too (Phase 2 gate). Keep SDDL out of `endgo/mcp`'s dependency graph; if they integrate, it is at the provider seam (point 1), never by importing the control plane into the catalog core.

Net: SDDL is a sibling deployment story, not a missing piece of the MCP/data story. It neither unblocks nor blocks any phase; its one decision for this plan is D9.

**Scope update (2026-12-17).** SDEP has since been implemented (control plane on main at `905eaa9c`) and the Unified Event Model made canonical, so D9 now covers **SDDL/SDEP-deployed routes** alike: whether routes deployed through either surface are ever MCP-visible is still undecided — D9 remains parked, recommendation unchanged. The implemented `endgo/mcp` provider interface is already live-capable (optional `subscribe(onChange)` alongside metadata-only `list()` / lazy `resolve()`), so the decision can land either way without retrofitting the interface; no live provider is built until Matthew decides.

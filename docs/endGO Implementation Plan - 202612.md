# endGO Implementation Plan — December 2026

**Working draft · 12 December 2026** · [Feature contracts F1–F13 and decisions Q1–Q10](./endGO%20Feature%20Spec%20-%20202612.md)

**Start with A0.** The first product gate is a running reports example on Bun and a local Worker. One operation serves HTTP and MCP, uses a real tenant boundary and can move between two installed revisions. The next gate adds an independently qualified deployment service. No task here authorizes a production change, package publication, external data import or customer cutover.

> **Status note — 2026-12-17.** Matthew has made the SDEP Unified Event Model canonical/ultimate (see [unified-sdep-event-plan.md](./unified-sdep-event-plan.md)). The SDEP control plane is implemented on main at `905eaa9c`. Implemented locally on top of that (uncommitted): the unified core (types/effects/context/envelope router), `endgo/ws`, and `endgo/rpc`; `defineEndpoint` carries `signature`/`streamPolicy`/`mcp`/`input`/`output`/`eventHandler`/`streamHandler` on the frozen module. `endgo/mcp` is a catalog seam only (descriptor/provider/transform, hidden-means-uncallable, event binding) — no wire server, and meta-MCP decisions D1–D9 remain parked, not decided here. Language updates: F1 — an operation handler is an `ACTOR_EVT_SRV` event handler, the legacy tripartite handler is the `REQ_CTX_RES` binding; F9 — sockets run via the `endgo/ws` multiplexer; F12 — MCP tools invoke unified events through the same dispatcher/policy. Baseline tests: 129 pass / 1 fail / 1 error, the pre-existing cloudland failure/error unchanged. No gate or row below is marked verified/complete by this note beyond that evidence; rows still close only on their listed checks, and Q1–Q10 are unchanged.

## 1. Baseline for the next agent

Inspected local `main` at `87fd441`, one commit ahead of the locally recorded `origin/main`. Recheck the intended checkout and HEAD before making changes. Remote freshness was not verified.

| Evidence on 12 December | Consequence |
| --- | --- |
| `npm run check` passes. `bun test` reports 86 passes, 1 failure and 1 error. `tests/cloudland.test.ts` cannot resolve `../src/adapters/landcloud.js`. | Source is [cloudland.ts](../src/adapters/cloudland.ts). The portable example and package export also use the older spelling. Typechecking excludes tests and examples. Check a clean package for stale dist files. |
| [Endpoint](../src/endpoint.ts), [core](../src/endGO.ts), [policy](../src/builtins/accessControl.ts) and [MCP demo](../examples/mcp-hello-world/app.ts) exist. | Reuse lazy loaders, routing and evaluators. The demo uses a manual RPC switch. Mount dispatch passes request, env and execution context. It does not forward the hydrated handler requestor. |
| [CloudC](../src/cloudC.ts) and [Cloudflare](../src/adapters/cloudflare.ts) are tracked. The older model and provider also exist. | Trace consumers before retiring anything. CloudLand currently subclasses the Cloudflare provider. Keep the small working provider available during extraction. |
| [Store](../playground/state-store.ts), [manifest](../playground/state-manifest.ts) and [reload](../playground/hot-reload.ts) sketch persistence. | Imports such as `./pipeline` and `./store` do not resolve as written. Store put lacks conditional head replacement. Do not copy the reference server’s placeholder identity or public inventory. |
| Local sibling `taskimatic.com` at `79d7031` contains `betabug/betabug.openAPI.json` and `betabug.sql`. Counted 10 paths and **25** operation IDs, versus 22 in the older plan. `../taskimatic/taskimatic_web/bunny.ts` exists locally. | Pin exact fixture hashes and count by HTTP method. Do not assume siblings exist in CI. Never ingest live state. Gateway, CloudC and Why endGO notes are Git-ignored. |
| **Update 2026-12-17:** main at `905eaa9c` (SDEP control plane implemented) plus the uncommitted unified-core implementation (core, `endgo/ws`, `endgo/rpc`, `endgo/mcp` seam). `bun test` reports **129 passes, 1 failure and 1 error** — the pre-existing cloudland failure/error, unchanged. | Supersedes the 86/1/1 count above as the current baseline; the cloudland item (A1) is still open. Local implementation alone does not verify any gate row. |

## 2. Execution rules

Each row is a work item. **Needs** lists hard predecessors. A Q number also requires an accepted answer in the spec before implementing that choice. Independent research, fixtures and unaffected work can continue. All rows start **pending**. CloudLand naming is settled. Proposed paths may be adjusted to match the target checkout.

1. Select the first unblocked row in the current gate. Check `git status --short --branch` and `git rev-parse HEAD`. Read its F contracts and inspect existing tests. Preserve unrelated work. Assign one owner for shared files such as `package.json`, `src/endGO.ts`, `src/endpoint.ts` and `src/cloudC.ts`.
2. Record ID, owner, base SHA, state, affected paths and decisions in a PR or local work log. Use `pending → active → verified` or `blocked(reason, next check)`. Split large rows by adapter or behavior. Close the parent only when every listed check passes.
3. Add the smallest failing fixture first. Implement one vertical change and its docs. Keep the previous path usable during migration. Do not silently change public API, weaken policy or regenerate expected output to hide drift.
4. Run the row checks and shared gate below. Record commands, versions, exit codes, sanitized evidence, unsupported profiles, rollback and next eligible IDs. A skipped environment is unverified. If a dependency fails, mark affected rows blocked and continue elsewhere.
5. To incorporate an answer, replace the matching Q recommendation with dated wording, edit affected F sections and task rows, then rerun their acceptance checks. Reopen verified rows if the answer changes behavior. Keep unresolved alternatives out of executable defaults.

**Shared gate** from the repository root, after installing locked dependencies in a clean checkout.

```sh
npm run check
npm run build
bun test
npm run smoke:package
npm run test:worker
```

A0 records failures first. A1 restores the baseline. Install the Worker project’s locked dependencies for its harness. Run integration tests in temporary data directories. For later additions, provide package scripts or exact commands in the PR and CI for each new suite. Test both positive and negative cases. Keep remote previews opt-in and report them separately. Do not use stale local `dist` as release evidence.

## 3. Gate A — trustworthy foundations

| ID | Needs | Deliverable and acceptance evidence |
| --- | --- | --- |
| A0 | — | Reproduce baseline, inspect tracked files and ignored notes, record Node/Bun/npm/Worker versions, package exports and clean build results. Reconcile any changed failures against HEAD. |
| A1 | A0 | Canonicalize `endgo/adapters/cloudland`, test and example imports, docs and new `createCloudLandProvider` spelling. Keep deprecated `createLandCloudProvider` and `./adapters/landcloud` aliases targeting the same compiled module. Inventory persisted provider IDs before changing them. Test both imports, one constructor identity, SQLite reopen and package consumer from a fresh build. Add root CI for the shared gate. |
| A2 | A1 | Characterize [access-control tests](../tests/access-control.test.ts), auth ordering, public/bypass early returns, grouped paths, HTTP rule inheritance and mount identity. Record current behavior separately from intended restrictions. Add concurrent two-user tests and a trusted-peer fixture. |
| A3 | A1 | Pin proposed MCP revision against available authoritative protocol fixtures and a target client probe. Document transport headers, batch and stream behavior, errors and unsupported features. Benchmark injected JSON Schema validators on representative 2020-12 inputs in Bun and workerd. Record size, cold cost, invalid-schema handling and winner. |
| A4 | A1 | Trace both generations of CloudC, package consumers and SQL migrations. Add `tests/conformance/cloudc.conformance.ts` for CRUD, falsy values, expiry, reopen, Init conflicts and missing guarantees. Run on SQLite, fake D1 and local D1. Keep legacy code until imports are accounted for. |

## 4. Gate B — reports across HTTP and MCP (F1–F3, F12)

| ID | Needs | Deliverable and acceptance evidence |
| --- | --- | --- |
| B1 | A2, Q1, Q4 | Add `src/ops/` with Operation, OpContext, typed ports, input/output validation and result mapping. Register effective grouped paths once across root and group APIs. Keep plain endpoints working. Test metadata-only 405, failed-load retry, dedupe, denial before execution and no partial registration on collision. |
| B2 | B1 | Build `examples/reports/` with two installed readers, one writer and independent health endpoint. Add immutable target selection, stable cohorts, explicit rollback, deadline and safe read fallback. Pause a v1 request, switch, assert v2 for the next request and v1 for the paused one. Time out a write and count exactly one attempt. |
| B3 | B1, A3, Q9 | Implement `src/mcp/`, `endgo/mcp` export, inline tool and endpoint descriptors, explicit context endpoint and standalone resolver. Port hello-world. Test discovery, filtered list/call, pagination, malformed input, output failure, disconnect and per-caller limits in Bun and Worker fetch. Keep the root import graph free of MCP. |
| B4 | B2, B3, A4 | Inject CloudLand and D1 report ports. Bind `get_report` to the same operation. Compare HTTP and MCP outputs and port call counts for anonymous, admin, member, revoked and cross-tenant subjects. Try supplied tenant, hidden write, old alias and public override. Assert zero unauthorized calls. |
| B5 | B4 | Run one reader locally, behind a private Worker binding and over authenticated HTTP. Compare cancellation, trace, forwarded claims, cache partition and fallback behavior. Publish a reproducible local demo script, expected transcript and pinned Hono comparison for startup, first hit, warm p95, throughput, bundle size and rollback steps. |

**Exit.** A reviewer can reproduce the first demonstration through installed rollback without credentials for a hosted service. Track storage and router timing separately. Set budgets after repeatable measurements. If the new selection path fails, pin the original local target and disable optional bindings.

## 5. Gate S — live deployment (F4–F7)

**Gate S note (2026-12-17).** SDEP is now an implemented deployment surface (control plane on main at `905eaa9c`) alongside the SDP/SDDL convergence question this gate describes. Where SDEP sits against SDP is still Matthew's call; Q3 and Q5 are unchanged and not decided by the implementation, and S1–S7 below are not thereby verified or complete.

| ID | Needs | Deliverable and acceptance evidence |
| --- | --- | --- |
| S1 | A2, Q2, Q3 | Write `src/sdp/` schemas, exact signing byte vectors, status table and limits. Build a local test signer. Include PATCH-only changes, stale validators, wrong environment, revoked key, replay, duplicate fields and unsigned inventory. Reject before invoking a loader. |
| S2 | S1, B2 | Implement pure candidate builder over immutable route metadata. Normalize individual requests and bundles into the same operations. Validate part accounting, digest, grants, grouped/parameterized collisions and reserved mounts. Inject one invalid operation in a mixed batch and prove unchanged active state. |
| S3 | S2 | Add content-addressed artifacts and a SQLite journal with parent compare-and-swap, receipt uniqueness and monotonic revisions. Exercise concurrent writers, crash before/after commit, lost reply retry, changed ID content, restart, historical rollback and safe garbage collection. Two writers sharing one parent must yield one winner. |
| S4 | S1 | Qualify an isolated JS runner behind an adapter. Verify denied ambient access, resource ceilings, abort, cleanup and scoped binding enforcement with inert fixtures. Document supported host environments and independent review result. If insufficient, keep uploads disabled and test only installed targets. |
| S5 | S3, S4, B4, Q5 | Mount protected control routes, preview and CLI apply/rollback. Switch a prepared generation and drain old requests. Verify failed activation removes readiness until recovery. Reject changes to fixed MCP bindings. Run all F4 methods and mixed F5 migration over a real listener. |
| S6 | S5 | Add optional shared store only with demonstrated conditional publication or single-writer authority. Hydrate artifacts, apply deltas dependency-first and expose lag. Fault-test two replicas, unavailable storage and corrupt bytes. Never serve mixed generations. |
| S7 | S5, M4, Q5 | Only if live MCP is selected, prepare a jointly versioned catalog and router. Race list/call with rename, removal and rollback. Assert stale clients rediscover, unauthorized catalogs stay private and each successful change emits one logical notification. |

**Exit.** Replay the full reports demonstration against the local durable host. Archive sanitized receipts and old/new response evidence. Disable control ingress and recover the last verified snapshot on failure. S6 and S7 are separate capabilities.

## 6. Gate G — gateway and Taskimatic (F8–F9)

| ID | Needs | Deliverable and acceptance evidence |
| --- | --- | --- |
| G1 | A1 | Inventory Bunny registration and actual client calls. Produce a sanitized compatibility matrix keyed by method, path or channel with auth, redirects, cookies, body, runtime needs and fixture. Include admin listeners, aliases, file/process channels and proxy hooks. Flag unobserved consumers for review. |
| G2 | A2, A4 | Add `platforms/cloudland/` composition using the CloudLand profile, `bun run gateway`, TLS, health/readiness and guarded statics. Port Better Auth example to Bun SQLite. Verify login across restart, renewal headers, protected index, alias escape rejection and SIGTERM releasing port and DB. |
| G3 | G1, G2, Q6 | Implement dedicated auth repositories and Bunny provider. Exercise simultaneous challenge claims, zero-row guarded updates, expiry, rate limits, revoked JWTs, outage and crash between verification and issuance. Dry-run importer on synthetic copies, preserve passkey linkage, report duplicates and prove source unchanged. |
| G4 | G2, G1 | Add shared upgrade result and Bun edge commit. Test allowed/denied origin, channel authorization, protocol negotiation, text/binary ordering, connection cookie, backpressure, expired sessions and exactly one response with no dangling socket on failure. |
| G5 | G3, G4 | Wire explicitly approved Taskimatic modules and run browser and real-listener comparisons on intended hostname. Verify passkeys, consent, login, invites, redirects, repeated cookies and used socket channels. Every used matrix row needs evidence or an explicit exception. Rehearse returning to Bunny with writes reconciled. |
| G6 | G4, C2 | Add Workers gateway, D1 auth repository, Better Auth, guarded Assets and private room Durable Object. Prove revocation across connections and attachment restoration after hibernation in preview. Qualify Bunny separately against G3 fixtures before advertising it. |
| G7 | G5, G6 | Optional Cloud Run entry and PostgreSQL repositories. Add GCS/Redis only for required assets or fan-out. Run two-instance revocation, timeout, reconnect and broadcast checks. |

**Exit.** Local replacement requires G5. Worker parity requires G6 for each named provider. Production switch is a separate decision with a rollback window, original state backup and a reconciliation plan for new writes.

## 7. Gate C — CloudC connectors (F10)

| ID | Needs | Deliverable and acceptance evidence |
| --- | --- | --- |
| C1 | A4, Q7 | Consolidate vocabulary, requirements, descriptors, port types and pattern labels behind `endgo/cloudC`. Derive catalogs from connectors. Compare old/new imports and plans. Reject unsupported models, TTL, size, locality and consistency in fake-provider tests. |
| C2 | C1 | Extract `src/adapters/sql-core.ts`, versioned schema and transaction/batch bridge. Compose independent CloudLand and Cloudflare adapters. Preserve public factories. Compare generated SQL to checked-in migrations. Run A4 plus concurrent writes, tombstone and outbox atomicity, projection failure and maintenance recovery. |
| C3 | C2 | Add reviewed Init.All, binding report, named queries and typed table port. Test prepared parameter binding, read-only views, revision conflicts and destructive diffs on SQLite and D1. Keep deployment Apply explicit. |
| C4 | C2 | Deliver cache and file/R2 connectors, then FTS, cursors, vector and extraction in separate increments. Test bounded stale versus fresh, source expiry, failed projection replay, oversize bytes, search rebuild and dimension mismatch. Use deterministic embeddings locally. |
| C5 | C2 | Deliver processor contracts, durable queue results, leases, retries, dead letters, checkpointed workflows and identity serialization. Compare local SQLite worker loop to Worker entry classes. Simulate redelivery and restart halfway through a job. Verify expiry and no replay of completed steps. |
| C6 | C5, G6 | Add delayed jobs, recurring schedules, bus subscriptions and channel fan-out. Reuse gateway rooms. Verify independent retry, disconnect cleanup, per-tenant isolation and documented best-effort delivery. |

**Exit per capability.** Run the same declared-feature suite on CloudLand compatible mode, native mode, fake bindings and local Worker. Record differences backed by descriptors. Separate remote checks for hosted AI, vector, workflow and room behavior. Retain previous provider factories until migration and parity evidence exists.

## 8. Gates M and GEN — authoring and generation (F11–F13)

| ID | Needs | Deliverable and acceptance evidence |
| --- | --- | --- |
| M1 | B3, Q5, Q10 | Add one CLI entry and metadata-only provider interface with lazy resolve and optional change subscription. Merge filesystem, inline and endpoint tools. Generate static Worker manifests. Test transforms, collisions twice, stale overlays, malicious bound arguments and `inspect/call --as` against the three-role matrix. |
| GEN1 | A1, Q8 | Pin approved BetaBug inputs in `packages/gen/fixtures/betabug/` with upstream SHA, hashes and regeneration instructions. Create hand-written expected service and run unchanged widget against disposable PostgreSQL-compatible data. Keep a separate synthetic fixture for unsupported cases. |
| GEN2 | GEN1, M2 | Use the M2 OpenAPI loader, normalize paths and references, introspect disposable PostgreSQL/SQLite catalogs and pin sqlc query analysis. Emit stable `gen/ir.json` with grants and source spans. Run twice for identical output. |
| M2 | M1, GEN1 | Use the shared OpenAPI parser from a common module, independent of SQL analysis. Implement route maps, location conflicts, encoding, input/output direction and `x-endgo.mcp`. Snapshot all candidates separately from exposed tools. Test reads, opt-in writes and drift. |
| GEN3 | GEN2 | Implement binder and `endgo check`. Seed missing grant, renamed column, unknown extension, incompatible nullability and unsupported expression. Every failure identifies the operation and relevant source locations. |
| GEN4 | B1, C3, GEN1 | Build `endgo/rest`, extend `endgo/ops` and implement PostgreSQL/PGlite table adapters. Exercise the F11 filter subset, Prefer, guarded mutations and SQL error mapping. Compare with GEN1’s handwritten fixture on every supported connector. |
| GEN5 | GEN3, GEN4 | Emit types, validators, ports, auth, routes, served spec, tests and logic stubs. Verify golden output, idempotent regeneration, unchanged custom logic and type drift diagnostics. Produce reviewed diffs and port the three BetaBug RPCs for D1 storage. Compare both targets with the same widget contract. |
| M3 | M2, B4 | Add resources, prompts, templates, progress, caller-bound continuations and nested calls. Test expiry, cancellation, private pagination, cycle and budget limits and reauthorization on each hop. |
| M4 | M3 | Add upstream and mounted catalogs, search, subscriptions, change invalidation, SDK JS/types and code mode. Test filtered SDK imports, no server-only dependencies, stale snapshots and cleanup on disconnect. |
| M5 | GEN3, GEN4, M2 | Project checked IR directly into MCP candidates. Reuse operation, grants, scoped ports and validators. Compare HTTP and MCP reads and approved writes, hidden tenant fields, denial behavior and exactly one side effect. Use the hand-written fixture until GEN5. Run the generated comparison at release review. |
| M6 | M4, Q9 | Qualify stdio, GraphQL and any requested legacy adapter independently. For WebConnect prove synthetic pairing, explicit approval, expiry, mismatched receiver rejection, idempotent retry and payload cleanup. Record named client versions and tested profiles. |

**Exit.** A developer can regenerate, inspect as two roles, call an approved operation over both bindings and diagnose an intentionally broken grant before serving. Until generation passes, keep the reviewed hand-written implementation and static catalog available.

## 9. Scheduling, evidence and release

- **First queue** — A0 → A1 → A2/A3/A4. G1 and fixture preparation may proceed independently. Prioritize B1–B5. S1 and S4 can explore deployment while B is in progress. G2 uses existing storage without waiting for the connector rewrite.
- **Parallel ownership** — keep the OpenAPI parser under one owner shared by M2 and GEN2. Serialize package exports and core registration edits. Keep generator, platform and control modules behind opt-in entry points. Coordinate changes to adapters against the same conformance fixtures.
- **Minimum demonstrations** — B5 for installed rollout, S5 for local deployment, G5 for local parity, G6 for Worker gateway, C3 for relational storage, GEN5 plus M5 for generated services. Broader connectors, hosted deployment, GCP and optional clients do not hold up unrelated previews.
- **Release review** — rerun the shared gate from a clean installation, compare packed exports and dependency graphs, publish the support matrix in repository docs, include migration notes and verify rollback. Report local, emulated and deployed evidence separately. Include unresolved questions, benchmark variance and known limitations. Release only the verified subset after a distribution decision.

### Work record template

```text
Task / owner / base SHA / state
Accepted Q decisions and F contracts
Changed paths and compatibility impact
Commands, environment, results and evidence paths
Failure or skipped profiles and next verification
Rollback steps / next eligible IDs
```

**Source crosswalk.** Meta-MCP phases 0–2 map to A/B, 3–6 to M1–M4, 7 to M5, 8–9 to M6 and release review. Gateway phases 0–5 map to A/G. CloudC phases 0–4 map to A4/C. Data-first phases 0–6 map to GEN1–GEN5 and CLI work. SDP and SDDL converge in S1–S7. Unified-plan phases ([unified-sdep-event-plan.md](./unified-sdep-event-plan.md), 2026-12-17): Phase 1 (core) done locally, Phase 2 (`endgo/ws`) and Phase 3 (`endgo/rpc`) implemented locally, Phases 4–5 are the meta-MCP work (M-gates above) and remain gated on D1–D9 — only the Phase 4 catalog seam exists so far. See the [feature spec source map](./endGO%20Feature%20Spec%20-%20202612.md#source-map) for the underlying designs.

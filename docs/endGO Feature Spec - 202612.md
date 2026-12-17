# endGO Feature Spec — December 2026

**Working draft · 12 December 2026** · [Implementation plan and decision gates](./endGO%20Implementation%20Plan%20-%20202612.md)

**Product promise.** A developer defines a service operation once, decides who may use it and what it may access, then serves it through HTTP and optionally MCP. An operator can change one endpoint, observe which revision served a request and restore the previous behavior while the rest of the service stays online.

**Confirmed naming.** CloudLand is the local provider. Use `cloudland` in paths and configuration. Other choices marked Q1–Q10 are proposals for review. This document specifies intended behavior. The plan records what already works.

> **Status note — 2026-12-17.** Matthew has made the SDEP Unified Event Model canonical/ultimate (see [unified-sdep-event-plan.md](./unified-sdep-event-plan.md)). The SDEP control plane is implemented on main at `905eaa9c`. Implemented locally on top of that (uncommitted): the unified core (types/effects/context/envelope router), `endgo/ws`, and `endgo/rpc`; `defineEndpoint` carries `signature`/`streamPolicy`/`mcp`/`input`/`output`/`eventHandler`/`streamHandler` on the frozen module. `endgo/mcp` is a catalog seam only (descriptor/provider/transform, hidden-means-uncallable, event binding) — no wire server, and meta-MCP decisions D1–D9 remain parked, not decided here. Baseline tests: 129 pass / 1 fail / 1 error, the pre-existing cloudland failure/error unchanged. This note does not mark any gate below verified or complete beyond that evidence; Q1–Q10 are unchanged.

## 1. The first demonstration

A team runs a reports service on Bun. An administrator can read an individual report over HTTP or call `get_report` from an MCP client. A second tenant cannot supply the first tenant’s ID. A developer replaces the read implementation while a slow request is running. That request finishes on v1, the next reads v2, and an unrelated health endpoint stays available. A failed change leaves v1 or v2 fully intact. The operator can explain and reverse a successful change.

| Step | Observable result |
| --- | --- |
| Register `reports` with `GET /reports/:id` and `POST /reports/:id` | Metadata resolves 405 and Allow without loading either action. Concurrent first reads load once. |
| Bind `reports.get` to `get_report` | Both paths validate the same ID, derive tenant from the verified requestor and call the same operation. The write is absent from discovery and cannot be called by name. |
| Change the reader | A preinstalled v2 can take a stable cohort. A signed deployment can install a new implementation on an enabled host. Each decision records its origin and revision. |
| Interrupt the host and recover | The committed revision and report data survive restart. Repeating a committed migration returns its original receipt. |
| Run on a Worker | The same HTTP, MCP and storage fixtures pass with D1. A private service binding can replace the local reader. Live code installation has a separate qualification gate. |

**Release boundaries (Q1).** Prove this workflow first with installed targets. Then qualify live installation locally, Taskimatic compatibility and generated services independently. Each can ship as a preview with a named support matrix. Broader provider features follow demonstrated workloads.

## 2. One service model

| Concept | Owner and invariants |
| --- | --- |
| Endpoint | Stable ID, effective grouped path, method map, middleware and declared dependencies. One path can host several actions. A deployment route ID owns a method/path binding in v1. Reject overlapping ownership. |
| Operation | Stable ID such as `reports.get`, input/output schemas, required policy, allowed ports and implementation. `Operation(input, ctx, ports) → OpResult` is the reusable business boundary. |
| Binding | Converts HTTP, MCP or a local call to typed input and renders the result. Tool aliases and path changes preserve operation identity. A plain HTTP handler may remain HTTP-only. |
| Target | Local loader, private Worker binding or authenticated HTTP peer. A revision pins code, dependency digests and compatible contracts. A selection rule assigns traffic among installed revisions. |
| Snapshot | Immutable set of bindings, revisions, policy references and selection rules. A request captures one snapshot. A catalog is a filtered projection with its own revision. |
| Profile | Chooses listener, identity provider, service ports, storage guarantees and deployment abilities. A missing required capability blocks activation. |

**F1 · Execution.** Keep `app.fetch(Request, env?, ctx?) → Promise<Response>`, existing endpoint modules and the single `{ request, requestor, server }` context. Preserve lazy body parsing and one body owner. New code can declare operations without MCP or CloudC. A deployment adapter maps the SDP positional default export `(request, requestor, server)` to limited views of the same context. An uploaded handler returning a Response needs an explicit typed operation binding before it can be reused by MCP. Never infer a tool by replaying raw HTTP. In unified-model terms, an operation handler is an `ACTOR_EVT_SRV` event handler — `(actor, event, ctx) → Effect[]` — and the legacy tripartite `{ request, requestor, server }` handler is the `REQ_CTX_RES` binding onto it.

Resolve path and verb, hydrate identity when needed, authorize, normalize and validate public inputs, inject trusted fields, select a target, execute and validate output. Lazy imports deduplicate and retry after failed loads. Retire old modules after streams, requests and sockets drain or a documented deadline closes them. Keep platform imports and optional packages outside the zero-runtime-dependency core.

**F2 · Identity and access.** Authenticate once per request. Freeze the identity passed to handlers, including copied nested claims. Use trusted peer information. `public` permits anonymous access, `optional` hydrates presented credentials, `required` needs a verified identity. Reject invalid supplied credentials on identity-aware routes. Unavailable authority fails closed on protected operations. Distinguish unauthenticated, forbidden and unavailable responses (401, 403, 503), with explicit browser redirects for protected pages.

Apply the transport gate and mandatory operation policy on every binding. MCP rules may narrow access. Reject conflicting public, bypass or alias rules on shared protected operations at registration (Q4). Preserve legacy standalone behavior pending compatibility tests. Filter discovery, resources, prompts, SDK and code delivery separately and recheck each call, including composed calls. A hidden operation is externally indistinguishable from an unknown one. Internal-only calls still require explicit authorization. Bind tenant, owner and account IDs from trusted context and reject attempts to supply them. Never use an application login alone to authorize deployment.

**F3 · Routing and service calls.** Use a deterministic cohort key scoped to endpoint and tenant, with explicit behavior for anonymous callers. Manual activation and rollback select compatible installed revisions. Keep the same deadline, cancellation, tenant and trace across calls. Forward only verified service identity and allowlisted claims. Allow one declared read fallback on classified availability failures before response bytes start. Never fall back on denial, validation failure or uncertain writes. Partition caches by identity scope, contract and revision. Log endpoint, operation, target, revision, timing, fallback reason and outcome without payloads or credentials.

## 3. Service deployment protocol (SDP)

**F4 · Control surface (Q2–Q3).** Treat Service DDL (SDDL) as the deployment model and `playground/SDP.md` as the newer HTTP proposal. (2026-12-17: SDEP is now an implemented deployment surface — control plane on main at `905eaa9c` — alongside the SDP/SDDL convergence question; where SDEP sits against SDP is still Matthew's call, and Q3/Q5 are unchanged, not decided by the implementation.) Reserve `/_end/` ahead of user routes, mounts and static fallback. Management is disabled by default. When enabled, scope reads and writes to a service and environment, authenticate inventory as well as changes and audit the principal, key ID, request ID, hashes and result. Public readiness reveals no inventory.

| Under `/_end/v1` | Required behavior |
| --- | --- |
| `GET /state` | Proposed read of current stateHash, applied revision and supported formats so a client can obtain its first parent. |
| `PUT /routes/{id}` | Raw JavaScript module plus `X-End-Method`, `X-End-Path`, `X-End-Auth` and `X-End-Digest`. Create with `If-None-Match: *` (201), replace with `If-Match` (200). |
| `GET` or `HEAD /routes/{id}` | 200 with strong ETag or 404. GET includes sanitized metadata, code digest, version and available metrics. HEAD has no body. |
| `PATCH /routes/{id}` | Conditional JSON metadata edit, including path, method, auth and rate policy. Recheck authorization and collisions. Preserve bytes, change revision and ETag (200). |
| `DELETE /routes/{id}` | Conditional removal (204). No new requests on that revision after local activation. |
| `POST /migrations` | Signed multipart transaction with one parent and one durable receipt (200). |
| `POST /migrations/rollback` | Signed request naming current parent, target historical hash and new migration ID. Revalidate retained artifacts and current permissions. Create a new commit (200). |

Metadata on the wire is authoritative. A CLI may extract SDDL declarations at build time and must reject conflicting declarations. Keep code SHA-256 separate from the route ETag, which covers revision and effective metadata. Return `X-End-Version` as a monotonic revision, independent of MCP protocol version. Use a revisioned state hash over canonical snapshot content and parent so rollback cannot revive stale preconditions.

Use scoped control credentials plus Ed25519 signatures on mutations. Specify key rotation, timestamp window, nonce, audience, target, precondition, digest and all behavior-changing metadata in versioned signing test vectors before implementing clients. For batches bind the exact raw manifest bytes by digest in that envelope. This extends both source proposals. Enforce bounded upload sizes, part counts and execution budgets. Reject bad signatures before evaluating code.

**F5 · Transactional changes.** A client reads state, builds a bundle, previews the diff and submits it. The first multipart field is `manifest` (JSON). This illustrative manifest uses placeholders for computed hashes.

```json
{
  "schema": "endgo.migration/v1",
  "migrationId": "reports-002",
  "parentHash": "sha256:<current>",
  "operations": [
    {"op":"upsert","id":"report-read","method":"GET","path":"/reports/:id","auth":"required","part":"reader","sha256":"<hex>","capabilities":["db:read"]},
    {"op":"patch","id":"report-write","auth":"required"},
    {"op":"drop","id":"report-legacy"}
  ]
}
```

1. Authenticate and verify each submission. Reject duplicate keys, IDs, missing, repeated or orphan parts and digest mismatches. Scope migration IDs by service and environment. A freshly signed retry of the identical manifest and verified parts returns the stored receipt before checking the old parent. Changed content under that ID conflicts.
2. Resolve permitted capabilities as the intersection of host, deployer and route grants. Stage immutable artifacts and dry-check exports in isolation. Build a complete candidate router, checking normalized parameter collisions, reserved prefixes, policy references, fixed routes and dependencies. No staging side effects on application data.
3. Commit the head, journal entry and receipt together with a conditional parent check. A single writer may use a local transaction. A process queue alone cannot coordinate replicas. Publish one prepared reference locally and acknowledge after activation. Single-route writes use the same transaction machinery.
4. Before commit, any failure leaves traffic unchanged. After durable commit, an activation failure marks the instance unready and triggers recovery from the committed head. A lost response is recoverable by receipt. Return previousHash, stateHash, migrationId, counts by operation and committedAt. Report 428 missing condition, 412 stale route, 409 parent or ID conflict, 413 oversize, 422 indexed semantic errors. Mask internal failures.
5. Restore from verified durable artifacts on restart. Retain history while referenced. Poll or subscribe for replica updates, stage dependencies first and report desired versus applied revision and lag. Atomicity applies to a snapshot on each replica. Rollback restores service configuration only. Database changes require separate compatible migrations.

**F6 · Execution profiles.** Start with trusted installed modules. Enable uploaded JS only after an independently tested isolation boundary enforces import, network, filesystem, memory and CPU limits, cancellation and scoped service calls. Treat a Worker thread and static import checks alone as insufficient. Keep raw host env, router and credentials private. Defer WASM, shared `@end/*` modules, native/Python execution, remote imports and hosted dispatch to separately qualified profiles. If isolation cannot be demonstrated, leave executable uploads disabled.

**F7 · Live catalog (Q5).** Default to a boot-time MCP catalog. Reject changes that would invalidate an exposed binding until coordinated publication exists. Later allow an explicit overlay with schemas, policy and stable names. Prepare router and catalog together, publish one generation, invalidate caller-scoped cursors and emit change notifications. Require a revision pin for mutable calls or keep those tools unavailable to clients unable to express one. A stale call must rediscover before execution.

## 4. Gateway and runtime profiles

**F8 · Local gateway (Q6).** `bun run gateway` starts a loopback listener on `127.0.0.1:3000`. Support `ENDGO_HOST`, `ENDGO_PORT`, `ENDGO_ORIGIN`, `ENDGO_STATIC_DIR`, `ENDGO_DATA_DIR`, `ENDGO_AUTH=bunny|better-auth` and optional TLS files. Initialize repositories and migrations before readiness. Report URL and profile, expose health and readiness, drain once on termination and release ports and files. Enforce path boundaries and guarded roots, including aliases, directory indexes and protected content. Keep API negotiation, docs and error behavior in route fixtures.

Each auth provider supplies an optional Web handler and an identity resolver. Better Auth owns its migrations, session store and cookies at `/api/auth/*`. Preserve renewal cookies. Bunny compatibility preserves `/auth/*`, `/user/*`, consent, VID, login, logout, bearer and refresh behavior. Inventory passkeys, email codes, invitations, cross-device and OAuth flows against actual client use. Preserve repeated Set-Cookie fields. Maintain a method/path/channel manifest with access rules, dependencies, parity status and evidence. Isolate Taskimatic file, process, proxy and admin services behind explicit local grants.

Use dedicated atomic repositories for challenge consumption, attempts, credential counters, session issuance and revocation. Verify live session state even for legacy signed cookies. Import copies of users and tokens read-only with duplicate reporting and stable credential linkage. Require fresh login unless continuity is demonstrated. Reissue incompatible bearer credentials. Keep original stores available for reversal.

**F9 · Sockets.** Route and authorize handshakes before native upgrade. Check origin, explicit missing-origin policy, session, tenant and channel. The runtime commits exactly once after middleware. Normalize text and binary, order callbacks, bound queues and message size, disconnect slow clients and recheck authorization on privileged activity and a bounded timer. Keep Bunny `/ws/*rest`, default `channelId=x`, codecs, X-Token and connection cookie behavior in the compatibility adapter. Verify browser behavior. Shared rooms provide best-effort fan-out, with no implicit replay. Sockets run through the `endgo/ws` multiplexer (implemented locally, 2026-12-17): one envelope router/policy gate dispatching to `ACTOR_EVT_SRV` handlers, with stream-pinned handlers only where `streamPolicy` allocates a dedicated stream.

| Profile | Storage and coordination | Qualification |
| --- | --- | --- |
| CloudLand on Bun | SQLite WAL, guarded files, local channel registry, single-process coordination | First gateway, durable restart and local SDP target |
| Cloudflare Workers | D1 authority, optional KV/R2, Assets behind gateway policy, Durable Objects for coordinated rooms | Shared HTTP, MCP, storage and sockets. Qualify Bunny dependencies and dynamic dispatch separately. |
| Cloud Run later | PostgreSQL, optional GCS and Redis, Bun listener | Two-instance revocation, reconnect and fan-out after local and Worker parity |

Keep TCP, DNS, HTTP/3 and gRPC as profile-specific extensions. Native transport details stay outside `app.fetch`.

## 5. CloudC and data-first services

**F10 · Capability planning (Q7).** Applications describe intent. CloudC reflects shape, composes a plan and validates required models, consistency, size, TTL and locality against connector descriptors. Inspect changes and binding requirements before explicit Init Apply. Enforce revision checks, reviewed destructive scope and declared inputs/outputs. Keep one public `endgo/cloudC` engine. CloudLand defaults to a Cloudflare-compatible profile with an explicit native mode. Unsupported requests fail with the missing guarantee named.

| Capability | Contract |
| --- | --- |
| Records, objects and projections | Commit authority, tombstones and pending projection work atomically where supported. Repair with maintenance. Preserve expiry and falsy values. Default to validated reads, allow explicit bounded staleness, always bypass stale projections for access decisions. |
| Relational | Model `database.relational` with a typed `table` port. Declare schema and named queries at Init. Constrain dynamic filters to checked columns and operators. No handler-supplied SQL. |
| Search, blobs and AI | Page with opaque cursors. Verify source version on hydration. Validate embedding dimensions, require extraction for semantic blobs and reject oversize cache writes. |
| Execution | Named processors, job receipts, bounded retries, dead letters, result expiry and step checkpoints. Require idempotent external effects on retry. Coordination by identity leaves durable authority in the database. |
| Events | `at` for delayed work, `every` for scheduled Init processors, durable bus with independent subscriber retries, transient channel for connected sockets. Advertise each only after conformance. |

**F11 · Data-first generation (Q8).** SQL owns storage and grants. OpenAPI owns wire types. `x-endgo` records binding and policy overrides. Introspect disposable databases, resolve references and analyze fixed queries with pinned sqlc. Build a versioned intermediate representation (IR) with source locations. `endgo check` reports disagreements on both sides and stops generation. Emit readable types, validators, scoped ports, operation wrappers, routes, spec and contract tests. Preserve handwritten `logic/`. Keep generator dependencies outside server bundles.

Start with BetaBug on PostgreSQL, then prove the portable subset on SQLite/D1. Support column selection, comparisons, pattern, membership and null filters, sorting, limits, offsets, profile headers and Prefer return modes. Reject unknown syntax and unfiltered edits by default. Push down supported RPCs or require tested lifted bodies. Report unsupported grants, roles, RLS and dialect features. Never silently discard them. Data migrations use reviewed diffs independent of SDP.

## 6. MCP and developer experience

**F12 · Catalog and wire (Q4, Q5, Q9).** MCP tools invoke unified events: a `tools/call` is an `ACTOR_EVT_SRV` event dispatched through the same dispatcher/policy as HTTP/WS/RPC, not a separate execution path. (2026-12-17: the `endgo/mcp` catalog seam — descriptor/provider/transform, hidden-means-uncallable, event binding — is implemented locally; the wire server below remains gated on meta-MCP D1–D9.) Provide opt-in `endgo/mcp` with `createMcp({ name, version, policy })`, explicit context and a context-aware endpoint at `/mcp`. Expose standalone fetch with an explicit identity resolver. Support inline tools, endpoint metadata, filesystem manifests, OpenAPI, checked data IR, mounted/upstream catalogs and later GraphQL. Discovery reads descriptors without importing implementations. Resolve runtime validators and advertised schemas together, fail on missing conversion and inject raw JSON Schema validation.

Merge deterministically, normalize to snake_case, reject collisions before and after transforms. Curate names, descriptions, tags, arguments, namespaces and visibility with `mcp.overlay.json`. Default generated candidates to reviewed reads and keep writes disabled until explicitly enabled. Flag stale overrides. Protect original operation policies through rename and composition.

Pin and verify the proposed 2026-07-28 MCP profile against fixtures before claiming compatibility. Begin with discovery, paged tool lists and calls over Streamable HTTP. Validate headers, metadata and negotiated capabilities. Test batches where supported, bound cost per call and propagate cancellation. Distinguish invalid parameters from masked execution/output errors. Return structured content for objects. Add resources/templates, prompts, progress, expiring caller-bound input continuations and change subscriptions next. Support stream responses required by the chosen profile. Defer standalone legacy transport until a client requires it.

**F13 · Tooling and composition (Q9–Q10).** One `endgo` CLI groups `mcp dev|inspect|call|curate|build`, `ir|check|gen|diff` and deployment preview/sign/apply/rollback. Keep simulated identities local to tests and authorized inspection. Emit static Worker import manifests. Add per-caller `/mcp/sdk.js` and `/mcp/sdk.d.ts` only over a stable catalog. Serve wrappers without implementation code or secrets. Bound nested calls by depth, cycle, time and count. Test stdio and client compatibility independently. Use synthetic WebConnect pairing with explicit approval bound to caller, receiver and dataset before any real-data trial.

## 7. Review decisions

The recommendation in each row is provisional. Record accepted answers here and update the linked tasks before releasing their gates.

| ID | Question | Proposed answer |
| --- | --- | --- |
| Q1 | Which working result should come first? | Reports across HTTP and MCP with installed rollback, then signed local deployment. |
| Q2 | Who may install code, and where? | Trusted operators on a single Bun host first. Isolated JS only. |
| Q3 | Which deployment format wins? | SDP metadata, SDDL declarations as CLI input, signed envelopes and durable conditional commits. |
| Q4 | Can any public or bypass rule override shared operation policy? | No. Preserve existing standalone behavior and reject ambiguous shared bindings. |
| Q5 | Should deployment update MCP immediately? | Initially keep exposed operations fixed. Add coordinated opt-in publication later. |
| Q6 | What blocks Taskimatic cutover? | All used Bunny flows on Bun, fresh sign-in, Better Auth as an independent option. |
| Q7 | Which CloudC defaults and relational interface? | Cloudflare-compatible CloudLand, validated reads, one relational model with typed table port. |
| Q8 | Can we vendor BetaBug and target PostgreSQL first? | Pin reviewed OpenAPI and SQL fixtures with provenance, emit TypeScript, then qualify D1. |
| Q9 | Which MCP client and integration must work first? | Hello-world then Taskimatic on the verified modern profile. Defer legacy and WebConnect until needed. |
| Q10 | How should we distribute previews? | One CLI, optional subpath exports and local package smoke tests before any public release. |

## Source map

[PRD](../PRD.md) and [README](../README.md) define the core. [SDP](../playground/SDP.md) and [Service DDL](./endGO%20SDDL%20spec.md) inform F4–F7. [Meta-MCP](./meta-mcp.implementation.plan.md), [wire](./dynamic.mcp.md), [authoring](./mcp-authoring.plan.md), [access control](./Adding%20accessControl.json%20to%20endGO.md) and [data-first](./data-first-codegen.plan.md) inform F2 and F11–F13. Unified-plan crosswalk (2026-12-17): Phase 1 (core signatures/envelope router/effects) done locally, Phase 2 (`endgo/ws`) and Phase 3 (`endgo/rpc`) implemented locally, Phases 4–5 are the meta-MCP work and remain gated on D1–D9 (only the Phase 4 catalog seam exists). Local design notes `docs/Why endGO.md`, `docs/gateway-development-plan.md` and `docs/cloudC.plan.md` inform F1–F3 and F8–F10. These three files are ignored in this checkout. A fresh clone can use the requirements above.

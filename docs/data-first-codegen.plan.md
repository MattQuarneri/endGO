# Data-first code generation plan

Build the application's canonical object graph from `database.sql`, enrich it with typed queries from sqlc, and reconcile it with the contract in `api.openAPI.json`. Generate TypeScript models, API types, validators, endpoints, auth, SQL, and the business-logic seams from the checked result. Hand-written logic plugs into those seams and survives regeneration.

Reference: [CloudC developer guide](../src/cloudC%20README.md), [CloudC plan](./cloudC.plan.md), [endpoint modules](../src/endpoint.ts), [validate middleware](../src/builtins/validate.ts). The first worked example is BetaBug (`taskimatic.com/betabug/betabug.openAPI.json` and `betabug.sql`).

> **Status note (2026-12-17):** the SDEP Unified Event Model is now canonical and implemented in the core (envelope router, effects, enriched context, `endgo/ws`, `endgo/rpc`, `endgo/sdep`; `endgo/mcp` is a catalog seam pending meta-MCP D1–D9). When this generator is built, **generated operations target `ACTOR_EVT_SRV` unified handlers** — `(actor, event, ctx) => Effect[]`, with the operation's input arriving as `event.input` and its result returned as a `reply` effect — declared through `defineEndpoint()`'s `signature` / `eventHandler` fields. The generated Standard Schema `input` / `output` contracts are the single schema source shared by the HTTP, typed-RPC, and MCP bindings of the same operation, rather than HTTP-only validators. The operation-contract and emitted-endpoint sketches below predate that decision and describe the layering (endpoint / operation / ports), which is unchanged; their concrete signatures are to be re-targeted onto the unified handler when Phase 0 is written. BetaBug, the worked example, has **25 operations: 3 RPC** (`getConfig`, `submitReport`, `submitPollResponse`) **+ 22 table operations** (see the table in "BetaBug as the worked example"). **Generation itself is still unbuilt and gated exactly as before** — the phases and the decisions to settle below are unchanged, and nothing in the unified-core implementation builds any part of this plan.

## Why, and how it differs from Chanfana

Cloudflare's `chanfana-openapi-template` is **code-first**: you write Hono routes plus Zod classes (`D1CreateEndpoint`, `D1ListEndpoint`), and Chanfana derives the OpenAPI document from the code. The spec is an output.

This plan is **data-first**: the spec and the SQL are the inputs and the source of truth. Code is an output, and most of it is disposable.

```text
database.sql ──▶ throwaway database ──▶ catalog ──▶ canonical object graph ──┐
schema + fixed named queries ──▶ sqlc JSON ───────▶ typed query shapes ─────┤
api.openAPI.json ──▶ normalize ──────────────────▶ wire contract ──────────┤
                                                                           ▼
                                                        bind and check gen/ir.json
                                                                           │
                     ┌─────────────────────────────────────────────────────┴────┐
                     ▼                                                          ▼
         model, query and API code                                endpoints, ports, logic stubs
```

What to borrow from Chanfana: generic list/create/read/update/delete behaviour (search fields, default ordering, pagination), a consistent error envelope, and a docs page served from the spec. What to leave behind: the class hierarchy, the runtime dependency on Zod, and deriving the contract from code.

## The three layers

Generated code splits every request into three layers, so "payload in, system calls out" holds literally:

| Layer | Who writes it | Knows about | Doesn't know about |
| --- | --- | --- | --- |
| **Endpoint** (`gen/endpoints/`) | Generator, every run | HTTP: path, verbs, headers, status codes, `Prefer`, auth middleware, validation | Tables, SQL, business rules |
| **Operation** (`logic/`) | Generator once (default body), then you | A typed input payload, the frozen requestor, and ports | `Request`/`Response`, bindings, providers |
| **Ports** (CloudC) | endGO runtime + providers | D1, Postgres, KV, Queues, Workers AI… | HTTP, the spec |

### The operation contract

```ts
// endgo/ops — runtime, zero-dependency
export interface OpResult<O> {
  status: number;                 // must be one of the spec's declared responses
  body?: O;
  headers?: Record<string, string>;
}

export interface OpContext<TUser = unknown, TTenant = unknown> {
  requestor: Requestor<TUser, TTenant>;   // the same frozen snapshot endGO already builds
  now(): Date;
  id(): string;
  log: endGOLogger;
}

export type Operation<I, O, P> = (input: I, ctx: OpContext, ports: P) => Promise<OpResult<O>>;
```

An operation never sees a `Request`. That means the same operation can be called from an endpoint, a queue consumer, a CLI, or a test, and testing it is a matter of "given this payload, assert these port calls":

```ts
const ports = recordPorts(gen.ports);            // fakes that log every call
await submitReport(examplePayload, testContext(), ports);
expect(ports.calls).toEqual([{ port: 'db', action: 'call', fn: 'betabug.report', args: [examplePayload] }]);
```

### Ports are CloudC, plus one new capability

CloudC's verbs (`Write/Read/Delete` on refs) suit records, caches, search, queues and AI. They do **not** suit a declared relational schema: filters, column-level grants, views and SQL functions have nowhere to go, and the [CloudC plan](./cloudC.plan.md) deliberately keeps records in an envelope and puts shape-derived SQL out of scope.

Data-first doesn't contradict that. The schema here is **declared** (by `database.sql`), not inferred from runtime values. So the plan adds one capability to CloudC rather than routing tables through record refs:

| Capability | Actions | Connectors |
| --- | --- | --- |
| `table` (relational authority) | `select`, `insert`, `update`, `delete`, `call` (SQL function), `batch` | D1 (SQLite), Postgres over Hyperdrive or the Neon/Supabase HTTP drivers, PGlite and `bun:sqlite` for LandCloud |

- `Init.Table` takes the introspected catalog as its contract, so `Init` → `diff` → `Apply` becomes the migration path ("here's what `database.sql` adds since the last deploy").
- Everything else stays existing CloudC: an operation that wants caching, search, a queue or a model uses `cloud.Read/Write/Process/Think` with policy, exactly as today.
- The generated `Ports` type exposes only what the IR says the operation needs (`db` scoped to its tables and functions, plus `cloud` when the spec asks for caching or async), so the type system blocks a handler from reaching for something undeclared.

## Inputs and binding rules

### Files

```text
api/
  api.openAPI.json       the wire contract (OpenAPI 3.1; 3.0 accepted and upgraded)
  database.sql           the data contract (canonical dialect: Postgres — see decision 1)
  queries.sql            optional named SQL queries for the canonical dialect
  endgo.config.json      targets, dialect, base path, overrides that don't belong in either file
```

### How an operation finds its SQL

Binding is by **convention first, extension second**, and an operation the binder can't resolve gets a stub, not a guess.

| Spec shape | Bound to | Default operation body |
| --- | --- | --- |
| `GET /{table}` | `table.select` with the PostgREST filter subset | list with filters, `order`, `limit`/`offset`, `select` columns |
| `POST /{table}` | `table.insert` | insert body; honour `Prefer: return=representation` |
| `PATCH /{table}` | `table.update` with filters | refuses an unfiltered update (400) unless `x-endgo.allowUnfiltered` |
| `DELETE /{table}` | `table.delete` with filters | same unfiltered guard |
| `GET /{view}` | `table.select` on a view | read-only list |
| `GET\|POST /rpc/{fn}` | `table.call` | push the call down to the SQL function (Postgres) or stub it (D1) |
| `/{table}/{id}` style | `table.*` keyed on the primary key | single-row read/update/delete, 404 on miss |
| anything else | nothing | stub that returns 501 until you write it |

The convention is PostgREST's, deliberately: the BetaBug spec was written for PostgREST, and endGO can serve the same paths, so the widget doesn't change when you swap PostgREST for a Worker.

When the convention doesn't fit, an operation says so with `x-endgo`:

```jsonc
"get": {
  "operationId": "getConfig",
  "x-endgo": {
    "bind": { "call": "betabug.config" },          // or { "table": "reports", "action": "select" }
    "policy": { "fast": true, "ttl": 60 },          // CloudC policy → KV-cached result
    "invalidatedBy": ["poll_rules", "poll_questions", "status_records", "apps"],
    "logic": "custom"                               // emit a stub instead of the default body
  }
}
```

`policy` is passed straight to CloudC, so the spec can ask for caching, async execution (`"deferred": true` returns `202` with a job receipt), or search without the handler changing.

## Reading the SQL: execute it, don't parse it

Parsing Postgres DDL well is hard (dollar-quoted PL/pgSQL, nested comments — BetaBug already hit one). Instead, the reader **applies `database.sql` to a throwaway database and reads the catalog**:

- **Postgres dialect:** [PGlite](https://pglite.dev) (Postgres compiled to WASM, runs in-process in Bun/Node). Apply the file, then query `pg_catalog`/`information_schema` for schemas, tables, columns (type, nullability, default, identity), primary/foreign/unique keys, `CHECK` constraints, views and their columns, functions (argument names/types/defaults, return type, volatility, `SECURITY DEFINER`), roles, and grants including column grants.
- **SQLite dialect:** apply to in-memory SQLite and read `sqlite_schema` plus `PRAGMA table_info / foreign_key_list / index_list`.

This gives the real database's own interpretation and catches syntax errors. LandCloud can use PGlite for local dev and tests, including PL/pgSQL functions. The catalog reader uses `libpg-query` to turn `CHECK` expressions into structured constraints, so `answer IN ('a','b')` can become an enum in validators.

## Building the canonical object graph with sqlc

The reflected catalog gives each table and view a stable identity, qualified by schema where supported. Columns record SQL type, nullability, defaults and generated values. Primary and unique keys identify records, and foreign keys supply relationship edges, including the ordered column pairs for composite keys. Views and function signatures supply read shapes and callable operations. The TypeScript emitter uses that graph to derive `Row`, `Insert`, and `Update` types where applicable. A column can be nullable, optional on insert because of a default, or absent from write types because the database generates it. Relationship edges support binding and checking without implying that queries load related objects.

When sqlc is enabled for a target, endGO runs a pinned `sqlc generate` at build time. It stages the target's schema SQL and fixed statements annotated with sqlc names and cardinality, such as `-- name: GetReportById :one`. The statements can come from `queries.sql`, a target-specific query file configured in `endgo.config.json`, or fixed statements endGO plans from operation bindings. An operation can bind an authored query with `x-endgo.bind.query`. Convention bindings are resolved provisionally before planning their fixed statements. endGO then analyzes the batch and checks the resulting signatures against the final bindings. Dynamic filters and projections stay with `endgo/rest`. [sqlc generation](https://docs.sqlc.dev/en/latest/howto/generate.html)

Use sqlc's built-in `gen.json` output and normalize it into the graph's query nodes. Keep parameter and result names, types, nullability, cardinality, and any source-column links reported by sqlc. Computed columns and joins have query-specific result shapes. Catalog metadata supplies storage constraints and relationships, and sqlc supplies the analyzed shape of each named statement. endGO emits driver-neutral TypeScript query types and bindings and executes them through CloudC. [sqlc JSON configuration](https://docs.sqlc.dev/en/latest/reference/config.html#json)

Postgres and SQLite both use the same JSON path with separate dialect inputs. By default sqlc reads files and needs no database connection. Postgres still uses PGlite for catalog reflection, and SQLite uses an in-memory SQLite database. When targeting D1 from Postgres, feed sqlc the translated SQLite DDL and SQLite statements. Validate each enabled target independently. Keep catalog-only generation available for targets without sqlc. A binding that explicitly requires a named query must resolve and analyze successfully for its target. [sqlc database support](https://docs.sqlc.dev/en/latest/reference/language-support.html) · [sqlc analyzers](https://docs.sqlc.dev/en/latest/howto/generate.html)

## Generating and reconciling the OpenAPI contract

Normalize OpenAPI to 3.1, resolve references while retaining source locations, and record each operation's path, query, headers, and body inputs along with status-specific response bodies and headers. From these schemas, endGO emits TypeScript wire types and Standard Schema validators. A wire type can represent a projection, a renamed field, or an object assembled from several relations.

For each bound operation, resolve wire fields to table columns, function arguments or results, or sqlc query parameters and result fields. Use name matching for conventional bindings and allow explicit request and response field mappings under `x-endgo.bind` for renames and projections. Use a custom operation when conversion requires business logic. Record the resolved mapping and any supported conversion in the IR so generated validators, ports, and response serialization agree. A JSON-valued SQL function can use the spec for the payload shape, with its SQL argument and return types checked at the boundary and contract tests covering the payload.

For example, a report lookup can map the `reportId` path parameter to a named query's `id` parameter and serialize the query's `created_at` timestamp as the `createdAt` field in its `200` response. The OpenAPI schema declares the wire format as `date-time`.

```json
{
  "x-endgo": {
    "bind": {
      "query": "GetReportById",
      "request": { "id": "params.reportId" },
      "responses": { "200": { "createdAt": "created_at" } }
    }
  }
}
```

`endgo check` reconciles these normalized shapes before code emission. It checks request compatibility from wire to database and response compatibility from database to wire. The generated TypeScript then type-checks those mappings again at the points where the endpoint, operation, and database port meet.

## The IR

`gen/ir.json` is the single intermediate every emitter reads and the thing `endgo check` reasons about. It's JSON so it can be diffed in review and consumed by other tools (docs, SDK generators).

```ts
interface EndgoIR {
  version: 1;
  info: { title: string; version: string };
  schemas: Record<string, JsonSchema>;              // resolved components, $refs inlined or named
  data: {
    dialect: 'postgres' | 'sqlite';
    relations: Relation[];                          // tables, views, columns, and keys
    relationships: Relationship[];                 // foreign keys between canonical relations
    functions: SqlFunction[];
    roles: Role[];                                  // with table/column/function grants
    queries: Record<string, QueryIR[]>;             // analyzed named queries by target
  };
  security: Record<string, SecurityScheme>;
  operations: OperationIR[];
}

interface OperationIR {
  id: string;                                       // operationId (required; missing → check error)
  method: HttpMethod;
  path: string;                                     // OpenAPI form: /reports/{id}
  route: string;                                    // endGO form:   /reports/:id
  input: { params?: JsonSchema; query?: JsonSchema; headers?: JsonSchema; body?: JsonSchema };
  responses: Record<string, { schema?: JsonSchema; headers?: Record<string, JsonSchema> }>;
  security: Array<Record<string, string[]>>;        // OpenAPI semantics: any entry may satisfy
  binding:
    | { kind: 'table'; relation: string; action: 'select' | 'insert' | 'update' | 'delete'; keyed?: boolean }
    | { kind: 'call'; fn: string; argMode: 'named' | 'singleJson' }
    | { kind: 'query'; name: string }
    | { kind: 'none' };
  queryByTarget?: Record<string, string>;             // fixed statement behind a table or call binding
  mappingByTarget?: Record<string, OperationMapping>; // resolved request and response field mappings
  policy?: CloudPolicy;
  invalidatedBy?: string[];
  logic: 'default' | 'custom';
  requiredRole?: string;                            // derived from grants — see Auth
}
```

## What gets emitted

```text
gen/                         overwritten on every run; header says "do not edit"
  ir.json
  model.ts                   canonical graph → Row/Insert/Update types
  types.ts                   OpenAPI → component and operation wire types
  validators.ts              OpenAPI JSON Schema → Standard Schema v1 validators (zero runtime deps)
  queries/<target>.ts        sqlc shapes → typed parameters, results, and CloudC query bindings
  sql.ts                     parameterised statements per operation, as readable constants
  ports.ts                   per-operation Ports types + the factory that builds them from CloudC
  endpoints/<path>.ts        one defineEndpoint() per path, verbs mapped to operations
  auth.ts                    middleware per securityScheme, requestor hydration, role checks
  app.ts                     createApp(provider) → endGO instance with everything registered
  openapi.json               the spec as served at /openapi.json (+ a docs page, like Chanfana's)
  migrations/0001_init.sql   target-dialect DDL, when the target differs from the source dialect
logic/                       generation gap: created if missing, never overwritten
  <operationId>.ts           the default body, ready to edit
tests/contract/              generated from spec examples: request → expected status/schema
```

### Emitted endpoint, for illustration

```ts
// gen/endpoints/rpc.report.ts — generated
import { defineEndpoint } from 'endgo';
import { validate, getValidated } from 'endgo/middleware';
import { toResponse, fromContext } from 'endgo/ops';
import { Report } from '../validators.js';
import { portsFor } from '../ports.js';
import { submitReport } from '../../logic/submitReport.js';

export default defineEndpoint({
  id: 'submitReport',
  path: '/rpc/report',
  middleware: [validate({ json: Report })],
  actions: {
    POST: async (c) =>
      toResponse(c, await submitReport(getValidated<{ json: typeof Report }>(c.request).json,
                                       fromContext(c), portsFor.submitReport(c))),
  },
});
```

```ts
// logic/submitReport.ts — generated once, then yours
import type { Operation } from 'endgo/ops';
import type { Report, Accepted } from '../gen/types.js';
import type { SubmitReportPorts } from '../gen/ports.js';

export const submitReport: Operation<Report, Accepted, SubmitReportPorts> = async (input, ctx, { db }) => {
  const result = await db.call('betabug.report', [input]);     // pushdown to the SQL function
  return { status: 201, body: result };
};
```

### Emit code, keep it thin

Emitted code is readable and type-checked, and it calls a small runtime kit (`endgo/ops`, `endgo/rest`) for the PostgREST filter parser (column names whitelisted from the IR, values always bound as parameters), `Prefer` handling, the error envelope, and response serialisation. Fixed statements are emitted as constants in `gen/sql.ts`. When sqlc analyzes a statement, its generated binding references that same statement and executes it through the scoped CloudC port.

## Functions: push down or lift

SQL functions are where the "logic" in a data-first design lives, and what happens to them depends on the target:

| Target | Strategy | Result |
| --- | --- | --- |
| Postgres (Neon, Supabase, Hyperdrive to any Postgres) | **Push down** | The operation calls the function. Validation, size limits and inserts stay in SQL, as in `betabug.report`. The Worker adds typed I/O, auth and caching. |
| D1 / SQLite | **Lift** | SQLite has no stored procedures. The generator emits a stub with the function's typed signature, its `CHECK`-derived validation, and the statements it can infer; you port the body by hand. `endgo check` lists every lifted function as outstanding work. |
| LandCloud (PGlite) | Push down | Same as Postgres, so local dev runs the real functions. |

This is why decision 1 recommends Postgres as the canonical dialect: it's the only one where the SQL file can carry logic as well as shape.

## Auth: securitySchemes plus GRANTs

Two sources describe who may do what, and the generator joins them:

1. **`securitySchemes`** become authentication middleware: `http/bearer` → JWT verification (key from `env`, algorithm from config) or the existing `bearerAuth` builtin; `apiKey` → header/query key check. Each hydrates the frozen `requestor` with `roles`.
2. **GRANTs** become authorisation. Each scheme maps to a database role in `endgo.config.json` (`anonKey → betabug_web`, `bearerAuth → betabug_admin`). For every operation the checker verifies the mapped role holds the needed privilege (`EXECUTE` on the function, `UPDATE` on the columns being patched, `SELECT` on the view), and the endpoint enforces the same check at runtime. Column grants narrow the generated update validator: for BetaBug, `PATCH /reports` accepts only `triage_state` and `notes`.

Fail closed: an operation whose role can't be resolved, or whose grant is missing, is a check error, not an open endpoint. On Postgres targets the Worker can also `SET ROLE` per request so Postgres enforces the grants (and any RLS) itself; on D1 the generated check is the only enforcement.

The checker must establish the complete access footprint of an authored named query before enabling a generated endpoint for it. For supported statement shapes, resolve the referenced relations, columns, actions, and called functions and verify their privileges against the catalog. Queries whose footprint cannot be established require a custom operation with an explicit authorization policy. Generated fixed queries inherit the checked access of their table or function binding.

Public operations (BetaBug's widget endpoints) get a generated reminder in `check` output that they need rate limiting; the plan adds an optional `x-endgo.rateLimit` that emits a Cloudflare Rate Limiting binding check.

## Keeping the two files honest: `endgo check`

Because neither file is derived from the other, they can drift. `endgo check` fails CI on:

- An operation with no `operationId`, or two with the same one.
- A convention-bound path naming a relation or function that doesn't exist.
- An unresolved field mapping, a missing required query argument or insert column without a default, or a required response field the binding cannot supply.
- Incompatible wire and SQL types or constraints after supported conversions. Check nullability separately from field presence, and check types, formats, lengths, enums, and `CHECK` constraints where the catalog or query analysis provides them.
- Query result cardinality incompatible with the operation, such as a multi-row result mapped directly to a single-object response or a single-row lookup with no declared response for a miss.
- A missing or ambiguous named query, failed sqlc analysis for an enabled target, or an unresolved query type that requires explicit typing before the operation can be generated.
- A security requirement with no role mapping, or a role lacking the grant the operation needs.
- A lifted function (D1 target) whose logic file still contains the generated `TODO`.
- `x-endgo` keys it doesn't recognise (typos shouldn't silently do nothing).

It reports, it never auto-fixes: the SQL owns storage types and constraints, the spec owns the wire contract, and a human decides which one is wrong. For bootstrapping, `endgo scaffold-spec database.sql` drafts an OpenAPI file from the catalog (BetaBug's spec was produced this way by a throwaway Python script; that script is the prototype for this command).

## CLI

| Command | Does |
| --- | --- |
| `endgo ir` | Reflect the schema, normalize OpenAPI, run enabled sqlc analysis, and write `gen/ir.json` with the resolved bindings. |
| `endgo check` | Run the same pipeline and check the reconciled contracts for each configured target. Exit non-zero on errors. |
| `endgo gen` | `check`, then emit `gen/`, create missing `logic/` files, emit contract tests. |
| `endgo gen --watch` | Regenerate when the schema, OpenAPI, query files, or codegen config change. Pairs with `wrangler dev` and LandCloud. |
| `endgo diff` | Plan the migration from the deployed schema to `database.sql` (CloudC `Init.Table` → `diff`). |
| `endgo scaffold-spec` | Draft `api.openAPI.json` from `database.sql`. |

The generator lives in its own workspace package (`packages/gen`, published as `@endgo/gen`). PGlite, the JSON Schema bundler, `libpg-query`, and the pinned sqlc CLI used by enabled targets are build-time dependencies of the generator.

## BetaBug as the worked example

Every BetaBug operation resolves by convention except caching on `getConfig`:

| Operation | Binding | Default body | Notes |
| --- | --- | --- | --- |
| `getConfig` `GET /rpc/config` | call `betabug.config(app, page, session_id)` | push down | Add `x-endgo.policy: { fast, ttl: 60 }` + `invalidatedBy`; unknown app → SQLSTATE `P0002` → 404 |
| `submitReport` `POST /rpc/report` | call `betabug.report(json)`, single-JSON arg | push down | Public; needs rate limiting |
| `submitPollResponse` `POST /rpc/poll_response` | call `betabug.poll_response(json)` | push down | Public; needs rate limiting |
| `listApps` … `deleteStatusRecords` (16 ops) | `table.*` on `apps`, `poll_rules`, `poll_questions`, `status_records` | CRUD with filters | `bearerAuth → betabug_admin` |
| `listReports`, `deleteReports` | `table.select/delete` on `reports` | CRUD | |
| `updateReports` | `table.update` on `reports` | CRUD | Column grant limits body to `triage_state`, `notes` |
| `listPollResponses`, `deletePollResponses` | `table.*` on `poll_responses` | CRUD | |
| `listPollResults` | `table.select` on view `poll_results` | read-only list | |

On a Postgres target the result is zero hand-written logic files. On a D1 target, `config`, `report` and `poll_response` become three lifted stubs (and `is_live`'s rollout hash needs a JS port that matches `hashtext`, or a switch to a hash both sides can compute).

Use `getConfig` to exercise the fixed-query path. The Postgres target plans a named statement for `betabug.config(app, page, session_id)` and checks its analyzed arguments and result against the OpenAPI operation. Use `updateReports` to exercise catalog-derived write types, column grants, and dynamic filters. On D1, the lifted `getConfig` implementation retains the API types and validators and can call SQLite queries analyzed for that target.

## Phases

### Phase 0: Hand-written spike

Write, by hand, the exact code the generator should produce for BetaBug, running on a Worker against PGlite locally and Neon remotely. Point the `<beta-bug api=…>` widget at it.

**Done when:** the widget works unchanged against the Worker, and the hand-written files are committed as `packages/gen/fixtures/betabug/expected/`, the golden output the generator must reproduce.

### Phase 1: Readers and IR

- OpenAPI loader: resolve `$ref`s, upgrade 3.0 → 3.1, collect operations, normalise paths to endGO routes.
- SQL reader: PGlite and in-memory SQLite introspection; `libpg-query` for `CHECK` expressions.
- Canonical graph with keys and relationships. Verify pinned sqlc JSON output against representative Postgres and SQLite named queries, then normalize parameters and results into the IR.
- `endgo ir` command with snapshot tests on BetaBug and the Chanfana `tasks` example.

**Done when:** `gen/ir.json` for BetaBug is stable and reviewed.

### Phase 2: Binder and checker

- Convention binding, fixed query planning, `x-endgo` field mappings, and role mapping from config.
- Reconcile normalized OpenAPI inputs and responses with the catalog and analyzed query shapes for each target.
- Every rule in the check list above, each with a failing fixture.

**Done when:** `endgo check` passes on BetaBug and each seeded drift (renamed column, missing grant, typo'd extension) fails with a readable message pointing at both files.

### Phase 3: Runtime kit and the `table` capability

- `endgo/ops`: `Operation`, `OpContext`, `toResponse`, `fromContext`, `recordPorts`.
- `endgo/rest`: PostgREST filter subset, `Prefer`, error envelope, SQLSTATE → HTTP mapping.
- CloudC `table` capability and connectors: D1, Postgres (Hyperdrive and Neon HTTP), PGlite, `bun:sqlite`. Joins the [CloudC plan](./cloudC.plan.md)'s connector work (its Phase 1.2) and conformance suite (its Phase 4).

**Done when:** the Phase 0 spike is rewritten on the kit and gets shorter, and the conformance suite covers `table` on every connector.

### Phase 4: Emitters

Emit canonical data types, sqlc-backed query bindings, OpenAPI wire types and validators, SQL constants, ports, endpoints, auth, the app, the served spec, logic stubs, and contract tests. Preserve existing `logic/` files and report exported types that no longer match.

**Done when:** `endgo gen` on BetaBug reproduces the Phase 0 golden output (modulo formatting), and the generated contract tests pass against LandCloud.

### Phase 5: Targets and migrations

- Postgres push-down target first (it's BetaBug's).
- D1 target: translate the portable subset of the catalog (tables, views, keys, defaults, `CHECK`s) to SQLite DDL, analyze the target's fixed queries with sqlc when enabled, emit lifted stubs, and report unsupported features (PL/pgSQL, roles, RLS, sequences shared across tables) as check errors.
- `endgo diff` via `Init.Table`.

**Done when:** BetaBug deploys to both a Postgres-backed and a D1-backed Worker from the same two files, with the D1 one needing only the three ported function bodies.

### Phase 6: Developer experience

Watch mode, a docs page at `/` (Scalar or Swagger UI loaded from a CDN, like Chanfana's `docs_url`), `scaffold-spec`, and a `platforms/cloudflare` template that starts from the two files.

| Phase | Depends on | Rough size |
| --- | --- | --- |
| 0 spike | none | medium |
| 1 readers + IR | 0 | medium |
| 2 binder + checker | 1 | medium |
| 3 runtime kit + `table` | 0; CloudC Phase 1.2 for connectors | large |
| 4 emitters | 2, 3 | large |
| 5 targets + migrations | 4 | medium to large |
| 6 DX | 4 | small to medium |

Phases 1–2 and Phase 3 can run in parallel: the generator side and the runtime side only meet at the Phase 0 golden output.

## Decisions to settle before coding

1. **Canonical SQL dialect.** Use Postgres for BetaBug so its functions, roles, and grants are available. Use PGlite locally and translate the supported subset for D1. SQLite-first services can build the same graph and run sqlc without Postgres.
2. **Emit code or interpret the IR at runtime.** *Recommendation:* emit, for readability, tree-shaking and type checking. An interpreted `app.mount(fromIR(ir))` mode is a cheap later add-on for prototyping, since both share the runtime kit.
3. **How much PostgREST to speak.** *Recommendation:* the subset BetaBug's spec uses: `eq, neq, gt, gte, lt, lte, like, ilike, in, is`, `order`, `limit`/`offset`, `select` (columns only, no embedding), `Prefer: return=representation|minimal`, and the profile headers. Anything else is a 400, not a silent ignore.
4. **Where per-operation behaviour lives.** *Recommendation:* in the spec as `x-endgo`, so the contract and its operational policy are reviewed together; `endgo.config.json` holds only target/environment settings.
5. **Which file wins on disagreement.** *Recommendation:* neither; `check` reports and a human fixes. SQL owns storage, the spec owns the wire.
6. **sqlc integration.** Enable pinned sqlc JSON analysis for fixed queries by target and emit TypeScript through endGO. Keep the catalog as the source for the canonical model and use analyzed signatures for query-specific types.

## Risks and out of scope

- **PL/pgSQL on D1** is impossible; lifted functions are real hand-porting work, and two implementations of the same rule can diverge. Contract tests generated from spec examples are the guard.
- **PGlite coverage**: extensions it lacks (some PostGIS, `pg_cron`) make introspection fail. Fallback: introspect a real Postgres via `DATABASE_URL`.
- **sqlc inference** depends on the dialect and query. Exercise nullable expressions, joins, and function calls in the pinned-version fixtures. Require an explicit cast or other SQL change where an enabled binding cannot infer a usable type.
- **Security**: generated public endpoints are only as safe as the grants. The checker fails closed, but rate limiting and abuse protection still need deliberate configuration.
- **Out of scope:** GraphQL, client SDK generation (the IR makes it easy later), multi-database operations, automatic data migrations beyond the DDL diff, and non-Cloudflare control-plane provisioning.

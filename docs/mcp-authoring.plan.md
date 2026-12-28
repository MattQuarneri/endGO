# MCP authoring and generation in endGO

Status: proposed. Companion to [Dynamic MCP in endGO](./dynamic.mcp.md), which owns the wire protocol, catalog snapshot, `accessControl.json` enforcement and Code-First SDK facade. This plan covers the layer above it: how a developer *gets* tools into that catalog with as little code as possible, from hand-written functions, files on disk, endpoint modules, OpenAPI, SQL and upstream servers. It implements the MCP half of the Metaprogramming goal (the `gateway-development-plan.md` it was drafted against is not in this repo; see meta-mcp.implementation.plan.md).

> **Status / unified-model note — 2026-12-17.** Matthew has made the SDEP Unified Event Model canonical/ultimate, and the SDEP control plane is implemented on main at `905eaa9c`. Operations are `ACTOR_EVT_SRV` event handlers — `(actor, event, ctx) → Effect[]` — and a `tools/call` is a unified event invoked via `ctx.invoke`/the dispatcher, through the same policy as HTTP/WS/RPC. `defineEndpoint` now carries `mcp`/`input`/`output`/`signature`/`streamPolicy` (plus `eventHandler`/`streamHandler`) metadata on the frozen module, and the catalog seam exists in `endgo/mcp` (descriptor/provider/transform, hidden-means-uncallable, event binding; implemented locally, uncommitted). The authoring surface and wire server below are still gated on meta-MCP decisions D1–D9, which remain parked — this note does not decide them.

Reference: [FastMCP](https://gofastmcp.com) (Python) and its official [TypeScript port](https://github.com/PrefectHQ/fastmcp/tree/main/ts). endGO borrows FastMCP's authoring ergonomics and its provider/transform architecture, and adds what FastMCP doesn't have: data-first generation from SQL, one operation shared by HTTP and MCP, declarative policy, and edge portability with a zero-dependency core.

## What to take from FastMCP

| FastMCP idea | What it does | endGO equivalent |
| --- | --- | --- |
| `@mcp.tool` / `server.tool({ input: z.object(...) }, fn)` | A function plus a schema is a complete tool; JSON Schema, validation and docs are derived. | `mcp.tool()` and `defineTool()` taking any Standard Schema, deriving JSON Schema through the Standard JSON Schema interface. |
| Providers (local, filesystem, OpenAPI, proxy) | Every source of components implements one interface, and the server merges them. | `McpProvider` feeding the immutable catalog in `dynamic.mcp.md`. Inline, filesystem, endpoint, OpenAPI, SQL, GraphQL and upstream are all providers. |
| `FileSystemProvider` | Drop a file with a decorated function into a folder; it's discovered. | Generalize the `mcp/` loader in [mcp-hello-world](../examples/mcp-hello-world/app.ts), with lazy handler loading and a build-time manifest for Workers. |
| `from_openapi` + `RouteMap` | Ordered rules decide whether each route becomes a tool, resource, template or is excluded. | `openApiProvider({ routeMaps })`, same first-match semantics, plus `x-endgo.mcp` and an overlay file. |
| Transforms (`ToolTransform`, `ArgTransform`, namespace, tool search, code mode) | Reshape components as they flow through, without touching their source. | `McpTransform` chain. The important addition is **arg binding**: fill an argument from the requestor and hide it from the model. |
| `mount(child, prefix)` / `createProxy(url)` | Compose servers and proxy remote ones under a namespace. | `mcp.mount()` for local catalogs, `mountMcpUpstream()` (already planned) for remote ones. |
| `fastmcp inspect` / `fastmcp call` | Inspect and invoke a server from the CLI with no build step. | `endgo mcp inspect|call|dev|curate`. |
| Ambient `getContext()` | Logging, progress, sampling, elicitation without prop-drilling. | **Not copied.** endGO passes an explicit `ctx`; Workers have no reliable ambient context and the requestor must stay a frozen, visible input. |

FastMCP's own docs warn that auto-converted REST APIs perform much worse with LLMs than curated tools ([Stop converting your REST APIs to MCP](https://www.jlowin.dev/blog/stop-converting-rest-apis-to-mcp)). endGO should take that seriously: generation produces a *candidate* catalog, and curation (an overlay, transforms, workflow tools) is a first-class step rather than an afterthought. "Really easy" means easy to get a good catalog, not easy to dump 300 endpoints on a model.

## The authoring API

One package entry, `endgo/mcp`, zero runtime dependencies. Three verbs and a mount.

```ts
import { endGO } from 'endgo';
import { createMcp } from 'endgo/mcp';
import { z } from 'zod';                       // or Valibot, ArkType, endGO's tiny `t` builder, or raw JSON Schema

const mcp = createMcp({ name: 'taskimatic', version: '1.0.0', policy });   // policy = parsed accessControl.json

mcp.tool(
  {
    name: 'add',
    description: 'Add two numbers',
    input: z.object({ a: z.number(), b: z.number() }),
    output: z.object({ sum: z.number() }),
    annotations: { readOnlyHint: true, idempotentHint: true },
  },
  ({ a, b }) => ({ sum: a + b })
);

mcp.resource({ uri: 'user://{id}', description: 'User by ID' }, ({ id }, ctx) =>
  ctx.services.users.get(id)
);

mcp.prompt(
  { name: 'triage_bug', arguments: { reportId: z.string() } },
  ({ reportId }) => `Triage bug report ${reportId}. Use get_report first.`
);

const app = new endGO();
app.mount('/mcp', mcp.fetch);                  // Streamable HTTP binding from dynamic.mcp.md
// or: export default { fetch: mcp.fetch }      // standalone Worker
// or: await mcp.stdio()                        // local stdio binding (Bun/Node entry only)
```

### Handler signature

`(input, ctx) => Output | Promise<Output>`, where `input` is the validated, typed argument object and `ctx` is as tabulated below. This tool-handler shape is a *binding* onto the canonical unified handler `(actor, event, ctx) → Effect[]` (`ACTOR_EVT_SRV`): the catalog seam wraps `(input, ctx)` by building the event from the validated input, taking the actor from the authorized caller, and rendering the returned effects (notably the reply effect) as the tool result. Authors write the ergonomic form; dispatch, policy and composition (`ctx.invoke`) all run on the unified form.

| Field | Purpose |
| --- | --- |
| `requestor` | The frozen endGO requestor (user, tenant, roles, permissions, authProvider). |
| `services` | The same IoC services endpoints receive, including CloudC ports. |
| `signal` | `AbortSignal` tied to client cancellation and disconnect. |
| `log`, `progress(done, total, msg)` | Structured logging and SSE progress where the binding supports it. |
| `mcp.call(name, args, { mode })` | Server-side composition, `asCaller` by default (from `dynamic.mcp.md`). |
| `elicit(request)` | Returns the `input_required` continuation; the framework handles the retry round-trip. |

Return values are normalized: a plain object becomes `structuredContent` plus a JSON text block; a string becomes a text block; `mcp.image()`, `mcp.file()` and `mcp.result({ structured, content })` cover the rest. A thrown `McpToolError({ code, retryable, retryAfterMs })` becomes an `isError` result with the structured error metadata the Code-First SDK expects; anything else thrown is masked by default.

### Schemas without a dependency

Tool input must be both a runtime validator and a serializable JSON Schema. endGO core already speaks [Standard Schema](https://standardschema.dev) in [validate.ts](../src/builtins/validate.ts). Resolve the JSON Schema in this order:

1. **Standard JSON Schema.** If the schema exposes `~standard.jsonSchema`, call it with the `draft-2020-12` target. Zod 4, ArkType and Valibot (via its adapter) implement this, so endGO needs no Zod import. Confirm the minimum versions before documenting them.
2. **Raw JSON Schema.** Accept a plain object, as `hello.js` does today, validated by the injected JSON Schema 2020-12 validator from `dynamic.mcp.md`. The TypeScript type is `Record<string, unknown>` unless the author supplies a generic.
3. **endGO's `t` builder.** A small zero-dependency builder (`t.object`, `t.string`, `t.enum`, `t.array`, `t.optional`, …) that is a Standard Schema, emits JSON Schema, and infers TS types. Generated code uses this so generated projects carry no schema library.

Fail at registration, not on first call, when a tool has a validator but no derivable JSON Schema.

### Lazy tools

Discovery must not load handlers (a `dynamic.mcp.md` requirement and an endGO goal). Every authoring form can split metadata from implementation:

```ts
mcp.tool({ name: 'export_ledger', input, output, load: () => import('./tools/exportLedger.js') });
```

The catalog uses the metadata; the first `tools/call` loads the module with the same dedupe-and-retry behaviour as [`defineEndpoint`](../src/endpoint.ts) `load`. Idle modules may be released by the host where the runtime allows.

## Providers: every source feeds one catalog

```ts
interface McpProvider {
  readonly id: string;
  list(): Promise<readonly McpDescriptor[]> | readonly McpDescriptor[];   // metadata only
  resolve(descriptor: McpDescriptor): Promise<McpBinding>;                // handler, loaded lazily
}
```

`McpDescriptor` is the normalized tool/resource/prompt record `dynamic.mcp.md` already needs for its catalog (name, kind, schemas, annotations, policy ID, tags, source location). Providers produce descriptors; the catalog builder merges them in registration order, applies transforms, checks collisions and policy references, and freezes the snapshot. No provider talks to the wire protocol.

| Provider | Input | Runtime or codegen | Default exposure |
| --- | --- | --- | --- |
| Inline | `mcp.tool()` / `resource()` / `prompt()` calls | Runtime | As declared |
| Filesystem | `mcp/**/*.{ts,js}` modules exporting `defineTool()` etc. | Runtime in Bun/Node; build manifest for Workers | As declared |
| Endpoint | `defineEndpoint({ mcp: {...} })` or `app.end(path, handler, { mcp })` | Runtime | As declared |
| OpenAPI | A spec plus route maps and an overlay | Either | `GET` only; writes opt-in |
| Data (SQL) | The data-first IR (`gen/ir.json`) | Codegen | Reads only; writes opt-in |
| GraphQL | An introspected schema | Either | Queries only; mutations opt-in |
| Upstream MCP | A URL and credential mode | Runtime | Per `accessControl.json` |

### Filesystem provider

This is the hello-world loader made general. A tool file is self-contained and never imports the server:

```ts
// mcp/billing/refund_invoice.ts
import { defineTool, t } from 'endgo/mcp';

export default defineTool({
  description: 'Refund an invoice in full or part.',
  input: t.object({ invoiceId: t.string(), amountCents: t.optional(t.integer({ minimum: 1 })) }),
  output: t.object({ refundId: t.string(), status: t.enum(['pending', 'succeeded']) }),
  annotations: { destructiveHint: true },
  policy: 'billingAdmin',
  run: async ({ invoiceId, amountCents }, ctx) => ctx.services.billing.refund(invoiceId, amountCents),
});
```

- The name defaults to the file path (`billing/refund_invoice` becomes `billing_refund_invoice`); `name` overrides it.
- `mcp/` keeps its role from the hello-world example: whether a file can also be delivered for client-side execution is decided by `accessControl.json` on `/mcp/code/*`, and the import-graph check from `dynamic.mcp.md` runs over this provider's files.
- `endgo mcp build` emits `gen/mcp.manifest.ts` (descriptors plus `import()` thunks) so Workers bundles get static imports and no `node:fs`. Bun and Node can scan at boot, and `endgo mcp dev` rescans on change and emits `list_changed`.

### Endpoint provider

Covered in `dynamic.mcp.md`: an endpoint with an `mcp` declaration is published without editing a tool list. This plan adds one shorthand so the common case is one line. When the endpoint already carries Standard Schema validators (`validate({ json, query, params })`), the MCP input schema is the merge of those targets, and `mcp: true` is enough:

```ts
app.end('/api/reports/:id', { GET: getReport }, { mcp: true, validate: { params: ReportParams } });
// -> tool get_report({ id }), readOnlyHint derived from GET
```

Name from the operation ID or `METHOD_path` slug; description from the endpoint's doc comment or `description`. Explicit `mcp: { name, description, output, annotations }` overrides each field.

### OpenAPI provider

Two targets for the same descriptors:

- **Upstream API.** Calls go out through an injected `fetch` with a base URL and an explicit credential mode (service credential or token exchange, never blind forwarding, consistent with `mountMcpUpstream`). This is FastMCP's `from_openapi`.
- **This app.** Calls go through the shared operation when the endpoint was generated from the same spec (the preferred path in `dynamic.mcp.md`), or through the explicit HTTP adapter with a fixed method, path template and input mapping for hand-written routes.

Route mapping follows FastMCP's ordered, first-match `RouteMap` (methods, path pattern, tags → `tool | resource | resourceTemplate | exclude`) with a safer default than FastMCP's "everything is a tool":

```ts
const DEFAULT_ROUTE_MAPS = [
  { methods: ['GET'], pattern: /\{[^}]+\}/, mcp: 'tool', annotations: { readOnlyHint: true } },
  { methods: ['GET'],                       mcp: 'tool', annotations: { readOnlyHint: true } },
  {                                          mcp: 'exclude' },   // writes need an explicit map, x-endgo.mcp or overlay
];
```

Per-operation overrides come from `x-endgo.mcp` in the spec (the shape already sketched in `dynamic.mcp.md`) or from an overlay file, so a spec you don't own can still be curated. Tool input flattens path, query, header and body parameters into one object, records each field's origin, and rejects collisions instead of silently prefixing.

### Data (SQL) provider

This is endGO's main advantage over FastMCP. The [data-first codegen plan](./data-first-codegen.plan.md) already builds a checked IR of tables, views, functions and sqlc queries, and binds operations to them by PostgREST convention. The MCP projection reads the same IR:

| IR node | Generated tool | Notes |
| --- | --- | --- |
| Table / view | `list_<table>` with typed filters, `order`, `limit`, `select` | Filters limited to indexed or explicitly allowed columns; `limit` capped. |
| Table with primary key | `get_<entity>({ id })` | 404 becomes a structured not-found result. |
| Table (writes, opt-in) | `create_<entity>`, `update_<entity>`, `delete_<entity>` | `destructiveHint` on update/delete; unfiltered writes refused, as in the HTTP binding. |
| SQL function | `<schema>_<fn>` | Volatility sets `readOnlyHint`; `SECURITY DEFINER` functions require a declared policy. |
| sqlc query (`-- name: GetOpenBugsByApp :many`) | `get_open_bugs_by_app` | Parameter and result types come straight from sqlc; the comment above the query becomes the description. |

Named sqlc queries are the best raw material for good tools: someone already decided what question the query answers, the shape is checked, and the cardinality is known. Generate tools from them by default and treat raw table CRUD as the fallback.

Generated tools call the same `Operation` as the generated HTTP endpoint, so policy, validation and ports are identical on both bindings. Tenant and owner columns are **bound, not exposed**: if the IR marks `tenant_id` or an owner column, the generated tool fills it from `ctx.requestor` and the model never sees the argument.

### GraphQL provider (later)

From introspection: each `Query` field becomes a read-only tool, each `Mutation` field an opt-in tool with `destructiveHint`, argument types map to JSON Schema, and the selection set is a generated default (scalar fields, one level of objects) that the overlay can replace. Execution goes to an upstream endpoint through injected `fetch`, or to an in-process executor the app provides as a service. Ship this after OpenAPI and SQL agree on the descriptor and overlay shapes.

## Transforms and curation

Transforms run in the catalog builder, after providers and before the snapshot is frozen. They change descriptors and wrap bindings; they never change provider source.

| Transform | Effect |
| --- | --- |
| `rename`, `describe`, `tag` | Clean up generated names and descriptions. |
| `hide(name)` | Remove from discovery and calls (unlike FastMCP, hidden is not callable: discovery and access stay aligned). `discoverable: false` remains the separate internal-only option. |
| `args({ from: { name, description, default, hidden } })` | Reshape arguments, as in FastMCP's `ArgTransform`. |
| `bind({ arg: (ctx) => value })` | Fill an argument from `requestor`, `services` or config and hide it. This is the security-critical transform for generated tools (tenant, owner, account IDs). |
| `namespace(prefix)` | Prefix names for mounted or upstream catalogs (`github__create_issue`). |
| `filter({ tags, kinds, annotations })` | Expose a subset per mount, for example a read-only profile at `/mcp/readonly`. |
| `toolSearch()` | Replace a large listing with `search_tools` and `call_tool`, as in FastMCP's search transforms. |
| `codeMode()` | Replace the listing with discovery and execute meta-tools backed by the `/mcp/sdk.js` facade from `dynamic.mcp.md`. |

Transforms are code; the overlay is the same thing as data, so generated projects can be curated without editing generated files:

```jsonc
// mcp.overlay.json
{
  "tools": {
    "list_reports": { "name": "search_bug_reports", "description": "Find bug reports by app, status or text.",
                      "args": { "app_id": { "bind": "requestor.tenant.appId" } } },
    "delete_reports": { "expose": false },
    "betabug_config": { "expose": true, "annotations": { "readOnlyHint": true } }
  },
  "workflows": ["mcp/workflows/*.ts"]
}
```

`endgo mcp curate` writes this file: it lists every candidate from every provider with its derived name, schema size, annotations and current exposure, sets new write candidates to `"expose": false`, and on regeneration flags overlay entries whose target disappeared or whose schema changed. Workflow tools are ordinary filesystem tools that compose generated ones with `ctx.mcp.call()`, which is how a curated catalog ends up with a few task-shaped tools rather than one per table.

## Runtime generation versus codegen

Both modes produce the same descriptors, so the choice is about where the spec lives and who owns the code.

| | Runtime (build catalog at boot) | Codegen (emit files) |
| --- | --- | --- |
| Use for | Specs you don't own, upstream APIs, fast prototyping | Your own data-first services |
| Output | Nothing on disk; descriptors from spec plus overlay | `gen/mcp/*.ts` regenerated every run; `logic/` stubs written once |
| Types | `unknown`-typed inputs | Full TS types from the IR, used by tools, endpoints and `/mcp/sdk.d.ts` |
| Workers | Spec must be bundled or fetched at deploy time | Static imports, no parsing at cold start |

Codegen follows the three-layer split in the data-first plan: generated MCP bindings sit next to generated HTTP endpoints, both call the hand-written `Operation`, and `endgo gen` never overwrites `logic/`, `mcp/` or `mcp.overlay.json`.

## Developer loop

| Command | Does |
| --- | --- |
| `endgo mcp dev [entry]` | Runs the app with filesystem rescan and `list_changed`, prints the `/mcp` URL and a ready-to-paste client config (e.g. `claude mcp add --transport http taskimatic http://127.0.0.1:3000/mcp`). |
| `endgo mcp inspect [entry] [--as user-token]` | Prints the catalog **as a given requestor would see it**, with schemas, annotations, source provider and the policy decision for each hidden entry. |
| `endgo mcp call <tool> key=value … [--as …]` | Invokes one tool in-process through the full pipeline, no network or build step. |
| `endgo mcp curate` | Writes or updates `mcp.overlay.json` as described above. |
| `endgo mcp build` | Emits the filesystem manifest and runs the import-graph and schema checks. |

`--as` matters more for endGO than for FastMCP because discovery is filtered per caller by `accessControl.json`; the inspector is how you check that an admin-only tool is actually invisible to a normal user.

A test helper mirrors `recordPorts()` from the data-first plan: `const client = mcpTestClient(app, { as: identity })` with `listTools()` and `callTool()`, running in-process on every runtime.

## Implementation sequence

Each step lands on the milestones in `dynamic.mcp.md` rather than duplicating them.

1. **`endgo/mcp` core and inline authoring** (with dynamic MCP milestone 1). `createMcp`, `mcp.tool/resource/prompt`, `defineTool`, the `t` builder, Standard JSON Schema resolution, result normalization, `McpToolError`, lazy `load`, `mcp.fetch`. Port the hello-world example to it and delete its hand-rolled JSON-RPC switch; the example should shrink to auth, `accessControl`, and a provider line.
2. **Providers and transforms.** The `McpProvider` interface, catalog builder, filesystem provider with build manifest, endpoint provider with `mcp: true`, and the transform chain including `bind`. `endgo mcp inspect` and `call`.
3. **OpenAPI provider and overlay** (with dynamic MCP milestone 2). Route maps with read-only defaults, `x-endgo.mcp`, overlay file, both upstream and in-app targets, and `endgo mcp curate`. Test against the BetaBug spec.
4. **Data provider.** MCP projection of the data-first IR, sqlc-query tools first, then table tools, sharing operations with the generated HTTP endpoints. Verify that the generated tool and the generated endpoint for the same operation enforce identical policy and validation, and that bound tenant arguments cannot be supplied by the caller.
5. **Composition and scale.** `mcp.mount`, `toolSearch`, `codeMode` over the SDK facade, stdio binding (with dynamic MCP milestone 3), then the GraphQL provider.

## Open questions

- Whether `mcp` should be a separate object mounted on the app (`createMcp` + `app.mount`) or a facet of the app itself (`app.tool()`). The separate object keeps core zero-cost for apps without MCP and lets one app serve several filtered catalogs; the facet is one less concept. This plan assumes the separate object.
- How names are normalized across providers (`snake_case` everywhere, or preserve operation IDs) and whether the collision check runs before or after transforms. Running it after transforms is friendlier, but a rename must then never be able to shadow a policy-protected tool.
- Which JSON Schema 2020-12 validator to recommend for the raw-schema path, given the zero-dependency rule for core.

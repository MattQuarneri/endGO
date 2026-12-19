# endGO test suite — endGO testing endGO

One case registry, three drivers:

- **Page** (manual): `bun run examples/test-suite/server.ts`, open the URL,
  click Run all. Server-driver cases execute in the app; browser-driver
  cases (real WebSocket from the page) execute in your browser.
- **Agent CLI** (scripted tool calls): `bun run examples/test-suite/run.ts
  [--filter auth]` prints JSON results, exits non-zero on failure. The same
  run is available over HTTP: `POST /tests/run` (registry at `GET /tests`).
- **CI**: `bun test` wraps the registry via `tests/test-suite.test.ts`.

The suite is itself an endGO app. Boot goes through `probeRuntime()` +
`reconcileCapabilities()`, and the capability manifest is the suite's
oracle: a case whose required capability the current target does not
provide skips with the manifest's reason, never silently passes. Deployed
per-platform, this same suite is the live verification harness.

Cases live in `cases.ts` (transports, auth, SDEP lifecycle, unified
dispatch). Add a case with `defineCase({...})` and it appears in all
three drivers. Mark real-browser cases `driver: 'browser'`; everything
else runs server-side where Bun/Node can force transports.

The SDEP control plane under test is mounted at `/v1/sdep` with bearer
token `suite-token`; `/protected` uses the same token. This is a test
fixture, not a deployment pattern.

## Educational demo bindings

The suite doubles as a demo: one notes domain (`demo/domain.ts`) behind
four protocol bindings, each with a test case in the registry and a
try-it button on the page:

- **REST** (`demo/rest.ts`) — `/api/notes` CRUD with builtin middleware
  composed on the route group: `cors`, `secureHeaders`, `requestId`,
  and `validate` (Standard Schema) on create.
- **MCP** (`demo/mcp.ts`) — JSON-RPC `initialize` / `tools/list` /
  `tools/call` at `/mcp`, built on the `endgo/mcp` seam
  (`inlineMcpProvider`, catalog, per-caller discovery filtering,
  `invokeMcpOperation` through the unified dispatcher). Hidden tools
  are unlisted and uncallable.
- **gRPC** (`demo/grpc.ts`) — connect-style JSON transcoding at
  `/grpc/:service/:method`, reporting `grpc-status` and the mode the
  capability manifest allows on this target. Native binding is step
  (c) of the capability design, behind this same surface.
- **GraphQL** (`demo/graphql.ts` + `demo/graphql-adapter.ts`) — endGO
  has no GraphQL builtin, so the adapter maps GraphQL fields onto the
  same handler functions. Small on purpose: fields, args, $variables,
  nested selection sets, aliases; no fragments/directives/introspection.

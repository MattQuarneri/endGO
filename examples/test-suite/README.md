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

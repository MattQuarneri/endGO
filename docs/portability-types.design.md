# endGO Portability Types — generic core, typed platform seams

Status: implemented (typed-imports wave). Companion to
`capability-manifest.design.md`, which covers deployability and runtime
capability reconciliation; this doc covers only how platform types are
kept out of the generic core without giving up type checking at the seams.

## Principle

endGO stays generic. Runtimes are recognized — Cloudflare Workers, Bun,
Node, Deno — but none of them is allowed to type the core:

- **Generic core.** `tsconfig.json` compiles `src/` with `"types": []`:
  no platform type package is loaded, so core code cannot accidentally
  depend on Node, Bun, Deno, or Workers globals. A stray `process` or
  `Bun` reference in core fails `npm run check`. Root package stays at
  zero runtime `dependencies`/`peerDependencies`; `@types/node`,
  `@types/bun`, and `@cloudflare/workers-types` are devDependencies only
  (plus the `deno` binary package for its checker), and the published `.d.ts` files
  contain no `node:`/`bun:`/`@types` references.
- **Platform seams are endGO-owned structural interfaces**
  (`src/platform/seams.ts`): the small slices of host surface the core
  actually touches — fs/promises (`open`/`readFile`/`appendFile`), SQLite
  (`Database`/`run`/`query`/`transaction`/`close`), the Node http
  server/request/response shapes, and the Bun serve shape. Members are
  function-typed properties so conformance checks are contravariant, not
  method-bivariant.
- **Core names host modules through stubs.** tsconfig `paths` maps
  `node:fs/promises`, `node:http`, and `bun:sqlite` to type-only stub
  declarations (`src/platform/*.d.ts`) that declare only the seam slice.
  The stubs emit nothing and ship nothing; emitted JS keeps the real
  specifiers. Cache backings load host modules by guarded dynamic import
  only, so importing the core (e.g. on Workers) never pulls Node/Bun in.
  The Node adapter's static http import is confined to its own entry
  point (`endgo/adapters/node`), as before.
- **Authoritative platform types live in scoped conformance programs.**
  `type-tests/platform-node.ts` (`tsconfig.platform-node.json`,
  `types: ["node"]`, stub paths removed) asserts the real Node
  fs/promises and http types are assignable to the seams;
  `type-tests/platform-bun.ts` (`tsconfig.platform-bun.json`,
  `types: ["bun"]`) asserts the real Bun sqlite and `Bun.serve` types
  are; `type-tests/platform-workers.ts`
  (`tsconfig.platform-workers.json`,
  `types: ["@cloudflare/workers-types"]`) asserts the real Workers
  bindings (D1, KV, R2, Vectorize, Workers AI, Queue, Workflow, and an
  RPC-typed Durable Object namespace whose class exposes `run(plan)`)
  are assignable to the adapter's structural `*Like` interfaces.
  `type-tests/platform-deno.ts` is checked by Deno's own checker
  (`deno check --sloppy-imports`, `check:platform-deno`; Deno ships its
  types built in, so there is no type package or tsconfig program) and
  asserts the `serveDeno` handler is a real `Deno.ServeHandler`, works
  as a `Deno.ServeDefaultExport`, and that the Deno global/server
  satisfy the seams. Each
  program includes only its type-test file and what it imports
  (seams + that runtime's adapter), is `noEmit`, and ships nothing.
  Loading multiple platform type packages into one program is exactly
  what caused the adapter/`File` collisions this design replaces. Run
  them with `npm run check:platform-node`,
  `npm run check:platform-bun`, `npm run check:platform-workers`,
  `npm run check:platform-deno`, or `npm run check:all` (core + all
  four).
- **Types are claims; runtime shape is proven.** Every dynamically loaded
  host module (and the SQLite instance, the http module at `serveNode`
  entry, the Bun global at `serveBun` entry) is shape-validated by the
  `validate*` functions in `src/platform/seams.ts` before use: member
  presence, the shape of what members return (file handle with `close`,
  `readFile` string, `appendFile` thenable, statement `all()` array,
  `run()` `{changes, lastInsertRowid}`, `transaction` returning a
  function that actually invokes its callback, Bun server with `stop`,
  http server with `listen`/`close`/`on`), with validated function
  references captured once so later getter swaps cannot redirect seam
  calls (http/Bun server objects themselves are returned as-is after
  shape proof, since consumers use more of them than the seam slice;
  adapter startup calls are wrapped so a hostile server surfaces as a
  clear startup error).
  A member- or return-shape mismatch fails closed
  (`CacheManifestError` for cache backings, with import-unavailable vs
  shape-mismatch vs open/schema-failure wording kept distinct) instead
  of being trusted through a cast. The limit is stated plainly: shape
  checking cannot prove honesty — a host returning correctly-shaped
  no-ops (an `appendFile` promise that resolves without writing, a
  server-shaped object that never listens) passes, because detecting
  that would require readback after every write.
- **Corrupt SQLite rows: increment honesty.** Rows are validated before
  becoming cache entries: load/read/take skip shape-invalid rows
  (snapshot-load semantics). The backing-level atomic increment — the
  path `coherentReads` uses when the backing offers it — fails closed
  rather than overwriting a corrupt row. The default miss-only
  increment does not reach that path: consistent with its declared
  stale-base semantics, it treats a shape-invalid row as absent (as
  load/read do), so its write, like `set`, may overwrite the corrupt
  row; the same holds for coherent point-read + write where the backing
  offers no atomic increment. `manifest().coherence` declares which
  behavior a given cache has. Whether the default should instead fail
  closed over corrupt rows (at the cost of the declared miss-only
  semantics) is an open decision, not silently changed here.

## Runtime matrix

| Runtime | Core | Seams used | Typed / conformance-checked | Deferred / honest limits |
|---|---|---|---|---|
| Node | web-standard core | fs/promises append-log; http adapter | fs + http seams vs `@types/node` (`check:platform-node`) | SQLite backing is Bun-driver only; on Node it fails closed at open — declare append-log/snapshot/KV-class backing |
| Bun | web-standard core | sqlite backing; `Bun.serve` adapter; fs/promises append-log also works via Node-compat | sqlite + serve seams vs `@types/bun` (`check:platform-bun`); fs seam checked under Node types, exercised at runtime under Bun by the test suite | — |
| Deno | web-standard core | `serveDeno` adapter (`Deno.serve` seam); append-log via Deno's `node:` compat where available (probed at open, fails closed otherwise) | serve handler + default-export shape + Deno global/server vs Deno's built-in types (`check:platform-deno`, Deno's own checker) | Handler info (`remoteAddr`) is not surfaced to handlers — no core trusted-client-address surface yet, and forwarding it as `workerEnv` would pollute env. SQLite backing unavailable (no `bun:sqlite`); fails closed |
| Fastly Compute | web-standard core | `serveFastly` fetch-event adapter; example service in `platforms/fastly/` | dispatch simulation tests (listener registration, respondWith, waitUntil forwarding, env unpolluted, fail-closed, double-registration refusal); no scoped `@fastly/js-compute` type program yet | Fastly CLI build/deploy not run from this repo — example manifest/build corrected to current shape but unverified end-to-end. Trusted `client.address` not surfaced to handlers (same gap as Deno `remoteAddr`). No `fastly-compute` capability-manifest profile yet — `probeRuntime` fail-closes on Fastly; adding the profile is an open decision |
| Cloudflare Workers | web-standard core (`fetch` handler) | none of fs/sqlite/http-server; KV/D1/Durable Object/snapshot-hooks backings | D1/KV/R2/Vectorize/AI/Queue/Workflow/RPC-DO bindings vs `@cloudflare/workers-types` (`check:platform-workers`); core compiles with no Workers globals, so nothing Workers-specific can leak in | fs/sqlite backings fail closed at open by design — persistence is KV/D1/DO/snapshot hooks, per the capability manifest. Durable Object class must expose `run(plan)` via RPC |

## Adding a platform seam

1. Declare the minimal structural interface in `src/platform/seams.ts`
   (function-typed members, no platform types, no `any`).
2. If core code must name the host module, add a type-only stub in
   `src/platform/` and a `paths` entry in `tsconfig.json`.
3. Add a runtime `validate*` shape check and call it before first use;
   fail closed on member- or return-shape mismatch, capture validated
   function references instead of re-reading properties per call, and
   state what shape checking cannot prove (correctly-shaped lying
   hosts) rather than claiming more.
4. Assert assignability from the real platform types in the matching
   `type-tests/platform-*.ts` program (one runtime per program).
5. Confirm `dist/**/*.d.ts` still contains no `node:`/`bun:`/`@types`
   references and `package.json` gained no runtime dependency.

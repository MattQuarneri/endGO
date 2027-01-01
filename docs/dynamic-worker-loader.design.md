# Dynamic Worker Loader adapter for SDEP packages — design

Status: implemented locally 2027-01-01 (adapter + example host Worker +
tests with a fake loader); live Dynamic Worker execution is pending
truth 29. Commissioned by Matthew 2027-01-01: "Build the Dynamic
Worker Loader adapter for SDEP packages", with the addendum that
"we should also have the basic bundle+redeploy process available to
us as well" and that aspirations belong in pending truths with
stubbed failure points rather than silently partial code. Both paths
are built; neither is presented as his decision between them — he
wants both available. Every default below is a shipped default
awaiting ratification, not a decision, unless it says otherwise.

## 0. Two paths to a package on Cloudflare

| | Bundle+redeploy | Dynamic Worker Loader |
|---|---|---|
| Package loading | compiled into the Worker at build time | loaded at runtime from uploaded files |
| STAGE | `wrangler versions upload` (not deployed) | manager upload → STAGE isolate |
| Practice | version preview URL | practice performance vs STAGE isolate |
| PROMOTE | `wrangler versions deploy <id>@100%` | manager promote (gate-enforced) |
| Big hook | `wrangler rollback` | manager big hook (quarantine + ledger) |
| Gate enforcement | operator discipline / CI (no in-Worker gate) | in-Worker, every LIVE-entry verb |
| Plan dependency | any Workers plan | Workers Paid (Loader beta) |
| Recursive endGO-deploying-endGO | package bundled per deploy | package uploaded at runtime, may itself bundle endGO |
| Surface | `examples/deployment-cloudflare/bundle-redeploy.sh`, `wrangler.bundled.toml`, `src/worker-bundled.ts` | `endgo/sdep/cloudflare`, `wrangler.toml`, `src/worker.ts` |

Bundle+redeploy is the simplest path today and the fallback if the
Loader beta or paid plan is unavailable. The Loader path is the
runtime-loading, recursive one. Programmatic alternative to wrangler
for bundle+redeploy: the Cloudflare Workers Scripts/Versions API
with an API token — same stage/practice/promote/hook mapping.
Wrangler itself is unverified in this environment; both live paths
are pending truths (29 Loader, 30 bundle+redeploy).

## 1. Why

The deployment manager (`examples/deployment/manager.ts`,
docs/deployment.design.md) loads an uploaded endpoint package by
rewriting relative imports to data URLs and dynamically importing the
entry. That works on Bun/Node. It cannot run inside a Cloudflare
Worker: the Workers runtime forbids dynamic code evaluation and
requires modules to be defined ahead of time.

Cloudflare's Dynamic Worker Loader is the platform's answer: a host
Worker with a `worker_loaders` binding can instantiate a new sandboxed
Worker at runtime from code supplied as data
(`env.LOADER.get(id, () => WorkerCode)`, cached by ID; `load(code)`
uncached). The loaded Worker runs in its own isolate with only the
bindings and network access the host passes in. That maps directly
onto endGO's deployment model: the host Worker runs endGO + the SDEP
control plane + the deployment manager; each uploaded package becomes
a Dynamic Worker; practice rehearses it in STAGE; promotion and the
big hook are the manager's existing gate, unchanged.

Requires: Workers Paid plan; Dynamic Workers are in open beta
(Cloudflare docs, developers.cloudflare.com/dynamic-workers/).
No build step runs at load time: package modules must be plain
JavaScript (precompiled), exactly as the data-URL loader already
requires self-contained JS ESM.

## 2. Functional truths

True today (default suite, fake loader):

1. The deployment manager takes an injectable package loader; the
   default remains the data-URL loader and its behavior is unchanged.
2. `endgo/sdep/cloudflare` exports `createDynamicWorkerLoader(...)`
   implementing that loader seam over a structural `WorkerLoaderLike`
   binding (zero dependencies; core `types: []` preserved; the real
   `WorkerLoader` binding's assignability is pinned in
   `type-tests/platform-workers.ts`).
3. Packages load via `LOADER.get(id, callback)` where the ID is
   derived from the package digest **and** the effective loader
   configuration (compatibility date/flags, outbound mode, limits,
   environment label), so identical package+config stays warm and any
   change produces a new isolate — the callback always returns
   identical content for an ID, as Cloudflare requires.
4. STAGE and LIVE get distinct IDs (environment label in the ID), so
   practice traffic runs in a different isolate than live traffic.
5. Dispatch forwards the `Request` to the Dynamic Worker's default
   entrypoint `fetch` and returns its `Response`.
6. Fail closed: missing loader binding, missing/invalid compatibility
   date, entry module not in the package, unsafe module names, and
   oversized packages are refused at load time, before anything is
   staged. A package that fails to load never reaches STAGE.
7. The host's `env` (secrets included) is never passed by default:
   the Dynamic Worker's `env` is exactly what the host explicitly
   configures (default: empty). Network access defaults to
   `globalOutbound: null` (fully cut off) — a shipped default, see §5.
8. The practice gate and big hook work through the adapter unchanged:
   promotion without a passing practice is refused, and the hook
   restores the previous package's Dynamic Worker.

Pending (failing test checked in, `pending-tests/`):

29. Live Dynamic Worker execution on Cloudflare: a paid-plan account,
    `wrangler deploy` of `examples/deployment-cloudflare/`, then
    upload → practice → promote → live dispatch → big hook against
    the deployed host. Graduates on recorded live evidence only.
30. Live bundle+redeploy ceremony: `bundle-redeploy.sh --execute`
    stage → practice against the preview URL → promote @100% →
    big-hook rollback on a real account. Script is dry-run tested
    only; wrangler unverified offline.

Already-pending truths this does not close: durable deployment store
(12/16 — manager state is isolate-local in the example host; an
isolate restart loses packages/reports/ledger/PREVIOUS), signed
uploads (13 — uploads are still trusted code behind the bearer token;
the sandbox limits blast radius, it does not authenticate code),
polyglot execution (15).

## 3. Package contract on Workers

The data-URL contract is `createHandler(host)` — host injection exists
because a data-URL module cannot resolve a bare `endgo` specifier.
A Dynamic Worker needs no injection: it is a real Worker. So the
Workers package contract is the standard Worker shape:

- The entry module default-exports an object with
  `fetch(request, env, ctx)` (or a `WorkerEntrypoint` class).
- Middleware lives inside the package, composed by the package.
- A package may bundle endGO itself (precompiled, as one of its
  modules) — endGO deploying endGO, with its own SDEP plane if it
  wants one. Nothing in the adapter prevents or requires that.
- Relative imports between package modules resolve natively in the
  Dynamic Worker; no rewriting. Bare specifiers do not resolve —
  bundle dependencies into the package.
- `env` inside the package is whatever the host configured (§5);
  by default empty. Secrets reach a package only if the host
  explicitly binds them.

The two contracts are loader-specific by design: the manager's seam
(§4) is "package in, stage/live fetch handlers out"; each loader
documents the entry shape it loads. A package written for one loader
is not silently reinterpreted by the other — the Dynamic Worker
loader refuses nothing about `createHandler` explicitly, but such a
package has no default `fetch` export and fails at first dispatch;
the README states the contract plainly. (Detecting the wrong contract
at load time would require executing package code in the host, which
is exactly what the sandbox exists to avoid.)

## 4. Loader seam in the deployment manager

```ts
export interface LoadedPackage {
  readonly stage: PackageHandler;
  readonly live: PackageHandler;
}
export interface PackageLoader {
  load(pkg: DeploymentPackage, digest: string): Promise<LoadedPackage>;
}
```

`DeploymentManagerOptions.packageLoader?: PackageLoader`; absent, the
manager uses the existing data-URL loader. The digest (sha256 of the
canonical manifest, criteria included) is passed so loaders can key
caches/IDs on exact package identity. Upload still verifies every
hash, entry presence, and completeness before the loader runs, and a
loader refusal (`DeploymentError`) refuses the upload with the ledger
recording `upload_refused` — same as today.

## 5. Adapter: `endgo/sdep/cloudflare`

Mirror of `endgo/commerce/cloudflare`: structural types, zero deps.

```ts
createDynamicWorkerLoader({
  loader,              // env.LOADER binding (required)
  compatibilityDate,   // required, explicit — no default (see below)
  policy?,             // DynamicWorkerPolicyInput
  env?,                // bindings/values for packages (default {})
  globalOutbound?,     // service stub; only used when policy allows
  tails?,              // tail service stubs (default none)
}): PackageLoader
```

Policy (configuration over codification; shipped defaults labelled):

| field | shipped default | notes |
|---|---|---|
| `outbound` | `'none'` | `'none'` → `globalOutbound: null`. `'inherit'` omits the field (full internet — Cloudflare's own default, deliberately not ours). `'binding'` uses the host-supplied `globalOutbound` stub; refused if none supplied. Widening is an explicit host choice in code/config, never package-controlled. |
| `compatibilityFlags` | `[]` | Passed through. `allowExperimental` is never set (experimental flags cannot run in production). |
| `limits.cpuMs` / `limits.subRequests` | unset | `WorkerCode.limits` resource limits; when set must be positive finite. Unset = platform defaults. No shipped numeric default is invented here. |
| `maxPackageBytes` | 10 MiB | Sum of module UTF-8 bytes; refused above. Shipped default awaiting ratification. |
| `maxModules` | 256 | Shipped default awaiting ratification. |

`compatibilityDate` is required with no default, the same shape as the
explicit Paddle environment (pending truths 5–6, graduated): a silent
default compatibility date silently changes runtime semantics under a
package. Format `YYYY-MM-DD`, validated; anything else fails closed.

Module names: package paths become module names verbatim. Refused:
absolute paths, `..` segments, backslashes, empty segments, names not
ending `.js` (plain-string modules require a type extension; this
adapter loads JS only). The entry must be one of the modules
(manager already checks manifest membership; adapter re-checks).

ID derivation: `endgo:<env>:<sha256(digest + canonical config)>`.
Config in the hash covers compatibility date/flags, outbound mode,
limits, and the *keys* of `env` (values may be bindings/secrets and
are never hashed or logged; changing an env value under the same keys
reuses a warm isolate with the old value until it recycles — hosts
that rotate package env values should also change a config field or
accept isolate-recycle latency; documented in README).

Errors: `DynamicWorkerLoaderError` with codes
(`LOADER_NOT_CONFIGURED`, `COMPATIBILITY_DATE_INVALID`,
`POLICY_INVALID`, `PACKAGE_INVALID`, `PACKAGE_TOO_LARGE`). The manager
surfaces loader refusals as upload refusals; the adapter does not
import example code (the seam type lives in the manager, the adapter
implements it structurally — see §7 deviation note).

## 6. Example host Worker

`examples/deployment-cloudflare/`: `wrangler.toml` with
`[[worker_loaders]] binding = "LOADER"`, `src/worker.ts` wiring
`createDeploymentApp({ authToken: env.ENDGO_DEPLOY_TOKEN,
packageLoader: createDynamicWorkerLoader({ loader: env.LOADER,
compatibilityDate: env.ENDGO_COMPATIBILITY_DATE }) })`, fail-closed
503 when token/loader/date are missing or placeholder. Composition is
cached per env fingerprint so the manager (and its mutex/ledger)
survives across requests in one isolate. README runbook: paid plan,
secret put, deploy, upload/practice/promote/big-hook curl flow with a
sample Workers-shape package, honest isolate-local state warning.

## 7. Deviations / notes

- The `PackageLoader` seam type is defined in the example manager;
  `src/sdep/cloudflare.ts` declares a structurally identical
  `DynamicWorkerPackageLoader` interface rather than importing from
  `examples/` (core must not depend on examples). Structural typing
  makes the adapter assignable to the seam; a test pins that.
- `WorkerCode.limits` exists in the installed workers-types
  (`workerdResourceLimits`) though the public API reference page does
  not document it; policy exposes it, live behavior is truth 29.
- No per-request `ctx` forwarding: the manager's handler shape is
  `(Request) => Response`; the Dynamic Worker receives its own `ctx`
  from the runtime. `waitUntil` inside a package works against its
  own execution context.

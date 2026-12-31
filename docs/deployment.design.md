# endGO deployment — package upload, practice gate, big hook

Status: **intention / design** — 2026-12-30. This document follows the
TDD procedure Matthew directed (2026-12-30): (1) documented intention
(this file, §1–§2), (2) specified tests distinguishing true truths
(`tests/deployment-example.test.ts`, default suite) from pending truths
(`pending-tests/deployment.pending.ts`, run with `npm run test:pending`
— they **must fail** against the current code), (3) cognified design
bridging desire and reality (§3–§6), (4) code
(`examples/deployment/`), (5) known issues/defaults/next steps (§7 and
[known-issues.md](./known-issues.md)).

Nothing here claims a capability exists unless marked **implemented**.
The example is an example-level deployment manager built *around* SDEP;
it does not change `src/sdep.ts`.

## 1. Intention (the desire)

Matthew's commission (2026-12-30), in his terms:

- **Bundle endpoints + middleware and upload them as a package.** A
  general RESTful API example: the package is the unit of deployment,
  not a single handler function registered by host code.
- **Upload changed files to staging via endGO's own APIs.** The upload
  reports which files changed versus the previous package; the new
  version lands in STAGE, never directly in LIVE.
- **Promote to live only after validation enforced by endGO.** No
  promotion without a "practice performance" — a rehearsal against
  STAGE that sets success criteria in advance and must meet them.
  Criteria are declared before the performance, not negotiated after
  a failure.
- **The big hook.** Vaudeville's hook drags a failing act off stage:
  one operation rolls LIVE back to the previous working act,
  immediately, without a redeploy.
- **Use SDEP** as the control plane underneath: DEPLOY to STAGE,
  PROMOTE to LIVE, ROLLBACK to PREVIOUS.

And his standing principle (2026-12-28): **configuration over
codification** — practice criteria, thresholds, and retention are
policy fields with shipped defaults, not constants in control logic.
Shipped default values below are **defaults awaiting ratification**,
not Matthew's decisions, until he ratifies them.

## 2. Functional truths

### True (implemented in the example, guarded by the default suite)

1. A package is a manifest (`name`, `versionLabel`, `entry`,
   `files: {path: sha256}`, optional `criteria`) plus file contents.
   Upload verifies **every** hash, requires the entry file, and
   refuses missing or extra files — a partial or tampered package
   never reaches STAGE.
2. Upload computes `changedFiles` (added / changed / removed /
   unchanged) versus the previous upload, registers the package
   handler under `SOURCE sha256:<packageDigest>`, and issues SDEP
   `DEPLOY /api/* RUNTIME node22 SIGNATURE REQ_RES SOURCE
   sha256:<digest> TO STAGE FLOW IMMEDIATE`. (The service is the
   `/api/*` wildcard because SDEP dispatch resolves subpaths only
   through a parent wildcard; `/api` alone would route nothing under
   it.) The package digest covers the whole manifest, criteria
   included, so re-uploading with weaker criteria is a different
   package.
3. Package modules load from the uploaded file contents (data-URL
   dynamic import, relative imports rewritten to sibling data URLs;
   verified on Bun and Node). The entry exports
   `createHandler(host)` returning `(Request) => Response`; `host`
   injects the `endGO` class so package code uses real endGO
   endpoints + middleware. STAGE and LIVE get separate handler
   instances, so practice traffic cannot pollute live state.
4. **Practice**: rehearsal requests run against STAGE dispatch.
   Success criteria must be explicit — in the manifest or the
   practice call; no criteria, no pass. Explicit criteria merge with
   policy defaults and can only *tighten* them (config narrows,
   never widens): `minRequests` takes the max, `maxErrorRate` /
   `maxP95Ms` take the min, `requiredChecks` unions. The report is
   bound to the exact package digest + SDEP version, snapshots the
   effective criteria, and is hash-chained into the ledger.
5. **Promote refuses** unless a passing, non-stale practice report
   exists for that exact digest. Only then does the manager issue
   SDEP `PROMOTE /api/*@<version> TO LIVE FLOW IMMEDIATE`. A report
   for another digest, a failed report, a stale report, or criteria
   weakened after the fact all refuse.
6. **Big hook**: `bigHook(reason)` issues SDEP
   explicit-version `ROLLBACK /api/* IN LIVE TO <previous version>
   FLOW IMMEDIATE`, consumes the hook target, quarantines the pulled
   act until a fresh passing practice, and refuses `NO_PREVIOUS`
   when there is no previous live version. Live outcomes are
   observed; when the error rate over the policy window breaches,
   the hook pulls automatically (policy-gated).
7. Upload / practice / promote / big hook are serialized through a
   mutex; concurrent calls cannot interleave into a corrupt state.
8. The HTTP surface (`/deploy/*`) requires a bearer token from
   explicit configuration and fails closed when unset (explicit
   `allowUnauthenticated` is the only way open, for tests/smoke).
   The data plane (`/api/*`) dispatches LIVE only; STAGE is
   reachable solely through the manager — no `X-SDEP-Environment`
   passthrough.
9. Every upload, practice, promote, refusal, and hook lands in a
   hash-chained audit ledger.

### Pending (specified by failing tests, §7)

- Persistent deployment store across restart (packages, reports,
  ledger, LIVE/PREVIOUS).
- Signed upload verification (a manifest signature checked against a
  trusted key before any code loads).
- ~~SDEP **core** enforcing the practice gate~~ — graduated
  2026-12-30 via the `options.promoteGuard` seam wired by the
  manager (sdep-canonical.design.md #5).
- Polyglot / wasm package execution (`RUNTIME wasm` is a label in
  SDEP today; only JS handlers run).
- Durable PREVIOUS across restart (the big hook's target surviving
  the process).

## 3. Reality check: what SDEP does and does not do

From the 2026-12-30 audit of `src/sdep.ts`: SDEP is a real in-memory
control plane + per-request dispatcher (8 verbs, STAGE/LIVE route
state, IMMEDIATE/ROLLED/DELAYED flow, preemptive ROLLBACK to a
single-slot PREVIOUS, guard/health during ROLLED progression, META
telemetry, bearer verification on the wire handler). It has **no**
upload, no artifact fetching/unpacking/execution, and no
persistence. (Update 2026-12-30, sdep-canonical slice: PROMOTE now
has a `promoteGuard` precondition seam, DEPLOY-to-LIVE and the
STAGE header are policy fields, and the manager wires all three —
direct plane access no longer bypasses the gate — though a direct
PROMOTE/ROUTE/ROLLBACK that passes still desyncs the manager's
liveDigest/previousLiveDigest/ledger; drive LIVE through the
manager.) A "deploy" binds
a SOURCE string to a handler host code already registered.

So the example builds the missing deployment system *above* the
seams SDEP does provide — `registerHandler`, STAGE dispatch,
`execute(parseSdepStatement(...))`, ROLLBACK, `promoteGuard`,
policy — and the enforcement lives in the manager's configuration
of the plane.

## 4. Design: the manager

`examples/deployment/manager.ts` — `DeploymentManager`:

- **Policy** (`DeploymentPolicy`, `DEFAULT_DEPLOYMENT_POLICY`):
  `practice {minRequests, maxErrorRate, maxP95Ms, requiredChecks,
  maxPracticeAgeMs}`, `retention {keepVersions}`,
  `autoRollback {enabled, windowRequests, maxErrorRate}`. Pure data;
  the manager's control logic reads it, never hardcodes thresholds.
- **Upload** verifies hashes/entry/completeness, diffs against the
  previous upload, loads the module, registers
  `sha256:<digest>`, DEPLOYs to STAGE, records the ledger, prunes
  retained packages beyond policy (never stage/live/previous).
- **Practice** runs rehearsal checks (default: health, list-notes,
  create-note; callers may supply their own) in rounds until
  `minRequests` is met, measures errors (status ≥ 500) and p95
  latency, evaluates the effective criteria, and records the report.
- **Promote** checks the report (exists, passing, same digest, not
  stale per `maxPracticeAgeMs`) before issuing PROMOTE; refusals are
  ledgered with reasons.
- **Big hook** refuses `NO_PREVIOUS` without a previous live
  version, else issues an explicit-version ROLLBACK to that act,
  consumes the hook target (a second hook refuses, never toggles
  the pulled act back), and quarantines the pulled act until a
  fresh passing practice — `status()` always shows the hook's
  target before you pull it.
- **Observe**: `dispatchLive` records outcomes; `evaluateLive`
  (called after each live response, and callable directly) pulls
  the hook when the window error rate breaches policy.
- **Ledger**: append-only, hash-chained (`prevHash` → `hash`), so
  tampering with history is detectable. This is tamper-evidence,
  not a cryptographic signature — signed uploads are pending.

`examples/deployment/app.ts` — `createDeploymentApp()` factory +
HTTP surface + sample packages (notes API v1/v2: `GET /api/notes`,
`POST /api/notes`, `GET /api/health`; middleware stamps
`x-package-version` / `x-request-id`; v2 adds a `summary` field).
`server.ts` is a thin Bun entry (`ENDGO_PORT`,
`ENDGO_DEPLOY_TOKEN`). `smoke.ts` scripts the whole story end to
end, including a refused promotion.

## 5. Security posture (read before copying)

- **Uploaded code is trusted code execution.** The manager imports
  and runs package JavaScript in-process with full host privileges.
  Hash verification proves the bytes match the manifest; it does
  not prove the manifest is yours. The bearer token on `/deploy/*`
  is the only gate today. Signed uploads are pending (§7).
- STAGE is not exposed on the HTTP surface, and incoming
  `X-SDEP-Environment` / environment headers are stripped before
  LIVE dispatch.
- The data plane is unauthenticated in this example (a public notes
  API). A real deployment puts its own auth middleware in the
  package or in front of `/api/*`.
- No sandbox, no resource limits, no egress control on package
  code. Do not run untrusted packages.

## 6. What the sample shows

v1 uploads (all files added), practices, promotes, serves live.
v2 uploads with `changedFiles` naming exactly the edited files,
promotion is refused before practice, practice passes, promotion
lands, live serves v2 behavior. The big hook pulls v2 and live
serves v1 again — the previous working act, no redeploy.

## 7. Known issues, defaults, next steps (step 5)

Pending truths are enumerated in
[known-issues.md](./known-issues.md) with their failing tests in
`pending-tests/deployment.pending.ts`. Shipped defaults awaiting
ratification (defaults, **not** Matthew's decisions):
`practice.minRequests 6`, `maxErrorRate 0`, `maxP95Ms 1000`,
`requiredChecks [health, list-notes, create-note]`,
`maxPracticeAgeMs 15m`, `retention.keepVersions 5`,
`autoRollback {enabled, windowRequests 20, maxErrorRate 0.5}`.

Known limits of the example itself: in-memory everything (restart
loses packages, reports, ledger, PREVIOUS); packages must be
self-contained JS with acyclic relative imports (no bare
specifiers, no TypeScript, no wasm); one service (`/api/*`) per
manager; IMMEDIATE flow only (ROLLED + GUARD is SDEP's, unused
here); practice checks are synthetic rehearsals, not shadow
traffic; the ledger hash chain has no key.

Next steps, in order: persistent store binding (the seam the
pending tests name), signed uploads, polyglot execution. (The
practice gate graduated into the protocol seam 2026-12-30.)

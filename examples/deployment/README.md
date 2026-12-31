# endGO deployment example — package, practice, promote, big hook

Bundle endpoints + middleware as a package, upload it to staging
through endGO's own APIs, rehearse it in a **practice performance**
against success criteria set in advance, promote to live only when
the practice passes, and keep a vaudeville **big hook** ready to
drag a failing act off stage and restore the previous working one.
SDEP (`endgo/sdep`) is the control plane underneath: `DEPLOY … TO
STAGE`, `PROMOTE … TO LIVE`, explicit-version `ROLLBACK … TO <previous version>`.

Design and honest limits: [docs/deployment.design.md](../../docs/deployment.design.md).

> **Security warning — uploaded code is trusted code execution.**
> The manager imports and runs package JavaScript in-process with
> full host privileges. Hash verification proves the bytes match
> the manifest; it does not prove the manifest is yours. The bearer
> token on `/deploy/*` is the only gate today; **signed uploads are
> pending** (a failing test in `pending-tests/deployment.pending.ts`
> names the gap). Never expose this to untrusted uploaders, and do
> not run untrusted packages.

## Run the story (headless)

```sh
bun examples/deployment/smoke.ts
```

Uploads v1, practices, promotes, serves live; uploads v2 (only the
changed files are new), shows promotion **refused** before practice,
practices, promotes, serves v2; then pulls the big hook and live
serves v1 again. Exits non-zero if any stage misbehaves.

## Run the server

```sh
ENDGO_DEPLOY_TOKEN=choose-a-secret bun examples/deployment/server.ts
bun examples/deployment/server.ts
# ENDGO_PORT defaults to 3200, binds 127.0.0.1
```

Without `ENDGO_DEPLOY_TOKEN` the server refuses to start (fail
closed). `ENDGO_DEPLOY_ALLOW_UNAUTHENTICATED=1` is an explicit
local-smoke opt-in only.

## Step by step over HTTP

Build a sample package (manifest with per-file sha256 + file
contents; the notes API v1: `GET /api/notes`, `POST /api/notes`,
`GET /api/health`, middleware stamping `x-package-version` /
`x-request-id`):

```sh
bun -e "import('./examples/deployment/app.ts').then(async (m) => {
  console.log(JSON.stringify(await m.samplePackage('v1')));
})" > /tmp/pkg-v1.json
```

1. **Upload to STAGE.** Every hash is verified; missing/extra files
   or a missing entry refuse the package. The response reports
   `changedFiles` versus the previous upload.

   ```sh
   curl -s -X POST -H 'Authorization: Bearer choose-a-secret' \
     -H 'content-type: application/json' --data @/tmp/pkg-v1.json \
     http://127.0.0.1:3200/deploy/packages
   ```

2. **Try to promote without practice — refused.** No promotion
   without a practice performance:

   ```sh
   curl -s -X POST -H 'Authorization: Bearer choose-a-secret' \
     -H 'content-type: application/json' -d '{"version":"1.0.0"}' \
     http://127.0.0.1:3200/deploy/promote
   # {"error":{"code":"PRACTICE_REQUIRED", ...}}
   ```

3. **Practice.** Rehearsal requests (health, list-notes,
   create-note) run against STAGE and are judged against the
   criteria declared in the manifest. Criteria may also be passed
   in the practice call; either way they must be explicit, and they
   can only tighten policy, never widen it.

   ```sh
   curl -s -X POST -H 'Authorization: Bearer choose-a-secret' \
     -H 'content-type: application/json' -d '{"version":"1.0.0"}' \
     http://127.0.0.1:3200/deploy/practice
   ```

4. **Promote to LIVE**, then call the API (data plane is public in
   this example; responses carry `x-package-version` and the SDEP
   `x-sdep-version` / `x-sdep-environment: LIVE` stamps):

   ```sh
   curl -s -X POST -H 'Authorization: Bearer choose-a-secret' \
     -H 'content-type: application/json' -d '{"version":"1.0.0"}' \
     http://127.0.0.1:3200/deploy/promote
   curl -si http://127.0.0.1:3200/api/notes
   ```

5. **Upload v2 the same way** (`samplePackage('v2')`). v2 notes gain
   a `summary` field; the upload diff names exactly `entry.js` +
   `notes.js` changed, `middleware.js` unchanged. Live keeps serving
   v1 while v2 is staged — STAGE is not reachable from the data
   plane, whatever headers a caller sends. Practice, promote, and
   live serves v2.

6. **The big hook.** One call rolls LIVE back to the previous
   working act; it refuses when there is no previous version.
   `GET /deploy/status` always shows the hook's target
   (`previousLive`) before you pull it. The hook is explicit-version:
   the target is consumed, a second hook refuses `NO_PREVIOUS`, and
   the pulled act is quarantined until a fresh passing practice.

   ```sh
   curl -s -X POST -H 'Authorization: Bearer choose-a-secret' \
     -H 'content-type: application/json' -d '{"reason":"v2 is bombing"}' \
     http://127.0.0.1:3200/deploy/big-hook
   curl -s http://127.0.0.1:3200/api/health   # version 1.0.0 again
   ```

7. **Audit.** `GET /deploy/status` (stage/live/previous/packages/
   policy) and `GET /deploy/ledger` (hash-chained entries for every
   upload, practice, promote, refusal, and hook), both behind the
   bearer token.

## Your own package

A package is a manifest plus file contents:

```jsonc
{
  "manifest": {
    "name": "notes-api",
    "versionLabel": "1.0.0",
    "entry": "entry.js",
    "files": { "entry.js": "<sha256 hex>", "notes.js": "<sha256 hex>" },
    "criteria": { "minRequests": 6, "maxErrorRate": 0, "maxP95Ms": 1000,
                  "requiredChecks": ["health", "list-notes", "create-note"] }
  },
  "files": { "entry.js": "…source…", "notes.js": "…source…" }
}
```

- Files are self-contained JS ESM. Relative imports between package
  files work (rewritten to sibling data URLs; acyclic graphs only).
  Bare specifiers do not resolve — the host injects the `endGO`
  class instead.
- The entry exports `createHandler(host)` returning
  `(Request) => Response`. Build real endGO endpoints + middleware
  inside; the manager calls it once for STAGE and once for LIVE, so
  practice traffic cannot pollute live state.
- `buildPackage({...})` (exported from `app.ts`) hashes files and
  builds the manifest; a manifest built in CI or another language
  works the same, since upload re-verifies every hash.
- The package digest covers the whole manifest, criteria included:
  re-uploading with weaker criteria is a different package, and an
  old practice report never carries over.

## Policy (configuration over codification)

Thresholds are policy fields, not constants in control logic
(`DEFAULT_DEPLOYMENT_POLICY` in `manager.ts`; pass partial overrides
to `createDeploymentApp({ policy })`). Shipped defaults are
**defaults awaiting ratification**, not decisions:

| Field | Default | Meaning |
| --- | --- | --- |
| `practice.minRequests` | 6 | rehearsal requests before a report can pass |
| `practice.maxErrorRate` | 0 | max fraction of rehearsal 5xx |
| `practice.maxP95Ms` | 1000 | max rehearsal p95 latency |
| `practice.requiredChecks` | health, list-notes, create-note | checks that must run and pass |
| `practice.maxPracticeAgeMs` | 15 min | older passing reports no longer promote |
| `retention.keepVersions` | 5 | packages retained (stage/live/previous never pruned) |
| `autoRollback.enabled` | true | pull the hook automatically on live breach |
| `autoRollback.windowRequests` | 20 | live outcomes in the window |
| `autoRollback.maxErrorRate` | 0.5 | error rate above this pulls the hook |

Explicit criteria (manifest or practice call) merge with policy and
only ever tighten it: `minRequests` takes the max, error/latency
caps take the min, `requiredChecks` unions. Weakening criteria
after a failed practice — or in the practice call itself — cannot
widen policy.

## How it works

`manager.ts` is the deployment system SDEP does not provide: SDEP
has no upload and no built-in practice gate, so the manager builds
those above SDEP's seams (`registerHandler`, STAGE dispatch,
`execute(parseSdepStatement(...))`, ROLLBACK) and wires its gate
into the plane (`options.promoteGuard` + policy
`deploy.allowToLive=false`, `dispatch.stageHeader='deny'`), so
direct statements through the manager's plane obey the same gate
rules — but a direct PROMOTE/ROUTE/ROLLBACK that passes does not
update the manager's `liveDigest`/`previousLiveDigest`/ledger, so
`status()`, auto-rollback, and the big-hook target go stale.
Drive LIVE changes through the manager, not the plane directly.
Package code receives host `{endGO, defineEndpoint, sdep}` — a
package can mount its own SDEP control plane (SDEP deploying SDEP;
see tests/sdep-deployment-proof.test.ts). Upload registers the handler under
`SOURCE sha256:<packageDigest>` and issues
`DEPLOY /api/* RUNTIME node22 SIGNATURE REQ_RES SOURCE sha256:…
TO STAGE FLOW IMMEDIATE` (the `/api/*` wildcard is what routes
subpaths in SDEP dispatch). Practice dispatches rehearsals to
STAGE; promote checks the report (exists, passing, same digest, not
stale) before issuing `PROMOTE /api/*@<version> TO LIVE FLOW
IMMEDIATE`; the big hook issues an explicit-version `ROLLBACK /api/* IN LIVE
TO <previous version> FLOW IMMEDIATE`, consumes the hook target,
and quarantines the pulled act until a fresh passing practice. Upload/practice/promote/hook are
serialized through a mutex. In a published-package copy of this
example, `../../src/sdep.js` becomes the `endgo/sdep` specifier and
`../../src/index.js` becomes `endgo`.

## Honest limits

Everything is in-memory: restart loses packages, practice reports,
the ledger, and PREVIOUS. Uploads are unsigned. Packages are JS only (no
wasm/polyglot execution). One service (`/api/*`) per manager,
IMMEDIATE flow only, synthetic rehearsals rather than shadow
traffic. Each gap is a pending truth with a must-fail test in
`pending-tests/deployment.pending.ts` (`npm run test:pending`) and
an entry in [docs/known-issues.md](../../docs/known-issues.md).
The true truths are guarded by `tests/deployment-example.test.ts`
in the default suite.

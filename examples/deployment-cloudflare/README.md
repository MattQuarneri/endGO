# endGO deployment on Cloudflare — SDEP packages as Dynamic Workers

Upload an endpoint package (endpoints + middleware as plain JS files),
rehearse it in STAGE with a practice performance, promote to LIVE only
through the gate, and pull the big hook to restore the previous act —
with each package running as a sandboxed Cloudflare Dynamic Worker.
Design: `../../docs/dynamic-worker-loader.design.md`. The Bun/Node
version of the same ceremony is `../deployment/`.

**Status: not live-verified.** Two paths, both available:

- **Bundle+redeploy** (simplest today, any Workers plan): package
  compiled into the Worker; SDEP ceremony mapped onto Workers
  Versions via `./bundle-redeploy.sh` — see below. Live run is
  pending truth 30.
- **Dynamic Worker Loader** (runtime loading, recursive
  endGO-deploying-endGO): built and tested with a fake loader; live
  execution is pending truth 29. Requires a **Workers Paid plan**
  (Dynamic Workers are in open beta).

## Bundle+redeploy path

`src/worker-bundled.ts` imports the package entry
(`packages/notes/entry.js` sample — swap in yours; a package may
bundle endGO itself) and `wrangler.bundled.toml` has no Loader
binding. The ceremony, dry-run by default:

```sh
./bundle-redeploy.sh stage                 # versions upload = STAGE
./bundle-redeploy.sh practice <preview-url> # rehearsal vs preview
./bundle-redeploy.sh promote <version-id>  # versions deploy @100%
./bundle-redeploy.sh big-hook              # wrangler rollback
./bundle-redeploy.sh status
# add --execute to actually run; wrangler unverified offline here
```

Gate honesty: bundle+redeploy has no in-Worker practice gate —
promoting without a passing practice is prevented by operator/CI
discipline, not by the platform. The Loader path enforces the gate
in-Worker on every LIVE-entry verb. Programmatic alternative to
wrangler: the Workers Scripts/Versions API with an API token.

## How it fits together

```
client ──Bearer──▶ host Worker (this example)
                     ├─ deployment manager + SDEP control plane
                     ├─ /deploy/*  upload · practice · promote · big-hook
                     └─ /api/*     LIVE dispatch
                          │
                     env.LOADER.get(id, () => WorkerCode)
                          ├─ STAGE Dynamic Worker (practice)
                          └─ LIVE Dynamic Worker (serving)
```

- Package IDs are derived from the package digest + loader config +
  environment, so identical packages stay warm and STAGE never shares
  an isolate with LIVE.
- Packages get **no network** (`globalOutbound: null`, shipped
  default) and an **empty `env`** — host secrets are never passed.
  Widen either deliberately in `src/worker.ts`, never from package
  contents.
- Manager state is **isolate-local memory**: an isolate restart loses
  packages, practice reports, the ledger, and PREVIOUS. Durable store
  is pending truth 12/16. Treat this host as a staging/demo surface
  until then.
- Uploads are unsigned trusted code behind the bearer token (signed
  uploads: pending truth 13). The sandbox limits blast radius; it
  does not authenticate code. Keep the token secret.

## Package contract (Workers shape)

No host injection — a Dynamic Worker is a real Worker:

- Entry module default-exports `{ fetch(request, env, ctx) }` (or a
  `WorkerEntrypoint` class). Middleware composes inside the package.
- Plain precompiled JS only (`.js` modules); relative imports between
  package files resolve natively; bare specifiers do not resolve —
  bundle dependencies (a package may bundle endGO itself).
- This differs from the Bun/Node loader's `createHandler(host)`
  contract; packages are not reinterpreted across loaders.

## Deploy the host

```sh
cd examples/deployment-cloudflare
npx wrangler login
npx wrangler secret put ENDGO_DEPLOY_TOKEN   # self-chosen, >= 16 chars
npx wrangler deploy
```

`wrangler.toml` carries the `[[worker_loaders]] binding = "LOADER"`
and the explicit `ENDGO_COMPATIBILITY_DATE` var applied to packages.
Missing token/binding/date → every request `503 config_error` naming
what is missing.

## Upload → practice → promote → big hook

Build a package manifest (sha256 per file) — `buildPackage` in
`../deployment/manager.ts` does this, or any tool that hashes files.
A minimal notes package satisfying the default practice checks
(`health`, `list-notes`, `create-note`):

```js
// entry.js — endpoints + middleware, Workers shape
const notes = [];
export default {
  async fetch(request) {
    const url = new URL(request.url);
    const json = (status, body) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json', 'x-package-version': '1.0.0' },
      });
    if (url.pathname === '/api/health') return json(200, { ok: true });
    if (url.pathname === '/api/notes' && request.method === 'GET') return json(200, notes);
    if (url.pathname === '/api/notes' && request.method === 'POST') {
      const note = { id: notes.length + 1, ...(await request.json()) };
      notes.push(note);
      return json(201, note);
    }
    return json(404, { error: 'not found' });
  },
};
```

Then, with `HOST=https://endgo-deployment-cloudflare.<you>.workers.dev`
and `TOKEN=<your deploy token>`:

```sh
# 1. Upload to STAGE (manifest + files; criteria declared up front)
curl -s -X POST $HOST/deploy/packages \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d @package.json

# 2. Practice performance against STAGE
curl -s -X POST $HOST/deploy/practice \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"version":"1.0.0"}'

# 3. Promote (refused without a passing, fresh practice report)
curl -s -X POST $HOST/deploy/promote \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"version":"1.0.0"}'

# 4. Live data plane
curl -s $HOST/api/health

# 5. Big hook: restore the previous live package
curl -s -X POST $HOST/deploy/big-hook \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"reason":"bad act"}'

curl -s $HOST/deploy/status -H "authorization: Bearer $TOKEN"
curl -s $HOST/deploy/ledger -H "authorization: Bearer $TOKEN"
```

`package.json` shape: `{ "manifest": { "name", "versionLabel",
"entry", "files": { path: sha256hex }, "criteria": {...} },
"files": { path: contents } }` — see `../deployment/README.md`.

## Notes for operators

- Changing an `env` value passed to packages under the same keys
  reuses warm isolates with the old value until they recycle; change
  a config field (or the package) to force fresh isolates.
- `wrangler rollback` rolls back the **host** Worker; the big hook
  rolls back the **package**. They are different levers.
- Local dev: `npx wrangler dev` (Dynamic Workers need the paid plan
  even locally per Cloudflare docs; unverified here).

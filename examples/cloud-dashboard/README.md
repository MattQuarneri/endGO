# endGO Cloud Management dashboard (example)

A local-first web dashboard for operating cloud services, running as an
endGO app on Bun on your own computer. Cloudflare first; GCP/AWS are
pending truths 32–33. Design: `docs/cloud-management.design.md`.
Reusable module: `endgo/cloud-management` (`src/cloud-management/`).

**No live provider call has been made from this code yet** — the
Cloudflare provider is fake-fetch tested against Cloudflare's published
API shapes; live verification is pending truth 31.

## Run it (demo, no keys)

```sh
ENDGO_CLOUD_DASHBOARD_TOKEN=choose-a-long-random-value \
ENDGO_CLOUD_DEMO=1 \
bun examples/cloud-dashboard/server.ts
# -> http://127.0.0.1:3210/
```

Open the URL, paste the token you chose, Connect. Demo mode uses an
in-memory demo provider, labelled DEMO in the banner, provider list,
every record, and the audit ledger. Stage → practice → promote → big
hook all work against demo data.

## Run it (Cloudflare)

```sh
ENDGO_CLOUD_DASHBOARD_TOKEN=choose-a-long-random-value \
CLOUDFLARE_API_TOKEN=<scoped-api-token> \
CLOUDFLARE_ACCOUNT_ID=<32-char-account-id> \
bun examples/cloud-dashboard/server.ts
```

Use a scoped API token (Workers Scripts Read for a read-only
dashboard; Workers Scripts Write/Edit to stage/promote), not a Global
API Key. Credentials come from the environment only, stay in the
provider closure, and are sent only to `https://api.cloudflare.com`.
They are never stored in dashboard state, logs, responses, or the
audit ledger, and the dashboard API accepts no credential fields.

## Environment variables

| Variable | Meaning |
| --- | --- |
| `ENDGO_CLOUD_DASHBOARD_TOKEN` | **Required.** Local API token you choose (≥8 chars; use a long random value). Unset ⇒ server refuses to start. |
| `ENDGO_CLOUD_DEMO=1` | Demo provider. Refuses to start if Cloudflare credentials are also present. |
| `CLOUDFLARE_API_TOKEN` | Cloudflare API token (with account id). |
| `CLOUDFLARE_ACCOUNT_ID` | Cloudflare account id (32-char hex). |
| `ENDGO_CLOUD_READ_ONLY=1` | Policy read-only: every mutation refused in the manager. |
| `ENDGO_CLOUD_DASHBOARD_PORT` | Port (shipped default `3210`). |
| `ENDGO_CLOUD_DASHBOARD_HOST` | Bind host (shipped default `127.0.0.1`, loopback). |
| `ENDGO_CLOUD_DASHBOARD_ALLOW_REMOTE=1` | Explicit opt-in required for any non-loopback bind. The process holds provider credentials — understand the exposure first. |

With neither demo nor Cloudflare credentials, the server starts
unconfigured: the UI explains what to set and every action fails
closed.

## The ceremony

`stage` uploads a version (no traffic) → `practice` runs the rehearsal
gate → `promote` puts the version at 100% traffic → `big-hook` rolls
back to the previous deployment. Stage/promote/big-hook each require an
explicit confirmation: the UI shows the exact summary, and the
confirmation is single-use, bound to those exact parameters, and
expires (shipped default 5 minutes). Promote without a passing, fresh
practice is refused (shipped default freshness 15 minutes). Every
attempt — success, refusal, or provider error — lands in the
hash-chained audit ledger shown in the UI.

Honest limits: Cloudflare practice currently verifies the version
exists and is deployable (no preview-URL rehearsal on this API
surface); stage uploads one module and the dashboard accepts no
bindings; ledger/practice state is in-memory (restart loses it). See
the design doc §6.

## Headless smoke

```sh
bun examples/cloud-dashboard/smoke.ts
```

Demo-only story: token gate, stage, promote-refused, practice,
confirm+promote, confirmation replay refused, big hook, ledger verify.

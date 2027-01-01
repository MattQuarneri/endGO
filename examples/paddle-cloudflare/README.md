# endGO Paddle on Cloudflare — deploy runbook

A working endGO Paddle integration as a Cloudflare Worker: commerce
core (`endgo/commerce`) + Paddle provider (`endgo/commerce/paddle`) +
EandE (`endgo/EandE`) over a D1 ledger (`endgo/commerce/cloudflare`),
with an optional KV entitlement cache. Design, security invariants,
and shipped-default labels: [docs/paddle-cloudflare.design.md](../../docs/paddle-cloudflare.design.md).

> **Unverified-live disclaimer.** This was built and tested offline
> with fake D1/KV/Paddle doubles (default suite). Wrangler was not
> available in the build environment and no live Paddle or Cloudflare
> run has happened — pending truths 27–28 in
> `pending-tests/paddle-cloudflare.pending.ts` name that gap and fail
> until you run this runbook. Treat every command below as
> documented-shape, first-run-verifies. Sandbox first, always.

> **Defaults awaiting ratification** (built defaults, not decisions):
> past-due immediate revoke (`ENDGO_PAST_DUE_POLICY=revoke`), agent
> approval-threshold semantics, entitlement cache TTL 60s. See design
> §5. Change them in `wrangler.toml [vars]` / mandate terms.

## What you must supply

- Cloudflare account; Paddle sandbox account (then live, separately).
- Paddle products/prices in sandbox (real `pri_…` IDs), a sandbox
  client token (`test_…`), a sandbox API key (`pdl_sdbx_…`), and a
  notification destination + its secret.
- Self-chosen `ENDGO_SERVICE_TOKEN` and `ENDGO_VID_SECRET`
  (≥16 chars each; generate with e.g. `openssl rand -hex 32`).

No real secret or ID belongs in this repo. `wrangler.toml` and
`.dev.vars.example` carry placeholders only, and the Worker fails
closed (`503 config_error`, names only) until every value is real.

## 1. Paddle sandbox setup (dashboard)

1. Sign in to the Paddle **sandbox** (separate from live; sandbox
   keys/tokens/prices do not work live and vice versa — the Worker
   rejects cross-environment combinations).
2. Create a product + price for each catalog SKU (digital goods,
   services, subscriptions only — Paddle is merchant of record and
   does not support physical goods). Note each `pri_…` price ID, its
   amount, and currency; they must match `priceMinor`/`currency` in
   the catalog JSON exactly (amount mismatch grants nothing).
3. Developer tools → Authentication: create an API key
   (`pdl_sdbx_…`) and a client-side token (`test_…`).
4. Developer tools → Notifications: create a notification destination
   pointing at your Worker URL + `/webhooks/paddle`
   (for local dev, a tunnel URL — see §4). Subscribe at minimum to:
   - `transaction.completed`, `transaction.paid`
   - `subscription.created`, `subscription.activated`,
     `subscription.trialing`, `subscription.updated`,
     `subscription.past_due`, `subscription.paused`,
     `subscription.resumed`, `subscription.canceled`
   - `adjustment.created`, `adjustment.updated`
   Note the destination's secret (`pdl_ntfset_…`).

## 2. Catalog JSON shape

`ENDGO_CATALOG_JSON` (a var) is a JSON array of catalog items:

```json
[
  {
    "sku": "app.pro",
    "kind": "digital",
    "provider": "paddle",
    "providerPriceId": "pri_01…real sandbox price id…",
    "grants": ["app.pro"],
    "priceMinor": 2000,
    "currency": "USD",
    "agentPurchasable": true
  },
  {
    "sku": "app.sub",
    "kind": "subscription",
    "provider": "paddle",
    "providerPriceId": "pri_01…real sandbox recurring price id…",
    "grants": ["app.sub"],
    "priceMinor": 1000,
    "currency": "USD",
    "agentPurchasable": true
  }
]
```

`kind` is `digital` | `service` | `subscription` (physical is a boot
error in v1). `grants` are the capability names the SKU entitles.
`priceMinor` is catalog truth in minor units; webhook amounts are
verified against it. Placeholder price IDs fail validation at boot.

## 3. Cloudflare setup (literal commands)

From the repo root, then this folder:

```sh
npm i -g wrangler        # or use npx wrangler … throughout
wrangler login
cd examples/paddle-cloudflare

# D1 (truth): create, then paste database_id into wrangler.toml
wrangler d1 create endgo-commerce

# KV (optional entitlement cache): create, paste id into wrangler.toml
# (or delete the [[kv_namespaces]] block to always derive from D1)
wrangler kv namespace create ENTITLEMENT_CACHE

# Edit wrangler.toml [vars]: PADDLE_ENVIRONMENT="sandbox",
# PADDLE_CLIENT_TOKEN="test_…", ENDGO_CATALOG_JSON with real pri_… IDs.

# Migrations: local (for wrangler dev) and remote (deployed Worker)
wrangler d1 migrations apply endgo-commerce --local
wrangler d1 migrations apply endgo-commerce --remote

# Secrets (each prompts; values never enter the repo)
wrangler secret put PADDLE_API_KEY
wrangler secret put PADDLE_WEBHOOK_SECRETS
wrangler secret put ENDGO_SERVICE_TOKEN
wrangler secret put ENDGO_VID_SECRET
```

Secret rotation: `PADDLE_WEBHOOK_SECRETS` accepts a comma-separated
list; add the new destination secret, deploy, then remove the old.

## 4. Local dev + sandbox checkout test

```sh
cd examples/paddle-cloudflare
cp .dev.vars.example .dev.vars   # fill real sandbox secrets; git-ignored
wrangler dev                     # http://localhost:8787
```

In another shell:

```sh
curl localhost:8787/health       # {"ok":true,"environment":"sandbox"}
curl localhost:8787/meta         # SKUs + policy, no secrets/price IDs
```

Webhooks cannot reach localhost. Tunnel it (e.g.
`cloudflared tunnel --url http://localhost:8787`) and point the
sandbox notification destination at `<tunnel-url>/webhooks/paddle`,
or deploy (§5) and test against the deployed URL.

Sandbox checkout flow:

1. Open `http://localhost:8787/` — the Paddle.js checkout page
   (sandbox environment + client token). Click a SKU; pay with a
   Paddle sandbox test card (Paddle docs list test cards; approval
   and decline numbers differ).
2. Paddle sends `transaction.completed` to `/webhooks/paddle`; the
   Worker verifies the signature and appends to the D1 ledger. The
   browser flow grants nothing by itself.
3. The purchase carries the signed VID cookie's `vid`. Link it to an
   account (host action) and read entitlements:

```sh
# $COOKIE from the browser's endgo_vid cookie; $TOKEN = ENDGO_SERVICE_TOKEN
curl -X POST localhost:8787/eande/recover \
  -H "authorization: Bearer $TOKEN" -H "x-endgo-uid: user_1" \
  -H "cookie: endgo_vid=$COOKIE" -H 'content-type: application/json' \
  -d '{"vid":"<vid from POST /vid>"}'
curl "localhost:8787/entitlements?uid=user_1" -H "authorization: Bearer $TOKEN"
```

Server-to-server checkout (uid known up front):

```sh
curl -X POST localhost:8787/checkout \
  -H "authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"sku":"app.pro","uid":"user_1"}'
# -> {transactionId, checkoutUrl, environment, clientToken}
# Open checkoutUrl, or Paddle.Checkout.open({transactionId}) in Paddle.js.
```

Webhook test without paying: in the Paddle dashboard, use the
notification destination's "send test event" / replay a past event.
Expect `200 {"received":true,"duplicate":false}` first time,
`"duplicate":true` on replay, and `400 invalid_signature` if you
tamper with the body — with entitlements unchanged in the last two
cases. Also verify a subscription lifecycle: subscribe in sandbox,
then cancel from the dashboard and watch `subscription.canceled`
arrive; entitlements follow the past-due/cancel policy.

Agent intents (mandate must be registered first — owner action):

```sh
curl -X POST localhost:8787/mandates -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"mandate":{…}}'
curl -X POST localhost:8787/intents -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"mandate":{…same…},"request":{"sku":"app.pro"}}'
# Above approvalThresholdMinor: status awaiting_approval, no checkout
# until POST /intents/approve {intentId, approvedByUid} by the owner,
# then POST /intents/checkout {intentId}.
```

## 5. Deploy (sandbox), then go-live checklist

```sh
cd examples/paddle-cloudflare
wrangler deploy
curl https://endgo-paddle-cloudflare.<your-subdomain>.workers.dev/health
```

Point the sandbox notification destination at the deployed
`/webhooks/paddle` and repeat the §4 checkout + webhook checks
against the deployed URL. That run, recorded, graduates pending
truths 27–28.

Go-live checklist (each item is a change of binding, not code):

- [ ] Paddle **live** account: products/prices recreated live, live
      `pri_…` IDs, live client token (`live_…`), live API key
      (`pdl_live_…`), live notification destination → deployed
      `/webhooks/paddle` with the event list from §1.
- [ ] `wrangler.toml`: `PADDLE_ENVIRONMENT="live"`, live client
      token, live catalog JSON. (Cross-environment mixes are config
      errors by design.)
- [ ] Secrets re-put with live values (`wrangler secret put …` ×4;
      rotate service/VID secrets too if sandbox ones were shared).
- [ ] Separate D1 database for live (do not reuse the sandbox ledger)
      + `wrangler d1 migrations apply … --remote`; separate KV
      namespace or cache disabled.
- [ ] Policy values decided by Matthew: past-due revoke vs grace,
      cache TTL, mandate approval thresholds.
- [ ] One real low-value live purchase + refund verified end to end;
      entitlements grant and revoke as expected.
- [ ] Custom domain / route attached if wanted (`wrangler.toml`
      `routes`); notification destination updated to match.

## 6. Rollback

Wrangler's, not SDEP's: the deployment example
(`examples/deployment/`) is a Bun/in-memory SDEP story and does not
deploy this Worker — do not claim the big hook here.

```sh
wrangler deployments list
wrangler rollback                 # previous version
# or: wrangler rollback <version-id>
```

Rollback reverts code/vars, not D1 data: the ledger is append-only
and derivation replays it, so a rolled-back Worker still derives
correct entitlements from events ingested by the newer one (schema
changes would need their own migration discipline; v1 schema is
additive-only by intention).

## 7. Endpoints

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | config + commerce-table probe (fails pre-migration) |
| `GET /` | none | Paddle.js checkout page (publishable values only) |
| `POST /vid` | none | issue signed VID cookie |
| `GET /meta` | none | environment, SKUs, policy (no secrets/price IDs) |
| `POST /webhooks/paddle` | Paddle signature | verify → D1 ledger → cache invalidate |
| `POST /checkout` | service token | `{sku, uid}` → Paddle transaction |
| `POST /mandates` | service token | register agent mandate |
| `POST /intents` (+`/approve`, `/checkout`) | service token | mandate-checked agent purchase |
| `GET /entitlements?uid=` | service token or VID cookie | derived entitlements |
| `POST /subscriptions/cancel` | service token + uid | ownership-checked cancel |
| `/eande/*` | service-token uid / VID cookie | consent, offers, recover, refunds, … |

Typecheck the example (strict; examples are outside `check:all`):

```sh
npx tsc -p examples/paddle-cloudflare/tsconfig.json
```

Imports in `src/worker.ts` are relative (`../../../src/…`) so the
example verifies against this checkout with no install step. A
published-package consumer swaps them for `endgo`, `endgo/commerce`,
`endgo/commerce/paddle`, `endgo/commerce/cloudflare`, `endgo/EandE`
(mapping in the worker.ts header); Wrangler bundles either way.

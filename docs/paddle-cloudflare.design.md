# Paddle on Cloudflare — design

Status: implemented as code + example on branch `agent/paddle-cloudflare`
(2026-12-31), **not pushed, not deployed, no live run**. Wrangler was not
available in the build environment, so every Cloudflare/Paddle live step
in the runbook (`examples/paddle-cloudflare/README.md`) is unverified
until Matthew runs it. This doc is step 1 of the TDD procedure
(intention); `pending-tests/paddle-cloudflare.pending.ts` is step 2
(pending truths, failing by design); code is step 4; known issues are
step 5 (`docs/known-issues.md`).

Matthew's commission (2026-12-31): "deploy an endGO based working Paddle
integration on Cloudflare". "Working" here means: a deployable Worker
wiring the existing commerce core (`endgo/commerce`), Paddle provider
(`endgo/commerce/paddle`), and EandE (`endgo/EandE`) to durable
Cloudflare storage, with a literal runbook — not a live deployment made
from here, and no real secrets or IDs anywhere in the repo.

## 1. True truths (already true before this slice)

- Commerce core: catalog validation (placeholder price bindings are a
  boot error), append-only ledger, entitlement derivation (kind/event
  matching, identity-conflict quarantine, amount/currency verification,
  per-source revocations), agent mandates/intents with recorded
  approval. `src/commerce/{catalog,ledger,intents,body,mutex}.ts`.
- Paddle provider: Paddle.js checkout config (camelCase `customData`),
  server transaction creation via a structural fetch seam, webhook
  handler with `Paddle-Signature` HMAC verification, secret rotation,
  replay window, event-id dedupe. `src/commerce/paddle.ts`.
- EandE: consent, offers, entitlements, VID/email recovery,
  subscription initiate/cancel, refund flow; mounted endpoints fail
  closed without `resolveUid`/`resolveVid`. `src/EandE/index.ts`.
- Workers shape: `export default app`, `app.fetch(request, env, ctx)`;
  structural `*Like` binding types, no `@cloudflare/workers-types`
  dependency in core (`types: []`), real bindings checked against the
  structural seams in `type-tests/platform-workers.ts`.
- Baseline: 618 default-suite tests pass; 21 pending tests fail by
  design (before this slice).

## 2. Pending truths (this slice)

Graduated by this slice (were pending truths 5–6, policy.design §2.8):

- Paddle `environment` typo from config is a boot error, never live.
- Paddle `environment` omitted is a boot error, never defaulted live.
  `createPaddleProvider` now requires explicit `'sandbox' | 'live'`.

Still pending after this slice (failing tests checked in,
`pending-tests/paddle-cloudflare.pending.ts`):

- **27. Live Paddle sandbox end-to-end**: a real sandbox checkout paid
  with a Paddle test card produces a real signed webhook that grants
  the entitlement, and a sandbox subscription past-due/cancel revokes
  per policy. Cannot pass here: no Paddle account credentials, no
  public URL. Fails because the required env (`PADDLE_SANDBOX_E2E=1`
  plus sandbox credentials) is absent.
- **28. Live Cloudflare deploy**: `wrangler deploy` of
  `examples/paddle-cloudflare/` against a real account, D1 migrations
  applied remotely, `/health` green on the deployed URL. Cannot pass
  here: wrangler not installed, no Cloudflare account access. Fails
  because `ENDGO_CLOUDFLARE_E2E=1` + deployed URL are absent.

Everything else in this slice is proven by the default suite with fake
D1/KV/Paddle-fetch doubles — which proves our code against the shapes
we believe D1/KV/Paddle have, not against the real services. That gap
is exactly truths 27–28.

## 3. Architecture

```
Paddle.js (browser) ──checkout──▶ Paddle ──webhook──▶ Worker /webhooks/paddle
Host service ──service token──▶ Worker /checkout /intents /entitlements ...
Browser ──signed VID cookie──▶ Worker / (checkout page) /vid /eande/*
Worker = examples/paddle-cloudflare/src/worker.ts
  config parsed per request from env (fail closed on any misconfig);
  composition cached per env while the config fingerprint is
  unchanged, so commerce/EandE in-process mutexes actually serialize
  within the isolate (adversarial review 2026-12-31):
    createPaddleProvider({apiKey, environment})        endgo/commerce/paddle
    createD1CommerceStore(env.DB)                      endgo/commerce/cloudflare (new)
    createCommerce({catalog, providers, store, policy, requireRegisteredMandate: true})
    createEandEService({commerce, provider})           endgo/EandE
    mountEandE(app, eande, {prefix: '/eande', resolveUid, resolveVid})
    paddleWebhookHandler({secrets, store})  (+ KV cache invalidation)
    entitlement cache over env.ENTITLEMENT_CACHE (KV, optional)
D1 = truth (ledger + records). KV = derived-entitlement cache only.
```

New library code is one module: `src/commerce/cloudflare.ts`, exported
as `endgo/commerce/cloudflare`. It implements the existing
`CommerceStore` seam over a minimal structural D1 type
(`CommerceD1DatabaseLike`: `prepare/bind/first/all/run`) and a small KV
entitlement-cache seam over `CommerceKVNamespaceLike`
(`get/put/delete`). Real `D1Database`/`KVNamespace` assignability is
pinned in `type-tests/platform-workers.ts`. No workers-types dependency
enters core.

### 3.1 D1 store

Tables (schema SQL exported as `COMMERCE_D1_SCHEMA_SQL`; the example's
`migrations/0001_commerce.sql` must equal it — a test pins equality):

- `commerce_events(event_id TEXT PRIMARY KEY, received_at INTEGER NOT
  NULL, event_json TEXT NOT NULL)` — append is `INSERT OR IGNORE`;
  duplicate detection via `meta.changes`. `listEvents` orders by
  `rowid` (insertion order) and uses `rowid` as `seq`, matching the
  in-memory store's append-order contract.
- `commerce_records(collection TEXT NOT NULL, id TEXT NOT NULL,
  value_json TEXT NOT NULL, PRIMARY KEY (collection, id))`.
  `putRecordIfAbsent` is `INSERT OR IGNORE` (changes ⇒ inserted).
  `compareAndSwapRecord` is a single conditional statement:
  `UPDATE ... WHERE value_json = ?expected` (or `DELETE ... WHERE
  value_json = ?expected` when the new value is `undefined`; `INSERT OR
  IGNORE` when `expected` is `undefined`). Record JSON is canonicalized
  (recursively sorted keys) on every write, so the string comparison in
  CAS is a deep-equal comparison regardless of the caller's key order.
  A CAS that loses a race returns `false` — fail closed, never a blind
  overwrite. `listRecords` orders by `id` (deterministic; the in-memory
  reference returns insertion order — callers must not depend on record
  order, and none do: derivation orders events, links are maps).
- Values are deep-cloned/frozen on read (`freezeClone`), matching the
  in-memory reference: caller mutation cannot rewrite history.
  `undefined` record values are rejected (JSON has no undefined; the
  seam uses `undefined` to mean absent).

This closes the "durable store bindings not shipped" commerce gap for
Cloudflare D1. Cross-instance atomicity now rests on D1's single-
statement atomicity for append/insert-if-absent/CAS, which is what the
seam contract asks for. In-process mutexes in commerce/EandE still
serialize within an isolate; they are no longer the only guard.

### 3.2 KV entitlement cache (decision: implement, bounded staleness)

Implemented, because the seam is small and the failure mode is bounded
and policy-controlled:

- Cache value per uid: `{derivedAt, entitlements}` in KV under
  `ent:{uid}`, `expirationTtl` from policy
  `ENDGO_ENTITLEMENT_CACHE_TTL_SEC` (default 60 — also KV's minimum
  TTL; `0` disables the cache entirely even when KV is bound; values
  above the 3600s ceiling are config errors in the Worker and clamped
  in the library, so a typo cannot delay revocation by years).
- D1 remains truth. A cache read enforces freshness from `derivedAt`
  (not KV expiration alone), filters out entitlements whose
  `expiresAt` has passed, and never serves an entry naming a
  different uid.
- Invalidation: a verified webhook that inserts (or duplicates) an
  event deletes the cache entry for every uid the event can affect,
  resolved ledger-side — buyer hints through VID/email link records
  plus prior ledger entries for the same transaction/subscription —
  because adjustment/lifecycle payloads may carry no `custom_data`
  at all. VID-recovery linking, refund requests, and mounted
  `POST /eande/subscriptions/cancel` delete the acting uid's entry
  (trailing-slash variants included — invalidation matches the
  router-normalized path). Derivation likewise applies a buyer-less
  subscription-state event to the established source owner, so a
  past-due/cancel that names nobody still revokes; conflicting
  identity hints quarantine granting/transfer but a revoking state
  still revokes the established owner.
- Residual risk, stated plainly: a read racing a webhook can still
  re-put a pre-revocation derivation after invalidation, and KV
  propagation is eventual — both bounded by the TTL (60s default).
  That is a shipped default awaiting ratification, not a decision of
  Matthew's; set the TTL to `0` for always-derive. If that bound is
  unacceptable, the correct move is TTL 0, not a cleverer cache.
- KV is eventually consistent across regions; the same TTL bound
  covers propagation delay. The cache is an optimization for the
  entitlement endpoint, never a grant source: cache misses and cache
  errors fall through to derivation (errors are swallowed on read,
  never on the D1 path).

### 3.3 Worker endpoints

All configuration is parsed per request from `env` and fails closed:
any missing/invalid/placeholder value ⇒ `503 {error:'config_error',
missing:[...names...]}` with **names only, never values**. Secrets are
never echoed in any response, including errors and `/meta`, and no
secret may equal a published value (client token, catalog price ID,
SKU, or grant capability — all served unauthenticated), or config
fails closed.

| Route | Auth | Purpose |
| --- | --- | --- |
| `GET /health` | none | config parse + commerce-table probe (fails pre-migration) |
| `GET /` | none | Paddle.js checkout page (client token + environment + public price IDs; no secrets) |
| `POST /vid` | none | issue/refresh HMAC-signed VID cookie |
| `GET /meta` | none | environment, SKUs (no price IDs), policy summary |
| `POST /webhooks/paddle` | Paddle signature | verify → ledger append → cache invalidate |
| `POST /checkout` | service token | `{sku, uid, quantity?, email?, vid?}` → provider transaction |
| `POST /mandates` | service token | register agent mandate (owner action) |
| `POST /intents` | service token | mandate-checked agent intent |
| `POST /intents/approve` | service token | record buyer approval |
| `POST /intents/checkout` | service token | checkout an approved/ready intent |
| `GET /entitlements?uid=` | service token, or signed VID cookie | derived entitlements (KV-cached) |
| `POST /subscriptions/cancel` | service token + uid | EandE ownership-checked cancel |
| `/eande/*` | service-token uid / signed VID | mountEandE: consent, usage, offers, entitlements, recover, subscriptions (incl. `POST /eande/subscriptions/cancel`), refunds |

Identity model:

- **Service token** (`ENDGO_SERVICE_TOKEN`, secret): authenticates the
  host service server-to-server. The uid it asserts rides in the
  `x-endgo-uid` header (or explicit `uid` field where the route takes
  one; if both are present they must agree, else 403). This is the
  `resolveUid` binding for EandE. A uid claimed without the service
  token is never trusted.
- **Signed VID cookie** (`endgo_vid=<vid>.<hmac>`, secret
  `ENDGO_VID_SECRET`): the `resolveVid` binding. VID-scoped EandE
  endpoints and VID entitlement reads fail closed without a valid
  signature. Recovery (`POST /eande/recover`) additionally requires
  the service-token uid, so linking a visitor's purchases to an
  account is always an authenticated host action plus proof of the
  visitor cookie.
- **Paddle webhook secret(s)** (`PADDLE_WEBHOOK_SECRETS`,
  comma-separated rotation list): signature verification only; a
  forged/replayed/duplicate webhook grants nothing twice (ledger
  dedupe + derivation replay-safety).

Configuration (vars are non-secret; secrets via `wrangler secret put`
or `.dev.vars` locally — placeholders only in the repo):

- Vars: `PADDLE_ENVIRONMENT` (`sandbox`|`live`, explicit, no default),
  `PADDLE_CLIENT_TOKEN` (publishable; `test_…` sandbox / `live_…`
  live — prefix must match environment), `ENDGO_CATALOG_JSON` (array of
  catalog items; placeholder `pri_…` IDs fail catalog validation),
  `ENDGO_PAST_DUE_POLICY` (`revoke`|`grace`, policy field),
  `ENDGO_ENTITLEMENT_CACHE_TTL_SEC` (policy field, `0` disables),
  `ENDGO_VID_LIFETIME_SEC` (policy field, default/ceiling 400 days).
- Secrets: `PADDLE_API_KEY` (`pdl_sdbx_…`/`pdl_live_…` prefix, when
  present, must match environment), `PADDLE_WEBHOOK_SECRETS`,
  `ENDGO_SERVICE_TOKEN`, `ENDGO_VID_SECRET`. Placeholder-looking or
  short (<16 chars) secret values are config errors.
- Bindings: `DB` (D1, required), `ENTITLEMENT_CACHE` (KV, optional).

Cross-environment guards are deliberate: a sandbox client token with
`PADDLE_ENVIRONMENT=live` (or a live API key in sandbox) is a config
error, not a silent wrong-environment charge.

### 3.4 Example imports

The example imports relative paths (`../../../src/...`), like
`examples/deployment/`, so it typechecks and tests against this
checkout with no install step. A published-package consumer swaps those
for `endgo/commerce`, `endgo/commerce/paddle`,
`endgo/commerce/cloudflare`, `endgo/EandE`, `endgo` — the README shows
the mapping. Wrangler bundles either way; the relative form is what is
verified here.

## 4. Security invariants

- Webhooks are the only grant/revoke path; browser checkout events are
  UX hints. Unknown price IDs and amount mismatches grant nothing
  (derivation, already true; pinned again through the Worker).
- Agents never hold payment credentials; intents are mandate-capped,
  approval above threshold is a separate recorded step, and the Worker
  sets `requireRegisteredMandate: true` (mandates change only via the
  service-token owner action). The approval-threshold mechanism's
  shipped shape is an **unratified default** (see §5).
- Fail closed everywhere: missing secret, typo'd environment,
  placeholder price ID (including in `live`), placeholder secret,
  unsigned VID, wrong service token, uid mismatch — all refuse, none
  fall back to a permissive default.
- No secret or provider ID leakage: `/meta` and error bodies carry
  names/SKUs only; the checkout page carries only publishable values
  (client token, environment, price IDs Paddle.js needs).
- Catalog truth prices intents; client-claimed amounts never price
  anything.

## 5. Shipped defaults awaiting ratification (NOT Matthew's decisions)

- **Past-due immediate revoke** (`ENDGO_PAST_DUE_POLICY=revoke`
  default): a `past_due` subscription grants nothing immediately.
  `grace` (grant until period end) is the policy alternative. Built
  default carried from the commerce slice; Matthew has not ratified
  the shipped value for endGO.
- **Agent approval threshold**: mandate `approvalThresholdMinor`
  semantics (above ⇒ recorded buyer approval before checkout) as built
  in the commerce slice. Unratified.
- **Entitlement cache TTL 60s** (ceiling 3600s) and the
  bounded-staleness acceptance in §3.2. Unratified; `0` disables.
- **Default max quantity per order 100** when a catalog item declares
  no `maxQuantityPerOrder` (the catalog field remains the per-item
  policy knob and may raise or lower it). Unratified.
- **`requireRegisteredMandate: true`** in the Worker (stricter than the
  library's permissive shipped default, which is itself unratified).
- Webhook replay tolerance 300s (existing provider default), VID
  cookie lifetime 400 days (expiry inside the signed value, enforced
  server-side; `ENDGO_VID_LIFETIME_SEC` may narrow it, never widen
  past the 400-day ceiling), service-token uid-assertion shape
  (`x-endgo-uid`). All policy-shaped; none are Matthew's decisions
  until he says so. Configuration over codification: each is a named
  field/var, not buried logic.

## 6. What Matthew must supply to go live

Cloudflare account + `wrangler login`; a D1 database (id into
`wrangler.toml`); optionally a KV namespace; Paddle sandbox (then live)
account with products/prices (real `pri_…` IDs into
`ENDGO_CATALOG_JSON`), client token, API key, and a notification
destination pointing at `https://<worker>/webhooks/paddle` with its
secret; self-chosen `ENDGO_SERVICE_TOKEN` and `ENDGO_VID_SECRET`. The
runbook gives literal commands for each step, sandbox first.

## 7. Honest gaps

- No live Paddle or Cloudflare run (truths 27–28). Paddle payload
  shapes, D1 `meta.changes` semantics, KV TTL behavior, and Paddle.js
  initialization are coded to documented shapes and fake-double tests,
  not observed live.
- The SDEP deployment example is Bun/in-memory; it does **not** deploy
  this Worker. Rollback here is Wrangler's (`wrangler rollback` /
  deployments), not the big hook. Claiming otherwise would be false.
- Derivation replays the full ledger per entitlement read on cache
  miss; fine at v1 scale, a snapshot/index is future work.
- Email claim recovery needs a mailer binding (`ClaimMailer` seam);
  the Worker does not bind one, so email-claim issuance is unavailable
  until the host wires a mailer. VID recovery works without it.
- Refund requests go through EandE policy; no admin UI.
- Anonymous VID minting + consent/usage ingest have no rate limit in
  the Worker: per-VID records are bounded, VID count is not. Put
  Cloudflare rate limiting / WAF in front before exposing `/vid` and
  `/eande/*` publicly (known-issues).
- Cross-isolate concurrent intents fail closed (checkout
  re-evaluation counts reserving intents, so the period cap holds)
  but can refuse each other; within-isolate serialization is the
  composition cache above. A D1 CAS spend reservation is future work.
- Catalog price IDs and webhook secrets carry no environment marker:
  a partial sandbox→live swap (live env/key/token, sandbox catalog +
  webhook secret) cannot be detected from the values. The runbook's
  separate-D1/secrets checklist is the guard; a sandbox purchase
  signed by the sandbox destination would grant in a live deployment
  misconfigured that way.
- A subscription-state event with a missing/invalid `occurred_at`
  sorts before timed events in derivation, so a buyer-less cancel
  with no timestamp cannot revoke a timed activation. Paddle sends
  `occurred_at`; truth 27 verifies the real shape.
- An empty-items subscription-state event is ignored by derivation
  (deliberate guard against partial payloads), so if Paddle ever
  sends empty-items cancel/past_due lifecycle events they would not
  revoke. Truth 27 (live sandbox) should check the real shape.
- No VID-secret rotation list: rotating `ENDGO_VID_SECRET`
  invalidates every outstanding VID cookie (browsers reissue via
  `POST /vid`, losing the old vid link). A rotation list like the
  webhook secrets' is future work.

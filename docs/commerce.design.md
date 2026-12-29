# endGO Commerce — digital commerce core design

Status: design + v1 build contract, written 2026-12-28. Decisions by
Matthew, 2026-12-28 (recorded in the commissioning spec,
`PADDLE-COMMERCE-SPEC.md` v0.2, kept in the workspace outside this repo).
Companion doc: [eande.design.md](./eande.design.md) — endGO/EandE, the
engage & entitle service built on this core.

**The shape in one sentence:** endGO ships a packaged *digital commerce
engagement & entitlement solution* — `endgo/commerce` (provider-abstracted
core), `endgo/commerce/paddle` (first provider), and `endgo/EandE`
(consent-gated engagement + entitlement service) — bringing the proven
MonyTyme engage-and-entitle model (Paddle webhooks → ledger → hot
entitlements, VID→UID identity) into endGO as standard, customizable
integrations. Naming: **endGO** in prose, **`endgo`** as the npm
specifier. Exports: `./commerce`, `./commerce/paddle`, `./EandE`.

Scope is **strictly digital goods and services**: sale, subscription, and
entitlement. Physical goods are out of scope for v1 (see §2.3 — the seam
is named and parked, not built).

## 1. Principles (inherited, non-negotiable)

1. **Webhooks are the only thing that grants or revokes access.** Browser
   checkout events are UX hints, never proof of payment.
2. **The provider is evidence of payment, never the system of record.**
   Entitlement is derived deterministically from our own append-only
   ledger by owner-controlled code. No operator sits inside the trust
   path.
3. **Never trust client amounts.** The catalog is the truth for what a
   SKU is and grants; provider webhook totals are the money record;
   nothing the browser or an agent claims about price is ever read.
4. **Fail closed.** Missing secrets, placeholder provider IDs in live
   mode, unmapped products, mandates that don't cover an intent — all
   refuse or grant nothing, loudly, never silently proceed.
5. **Zero runtime dependencies, portable core.** Web Crypto for
   signature verification, `fetch` behind a seam for provider APIs.
   Nothing in `endgo/commerce` imports a runtime's globals
   ([portability-types.design.md](./portability-types.design.md)).
6. **Standard integration, customizable.** The packaged defaults
   (catalog shape, policies, endpoints) work as-is; every policy knob
   below is explicit configuration, not buried logic.

## 2. Catalog

The catalog is owner-declared data, not provider state. Provider
product/price IDs are *bindings* in the capability-manifest sense:
declare intent in code, bind concrete IDs per environment, fail closed
on unbound SKUs at boot.

```ts
import { defineCatalog } from 'endgo/commerce';

const catalog = defineCatalog([
  {
    sku: 'app.unlimited',            // owner-stable id
    kind: 'digital',                 // 'digital' | 'service' | 'subscription'
    provider: 'paddle',
    providerPriceId: 'pri_…',        // env-bound; placeholder = boot error in live mode
    grants: ['app.pro', 'app.export'],
    agentPurchasable: true,          // default false; opt-in per item (§6)
  },
  {
    sku: 'app.pro.monthly',
    kind: 'subscription',
    provider: 'paddle',
    providerPriceId: 'pri_…',
    grants: ['app.pro'],
    recurring: { interval: 'month' },
  },
]);
```

- `kind: 'digital'` — one-time purchase granting capabilities, lifetime
  or time-boxed (`grantDurationMs` optional).
- `kind: 'service'` — one-time purchase of a service outcome (e.g. a
  credit pack, a review, an activation); grants capabilities the same
  way, distinguished so offers/reporting can tell goods from services.
- `kind: 'subscription'` — recurring price; grants are bounded by
  subscription state (§5.2). Trialing grants by default (policy knob).
- `agentPurchasable` defaults `false`. Agents can only ever propose
  items the owner explicitly opted in (§6).
- `maxQuantityPerOrder` optional per item.
- Prices are **not** catalog truth: display pricing comes from the
  provider (Paddle.js localized pricing), money of record from webhook
  totals. An optional `displayPriceHint` may exist for agent summaries
  but is never used for charging or mandate math — mandate checks use
  provider-confirmed amounts where available, else the intent is
  approval-gated (§6).

### 2.1 Boot validation (fail closed)

`createCommerce` validates the catalog at construction and throws on:
duplicate SKUs; a subscription without `recurring`; grants referencing
empty capability names; a live-mode placeholder provider price ID
(`pri_…`/unset); and the physical-goods rule in §2.3.

### 2.2 Unmapped provider items

A webhook line item whose provider price ID is not in the catalog is
ledger-recorded, **grants nothing**, and is surfaced in audit/admin
reads (the MonyTyme pattern). Mapping it later + replay (§4.3) grants
retroactively — no data is lost by being conservative.

### 2.3 Physical goods: named seam, parked

Paddle is a merchant of record for **digital goods and services only**;
physical products are prohibited by its acceptable-use policy. Matthew's
decision (2026-12-28): that is fine — v1 is digital-only. **Shopify is
the named candidate to handle physical goods later; that work is
parked.** (Not Fourthwall, not Stripe-for-physical.)

Consequences in v1 code:

- The catalog type admits `kind: 'physical'` **only** so boot validation
  can reject it precisely: a physical item bound to `provider: 'paddle'`
  is a **boot error** citing the MoR constraint — fail closed, never a
  checkout that gets the account flagged. A physical item bound to any
  provider in v1 is likewise rejected as unimplemented (parked), so no
  half-built fulfillment path can ship by accident.
- No fulfillment queue, shipping, address collection, or mixed-cart
  splitting in v1. When Shopify lands, it arrives as another provider
  behind the §3 seam sharing the same ledger and entitlement machinery;
  fulfillment state machines get their own design then.

## 3. Provider abstraction

Core logic sees only normalized events. A provider implements:

```ts
interface CommerceProvider {
  readonly id: string;                       // 'paddle' | 'stripe' | …
  createCheckout(input: CheckoutInput): Promise<CheckoutRef>;
  verifyWebhook(rawBody: Uint8Array, headers: Headers): Promise<VerifiedWebhook>;
  normalizeEvent(verified: VerifiedWebhook): NormalizedCommerceEvent[];
  // optional lifecycle seams (EandE §6 uses these):
  cancelSubscription?(providerSubscriptionId: string, opts: { atPeriodEnd: boolean }): Promise<void>;
  requestRefund?(providerTransactionId: string, opts: { amountMinor?: number; reason?: string }): Promise<RefundRef>;
}
```

Normalized events (the only vocabulary the core derives state from):

- `purchase.completed` — provider, provider transaction id, buyer
  identity hints (uid/vid/email/customer id), line items
  (provider price id + quantity), totals, currency, occurred-at.
- `purchase.refunded` / `purchase.disputed` / `purchase.disputeReversed`
- `subscription.stateChanged` — provider subscription id, state
  (`trialing|active|past_due|paused|canceled`), current period end,
  scheduled-cancel flag, line items, identity hints.
- `customer.updated` — identity-link evidence only.

**Provider order (decided 2026-12-28): Paddle first, Stripe a close
second.** `endgo/commerce/paddle` ships in v1. Stripe is documented
here as the second provider — same seam, `endgo/commerce/stripe` when
built — because some sellers want their own merchant account rather
than an MoR. Stripe-for-*physical* is explicitly not the plan (§2.3);
Stripe's role is digital goods/services and subscriptions for sellers
who prefer it. Nothing Stripe-specific may leak into the core: if the
seam can't express it, the seam gets a design revision, not a special
case.

## 4. Ledger

The ledger is the system of record: an **append-only** log of every
verified provider event (raw payload + normalized form), plus intent
and mandate records (§6). Entitlements are a derived view; the ledger
is the truth.

### 4.1 Ingest discipline (thin endpoint)

Verify signature → insert one ledger row → return 200. All processing
happens after the response (or in a drain), outside the provider's
delivery window (Paddle expects 200 within ~5 s and retries for up to
~2 days). Processing is claim-based with backoff; a poison event
dead-letters after N attempts with an audit record, never blocks the
queue. (MonyTyme `processor.ts` pattern, generalized.)

### 4.2 Idempotency and ordering

- Dedupe on provider `event_id` (unique ledger constraint). Duplicate
  delivery → 200, no reprocessing.
- Events can arrive out of order. Per-entity `occurred_at` high-water
  mark: stale events are recorded but not applied. Subscription state
  is always re-derived from the newest known state for that
  subscription; where doubt remains, re-fetch the entity from the
  provider API before applying (evidence over assumption).
- Every handler is idempotent: processing the same event twice yields
  the same entitlements.

### 4.3 Replay

Raw verified payloads are stored, so processing can be re-run from any
point: fix a handler bug (or map a previously unmapped product), replay,
entitlements converge. Replay does not re-verify signature freshness —
verification happened at ingest; stored rows are trusted local evidence.

## 5. Entitlement derivation

Grants are capability rows keyed `ent:{uid}:{capability}` carrying
source (`purchase` | `subscription`, with provider ids), expiry (if
any), and reason — the hot read path, re-derivable from the ledger at
any time. A grant exists iff at least one live source supports it;
revoking one source never removes a capability another source still
grants (**source-scoped revocation**).

### 5.1 One-time digital/service

`none → granted (purchase.completed) → revoked (refund/chargeback) |
expired (time-boxed grant lapses)`. Partial refund: default policy
revokes only at ≥100% cumulative refunded (configurable threshold);
full refund revokes purchase-sourced grants from that transaction only.

### 5.2 Subscriptions

States mirror the provider: `trialing → active → past_due →
(active | canceled)`, `paused → resumed`, `canceled`.

- `active` and `trialing` **grant** (trialing-grants is a policy knob,
  default on).
- `past_due`: **immediate revoke is the default** (MonyTyme's proven
  policy, kept for consistency), configurable to a grace period
  (`pastDueGraceMs`: grant until period end + grace) or
  grant-through-dunning. The policy is named configuration, never
  buried logic.
- Cancel at period end: entitlement follows
  `current_billing_period.ends_at` — access continues to period end,
  then lapses. Immediate cancel revokes now.
- `paused` revokes (resumed re-grants), matching MonyTyme.

### 5.3 Refunds and chargebacks

- Approved refund → revoke that transaction's purchase-sourced grants
  (§5.1). A subscription-transaction refund will also produce a
  subscription cancellation; revocation is idempotent, never
  double-applied.
- Chargeback → immediate source-scoped revoke + buyer flagged
  `disputed`, blocking agent intents until cleared. Chargeback
  reversal → restore grants, clear flag. Paddle as MoR runs the
  dispute process; EandE's refund policy (§7 of the EandE doc) exists
  to keep chargebacks rare.

### 5.4 Identity resolution

Checkout `customData: {vid, uid, order_ref}` round-trips into webhook
`custom_data`. Resolution order (MonyTyme-proven): explicit uid → known
provider customer → known email → known vid → mint fresh id; links are
stored. `custom_data` is untrusted hints: a uid claim that conflicts
with known links goes to a quarantine/audit path, never a silent merge.
Purchase recovery (claiming a purchase made under a vid/email into an
account) is EandE's surface — see eande.design.md §5.

## 6. Purchase intents and agent mandates

Agents never hold payment credentials and never complete payment. The
agent's job ends at a **human-approved checkout**:

1. **Discover** — agent lists catalog items flagged `agentPurchasable`.
2. **Propose** — agent creates a purchase intent
   `{sku, quantity, buyerUid, reason}`; the core checks the buyer's
   mandate; on success it returns a checkout reference (server-created
   provider transaction behind a hosted page) plus a human-readable
   summary (item, total, recurring terms if subscription).
3. **Approve & pay** — the human opens the link and pays (or not).
   Intents expire (short TTL); expired/unpaid intents die quietly in
   the ledger.
4. **Confirm** — the webhook grants entitlement exactly as for a
   human-initiated purchase; the agent polls intent status:
   `pending → paid → granted | expired | refunded`.

**Mandate** (per buyer, granted by the human in advance, revocable,
stored in the ledger DB):

```ts
type AgentMandate = {
  agentId: string;
  buyerUid: string;
  maxPerPurchaseMinor: number;     // hard cap per intent
  maxPerPeriodMinor: number;       // rolling-period cap
  periodMs: number;
  allowedSkus?: string[];          // allowlist; absent = all agentPurchasable
  allowRecurring: boolean;         // subscriptions need explicit opt-in
  maxRecurringMinor?: number;
  approvalThresholdMinor: number;  // above this, per-purchase human approval
  expiresAt: number;
};
```

- Intent creation outside the mandate is **refused before any checkout
  exists** (fail closed): over cap, non-allowlisted SKU, expired or
  revoked mandate, recurring without `allowRecurring`, disputed buyer.
- **Approval threshold** (built default, awaiting Matthew's
  ratification): mandate + per-purchase human approval above
  `approvalThresholdMinor`. Below the
  threshold the mandate itself is the pre-approval; above it, the human
  taps approve on the specific intent before the checkout link
  activates. The threshold is the owner's knob, including `0`
  (approve everything) — but the mechanism always exists.
- Every intent, approval, and outcome is audit-logged with agent
  identity. A compromised agent is capped by its mandate, not by trust.
- **Persistence + re-evaluation (adversarial-review hardening):**
  mandates, intents, and approvals persist in the commerce store.
  Period spend derives from persisted intents plus the purchase
  ledger, never from a caller-supplied total (a caller value may only
  raise the floor). Approval above the threshold is a separate
  recorded step by the mandate owner — never the requesting agent,
  never a same-call parameter — and checkout re-evaluates the stored
  intent against the stored mandate (revocation/expiry/caps/price/
  disputed/approval), so caller-fabricated objects cannot mint a
  checkout. Mandate terms change only via the owner action
  (`registerMandate`); differing caller terms refuse as
  `mandate_mismatch`, and `requireRegisteredMandate` refuses
  first-seen mandates outright. Mandate numbers must be finite and a
  mandate currency, when set, must match the catalog currency.
- Mandate creation/modification and refund issuance are **human-only**
  surfaces, never exposed to agents. MCP projection of the agent
  operations (`commerce.catalog.list`, `commerce.intent.create`,
  `commerce.intent.status`, `commerce.entitlements.list`) follows the
  `endgo/mcp` catalog seam with per-caller discovery filtering
  (hidden = uncallable); wire protocol remains gated on meta-MCP
  D1–D9 — this doc fixes operation shapes only.

## 7. Storage seam

The core depends on a narrow storage interface, cloudC-shaped
([cloudC](../src/cloudC.ts) abstractions; declared in the capability
manifest, boot fails closed if unmet):

```ts
interface CommerceStore {
  appendLedger(entry: LedgerEntry): Promise<{ inserted: boolean }>; // dedupe on event_id
  claimUnprocessed(limit: number): Promise<LedgerEntry[]>;
  markProcessed(eventId: string, outcome: ProcessOutcome): Promise<void>;
  putGrant(grant: Grant): Promise<void>;
  removeGrantsBySource(sourceId: string): Promise<void>;
  getGrants(uid: string): Promise<Grant[]>;
  putIntent / getIntent / updateIntentStatus …
  putMandate / getMandates(buyerUid) …
  linkIdentity / resolveIdentity …
}
```

- **In-memory reference implementation** ships in v1 (tests, demos,
  single-process land deployments) — same semantics, no durability
  promises, labeled as such.
- Production bindings (cloudC database: D1 on Cloudflare, SQLite on
  land/cloudland; entitlement hot reads on cloudC cache/KV under
  `ent:{uid}:{capability}`) are deployment wiring, declared via
  `ENDGO_BIND_*`; env links/narrows, never widens
  ([capability-manifest.design.md](./capability-manifest.design.md)).
- Sandbox vs live is a binding (keys + environment), not a code branch.

## 8. Paddle provider (`endgo/commerce/paddle`)

```ts
import { createPaddleProvider, paddleWebhookHandler } from 'endgo/commerce/paddle';

const paddle = createPaddleProvider({
  apiKey,                    // server-side only; never reaches browser/agent
  webhookSecrets: [...],     // list = rotation window (§8.3)
  environment: 'sandbox' | 'live',
  fetch: fetchSeam,          // injectable; default global fetch
});
```

### 8.1 Checkout

- **Paddle.js** (browser): client-side token (public by design),
  overlay by default, inline where page design wants it.
  `Paddle.Checkout.open({items:[{priceId, quantity}], customer:{email},
  customData:{vid, uid, order_ref}})`. The camelCase `customData` in
  Paddle.js vs `custom_data` in API/webhooks is a known silent-failure
  footgun — pinned by tests. `custom_data` carries opaque IDs only
  (`vid`, `uid`, `order_ref`, `agent_id`), never secrets or personal
  data beyond IDs.
- **Server-created transactions** for anything price-sensitive or
  agent-initiated: backend creates the transaction via the Paddle API
  (through the fetch seam) with `custom_data` set at creation, then
  checkout opens by `transactionId`. Renewals copy custom data onto
  subscription transactions.
- Browser `checkout.completed` → "confirming…" UX + entitlement poll;
  access flips only when the webhook lands.

### 8.2 Webhook endpoint (thin)

`paddleWebhookHandler(commerce)` returns an endGO endpoint handler:
read **raw body bytes** (`request.raw`, before any parsing — pinned in
the endpoint contract and tests) → verify → ledger insert → 200.
Processing drains afterwards (§4.1).

### 8.3 Signature verification

- Header `Paddle-Signature: ts=<unix>;h1=<hex>`; `h1` is hex
  HMAC-SHA256 keyed with the notification-destination secret over
  `{ts}:{raw_body}` — raw bytes exactly as received; JSON parsed only
  after verification. Web Crypto, no SDK.
- Constant-time comparison. **Rotation:** multiple `h1` values in the
  header and/or a list of configured secrets — any match passes
  (MonyTyme's comma-separated `PADDLE_WEBHOOK_SECRETS` pattern).
- **Replay guard:** signature always verified; `ts` freshness enforced
  with a configurable tolerance (default 5 minutes, surviving clock
  skew; Paddle's SDK default of 5 s is too tight for a ledger-first
  design that must accept Paddle's own retries) *combined with*
  `event_id` dedupe — a genuine retry carries a fresh `ts`, a captured
  replay carries a stale `ts` and a known `event_id`.
- Bad signature → 400, payload not stored, audit counter incremented.
  Missing secret config → boot error. No "skip verification in dev"
  without an explicit, loudly-logged sandbox flag.

### 8.4 Events consumed

`transaction.completed/paid/payment_failed/past_due`,
`subscription.created/activated/trialing/updated/past_due/paused/
resumed/canceled`, `customer.created/updated`,
`adjustment.created/updated` (adjustments carry refunds and
chargebacks — `action: refund|chargeback|chargeback_warning|
chargeback_reverse|…`; Paddle Billing has no separate `dispute.*`).
Unknown types: ledger-recorded, ignored, counted.

## 9. Security invariants

- Secrets via env/vault only; sandbox and live keys separated; boot
  fails closed on missing/placeholder values in live mode. The Paddle
  API key never reaches browser or agent; the client-side token is
  public by design.
- **Never trust client amounts** (§1.3): catalog decides what a SKU
  grants, webhook totals are the money record, mandate math uses
  provider-confirmed amounts or approval-gates the intent.
- Webhook endpoint: signature-verified, size-capped body, no auth
  bypass. Admin/ledger reads behind bearer auth + audit.
- `custom_data` is untrusted hints (§5.4); identity conflicts
  quarantine, never silently merge.
- Mandates: least-privilege, expiring, revocable; intent creation
  rate-limited per agent; disputed buyers blocked (§5.3).
- PII minimization: the ledger stores what entitlement/audit need;
  no card data ever touches endGO (PCI scope stays with providers).

## 10. Public API (v1 contract)

```ts
// endgo/commerce
defineCatalog(items: CatalogItem[]): Catalog
createCommerce(config: {
  catalog: Catalog;
  providers: CommerceProvider[];
  store: CommerceStore;              // in-memory reference provided
  policies?: CommercePolicies;       // pastDue, trialing, partialRefund, …
}): Commerce
// Commerce: handleVerifiedEvent, entitlementsFor(uid), checkEntitlement(uid, capability),
//           createIntent, intentStatus, replay, audit reads

// endgo/commerce/paddle
createPaddleProvider(config): CommerceProvider
paddleWebhookHandler(commerce): EndpointHandler

// endgo/EandE — see eande.design.md
createEandE(config): EandE
```

Entitlement changes emit unified events
(`commerce.entitlement.granted` / `.revoked`) other endpoints and
agents can subscribe to; dispute flags feed the Guard's suspect-account
machinery ([zero-trust.design.md](./zero-trust.design.md)).

## 11. Test expectations

Docs → tests → code, per Matthew's order. Minimum suite:

1. **Signature fixtures:** known-vector HMAC, raw-body trap
   (re-serialized JSON must fail), rotation (multiple `h1`, multiple
   secrets), stale `ts`, malformed header, missing-secret boot failure.
2. **Idempotency/ordering:** duplicate `event_id`, out-of-order
   subscription events, `created` after `updated`, replay convergence
   (process twice = same entitlements), poison-event dead-letter.
3. **State machines:** every §5 transition — trialing/active grant,
   past_due default revoke + grace configuration, period-end vs
   immediate cancel, paused/resumed, partial vs full refund,
   chargeback + reversal, source-scoped revoke (second source keeps
   the capability), unmapped price grants nothing, physical-on-Paddle
   catalog rejected at boot.
4. **Agent flow:** mandate caps (per-purchase, per-period, allowlist,
   expiry, revocation), approval threshold both sides, recurring
   requires `allowRecurring`, intent expiry, disputed buyer blocked,
   hidden MCP ops uncallable.
5. **Checkout contract:** `customData` spelling pinned, server-created
   transaction carries `custom_data`, browser completion alone grants
   nothing, client-claimed amounts ignored.
6. **endGO testing endGO:** suite cases in the test-suite app (webhook
   simulator signing fixtures with a test secret; manifest as oracle
   for platform skips), runnable by agent tool call and webpage alike.
7. **Sandbox E2E** (manual/gated runbook, not CI): Paddle sandbox
   checkout → webhook → entitlement flips.

## 12. Parked / not v1 (honest list)

- **Physical goods via Shopify** — named, parked (§2.3). No fulfillment,
  shipping, addresses, or mixed carts.
- **Stripe provider** — documented second (§3), not built in v1.
- Marketplaces/multi-vendor splits (also Paddle-prohibited), crypto,
  in-person payments, our own card handling, our own digital tax
  calculation (the MoR's job).
- MCP wire protocol (gated on meta-MCP D1–D9; operation shapes only).
- Fastly as a webhook target (adapter exists; CLI build/deploy
  unverified — not a v1 target).
- Production cloudC store bindings beyond the in-memory reference are
  deployment wiring; the seam and semantics are v1, each binding is
  verified when a deployment adopts it.

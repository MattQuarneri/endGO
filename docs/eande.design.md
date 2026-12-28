# endGO/EandE — engage & entitle service design

Status: design + v1 build contract, written 2026-12-28. Decisions by
Matthew, 2026-12-28. Companion doc:
[commerce.design.md](./commerce.design.md) — the digital commerce core
this service is built on.

**EandE = engage & entitle.** It is the packaged service layer that
brings the MonyTyme engage-and-entitle model to endGO: consent-gated
visitor tracking and analytics, deterministic offers, ledgered
entitlement/purchase checks, purchase recovery, subscription
initiate/cancel, and a refund flow tuned to minimize chargebacks —
sitting on `endgo/commerce` (catalog, ledger, provider seam; Paddle
first, Stripe second) so an endGO app gets the whole digital-commerce
engagement & entitlement solution as a standard, customizable
integration instead of re-deriving it per project.

Naming: **endGO** in prose, **`endgo`** as the npm specifier; the
export is `./EandE`. Scope is strictly digital goods/services
(commerce.design.md §2.3 — physical via Shopify is named and parked).

```ts
import { createEandE } from 'endgo/EandE';

const eande = createEandE({
  commerce,                 // a createCommerce() instance
  consent: { /* §2 */ },
  offers: [ /* §4 rules */ ],
  refunds: { /* §7 policy */ },
});
```

## 1. What EandE owns vs what commerce owns

| Concern | Owner |
| --- | --- |
| Catalog, providers, webhook verification, ledger, entitlement derivation, mandates/intents | `endgo/commerce` |
| Visitor identity (VID), consent state, usage ingest, offers, entitlement *checks* as a service surface, purchase recovery, subscription initiate/cancel UX, refund requests/policy | `endgo/EandE` |

EandE never grants or revokes entitlement directly. It reads derived
entitlements and asks commerce/providers to act (create intent, cancel
subscription, request refund); state changes still arrive only via
verified webhooks into the ledger. That separation is the security
story: engagement data can be wrong without money or access being
wrong.

## 2. Consent-gated visitor tracking

- Each visitor gets an opaque **VID** (visitor id), issued server-side,
  carried in a first-party cookie or explicit header. The VID is the
  pre-account identity that checkout `customData` round-trips
  (commerce.design.md §5.4), so a purchase made before signup is
  recoverable later (§5).
- **Consent is a server-side gate, not a client promise.** Tracking
  events are accepted only when a recorded consent state for that VID
  permits the event's category (e.g. `analytics`, `offers`). No
  consent record → event dropped (counted, not stored). Consent
  withdrawal stops ingest immediately and schedules deletion of that
  VID's engagement data (ledger/entitlement records are commerce
  records, retained per §8 — consent governs *tracking*, not proof of
  purchase).
- **PII minimization:** engagement events carry VID + event name +
  bounded properties (§3). No email, name, or free-form payloads in
  tracking events; identity linkage (VID↔UID↔email) lives only in the
  commerce identity store, joined at read time for the owner's own
  analytics, never shipped to third parties by EandE. No third-party
  trackers are embedded by this package — engagement data stays in the
  owner's store. (User empowerment is the differentiator: the visitor
  can see and revoke what is tracked.)
- Consent state is itself an auditable record: `{vid, category,
  granted|withdrawn, at, source}`. Implemented categories are
  `tracking` (usage-ingest gate) and `personalization` (usage-based
  offers); the boolean form sets both.
- **Mounted VID endpoints fail closed** without a `resolveVid`
  binding (the host's signed VID cookie/token verification seam):
  consent/usage/offers-with-vid/VID-recovery return 401, and a vid
  claimed in the body/query that does not match the resolved vid is
  refused. Request bodies are capped (content-length + streaming).

## 3. Bounded usage ingest

Usage events (feature use, quota consumption, engagement signals) are
accepted through one ingest path with hard bounds, because an unbounded
analytics endpoint is a denial-of-service and storage-cost hole:

- Per-event: name allowlist (owner-declared), property count/size caps,
  total payload cap. Unknown event names are dropped and counted.
- Per-VID and per-IP rate limits; batch size cap; server assigns
  timestamps (client clocks are hints at most).
- Ingest is **append-only and lossy-tolerant**: under pressure, shed
  engagement events before ever shedding commerce webhooks — they are
  different endpoints with different guarantees, deliberately.
- Aggregates (counts per VID/UID per window) are derived views, like
  entitlements: rebuildable from the raw event log within its retention
  window.

## 4. Offers

Offers are **deterministic and explainable** — rules over facts the
owner can inspect, not a black-box recommender:

```ts
{
  id: 'pro-trial-for-power-users',
  when: { usage: { event: 'export.used', atLeast: 3, withinMs: … },
          lacksEntitlement: 'app.pro' },
  offer: { sku: 'app.pro.monthly', trialDays: 14 },
  explain: 'You exported 3 times this week; Pro removes the limit.',
}
```

- Evaluation inputs: consent-gated usage aggregates, current
  entitlements, catalog. Same inputs → same offers, every time; each
  returned offer carries its `explain` string and the rule id, so the
  UI (and an auditor) can say *why* this visitor saw this offer.
- An offer is a pointer to a catalog SKU plus presentation terms
  (trial, introductory framing). It **never changes price truth**:
  charging still goes through provider checkout at catalog/provider
  prices; a discount exists only if the provider price/discount
  mechanism backs it. Offers cannot invent amounts (commerce invariant:
  never trust client amounts — offers included).
- Offer impressions/clicks are ordinary consent-gated usage events.
  Sponsored or paid placement, if ever added, must be labeled and must
  never boost ranking silently — not v1.

## 5. Entitlement checks and purchase recovery

### 5.1 Checks (the hot path)

```ts
await eande.checkEntitlement(uid, 'app.pro')   // → { granted, sources, expiresAt? }
await eande.listEntitlements(uid)              // → Grant[]
await eande.listPurchases(uid)                 // → ledger-derived purchase history
```

Reads hit the derived grant store (`ent:{uid}:{capability}`), never the
provider. A check answers from ledger-derived state only — if the
webhook hasn't landed, the answer is honestly "not yet", and the
checkout UX polls (commerce.design.md §8.1).

### 5.2 Purchase recovery (VID → UID)

The MonyTyme flow, packaged: someone buys as a visitor (VID in
`customData`, email at checkout), later creates an account (UID), and
must get their purchase without a support ticket.

1. **Automatic link:** if the checkout carried a UID, or the account
   email matches a known purchase email, identity links are recorded
   and grants re-derive under the UID (replay-safe).
2. **Email claim token:** otherwise, the buyer requests recovery by
   email; EandE issues a single-use, short-TTL claim token through the
   owner's mail seam (EandE defines the token contract; transport is
   the app's — e.g. the CloudLander email service). Redeeming the token
   while authenticated links the purchase identity to the UID.
3. **Conflict rule:** a purchase identity already linked to a different
   UID is never silently re-linked — recovery refuses and surfaces an
   audit record for the owner. Grants bind to resolved identity;
   conflicts quarantine (commerce.design.md §5.4).

Claim tokens are hashed at rest, single-use, rate-limited per email and
per IP, and reveal nothing about whether a purchase exists for an email
(uniform response either way).

## 6. Subscription initiate / cancel

- **Initiate:** EandE creates a commerce purchase intent for a
  subscription SKU (human flow, or agent flow under mandate —
  commerce.design.md §6) and returns the provider checkout reference.
  The subscription exists only when the webhook says so.
- **Cancel:** authenticated owner request → provider seam
  `cancelSubscription(id, { atPeriodEnd })`. **Default is cancel at
  period end** (access continues to `current_billing_period.ends_at`);
  immediate cancel is an explicit option. EandE records the request;
  entitlement changes when the provider's `subscription.*` webhook
  lands — EandE never pre-revokes on its own say-so. If the provider
  call fails, the user is told it failed; no phantom "canceled" state.
- Payment-method updates and invoices stay in the provider's customer
  portal (Paddle as MoR issues invoices); EandE links out, never
  builds card UI.

## 7. Refund flow and chargeback minimization

Chargebacks cost fees, standing with the MoR, and the customer. The
policy goal: **make the legitimate refund easier than the chargeback.**

- **Self-service refund request** for eligible purchases: authenticated
  buyer (or claim-token holder) requests a refund within the owner's
  policy window (default: full refund within 14 days for digital
  goods, configurable per SKU/kind; subscriptions refund the current
  period per policy and cancel). Eligible → EandE calls the provider
  seam `requestRefund`; the adjustment webhook revokes grants
  source-scoped (commerce.design.md §5.3). Ineligible (outside window,
  already refunded, disputed) → clear refusal with the reason and a
  human contact path, never a dead end.
- **Fast, visible state:** refund requested/approved/settled states are
  shown from ledger state; the buyer is notified via the mail seam at
  each transition. Silence is what turns refunds into chargebacks.
- **Chargeback warning handling:** provider `chargeback_warning`
  adjustments surface immediately in audit/admin reads with the buyer,
  transaction, and a recommended action (refund now to avert the
  chargeback where policy allows).
- **Abuse bounds:** refund velocity limits per buyer/VID, repeat-refund
  flagging, and agent-initiated purchases refundable only by the human
  buyer — agents can never request refunds (human-only surface, like
  mandates). Refund policy defaults are owner configuration; the
  mechanism (request → provider → webhook → revoke) is fixed.
- Every refund decision (granted/refused, by policy or by owner
  override) is audit-logged with its reason.

## 8. Endpoints and programmatic API

EandE exposes ordinary endGO endpoints (one declaration, HTTP + MCP
projection where appropriate) and the same operations programmatically:

| Operation | Endpoint | Notes |
| --- | --- | --- |
| Record consent | `POST /eande/consent` | VID issued/returned; auditable |
| Ingest usage | `POST /eande/events` | consent-gated, bounded (§3) |
| Get offers | `GET /eande/offers` | deterministic, explained (§4) |
| Check entitlement | `GET /eande/entitlements/:capability` | own identity only |
| List entitlements/purchases | `GET /eande/entitlements`, `GET /eande/purchases` | own identity only |
| Start recovery | `POST /eande/recovery` | uniform response (§5.2) |
| Redeem claim | `POST /eande/recovery/redeem` | authenticated |
| Initiate subscription | `POST /eande/subscriptions` | returns checkout ref |
| Cancel subscription | `POST /eande/subscriptions/:id/cancel` | period-end default |
| Request refund | `POST /eande/purchases/:id/refund` | policy-checked (§7) |

Programmatic API mirrors these: `createEandE(config)` →
`{ recordConsent, ingest, offersFor, checkEntitlement,
listEntitlements, listPurchases, startRecovery, redeemClaim,
initiateSubscription, cancelSubscription, requestRefund, endpoints }`,
where `endpoints` is the mountable endpoint set. Agent-visible MCP
operations are the commerce ones (commerce.design.md §6) plus
read-only entitlement checks for the agent's own buyer; consent,
recovery, refund, and mandate surfaces are human-only and hidden from
agent discovery (hidden = uncallable).

## 9. Privacy and security invariants

- No tracking without recorded consent; withdrawal stops ingest and
  deletes engagement data for that VID. Commerce ledger records are
  retained as proof of purchase (owner-configured retention; export/
  delete handling must account for the MoR holding its own records).
- PII minimization everywhere: VIDs are opaque, tracking events carry
  no direct identifiers, identity joins stay in the owner's store, no
  third-party trackers embedded.
- EandE cannot grant access: entitlement state changes only via
  verified provider webhooks into the commerce ledger (§1).
- Claim tokens hashed at rest, single-use, short TTL, rate-limited,
  enumeration-safe responses.
- Refund/cancel/recovery actions require authenticated ownership of
  the purchase identity; every action audit-logged.
- Ingest bounds (§3) are security controls, not tuning: caps and
  allowlists fail closed (drop + count), never buffer unboundedly.

## 10. Test expectations

1. **Consent gate:** no consent → dropped+counted; per-category
   consent; withdrawal stops ingest and deletes engagement data;
   commerce records survive withdrawal.
2. **Ingest bounds:** unknown event names, oversized payloads/property
   counts, rate limits, batch caps — all drop-and-count, never crash
   or store.
3. **Offers:** determinism (same facts → same offers), explain strings
   present, entitled users not offered what they own, offers never
   alter charged amounts.
4. **Recovery:** VID purchase claimed into UID (automatic + token
   paths), token single-use/expiry/replay rejection, enumeration-safe
   responses, conflicting-UID link refused + audited.
5. **Subscription lifecycle:** initiate → webhook grants; cancel at
   period end keeps access until period end; immediate cancel
   revokes; provider failure surfaces honestly, no phantom state.
6. **Refunds:** in-window self-service refund revokes source-scoped;
   out-of-window refusal with reason; partial-refund policy;
   chargeback-warning surfacing; velocity limits; agents cannot
   request refunds.
7. **Checks:** entitlement check reflects ledger state only (browser
   checkout completion alone grants nothing — pinned here too).

## 11. Parked / not v1 (honest list)

- Physical-goods engagement/fulfillment (Shopify seam — named, parked;
  commerce.design.md §2.3).
- Stripe-backed EandE (arrives with the Stripe provider; EandE is
  provider-agnostic by construction).
- ML/personalized recommendations, sponsored offers, A/B testing
  framework — deterministic rules only in v1.
- Cross-device identity graphs, third-party analytics exporters,
  advertising integrations — deliberately absent, not merely deferred.
- Notification transports beyond the mail seam contract.

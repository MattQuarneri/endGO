/**
 * endGO digital commerce — provider seam, purchase intents, and agent
 * mandates.
 *
 * Agents never hold payment credentials and never complete payment.
 * An agent proposes a purchase intent under a human-granted spending
 * mandate (caps, SKU allowlist, expiry, recurring opt-in); the core
 * checks the mandate deterministically, prices from catalog truth,
 * and returns a human-approved checkout via the provider seam. Above
 * the mandate's approval threshold, no checkout exists until the
 * buyer approves. A compromised agent is capped by its mandate, not
 * by trust.
 *
 * Mandate safety shape (adversarial-review hardened):
 *  - Mandates and intents are persisted in the commerce store. Period
 *    spend is derived from persisted intents plus the purchase ledger,
 *    never from a caller-supplied total (a caller value may only raise
 *    the floor, never lower derived spend).
 *  - Approval is a separate recorded step (`approveIntent` in
 *    `createCommerce`): the approver must be the mandate owner
 *    (buyerUid) and must not be the requesting agent. There is no
 *    same-call self-approval parameter.
 *  - Checkout re-evaluates the stored intent against the stored
 *    mandate (revocation, expiry, caps, catalog price, disputed,
 *    approval record). A caller-fabricated intent/mandate object
 *    cannot mint a checkout.
 *  - Mandate numbers must be finite; a mandate currency, when set,
 *    must match the catalog item currency.
 *
 * Provider seam: Paddle ships first (`endgo/commerce/paddle`). Stripe
 * is the second provider — seam documented here, no implementation in
 * v1. Shopify is parked for physical goods — seam documented, no fake
 * implementation; checkout against a parked provider fails closed.
 */
import {
  CommerceError,
  DEFAULT_MAX_QUANTITY_PER_ORDER,
  type Catalog,
  type CatalogItem,
  type CatalogKind,
  type CommerceProviderId,
} from './catalog.js';
import {
  effectiveOccurredAt,
  resolveBuyerUid,
  type CommerceStore,
  type IdentityLinks,
} from './ledger.js';

export interface CheckoutRequest {
  item: CatalogItem;
  quantity: number;
  buyerUid: string;
  buyerVid?: string;
  buyerEmail?: string;
  /** Opaque correlation ids round-tripped through provider custom data. */
  customData: Readonly<Record<string, string>>;
}

export interface CheckoutResult {
  provider: CommerceProviderId;
  /** Hosted checkout URL for the human to approve and pay, when the provider offers one. */
  checkoutUrl?: string;
  /** Provider transaction/checkout id (e.g. Paddle transaction id for Paddle.js open). */
  transactionId?: string;
  /** Client-side checkout configuration (e.g. Paddle.js open options). */
  clientConfig?: Readonly<Record<string, unknown>>;
}

/**
 * The provider seam. Core logic sees only this interface plus
 * normalized ledger events; provider specifics live behind it.
 */
export interface CommerceProvider {
  readonly id: CommerceProviderId;
  createCheckout(request: CheckoutRequest): Promise<CheckoutResult>;
  cancelSubscription?(subscriptionId: string): Promise<void>;
  refundPurchase?(sourceId: string, amountMinor?: number): Promise<void>;
}

/**
 * Stripe seam (second provider, documented only in v1): a Stripe
 * implementation would create Checkout Sessions server-side, verify
 * `Stripe-Signature` webhooks into the same normalized ledger events,
 * and support physical goods under the owner's merchant account.
 * Until it ships, constructing one fails closed rather than faking it.
 */
export interface StripeCommerceProvider extends CommerceProvider {
  readonly id: 'stripe';
}

/**
 * Shopify seam (parked for physical goods, Matthew 2026-12-28): a
 * Shopify implementation would own physical catalog/checkout/
 * fulfillment while sharing this ledger and entitlement derivation
 * for digital grants. Parked means documented, not simulated.
 */
export interface ShopifyCommerceProvider extends CommerceProvider {
  readonly id: 'shopify';
}

export function parkedProvider(id: 'stripe' | 'shopify'): CommerceProvider {
  const refuse = (): never => {
    throw new CommerceError(
      'provider_parked',
      `${id} provider is a documented seam only in v1 (Paddle first); refusing to fake checkout`,
    );
  };
  return Object.freeze({ id, createCheckout: async () => refuse() });
}

export interface AgentMandate {
  id: string;
  agentId: string;
  buyerUid: string;
  maxPerPurchaseMinor: number;
  maxPerPeriodMinor: number;
  periodMs: number;
  /** SKU allowlist; absent means any agentPurchasable SKU. */
  allowedSkus?: readonly string[];
  allowedKinds?: readonly CatalogKind[];
  /** Subscriptions require explicit recurring opt-in. */
  allowRecurring: boolean;
  /** Above this amount, the buyer must approve before checkout exists. */
  approvalThresholdMinor: number;
  expiresAt: number;
  revoked?: boolean;
  /**
   * Mandate currency (ISO 4217). When set, intents in any other
   * currency are refused and period spend is counted in this currency
   * only. Strongly recommended: caps are meaningless across currencies.
   */
  currency?: string;
}

export type IntentStatus =
  | 'awaiting_approval'
  | 'ready'
  | 'checkout_pending'
  | 'refused'
  | 'expired';

export interface PurchaseIntent {
  id: string;
  mandateId: string;
  agentId: string;
  buyerUid: string;
  buyerVid?: string;
  sku: string;
  quantity: number;
  /** Catalog-truth total. Client-supplied amounts are never trusted. */
  amountMinor: number;
  currency: string;
  recurring: boolean;
  status: IntentStatus;
  reason?: string;
  checkout?: CheckoutResult;
  createdAt: number;
  expiresAt: number;
}

/** A recorded buyer approval for one intent (separate step, auditable). */
export interface IntentApproval {
  intentId: string;
  approvedByUid: string;
  at: number;
}

export interface IntentRequest {
  sku: string;
  quantity?: number;
  reason?: string;
  /** If a client claims an amount, it must match catalog truth or the intent is refused. */
  claimedAmountMinor?: number;
  buyerVid?: string;
  buyerEmail?: string;
}

export const MANDATES_COLLECTION = 'commerce:mandates';
export const INTENTS_COLLECTION = 'commerce:intents';
export const INTENT_APPROVALS_COLLECTION = 'commerce:intent-approvals';

const INTENT_TTL_MS = 30 * 60 * 1000;

/**
 * Validate mandate shape. Returns a refusal reason, or undefined when
 * the mandate is usable. All numbers must be finite — NaN/Infinity
 * caps must never compare their way past a check.
 */
export function validateMandate(mandate: AgentMandate): string | undefined {
  if (!mandate || typeof mandate !== 'object') return 'mandate_invalid';
  if (!mandate.id || !mandate.agentId || !mandate.buyerUid) return 'mandate_invalid';
  const numbers: [number, number][] = [
    [mandate.maxPerPurchaseMinor, 0],
    [mandate.maxPerPeriodMinor, 0],
    [mandate.periodMs, 1],
    [mandate.approvalThresholdMinor, 0],
    [mandate.expiresAt, 0],
  ];
  for (const [value, min] of numbers) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
      return 'mandate_invalid';
    }
  }
  if (mandate.currency !== undefined && !/^[A-Z]{3}$/.test(mandate.currency)) {
    return 'mandate_invalid';
  }
  if (mandate.allowedSkus !== undefined && !Array.isArray(mandate.allowedSkus)) {
    return 'mandate_invalid';
  }
  if (mandate.allowedKinds !== undefined && !Array.isArray(mandate.allowedKinds)) {
    return 'mandate_invalid';
  }
  return undefined;
}

function refused(
  base: Omit<PurchaseIntent, 'status' | 'reason'>,
  reason: string,
): PurchaseIntent {
  return Object.freeze({ ...base, status: 'refused' as const, reason });
}

/**
 * Evaluate an intent against a mandate without creating checkout.
 * Pure and deterministic: same catalog + mandate + spend + clock,
 * same verdict. `spentInPeriodMinor` must be the store-derived total
 * (see computeMandateSpendMinor); this pure function only compares.
 */
export function evaluateIntent(
  catalog: Catalog,
  mandate: AgentMandate,
  request: IntentRequest,
  options: { now?: number; spentInPeriodMinor?: number; intentId: string; disputed?: boolean },
): PurchaseIntent {
  const now = options.now ?? Date.now();
  const item = catalog.bySku(request.sku);
  const quantity = request.quantity ?? 1;
  const quantityForAmount =
    Number.isInteger(quantity) && quantity > 0 ? quantity : 0;
  const base = {
    id: options.intentId,
    mandateId: mandate?.id ?? '',
    agentId: mandate?.agentId ?? '',
    buyerUid: mandate?.buyerUid ?? '',
    ...(request.buyerVid ? { buyerVid: request.buyerVid } : {}),
    sku: request.sku,
    quantity,
    amountMinor: item ? item.priceMinor * quantityForAmount : 0,
    currency: item?.currency ?? mandate?.currency ?? 'USD',
    recurring: item?.kind === 'subscription',
    createdAt: now,
    expiresAt: now + INTENT_TTL_MS,
  };
  if (validateMandate(mandate)) return refused(base, 'mandate_invalid');
  if (
    options.spentInPeriodMinor !== undefined &&
    (!Number.isFinite(options.spentInPeriodMinor) || options.spentInPeriodMinor < 0)
  ) {
    return refused(base, 'bad_spend_input');
  }
  if (mandate.revoked) return refused(base, 'mandate_revoked');
  if (now >= mandate.expiresAt) return refused(base, 'mandate_expired');
  if (options.disputed) return refused(base, 'buyer_disputed');
  if (!item) return refused(base, 'unknown_sku');
  if (mandate.currency !== undefined && mandate.currency !== item.currency) {
    return refused(base, 'currency_mismatch');
  }
  if (!item.agentPurchasable) return refused(base, 'not_agent_purchasable');
  if (!Number.isInteger(quantity) || quantity < 1) return refused(base, 'bad_quantity');
  if (quantity > (item.maxQuantityPerOrder ?? DEFAULT_MAX_QUANTITY_PER_ORDER)) {
    return refused(base, 'quantity_over_limit');
  }
  if (mandate.allowedSkus && !mandate.allowedSkus.includes(item.sku)) {
    return refused(base, 'sku_not_allowed');
  }
  if (mandate.allowedKinds && !mandate.allowedKinds.includes(item.kind)) {
    return refused(base, 'kind_not_allowed');
  }
  if (item.kind === 'subscription' && !mandate.allowRecurring) {
    return refused(base, 'recurring_not_allowed');
  }
  if (
    request.claimedAmountMinor !== undefined &&
    request.claimedAmountMinor !== base.amountMinor
  ) {
    return refused(base, 'amount_mismatch_catalog_truth');
  }
  if (base.amountMinor > mandate.maxPerPurchaseMinor) return refused(base, 'over_per_purchase_cap');
  if ((options.spentInPeriodMinor ?? 0) + base.amountMinor > mandate.maxPerPeriodMinor) {
    return refused(base, 'over_period_cap');
  }
  const status: IntentStatus =
    base.amountMinor > mandate.approvalThresholdMinor ? 'awaiting_approval' : 'ready';
  return Object.freeze({ ...base, status });
}

/**
 * Ledger-derived period spend for a mandate, in one currency:
 * persisted intents that reserved/spent (ready, checkout-pending, or
 * unexpired awaiting-approval) plus completed purchases by the buyer
 * in the ledger that no counted intent already represents (matched by
 * order_ref). Refused/expired intents reserve nothing. This is the
 * only spend figure mandate checks trust.
 */
export async function computeMandateSpendMinor(
  store: CommerceStore,
  mandate: AgentMandate,
  options: { now: number; currency: string; excludeIntentId?: string; links?: IdentityLinks },
): Promise<number> {
  const periodStart = options.now - mandate.periodMs;
  let total = 0;
  const countedIntentIds = new Set<string>();
  for (const { value: intent } of await store.listRecords<PurchaseIntent>(INTENTS_COLLECTION)) {
    if (!intent || intent.mandateId !== mandate.id) continue;
    if (intent.buyerUid !== mandate.buyerUid) continue;
    if (intent.currency !== options.currency) continue;
    if (intent.id === options.excludeIntentId) {
      countedIntentIds.add(intent.id);
      continue;
    }
    if (intent.createdAt < periodStart || intent.createdAt > options.now) continue;
    const reserves =
      intent.status === 'ready' ||
      intent.status === 'checkout_pending' ||
      (intent.status === 'awaiting_approval' && intent.expiresAt > options.now);
    if (!reserves) continue;
    if (!Number.isFinite(intent.amountMinor) || intent.amountMinor <= 0) continue;
    total += intent.amountMinor;
    countedIntentIds.add(intent.id);
  }
  for (const entry of await store.listEvents()) {
    const event = entry.event;
    if (event.type !== 'purchase.completed') continue;
    // Buyer may be identified by uid directly or via vid/email links;
    // conflicting hints count for nobody (quarantine).
    if (resolveBuyerUid(event.buyer, options.links ?? {}).uid !== mandate.buyerUid) continue;
    if (event.currency?.toUpperCase() !== options.currency) continue;
    const at = effectiveOccurredAt(entry);
    if (at < periodStart || at > options.now) continue;
    if (event.buyer.orderRef && countedIntentIds.has(event.buyer.orderRef)) continue;
    if (event.amountMinor === undefined || !Number.isFinite(event.amountMinor)) continue;
    if (event.amountMinor <= 0) continue;
    total += event.amountMinor;
  }
  return total;
}

/**
 * Create checkout for a persisted intent. The store is required: the
 * intent and mandate are re-loaded and re-evaluated from the store, so
 * a caller-fabricated intent (lower amount, different buyer, invented
 * approval) cannot mint a checkout. Above the approval threshold a
 * recorded approval by the mandate owner (never the agent) must exist
 * in the store. Checkout creation is claimed atomically where the
 * store supports CAS, and an intent that already has a checkout
 * returns it instead of creating a second one.
 */
export async function createIntentCheckout(
  catalog: Catalog,
  providers: Readonly<Partial<Record<CommerceProviderId, CommerceProvider>>>,
  intent: PurchaseIntent,
  options: {
    store?: CommerceStore;
    buyerVid?: string;
    buyerEmail?: string;
    now?: number;
    disputed?: boolean;
    links?: IdentityLinks;
  } = {},
): Promise<PurchaseIntent> {
  const store = options.store;
  if (!store) {
    throw new CommerceError(
      'store_required',
      'createIntentCheckout re-evaluates intent+mandate from the commerce store; refusing caller-fabricated checkout',
    );
  }
  const now = options.now ?? Date.now();
  const stored = await store.getRecord<PurchaseIntent>(INTENTS_COLLECTION, intent.id);
  if (!stored) {
    throw new CommerceError('intent_not_found', `intent ${intent.id} is not persisted; refusing checkout`);
  }
  if (
    stored.sku !== intent.sku ||
    stored.quantity !== intent.quantity ||
    stored.amountMinor !== intent.amountMinor ||
    stored.buyerUid !== intent.buyerUid ||
    stored.agentId !== intent.agentId ||
    stored.mandateId !== intent.mandateId ||
    stored.currency !== intent.currency
  ) {
    throw new CommerceError(
      'intent_mismatch',
      'caller intent does not match the persisted intent; refusing checkout',
    );
  }
  if (stored.checkout) return stored;
  if (stored.status === 'refused') return stored;
  if (stored.status === 'checkout_pending') {
    throw new CommerceError('checkout_in_progress', 'checkout creation already claimed for this intent');
  }
  if (now >= stored.expiresAt) {
    const expired = Object.freeze({ ...stored, status: 'expired' as const });
    await store.putRecord(INTENTS_COLLECTION, stored.id, expired);
    return expired;
  }
  const mandate = await store.getRecord<AgentMandate>(MANDATES_COLLECTION, stored.mandateId);
  if (!mandate) {
    throw new CommerceError('mandate_not_found', `mandate ${stored.mandateId} is not persisted; refusing checkout`);
  }
  if (stored.amountMinor > mandate.approvalThresholdMinor) {
    const approval = await store.getRecord<IntentApproval>(
      INTENT_APPROVALS_COLLECTION,
      stored.id,
    );
    if (
      !approval ||
      approval.intentId !== stored.id ||
      approval.approvedByUid !== mandate.buyerUid ||
      approval.approvedByUid === mandate.agentId ||
      approval.approvedByUid === stored.agentId
    ) {
      throw new CommerceError(
        'approval_required',
        'intent is above the mandate approval threshold; a recorded approval by the mandate owner is required before checkout',
      );
    }
  }
  // Re-evaluate against the stored mandate and current catalog/spend:
  // revocation, expiry, cap changes, price changes, and disputes that
  // landed after intent creation all refuse checkout.
  const spent = await computeMandateSpendMinor(store, mandate, {
    now,
    currency: stored.currency,
    excludeIntentId: stored.id,
    links: options.links,
  });
  const verdict = evaluateIntent(
    catalog,
    mandate,
    { sku: stored.sku, quantity: stored.quantity, claimedAmountMinor: stored.amountMinor, buyerVid: stored.buyerVid },
    { now, spentInPeriodMinor: spent, intentId: stored.id, disputed: options.disputed },
  );
  if (verdict.status === 'refused') {
    const refusedIntent = Object.freeze({ ...stored, status: 'refused' as const, reason: verdict.reason });
    await store.putRecord(INTENTS_COLLECTION, stored.id, refusedIntent);
    return refusedIntent;
  }
  const item = catalog.bySku(stored.sku);
  if (!item) throw new CommerceError('unknown_sku', `unknown sku: ${stored.sku}`);
  const provider = providers[item.provider];
  if (!provider) {
    throw new CommerceError(
      'provider_not_bound',
      `no ${item.provider} provider bound for sku ${item.sku}; failing closed`,
    );
  }
  // Claim checkout creation so concurrent callers cannot both reach
  // the provider. CAS when the store supports it.
  const pending = Object.freeze({ ...stored, status: 'checkout_pending' as const });
  if (store.compareAndSwapRecord) {
    const claimed = await store.compareAndSwapRecord(INTENTS_COLLECTION, stored.id, stored, pending);
    if (!claimed) {
      const current = await store.getRecord<PurchaseIntent>(INTENTS_COLLECTION, stored.id);
      if (current?.checkout) return current;
      throw new CommerceError('checkout_in_progress', 'checkout creation already claimed for this intent');
    }
  } else {
    await store.putRecord(INTENTS_COLLECTION, stored.id, pending);
  }
  const buyerVid = options.buyerVid ?? stored.buyerVid;
  let checkout: CheckoutResult;
  try {
    checkout = await provider.createCheckout({
      item,
      quantity: stored.quantity,
      buyerUid: stored.buyerUid,
      buyerVid,
      buyerEmail: options.buyerEmail,
      customData: Object.freeze({
        uid: stored.buyerUid,
        ...(buyerVid ? { vid: buyerVid } : {}),
        order_ref: stored.id,
        agent_id: stored.agentId,
      }),
    });
  } catch (error) {
    // Release the claim so a retry can proceed.
    await store.putRecord(INTENTS_COLLECTION, stored.id, stored);
    throw error;
  }
  const ready = Object.freeze({ ...stored, status: 'ready' as const, checkout });
  if (store.compareAndSwapRecord) {
    const finalized = await store.compareAndSwapRecord(INTENTS_COLLECTION, stored.id, pending, ready);
    if (!finalized) {
      const current = await store.getRecord<PurchaseIntent>(INTENTS_COLLECTION, stored.id);
      if (current?.checkout) return current;
      // Provider checkout exists; recording it wins over the race.
      await store.putRecord(INTENTS_COLLECTION, stored.id, ready);
    }
  } else {
    await store.putRecord(INTENTS_COLLECTION, stored.id, ready);
  }
  return ready;
}

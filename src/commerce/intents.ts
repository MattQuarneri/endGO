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
 * Provider seam: Paddle ships first (`endgo/commerce/paddle`). Stripe
 * is the second provider — seam documented here, no implementation in
 * v1. Shopify is parked for physical goods — seam documented, no fake
 * implementation; checkout against a parked provider fails closed.
 */
import {
  CommerceError,
  type Catalog,
  type CatalogItem,
  type CatalogKind,
  type CommerceProviderId,
} from './catalog.js';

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
}

export type IntentStatus = 'awaiting_approval' | 'ready' | 'refused' | 'expired';

export interface PurchaseIntent {
  id: string;
  agentId: string;
  buyerUid: string;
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

export interface IntentRequest {
  sku: string;
  quantity?: number;
  reason?: string;
  /** If a client claims an amount, it must match catalog truth or the intent is refused. */
  claimedAmountMinor?: number;
  buyerVid?: string;
  buyerEmail?: string;
}

const INTENT_TTL_MS = 30 * 60 * 1000;

function refused(
  base: Omit<PurchaseIntent, 'status' | 'reason'>,
  reason: string,
): PurchaseIntent {
  return Object.freeze({ ...base, status: 'refused' as const, reason });
}

/**
 * Evaluate an intent against a mandate without creating checkout.
 * Pure and deterministic: same catalog + mandate + spend + clock,
 * same verdict. `spentInPeriodMinor` is the caller's ledger-derived
 * total for this mandate's current period.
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
  const base = {
    id: options.intentId,
    agentId: mandate.agentId,
    buyerUid: mandate.buyerUid,
    sku: request.sku,
    quantity,
    amountMinor: item ? item.priceMinor * quantity : 0,
    currency: item?.currency ?? 'USD',
    recurring: item?.kind === 'subscription',
    createdAt: now,
    expiresAt: now + INTENT_TTL_MS,
  };
  if (mandate.revoked) return refused(base, 'mandate_revoked');
  if (now >= mandate.expiresAt) return refused(base, 'mandate_expired');
  if (options.disputed) return refused(base, 'buyer_disputed');
  if (!item) return refused(base, 'unknown_sku');
  if (!item.agentPurchasable) return refused(base, 'not_agent_purchasable');
  if (!Number.isInteger(quantity) || quantity < 1) return refused(base, 'bad_quantity');
  if (item.maxQuantityPerOrder !== undefined && quantity > item.maxQuantityPerOrder) {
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
 * Create checkout for a ready intent, or for an awaiting-approval
 * intent only after buyer approval. The provider is chosen by the
 * catalog item's binding; a missing/parked provider fails closed.
 * Agents receive a checkout link/config for the human — never
 * credentials, never a completed payment.
 */
export async function createIntentCheckout(
  catalog: Catalog,
  providers: Readonly<Partial<Record<CommerceProviderId, CommerceProvider>>>,
  intent: PurchaseIntent,
  options: { approvedByUid?: string; buyerVid?: string; buyerEmail?: string; now?: number } = {},
): Promise<PurchaseIntent> {
  const now = options.now ?? Date.now();
  if (intent.status === 'refused') return intent;
  if (now >= intent.expiresAt) return Object.freeze({ ...intent, status: 'expired' as const });
  if (intent.status === 'awaiting_approval' && options.approvedByUid !== intent.buyerUid) {
    throw new CommerceError(
      'approval_required',
      'intent is above the mandate approval threshold; buyer approval is required before checkout',
    );
  }
  const item = catalog.bySku(intent.sku);
  if (!item) throw new CommerceError('unknown_sku', `unknown sku: ${intent.sku}`);
  const provider = providers[item.provider];
  if (!provider) {
    throw new CommerceError(
      'provider_not_bound',
      `no ${item.provider} provider bound for sku ${item.sku}; failing closed`,
    );
  }
  const checkout = await provider.createCheckout({
    item,
    quantity: intent.quantity,
    buyerUid: intent.buyerUid,
    buyerVid: options.buyerVid,
    buyerEmail: options.buyerEmail,
    customData: Object.freeze({
      uid: intent.buyerUid,
      ...(options.buyerVid ? { vid: options.buyerVid } : {}),
      order_ref: intent.id,
      agent_id: intent.agentId,
    }),
  });
  return Object.freeze({ ...intent, status: 'ready' as const, checkout });
}

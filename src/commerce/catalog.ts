/**
 * endGO digital commerce — catalog.
 *
 * The catalog is owner-declared data, not provider state. Provider
 * product/price IDs are bindings: declare intent here, bind concrete
 * IDs per environment, and fail closed at boot on anything unbound or
 * misbound. Matthew's decisions (2026-12-28): Paddle is digital-only
 * (it is a merchant of record for digital goods/services and does not
 * support physical products), Shopify is parked for physical goods
 * behind a seam with no fake implementation, and the focus is digital
 * goods and services. Stripe is the second provider, seam only in v1.
 *
 * Import as `endgo/commerce` (lowercase package specifier; the project
 * is endGO in prose).
 */

export type CatalogKind = 'digital' | 'service' | 'subscription' | 'physical';

/** Providers the catalog can name. Only `paddle` ships in v1. */
export type CommerceProviderId = 'paddle' | 'stripe' | 'shopify';

export interface CatalogItem {
  /** Owner-stable id, e.g. 'monytyme.unlimited'. */
  sku: string;
  kind: CatalogKind;
  provider: CommerceProviderId;
  /**
   * Provider price binding (`pri_...` for Paddle). Required for
   * paddle/stripe items; a placeholder value is a boot error.
   */
  providerPriceId?: string;
  /** Capability names this item grants (digital/service/subscription). */
  grants: readonly string[];
  /**
   * Catalog-truth unit price in minor units (cents). Mandate caps and
   * amount-tamper checks price from here, never from client input.
   * Provider webhook totals remain the money record.
   */
  priceMinor: number;
  currency: string;
  /** Agents may only propose items explicitly flagged here. Default false. */
  agentPurchasable?: boolean;
  maxQuantityPerOrder?: number;
  /** Time-boxed grant for one-time items; absent means lifetime. */
  grantTtlMs?: number;
}

export class CommerceError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CommerceError';
    this.code = code;
  }
}

const PLACEHOLDER = /placeholder|xxx|todo|changeme/i;

function fail(code: string, message: string): never {
  throw new CommerceError(code, message);
}

/**
 * Validate a catalog at boot. Throws CommerceError (fail closed) on:
 * duplicate SKUs, non-integer/negative prices, missing currency,
 * physical items bound to Paddle, missing/placeholder provider price
 * bindings, subscriptions without grants, and grant-less digital
 * items that are agent-purchasable (an agent must never sell nothing).
 */
export function validateCatalog(items: readonly CatalogItem[]): readonly CatalogItem[] {
  if (!Array.isArray(items) || items.length === 0) {
    fail('catalog_empty', 'commerce catalog must declare at least one item');
  }
  const seen = new Set<string>();
  for (const item of items) {
    if (!item || typeof item.sku !== 'string' || item.sku.trim() === '') {
      fail('catalog_sku', 'catalog item is missing a sku');
    }
    if (seen.has(item.sku)) fail('catalog_duplicate_sku', `duplicate catalog sku: ${item.sku}`);
    seen.add(item.sku);
    if (!['digital', 'service', 'subscription', 'physical'].includes(item.kind)) {
      fail('catalog_kind', `catalog item ${item.sku} has unknown kind: ${String(item.kind)}`);
    }
    if (!['paddle', 'stripe', 'shopify'].includes(item.provider)) {
      fail('catalog_provider', `catalog item ${item.sku} has unknown provider: ${String(item.provider)}`);
    }
    // The hard constraint: Paddle is a merchant of record for digital
    // goods and services only. A physical item bound to Paddle is a
    // boot error, never a runtime surprise at checkout.
    if (item.kind === 'physical' && item.provider === 'paddle') {
      fail(
        'physical_on_paddle',
        `catalog item ${item.sku} is physical but bound to Paddle; ` +
          'Paddle supports digital goods/services only. Bind physical items to the parked Shopify seam.',
      );
    }
    if (!Number.isInteger(item.priceMinor) || item.priceMinor < 0) {
      fail('catalog_price', `catalog item ${item.sku} priceMinor must be a non-negative integer`);
    }
    if (typeof item.currency !== 'string' || !/^[A-Z]{3}$/.test(item.currency)) {
      fail('catalog_currency', `catalog item ${item.sku} currency must be an ISO 4217 code`);
    }
    if (!Array.isArray(item.grants) || item.grants.some((g: unknown) => typeof g !== 'string' || g === '')) {
      fail('catalog_grants', `catalog item ${item.sku} grants must be capability names`);
    }
    if (item.kind !== 'physical' && item.grants.length === 0) {
      fail('catalog_grants', `catalog item ${item.sku} (${item.kind}) grants no capabilities`);
    }
    if (item.provider === 'paddle' || item.provider === 'stripe') {
      if (!item.providerPriceId || PLACEHOLDER.test(item.providerPriceId)) {
        fail(
          'catalog_unbound_price',
          `catalog item ${item.sku} has no real ${item.provider} price binding (providerPriceId)`,
        );
      }
    }
    if (
      item.maxQuantityPerOrder !== undefined &&
      (!Number.isInteger(item.maxQuantityPerOrder) || item.maxQuantityPerOrder < 1)
    ) {
      fail('catalog_quantity', `catalog item ${item.sku} maxQuantityPerOrder must be a positive integer`);
    }
    if (item.grantTtlMs !== undefined && !(item.grantTtlMs > 0)) {
      fail('catalog_ttl', `catalog item ${item.sku} grantTtlMs must be positive`);
    }
  }
  return Object.freeze(items.map((i) => Object.freeze({ ...i, grants: Object.freeze([...i.grants]) })));
}

export interface Catalog {
  readonly items: readonly CatalogItem[];
  bySku(sku: string): CatalogItem | undefined;
  byProviderPriceId(provider: CommerceProviderId, priceId: string): CatalogItem | undefined;
}

export function createCatalog(items: readonly CatalogItem[]): Catalog {
  const validated = validateCatalog(items);
  const bySkuMap = new Map(validated.map((i) => [i.sku, i]));
  const byPriceMap = new Map<string, CatalogItem>();
  for (const item of validated) {
    if (item.providerPriceId) byPriceMap.set(`${item.provider}:${item.providerPriceId}`, item);
  }
  return Object.freeze({
    items: validated,
    bySku: (sku: string) => bySkuMap.get(sku),
    byProviderPriceId: (provider: CommerceProviderId, priceId: string) =>
      byPriceMap.get(`${provider}:${priceId}`),
  });
}

/** Design-contract alias (docs/commerce.design.md §10). */
export const defineCatalog = createCatalog;

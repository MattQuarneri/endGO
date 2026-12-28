/**
 * endGO digital commerce core — `endgo/commerce`.
 *
 * Packaged digital commerce engagement & entitlement: catalog,
 * provider seam (Paddle first via `endgo/commerce/paddle`, Stripe
 * second as a documented seam, Shopify parked for physical goods),
 * append-only idempotent ledger, entitlement derivation, purchase
 * intents under agent mandates, and a cloudC-shaped storage seam
 * with an in-memory reference. Zero runtime dependencies, structural
 * seams, fail closed. Design: docs/commerce.design.md.
 */
import { createCatalog, type Catalog, type CatalogItem } from './catalog.js';
import {
  deriveEntitlements,
  InMemoryCommerceStore,
  type CommerceEvent,
  type CommerceStore,
  type DerivationResult,
  type Entitlement,
  type EntitlementPolicy,
  type IdentityLinks,
} from './ledger.js';
import {
  createIntentCheckout,
  evaluateIntent,
  type AgentMandate,
  type CommerceProvider,
  type IntentRequest,
  type PurchaseIntent,
} from './intents.js';
import type { CommerceProviderId } from './catalog.js';

export * from './catalog.js';
export * from './ledger.js';
export * from './intents.js';

export interface CommerceOptions {
  catalog: readonly CatalogItem[];
  providers?: Readonly<Partial<Record<CommerceProviderId, CommerceProvider>>>;
  store?: CommerceStore;
  policy?: EntitlementPolicy;
  links?: IdentityLinks;
  now?: () => number;
  idGen?: () => string;
}

export interface Commerce {
  readonly catalog: Catalog;
  readonly store: CommerceStore;
  /** Append a verified provider event. Duplicates are acknowledged, not reprocessed. */
  ingest(event: CommerceEvent): Promise<'inserted' | 'duplicate'>;
  /** Alias per design contract: ingest a verified provider event. */
  handleVerifiedEvent(event: CommerceEvent): Promise<'inserted' | 'duplicate'>;
  /** Alias per design contract: replay the ledger into entitlements. */
  replay(now?: number): Promise<DerivationResult>;
  /** Alias per design contract. */
  checkEntitlement(uid: string, capability: string, now?: number): Promise<boolean>;
  /** Replay the ledger into current entitlements. */
  derive(now?: number): Promise<DerivationResult>;
  entitlementsFor(uid: string, now?: number): Promise<readonly Entitlement[]>;
  hasEntitlement(uid: string, capability: string, now?: number): Promise<boolean>;
  /** Mandate-checked agent purchase intent; checkout only when ready/approved. */
  createIntent(
    mandate: AgentMandate,
    request: IntentRequest,
    options?: { spentInPeriodMinor?: number; approvedByUid?: string },
  ): Promise<PurchaseIntent>;
}

let fallbackCounter = 0;
function defaultIdGen(): string {
  const cryptoLike = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return cryptoLike?.randomUUID?.() ?? `intent_${Date.now()}_${++fallbackCounter}`;
}

export function createCommerce(options: CommerceOptions): Commerce {
  const catalog = createCatalog(options.catalog); // boot validation, fail closed
  const store = options.store ?? new InMemoryCommerceStore();
  const providers = options.providers ?? {};
  const now = options.now ?? (() => Date.now());
  const idGen = options.idGen ?? defaultIdGen;

  const derive = async (at?: number): Promise<DerivationResult> =>
    deriveEntitlements(catalog, await store.listEvents(), {
      policy: options.policy,
      links: options.links,
      now: at ?? now(),
    });

  return Object.freeze({
    catalog,
    store,
    ingest: (event: CommerceEvent) => store.appendEvent(event, now()),
    handleVerifiedEvent: (event: CommerceEvent) => store.appendEvent(event, now()),
    derive,
    replay: derive,
    entitlementsFor: async (uid: string, at?: number) =>
      (await derive(at)).entitlements.filter((e) => e.uid === uid),
    hasEntitlement: async (uid: string, capability: string, at?: number) =>
      (await derive(at)).entitlements.some((e) => e.uid === uid && e.capability === capability),
    checkEntitlement: async (uid: string, capability: string, at?: number) =>
      (await derive(at)).entitlements.some((e) => e.uid === uid && e.capability === capability),
    createIntent: async (mandate: AgentMandate, request: IntentRequest, opts: { spentInPeriodMinor?: number; approvedByUid?: string } = {}) => {
      const derivation = await derive();
      const intent = evaluateIntent(catalog, mandate, request, {
        now: now(),
        spentInPeriodMinor: opts.spentInPeriodMinor,
        intentId: idGen(),
        disputed: derivation.disputedUids.includes(mandate.buyerUid),
      });
      if (intent.status === 'refused') return intent;
      if (intent.status === 'awaiting_approval' && !opts.approvedByUid) return intent;
      return createIntentCheckout(catalog, providers, intent, {
        approvedByUid: opts.approvedByUid,
        buyerVid: request.buyerVid,
        buyerEmail: request.buyerEmail,
        now: now(),
      });
    },
  });
}

/**
 * endGO digital commerce core — `endgo/commerce`.
 *
 * Packaged digital commerce engagement & entitlement: catalog,
 * provider seam (Paddle first via `endgo/commerce/paddle`, Stripe
 * second as a documented seam, Shopify parked for physical goods),
 * append-only idempotent ledger, entitlement derivation, purchase
 * intents under agent mandates, and a cloudC-shaped storage seam
 * with an in-memory reference and a D1 binding (`endgo/commerce/cloudflare`).
 * Zero runtime dependencies, structural
 * seams, fail closed. Design: docs/commerce.design.md.
 *
 * Mandates/intents/approvals persist in the store: period spend is
 * derived from persisted intents + the ledger, approval above the
 * threshold is a separate recorded step by the mandate owner, and
 * checkout re-evaluates the stored intent against the stored mandate.
 */
import { CommerceError, createCatalog, type Catalog, type CatalogItem } from './catalog.js';
import {
  deriveEntitlements,
  freezeClone,
  InMemoryCommerceStore,
  mergeIdentityLinks,
  type CommerceEvent,
  type CommerceStore,
  type DerivationResult,
  type Entitlement,
  type EntitlementPolicy,
  type IdentityLinks,
} from './ledger.js';
import {
  computeMandateSpendMinor,
  createIntentCheckout,
  evaluateIntent,
  validateMandate,
  INTENT_APPROVALS_COLLECTION,
  INTENTS_COLLECTION,
  MANDATES_COLLECTION,
  type AgentMandate,
  type CommerceProvider,
  type IntentApproval,
  type IntentRequest,
  type PurchaseIntent,
} from './intents.js';
import { KeyedMutex } from './mutex.js';
import type { CommerceProviderId } from './catalog.js';

export * from './catalog.js';
export * from './ledger.js';
export * from './intents.js';
export * from './body.js';
export * from './mutex.js';

export interface CommerceOptions {
  catalog: readonly CatalogItem[];
  providers?: Readonly<Partial<Record<CommerceProviderId, CommerceProvider>>>;
  store?: CommerceStore;
  policy?: EntitlementPolicy;
  links?: IdentityLinks;
  /**
   * When true, `createIntent` refuses mandates that were not first
   * registered via `registerMandate` (the owner action) instead of
   * registering a first-seen mandate from the createIntent call.
   * Recommended when agents can reach createIntent directly.
   */
  requireRegisteredMandate?: boolean;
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
  /**
   * Replay the ledger into current entitlements. `extraLinks` (e.g.
   * EandE recovery links) merge with the commerce-declared links —
   * disagreements quarantine rather than overwrite — and the commerce
   * policy always applies. This is the single derivation path.
   */
  derive(now?: number, extraLinks?: IdentityLinks): Promise<DerivationResult>;
  deriveWithLinks(extraLinks: IdentityLinks, now?: number): Promise<DerivationResult>;
  entitlementsFor(uid: string, now?: number): Promise<readonly Entitlement[]>;
  hasEntitlement(uid: string, capability: string, now?: number): Promise<boolean>;
  /**
   * Register/replace a mandate (owner action). This is the only way
   * mandate terms change; `createIntent` with terms differing from
   * the stored mandate refuses with `mandate_mismatch`.
   */
  registerMandate(mandate: AgentMandate): Promise<AgentMandate>;
  revokeMandate(mandateId: string): Promise<boolean>;
  getMandate(mandateId: string): Promise<AgentMandate | undefined>;
  getIntent(intentId: string): Promise<PurchaseIntent | undefined>;
  /**
   * Mandate-checked agent purchase intent. Persists the intent;
   * checkout is created immediately only when under the approval
   * threshold. Above it, the intent waits for `approveIntent` +
   * `checkoutIntent` — there is no same-call approval.
   * `spentInPeriodMinor` is a floor only: derived spend from intents
   * + ledger always counts and cannot be lowered by the caller.
   */
  createIntent(
    mandate: AgentMandate,
    request: IntentRequest,
    options?: { spentInPeriodMinor?: number },
  ): Promise<PurchaseIntent>;
  /**
   * Record buyer approval for an awaiting-approval intent. Approver
   * must be the mandate owner and must not be the requesting agent.
   * Approval alone creates no checkout; call `checkoutIntent` next.
   */
  approveIntent(intentId: string, approvedByUid: string): Promise<PurchaseIntent>;
  /** Create checkout for a persisted ready/approved intent (re-evaluated). */
  checkoutIntent(
    intentId: string,
    options?: { buyerVid?: string; buyerEmail?: string },
  ): Promise<PurchaseIntent>;
}

function mandateEquals(a: AgentMandate, b: AgentMandate): boolean {
  const sameList = (x?: readonly string[], y?: readonly string[]) =>
    (x === undefined && y === undefined) ||
    (x !== undefined &&
      y !== undefined &&
      x.length === y.length &&
      [...x].sort().every((v, i) => v === [...y].sort()[i]));
  return (
    a.id === b.id &&
    a.agentId === b.agentId &&
    a.buyerUid === b.buyerUid &&
    a.maxPerPurchaseMinor === b.maxPerPurchaseMinor &&
    a.maxPerPeriodMinor === b.maxPerPeriodMinor &&
    a.periodMs === b.periodMs &&
    a.allowRecurring === b.allowRecurring &&
    a.approvalThresholdMinor === b.approvalThresholdMinor &&
    a.expiresAt === b.expiresAt &&
    (a.revoked ?? false) === (b.revoked ?? false) &&
    a.currency === b.currency &&
    sameList(a.allowedSkus, b.allowedSkus) &&
    sameList(a.allowedKinds, b.allowedKinds)
  );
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
  const mutex = new KeyedMutex();

  const derive = async (at?: number, extraLinks?: IdentityLinks): Promise<DerivationResult> =>
    deriveEntitlements(catalog, await store.listEvents(), {
      policy: options.policy,
      links: mergeIdentityLinks(options.links, extraLinks),
      now: at ?? now(),
    });

  const loadMandate = (mandateId: string) =>
    store.getRecord<AgentMandate>(MANDATES_COLLECTION, mandateId);
  const loadIntent = (intentId: string) =>
    store.getRecord<PurchaseIntent>(INTENTS_COLLECTION, intentId);

  const checkoutStored = async (
    intent: PurchaseIntent,
    opts: { buyerVid?: string; buyerEmail?: string } = {},
  ): Promise<PurchaseIntent> => {
    const derivation = await derive();
    return createIntentCheckout(catalog, providers, intent, {
      store,
      buyerVid: opts.buyerVid,
      buyerEmail: opts.buyerEmail,
      now: now(),
      disputed: derivation.disputedUids.includes(intent.buyerUid),
      links: options.links,
    });
  };

  return Object.freeze({
    catalog,
    store,
    ingest: (event: CommerceEvent) => store.appendEvent(event, now()),
    handleVerifiedEvent: (event: CommerceEvent) => store.appendEvent(event, now()),
    derive,
    deriveWithLinks: (extraLinks: IdentityLinks, at?: number) => derive(at, extraLinks),
    replay: (at?: number) => derive(at),
    entitlementsFor: async (uid: string, at?: number) =>
      (await derive(at)).entitlements.filter((e) => e.uid === uid),
    hasEntitlement: async (uid: string, capability: string, at?: number) =>
      (await derive(at)).entitlements.some((e) => e.uid === uid && e.capability === capability),
    checkEntitlement: async (uid: string, capability: string, at?: number) =>
      (await derive(at)).entitlements.some((e) => e.uid === uid && e.capability === capability),

    registerMandate: async (mandate: AgentMandate) => {
      const invalid = validateMandate(mandate);
      if (invalid) {
        throw new CommerceError(invalid, 'mandate is invalid (finite caps/period/expiry required)');
      }
      const stored = freezeClone(mandate);
      await store.putRecord(MANDATES_COLLECTION, mandate.id, stored);
      return stored;
    },
    revokeMandate: async (mandateId: string) => {
      const mandate = await loadMandate(mandateId);
      if (!mandate) return false;
      await store.putRecord(MANDATES_COLLECTION, mandateId, { ...mandate, revoked: true });
      return true;
    },
    getMandate: loadMandate,
    getIntent: loadIntent,

    createIntent: (
      mandate: AgentMandate,
      request: IntentRequest,
      opts: { spentInPeriodMinor?: number } = {},
    ) =>
      // Serialize per mandate so concurrent intents cannot both pass
      // the period cap against the same pre-spend snapshot.
      mutex.run(`mandate:${mandate?.id ?? ''}`, async () => {
        // Stored mandate is truth. A first-seen valid mandate is
        // registered; later caller terms for the same id are ignored
        // (terms change only via registerMandate, the owner action).
        let effective = mandate;
        let mandateMismatch = false;
        let mandateNotRegistered = false;
        const existing = mandate?.id ? await loadMandate(mandate.id) : undefined;
        if (existing) {
          effective = existing;
          mandateMismatch = !mandateEquals(existing, mandate);
        } else if (options.requireRegisteredMandate) {
          mandateNotRegistered = true;
        } else if (!validateMandate(mandate)) {
          if (store.putRecordIfAbsent) {
            const inserted = await store.putRecordIfAbsent(
              MANDATES_COLLECTION,
              mandate.id,
              freezeClone(mandate),
            );
            if (!inserted) effective = (await loadMandate(mandate.id)) ?? mandate;
          } else {
            await store.putRecord(MANDATES_COLLECTION, mandate.id, freezeClone(mandate));
          }
        }
        const at = now();
        const item = catalog.bySku(request.sku);
        const currency = item?.currency ?? effective.currency ?? 'USD';
        const derivedSpend = validateMandate(effective)
          ? 0
          : await computeMandateSpendMinor(store, effective, {
              now: at,
              currency,
              links: options.links,
            });
        const floor = opts.spentInPeriodMinor;
        const spent =
          floor === undefined
            ? derivedSpend
            : Number.isFinite(floor) && floor >= 0
              ? Math.max(derivedSpend, floor)
              : floor; // invalid floor: evaluateIntent refuses bad_spend_input
        const derivation = await derive(at);
        const evaluated = evaluateIntent(catalog, effective, request, {
          now: at,
          spentInPeriodMinor: spent,
          intentId: idGen(),
          disputed: derivation.disputedUids.includes(effective.buyerUid),
        });
        // Caller terms that differ from the stored mandate refuse:
        // terms change only via registerMandate (owner action), never
        // by presenting a richer mandate object with the intent.
        const intent = mandateMismatch
          ? Object.freeze({ ...evaluated, status: 'refused' as const, reason: 'mandate_mismatch' })
          : mandateNotRegistered
            ? Object.freeze({
                ...evaluated,
                status: 'refused' as const,
                reason: 'mandate_not_registered',
              })
            : evaluated;
        if (store.putRecordIfAbsent) {
          const inserted = await store.putRecordIfAbsent(INTENTS_COLLECTION, intent.id, intent);
          if (!inserted) {
            throw new CommerceError('intent_id_collision', `intent id ${intent.id} already exists`);
          }
        } else {
          if (await loadIntent(intent.id)) {
            throw new CommerceError('intent_id_collision', `intent id ${intent.id} already exists`);
          }
          await store.putRecord(INTENTS_COLLECTION, intent.id, intent);
        }
        if (intent.status !== 'ready') return intent;
        return checkoutStored(intent, {
          buyerVid: request.buyerVid,
          buyerEmail: request.buyerEmail,
        });
      }),

    approveIntent: (intentId: string, approvedByUid: string) =>
      mutex.run(`intent:${intentId}`, async () => {
        const intent = await loadIntent(intentId);
        if (!intent) throw new CommerceError('intent_not_found', `unknown intent: ${intentId}`);
        const mandate = await loadMandate(intent.mandateId);
        if (!mandate) {
          throw new CommerceError('mandate_not_found', `mandate ${intent.mandateId} is not persisted`);
        }
        if (approvedByUid !== mandate.buyerUid || approvedByUid === mandate.agentId || approvedByUid === intent.agentId) {
          throw new CommerceError(
            'approval_forbidden',
            'only the mandate owner (and never the requesting agent) may approve an intent',
          );
        }
        if (intent.status === 'ready' || intent.checkout) return intent;
        if (intent.status !== 'awaiting_approval') {
          throw new CommerceError('intent_not_awaiting_approval', `intent is ${intent.status}`);
        }
        if (now() >= intent.expiresAt) {
          const expired = Object.freeze({ ...intent, status: 'expired' as const });
          await store.putRecord(INTENTS_COLLECTION, intent.id, expired);
          return expired;
        }
        const approval: IntentApproval = { intentId, approvedByUid, at: now() };
        if (store.putRecordIfAbsent) {
          const inserted = await store.putRecordIfAbsent(
            INTENT_APPROVALS_COLLECTION,
            intentId,
            approval,
          );
          if (!inserted) {
            const existing = await store.getRecord<IntentApproval>(
              INTENT_APPROVALS_COLLECTION,
              intentId,
            );
            if (existing?.approvedByUid !== approvedByUid) {
              throw new CommerceError('approval_conflict', 'intent already approved by another uid');
            }
          }
        } else {
          await store.putRecord(INTENT_APPROVALS_COLLECTION, intentId, approval);
        }
        const ready = Object.freeze({ ...intent, status: 'ready' as const });
        await store.putRecord(INTENTS_COLLECTION, intent.id, ready);
        return ready;
      }),

    checkoutIntent: (intentId: string, opts: { buyerVid?: string; buyerEmail?: string } = {}) =>
      mutex.run(`intent:${intentId}`, async () => {
        const intent = await loadIntent(intentId);
        if (!intent) throw new CommerceError('intent_not_found', `unknown intent: ${intentId}`);
        return checkoutStored(intent, opts);
      }),
  });
}

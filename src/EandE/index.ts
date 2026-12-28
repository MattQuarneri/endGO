/**
 * endGO EandE — engage & entitle service (`endgo/EandE`, exact case).
 *
 * The engagement half of packaged digital commerce: consent-gated
 * visitor tracking, bounded usage ingest, deterministic explainable
 * offers, entitlement check/list, purchase recovery (VID -> UID /
 * email claim token), subscription initiate/cancel through the
 * provider seam, and a policy-checked refund request flow with an
 * audit ledger. Programmatic API plus mountable endGO endpoints.
 * Design: docs/eande.design.md. Commerce core: `endgo/commerce`.
 *
 * Privacy shape: no consent, no tracking — the gate is server-side,
 * consent is stored state checked on every ingest, and usage events
 * are PII-minimized (allowlisted shape, PII keys/values stripped,
 * bounded batch/field sizes). Entitlements derive from the commerce
 * ledger through commerce's single derivation path (policy + merged
 * identity links); EandE never grants access on its own say-so.
 *
 * Recovery/refund safety: VID/email links refuse conflicts (a link to
 * a different uid is never silently overwritten), claim tokens are
 * single-use under an atomic consume with wrong-guess invalidation
 * and re-request cooldown, and refund requests reserve per-source so
 * duplicates (prior records, ledger refunds, open chargebacks,
 * concurrent calls) cannot double-submit. Mounted VID endpoints fail
 * closed without a `resolveVid` binding (the host's signed VID
 * cookie/token verification seam) — a vid claimed in a request body
 * is never trusted on its own.
 */
import {
  CommerceError,
  effectiveOccurredAt,
  KeyedMutex,
  readBodyCapped,
  resolveBuyerUid,
  type Commerce,
  type CommerceProvider,
  type Entitlement,
  type IdentityLinks,
  type LedgerEntry,
} from '../commerce/index.js';

export interface ConsentCategories {
  tracking: boolean;
  personalization: boolean;
}

export interface ConsentRecord {
  vid: string;
  /** Tracking consent (the usage-ingest gate). Mirrors categories.tracking. */
  tracking: boolean;
  categories: ConsentCategories;
  updatedAt: number;
}

export interface UsageEvent {
  name: string;
  at: number;
  props?: Readonly<Record<string, string | number | boolean>>;
}

export interface Offer {
  sku: string;
  kind: string;
  priceMinor: number;
  currency: string;
  grants: readonly string[];
  /** Deterministic, human-readable why-this-offer reasons. */
  reasons: readonly string[];
  score: number;
}

export interface RefundRequest {
  id: string;
  uid: string;
  sourceId: string;
  reason: string;
  status: 'pending_review' | 'submitted' | 'refused';
  refusal?: string;
  createdAt: number;
}

/** Email delivery seam for claim tokens; no fake mailer ships. */
export interface ClaimMailer {
  sendClaimToken(email: string, token: string): Promise<void>;
}

export interface EandEOptions {
  commerce: Commerce;
  provider?: CommerceProvider;
  mailer?: ClaimMailer;
  now?: () => number;
  idGen?: () => string;
  /** Refund policy window from purchase, default 30 days. */
  refundWindowMs?: number;
  maxUsageBatch?: number;
  claimTokenTtlMs?: number;
  /** Re-requesting a claim inside this window keeps the live token. Default 60s. */
  claimTokenCooldownMs?: number;
  /** Wrong guesses before a claim token is invalidated. Default 5. */
  claimMaxAttempts?: number;
  /**
   * Usage event-name allowlist. When set, events whose name is not
   * listed are dropped. When unset, any well-formed name is accepted
   * (PII stripping still applies).
   */
  usageEventAllowlist?: readonly string[];
}

export interface EandEService {
  /**
   * Record consent. Boolean form sets both categories (back-compat);
   * object form sets categories independently. Withdrawing tracking
   * purges stored usage.
   */
  recordConsent(
    vid: string,
    consent: boolean | Partial<ConsentCategories>,
  ): Promise<ConsentRecord>;
  consentFor(vid: string): Promise<ConsentRecord | undefined>;
  ingestUsage(
    vid: string,
    events: readonly UsageEvent[],
  ): Promise<{ accepted: number; reason?: string }>;
  usageFor(vid: string): Promise<readonly UsageEvent[]>;
  offers(input: { uid?: string; vid?: string }): Promise<readonly Offer[]>;
  entitlements(uid: string): Promise<readonly Entitlement[]>;
  hasEntitlement(uid: string, capability: string): Promise<boolean>;
  /**
   * Link a visitor's purchases to an account (VID -> UID recovery).
   * Refuses (throws `vid_link_conflict`) when the vid is already
   * linked to a different uid; re-linking the same uid is idempotent.
   */
  linkVisitor(vid: string, uid: string): Promise<void>;
  /**
   * Issue an email claim token via the mailer seam; token is hashed at
   * rest. Re-requesting within the cooldown does not invalidate the
   * live token and sends nothing (`sent: false`).
   */
  requestEmailClaim(email: string): Promise<{ sent: boolean }>;
  /**
   * Redeem a claim token, linking that email's purchases to uid.
   * Single-use and atomic; refuses when the email is already linked
   * to a different uid.
   */
  redeemEmailClaim(email: string, token: string, uid: string): Promise<boolean>;
  initiateSubscription(input: {
    uid: string;
    vid?: string;
    email?: string;
    sku: string;
  }): Promise<{ checkoutUrl?: string; transactionId?: string }>;
  /**
   * Cancel a subscription the uid owns per the ledger — ownership is
   * ledger-derived, so past_due/paused owners (currently unentitled)
   * can still cancel.
   */
  cancelSubscription(uid: string, subscriptionId: string): Promise<void>;
  requestRefund(input: { uid: string; sourceId: string; reason: string }): Promise<RefundRequest>;
  auditLog(): Promise<readonly { id: string; value: unknown }[]>;
}

const PII_KEY_PARTS = new Set([
  'email', 'mail', 'phone', 'mobile', 'name', 'firstname', 'lastname',
  'address', 'street', 'city', 'zip', 'postal', 'password', 'passwd',
  'token', 'secret', 'ssn', 'dob', 'birth', 'ip', 'uid', 'vid', 'userid',
  'cookie', 'auth', 'card', 'iban', 'account', 'username', 'handle',
]);
const EMAIL_VALUE = /[^\s@]+@[^\s@]+\.[^\s@]+/;
const CARD_VALUE = /\b(?:\d[ -]?){13,19}\b/;
const MAX_PROP_KEYS = 16;
const MAX_PROP_KEYS_EXAMINED = 64;
const MAX_PROP_KEY_LEN = 64;
const MAX_PROP_VALUE_LEN = 128;
const MAX_EVENT_NAME_LEN = 64;
const EVENT_NAME = /^[A-Za-z0-9_.:-]+$/;
const USAGE_MAX_AGE_MS = 90 * 24 * 60 * 60 * 1000;
const USAGE_FUTURE_SKEW_MS = 5 * 60 * 1000;

function isPiiKey(key: string): boolean {
  const parts = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  return parts.some((part) => PII_KEY_PARTS.has(part));
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

let counter = 0;
function defaultIdGen(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return c?.randomUUID?.() ?? `eande_${Date.now()}_${++counter}`;
}

interface ClaimRecord {
  tokenHash: string;
  expiresAt: number;
  createdAt: number;
  attempts: number;
}

export function createEandEService(options: EandEOptions): EandEService {
  const { commerce } = options;
  const store = commerce.store;
  const now = options.now ?? (() => Date.now());
  const idGen = options.idGen ?? defaultIdGen;
  const refundWindowMs = options.refundWindowMs ?? 30 * 24 * 60 * 60 * 1000;
  const maxUsageBatch = options.maxUsageBatch ?? 50;
  const claimTtlMs = options.claimTokenTtlMs ?? 60 * 60 * 1000;
  const claimCooldownMs = options.claimTokenCooldownMs ?? 60 * 1000;
  const claimMaxAttempts = options.claimMaxAttempts ?? 5;
  const usageAllowlist = options.usageEventAllowlist
    ? new Set(options.usageEventAllowlist)
    : undefined;
  const mutex = new KeyedMutex();

  const audit = async (kind: string, detail: Record<string, unknown>) => {
    const id = idGen();
    await store.putRecord('eande:audit', id, { kind, at: now(), ...detail });
  };

  const links = async (): Promise<IdentityLinks> => {
    const vidToUid: Record<string, string> = {};
    for (const { id, value } of await store.listRecords<{ uid: string }>('eande:vid-links')) {
      vidToUid[id] = value.uid;
    }
    const emailToUid: Record<string, string> = {};
    for (const { id, value } of await store.listRecords<{ uid: string }>('eande:email-links')) {
      emailToUid[id] = value.uid;
    }
    return { vidToUid, emailToUid };
  };

  // Single derivation path: commerce policy + commerce-declared links
  // merged with EandE recovery links (disagreements quarantine).
  const deriveLinked = async () => commerce.deriveWithLinks(await links());

  /**
   * Ledger owner of a source: the first purchase/subscription event
   * (derivation order) whose buyer resolves without conflict. Later
   * events under a different uid are quarantined in derivation and
   * confer no ownership here either.
   */
  const ledgerOwner = async (
    sourceId: string,
    kind: 'purchase' | 'subscription',
  ): Promise<{ entry: LedgerEntry; uid: string } | undefined> => {
    const identityLinks = await links();
    const entries = [...(await store.listEvents())].sort(
      (a, b) => effectiveOccurredAt(a) - effectiveOccurredAt(b) || a.seq - b.seq,
    );
    for (const entry of entries) {
      const event = entry.event;
      const matches =
        kind === 'purchase'
          ? event.type === 'purchase.completed' && event.sourceId === sourceId
          : event.type === 'subscription.state' && event.subscription?.id === sourceId;
      if (!matches) continue;
      const resolution = resolveBuyerUid(event.buyer, identityLinks);
      if (resolution.uid) return { entry, uid: resolution.uid };
      // Unresolvable/conflicting first claim: no owner is established
      // by this event; keep scanning for a resolvable one.
    }
    return undefined;
  };

  const service: EandEService = {
    async recordConsent(vid, consent) {
      if (!vid) throw new CommerceError('vid_required', 'consent requires a vid');
      const categories: ConsentCategories =
        typeof consent === 'boolean'
          ? { tracking: consent, personalization: consent }
          : {
              tracking: consent.tracking === true,
              personalization: consent.personalization === true,
            };
      const record: ConsentRecord = {
        vid,
        tracking: categories.tracking,
        categories,
        updatedAt: now(),
      };
      await store.putRecord('eande:consent', vid, record);
      if (!categories.tracking) await store.deleteRecord('eande:usage', vid);
      return record;
    },
    consentFor: (vid) => store.getRecord<ConsentRecord>('eande:consent', vid),

    ingestUsage: (vid, events) =>
      mutex.run(`usage:${vid}`, async () => {
        // Server-side gate: stored consent decides, never the client's
        // claim in the same request. No consent => nothing stored.
        const consent = await service.consentFor(vid);
        if (!consent?.tracking) return { accepted: 0, reason: 'no_consent' };
        if (!Array.isArray(events) || events.length === 0) return { accepted: 0, reason: 'empty' };
        if (events.length > maxUsageBatch) return { accepted: 0, reason: 'batch_too_large' };
        const at = now();
        const clean: UsageEvent[] = [];
        let droppedNotAllowed = 0;
        for (const event of events) {
          if (
            !event ||
            typeof event.name !== 'string' ||
            event.name.length > MAX_EVENT_NAME_LEN ||
            !EVENT_NAME.test(event.name) ||
            EMAIL_VALUE.test(event.name)
          ) {
            return { accepted: 0, reason: 'bad_event' };
          }
          if (usageAllowlist && !usageAllowlist.has(event.name)) {
            droppedNotAllowed++;
            continue;
          }
          const props: Record<string, string | number | boolean> = {};
          let examined = 0;
          for (const [k, v] of Object.entries(event.props ?? {})) {
            if (++examined > MAX_PROP_KEYS_EXAMINED) break;
            if (Object.keys(props).length >= MAX_PROP_KEYS) break;
            if (k.length > MAX_PROP_KEY_LEN || isPiiKey(k)) continue; // PII minimization
            if (typeof v === 'string') {
              if (EMAIL_VALUE.test(v) || CARD_VALUE.test(v)) continue;
              props[k] = v.slice(0, MAX_PROP_VALUE_LEN);
            } else if (typeof v === 'number') {
              if (Number.isFinite(v)) props[k] = v;
            } else if (typeof v === 'boolean') {
              props[k] = v;
            }
          }
          // Clamp client timestamps: future beyond skew becomes now,
          // ancient timestamps clamp to the retention horizon.
          const rawAt = typeof event.at === 'number' && Number.isFinite(event.at) ? event.at : at;
          const clampedAt = Math.min(
            Math.max(rawAt, at - USAGE_MAX_AGE_MS),
            rawAt > at + USAGE_FUTURE_SKEW_MS ? at : rawAt,
          );
          clean.push({ name: event.name, at: clampedAt, props });
        }
        if (clean.length === 0) {
          return { accepted: 0, reason: droppedNotAllowed > 0 ? 'event_not_allowed' : 'empty' };
        }
        const existing = (await store.getRecord<UsageEvent[]>('eande:usage', vid)) ?? [];
        const merged = [...existing, ...clean].slice(-1000); // bounded retention
        await store.putRecord('eande:usage', vid, merged);
        return { accepted: clean.length };
      }),
    usageFor: async (vid) =>
      (await store.getRecord<UsageEvent[]>('eande:usage', vid)) ?? [],

    async offers(input) {
      const owned = new Set<string>();
      if (input.uid) {
        for (const e of await service.entitlements(input.uid)) owned.add(e.capability);
      }
      // Usage-based personalization only with personalization consent.
      let usage: readonly UsageEvent[] = [];
      if (input.vid) {
        const consent = await service.consentFor(input.vid);
        const personalization =
          consent?.categories?.personalization ?? consent?.tracking ?? false;
        if (personalization) usage = await service.usageFor(input.vid);
      }
      const usageCounts = new Map<string, number>();
      for (const e of usage) usageCounts.set(e.name, (usageCounts.get(e.name) ?? 0) + 1);
      const offers: Offer[] = [];
      for (const item of commerce.catalog.items) {
        if (item.kind === 'physical') continue; // digital focus; Shopify parked
        const unowned = item.grants.filter((g) => !owned.has(g));
        if (unowned.length === 0) continue;
        const reasons: string[] = [`grants ${unowned.join(', ')} you do not hold yet`];
        let score = unowned.length;
        for (const grant of unowned) {
          const hits = usageCounts.get(`capability:${grant}`) ?? 0;
          if (hits > 0) {
            score += hits;
            reasons.push(`you used ${grant} ${hits} time${hits === 1 ? '' : 's'} recently`);
          }
        }
        if (item.kind === 'subscription') reasons.push('recurring subscription, cancel any time');
        offers.push({
          sku: item.sku,
          kind: item.kind,
          priceMinor: item.priceMinor,
          currency: item.currency,
          grants: item.grants,
          reasons: Object.freeze(reasons),
          score,
        });
      }
      // Deterministic: score desc, then sku asc. No randomness, ever.
      offers.sort((a, b) => b.score - a.score || a.sku.localeCompare(b.sku));
      return Object.freeze(offers.map((o) => Object.freeze(o)));
    },

    entitlements: async (uid) =>
      (await deriveLinked()).entitlements.filter((e) => e.uid === uid),
    hasEntitlement: async (uid, capability) =>
      (await deriveLinked()).entitlements.some(
        (e) => e.uid === uid && e.capability === capability,
      ),

    linkVisitor: (vid, uid) =>
      mutex.run(`vid-link:${vid}`, async () => {
        if (!vid || !uid) throw new CommerceError('link_required', 'linkVisitor requires vid and uid');
        const existing = await store.getRecord<{ uid: string }>('eande:vid-links', vid);
        if (existing) {
          if (existing.uid === uid) return; // idempotent
          await audit('visitor_link_conflict', { vid, uid, existingUid: existing.uid });
          throw new CommerceError(
            'vid_link_conflict',
            'vid is already linked to a different uid; refusing to overwrite',
          );
        }
        const record = { uid, at: now() };
        if (store.putRecordIfAbsent) {
          const inserted = await store.putRecordIfAbsent('eande:vid-links', vid, record);
          if (!inserted) {
            const current = await store.getRecord<{ uid: string }>('eande:vid-links', vid);
            if (current?.uid !== uid) {
              throw new CommerceError(
                'vid_link_conflict',
                'vid is already linked to a different uid; refusing to overwrite',
              );
            }
            return;
          }
        } else {
          await store.putRecord('eande:vid-links', vid, record);
        }
        await audit('visitor_linked', { vid, uid });
      }),

    requestEmailClaim: (email) => {
      const normalized = email.trim().toLowerCase();
      return mutex.run(`claim:${normalized}`, async () => {
        if (!normalized.includes('@')) throw new CommerceError('bad_email', 'claim requires an email');
        if (!options.mailer) {
          throw new CommerceError('mailer_not_bound', 'no claim mailer bound; failing closed');
        }
        const at = now();
        const existing = await store.getRecord<ClaimRecord>('eande:claims', normalized);
        if (
          existing &&
          existing.expiresAt > at &&
          at - (existing.createdAt ?? existing.expiresAt - claimTtlMs) < claimCooldownMs
        ) {
          // Cooldown: keep the live token valid; an attacker spamming
          // re-requests must not invalidate the owner's emailed token.
          return { sent: false };
        }
        const tokenBytes = crypto.getRandomValues(new Uint8Array(24));
        const token = [...tokenBytes].map((b) => b.toString(16).padStart(2, '0')).join('');
        const record: ClaimRecord = {
          tokenHash: await sha256Hex(token),
          expiresAt: at + claimTtlMs,
          createdAt: at,
          attempts: 0,
        };
        await store.putRecord('eande:claims', normalized, record);
        try {
          await options.mailer.sendClaimToken(normalized, token);
        } catch (error) {
          // Don't leave a live token nobody received.
          if (store.compareAndSwapRecord) {
            await store.compareAndSwapRecord('eande:claims', normalized, record, undefined);
          } else {
            await store.deleteRecord('eande:claims', normalized);
          }
          throw error;
        }
        await audit('claim_requested', { email: normalized });
        return { sent: true };
      });
    },

    redeemEmailClaim: (email, token, uid) => {
      const normalized = email.trim().toLowerCase();
      return mutex.run(`claim:${normalized}`, async () => {
        if (!uid) return false;
        const claim = await store.getRecord<ClaimRecord>('eande:claims', normalized);
        if (!claim || claim.expiresAt <= now()) return false;
        if (!constantTimeEqual(await sha256Hex(token), claim.tokenHash)) {
          const attempts = (claim.attempts ?? 0) + 1;
          if (attempts >= claimMaxAttempts) {
            await store.deleteRecord('eande:claims', normalized);
            await audit('claim_invalidated', { email: normalized, attempts });
          } else {
            await store.putRecord('eande:claims', normalized, { ...claim, attempts });
          }
          return false;
        }
        // Atomic single-use consume: exactly one redeemer wins, even
        // across instances when the store supports CAS.
        if (store.compareAndSwapRecord) {
          const consumed = await store.compareAndSwapRecord(
            'eande:claims',
            normalized,
            claim,
            undefined,
          );
          if (!consumed) return false;
        } else {
          await store.deleteRecord('eande:claims', normalized);
        }
        const existing = await store.getRecord<{ uid: string }>('eande:email-links', normalized);
        if (existing && existing.uid !== uid) {
          await audit('claim_link_conflict', { email: normalized, uid, existingUid: existing.uid });
          return false;
        }
        if (!existing) {
          const record = { uid, at: now() };
          if (store.putRecordIfAbsent) {
            const inserted = await store.putRecordIfAbsent('eande:email-links', normalized, record);
            if (!inserted) {
              const current = await store.getRecord<{ uid: string }>('eande:email-links', normalized);
              if (current?.uid !== uid) return false;
            }
          } else {
            await store.putRecord('eande:email-links', normalized, record);
          }
        }
        await audit('claim_redeemed', { email: normalized, uid });
        return true;
      });
    },

    async initiateSubscription(input) {
      if (!input.uid) throw new CommerceError('uid_required', 'subscription requires a uid');
      const item = commerce.catalog.bySku(input.sku);
      if (!item) throw new CommerceError('unknown_sku', `unknown sku: ${input.sku}`);
      if (item.kind !== 'subscription') {
        throw new CommerceError('not_subscription', `sku ${input.sku} is not a subscription`);
      }
      if (!options.provider) {
        throw new CommerceError('provider_not_bound', 'no commerce provider bound; failing closed');
      }
      const checkout = await options.provider.createCheckout({
        item,
        quantity: 1,
        buyerUid: input.uid,
        buyerVid: input.vid,
        buyerEmail: input.email,
        customData: Object.freeze({
          uid: input.uid,
          ...(input.vid ? { vid: input.vid } : {}),
          order_ref: idGen(),
        }),
      });
      await audit('subscription_initiated', { uid: input.uid, sku: input.sku });
      return { checkoutUrl: checkout.checkoutUrl, transactionId: checkout.transactionId };
    },

    async cancelSubscription(uid, subscriptionId) {
      // Ownership from the ledger, not current entitlement: a
      // past_due/paused owner holds no entitlement but must still be
      // able to cancel (that is how they stop further charges).
      const owner = await ledgerOwner(subscriptionId, 'subscription');
      if (!owner || owner.uid !== uid) {
        throw new CommerceError('subscription_not_owned', 'subscription does not belong to uid');
      }
      if (!options.provider?.cancelSubscription) {
        throw new CommerceError('provider_not_bound', 'provider cannot cancel; failing closed');
      }
      await options.provider.cancelSubscription(subscriptionId);
      await audit('subscription_cancel_requested', { uid, subscriptionId });
    },

    requestRefund: (input) =>
      // Serialize per source so concurrent requests cannot both pass
      // the duplicate checks and double-submit to the provider.
      mutex.run(`refund:${input.sourceId}`, async () => {
        const id = idGen();
        const base = { id, uid: input.uid, sourceId: input.sourceId, reason: input.reason, createdAt: now() };
        const refuse = async (refusal: string): Promise<RefundRequest> => {
          const record: RefundRequest = { ...base, status: 'refused', refusal };
          await store.putRecord('eande:refunds', id, record);
          await audit('refund_refused', { uid: input.uid, sourceId: input.sourceId, refusal });
          return record;
        };
        const owner = await ledgerOwner(input.sourceId, 'purchase');
        if (!owner) {
          const anyPurchase = (await store.listEvents()).some(
            (e) => e.event.type === 'purchase.completed' && e.event.sourceId === input.sourceId,
          );
          return refuse(anyPurchase ? 'purchase_not_owned' : 'purchase_not_found');
        }
        if (owner.uid !== input.uid) return refuse('purchase_not_owned');
        if (now() - effectiveOccurredAt(owner.entry) > refundWindowMs) {
          return refuse('outside_refund_window');
        }
        // Prior refund records (submitted/pending) block duplicates;
        // refused records do not.
        const prior = (await store.listRecords<RefundRequest>('eande:refunds')).some(
          ({ value }) =>
            value.sourceId === input.sourceId &&
            (value.status === 'submitted' || value.status === 'pending_review'),
        );
        if (prior) return refuse('refund_already_requested');
        // Ledger state blocks: already refunded, open chargeback, or
        // a disputed buyer cannot also pull a refund through here.
        const entries = [...(await store.listEvents())].sort(
          (a, b) => effectiveOccurredAt(a) - effectiveOccurredAt(b) || a.seq - b.seq,
        );
        let chargebackOpen = false;
        for (const { event } of entries) {
          if (event.sourceId !== input.sourceId) continue;
          if (event.type === 'purchase.refunded') return refuse('already_refunded');
          if (event.type === 'purchase.chargeback') chargebackOpen = true;
          if (event.type === 'purchase.chargeback_reversed') chargebackOpen = false;
        }
        if (chargebackOpen) return refuse('chargeback_open');
        const derivation = await deriveLinked();
        if (derivation.disputedUids.includes(input.uid)) return refuse('buyer_disputed');
        // Reserve this source before calling the provider: the
        // reservation is the cross-instance duplicate barrier.
        const reservation = { refundId: id, uid: input.uid, at: now() };
        if (store.putRecordIfAbsent) {
          const reserved = await store.putRecordIfAbsent(
            'eande:refund-by-source',
            input.sourceId,
            reservation,
          );
          if (!reserved) return refuse('refund_already_requested');
        } else {
          const existing = await store.getRecord('eande:refund-by-source', input.sourceId);
          if (existing) return refuse('refund_already_requested');
          await store.putRecord('eande:refund-by-source', input.sourceId, reservation);
        }
        let status: RefundRequest['status'] = 'pending_review';
        let refusal: string | undefined;
        if (options.provider?.refundPurchase) {
          try {
            await options.provider.refundPurchase(input.sourceId, owner.entry.event.amountMinor);
            status = 'submitted';
          } catch {
            // Keep the reservation (fail closed against a duplicate
            // submit when the provider may have acted) and surface
            // for review instead of pretending success.
            refusal = 'provider_error';
          }
        }
        const record: RefundRequest = {
          ...base,
          status,
          ...(refusal ? { refusal } : {}),
        };
        await store.putRecord('eande:refunds', id, record);
        await audit('refund_requested', { uid: input.uid, sourceId: input.sourceId, status, refusal });
        return record;
      }),

    auditLog: () => store.listRecords('eande:audit'),
  };
  return Object.freeze(service);
}

// ---------------------------------------------------------------------------
// Mountable endpoints
// ---------------------------------------------------------------------------

export interface EandEMountOptions {
  prefix?: string;
  /**
   * Resolve the authenticated uid for a request. Required for
   * uid-scoped endpoints; without it they fail closed with 401.
   * Wire this to endGO auth (requestor) in real apps — never trust a
   * uid claimed in a request body.
   */
  resolveUid?: (ctx: { request: { raw: Request } }) => string | undefined | Promise<string | undefined>;
  /**
   * Resolve the visitor id bound to this request (signed VID cookie /
   * token verification seam). Required for VID-scoped endpoints
   * (consent, usage, offers-with-vid, VID recovery): without it they
   * fail closed with 401, and a vid claimed in the body/query that
   * does not match the resolved vid is refused with 403.
   */
  resolveVid?: (ctx: { request: { raw: Request } }) => string | undefined | Promise<string | undefined>;
  /** Request body cap in bytes (content-length + streaming). Default 64 KiB. */
  maxBodyBytes?: number;
}

interface MountableApp {
  end(path: string, handler: Record<string, (ctx: never) => Promise<Response>>): unknown;
}

type Ctx = { request: { raw: Request } };

export function mountEandE(app: MountableApp, service: EandEService, options: EandEMountOptions = {}): void {
  const prefix = (options.prefix ?? '/eande').replace(/\/$/, '');
  const maxBodyBytes = options.maxBodyBytes ?? 64 * 1024;
  const uidOf = async (ctx: Ctx) => options.resolveUid?.(ctx);
  const vidOf = async (ctx: Ctx) => options.resolveVid?.(ctx);
  const unauthorized = () => Response.json({ error: 'unauthorized' }, { status: 401 });
  const forbidden = (error: string) => Response.json({ error }, { status: 403 });
  const bad = (error: string) => Response.json({ error }, { status: 400 });

  const readJson = async (
    ctx: Ctx,
  ): Promise<{ body: Record<string, unknown> } | { response: Response }> => {
    const capped = await readBodyCapped(ctx.request.raw, maxBodyBytes);
    if (!capped.ok) {
      return { response: Response.json({ error: 'body_too_large' }, { status: 413 }) };
    }
    try {
      const value: unknown = JSON.parse(capped.text || '{}');
      return {
        body: value && typeof value === 'object' ? (value as Record<string, unknown>) : {},
      };
    } catch {
      return { body: {} };
    }
  };

  /**
   * VID gate: resolveVid must exist and resolve, and any claimed vid
   * must match it. Returns the bound vid or an error response.
   */
  const boundVid = async (
    ctx: Ctx,
    claimed: unknown,
  ): Promise<{ vid: string } | { response: Response }> => {
    if (!options.resolveVid) return { response: unauthorized() };
    const vid = await vidOf(ctx);
    if (!vid) return { response: unauthorized() };
    if (claimed !== undefined && claimed !== vid) {
      return { response: forbidden('vid_mismatch') };
    }
    return { vid };
  };

  const consentHandler = async (ctx: Ctx) => {
    const parsed = await readJson(ctx);
    if ('response' in parsed) return parsed.response;
    const bound = await boundVid(ctx, parsed.body.vid);
    if ('response' in bound) return bound.response;
    const consent =
      parsed.body.categories && typeof parsed.body.categories === 'object'
        ? (parsed.body.categories as Partial<ConsentCategories>)
        : parsed.body.tracking === true;
    const record = await service.recordConsent(bound.vid, consent);
    return Response.json(record);
  };
  app.end(`${prefix}/consent`, { POST: consentHandler });

  const usageHandler = async (ctx: Ctx) => {
    const parsed = await readJson(ctx);
    if ('response' in parsed) return parsed.response;
    if (!Array.isArray(parsed.body.events)) return bad('vid_and_events_required');
    const bound = await boundVid(ctx, parsed.body.vid);
    if ('response' in bound) return bound.response;
    const result = await service.ingestUsage(bound.vid, parsed.body.events as UsageEvent[]);
    return Response.json(result, { status: result.accepted > 0 ? 200 : 403 });
  };
  app.end(`${prefix}/usage`, { POST: usageHandler });
  app.end(`${prefix}/events`, { POST: usageHandler });

  app.end(`${prefix}/offers`, {
    GET: async (ctx: Ctx) => {
      const url = new URL(ctx.request.raw.url);
      const claimedVid = url.searchParams.get('vid') ?? undefined;
      let vid: string | undefined;
      if (claimedVid !== undefined) {
        const bound = await boundVid(ctx, claimedVid);
        if ('response' in bound) return bound.response;
        vid = bound.vid;
      }
      const uid = await uidOf(ctx);
      return Response.json({ offers: await service.offers({ uid, vid }) });
    },
  });
  app.end(`${prefix}/entitlements`, {
    GET: async (ctx: Ctx) => {
      const uid = await uidOf(ctx);
      if (!uid) return unauthorized();
      return Response.json({ entitlements: await service.entitlements(uid) });
    },
  });
  app.end(`${prefix}/recover`, {
    POST: async (ctx: Ctx) => {
      const uid = await uidOf(ctx);
      if (!uid) return unauthorized();
      const parsed = await readJson(ctx);
      if ('response' in parsed) return parsed.response;
      const body = parsed.body;
      if (typeof body.vid === 'string') {
        const bound = await boundVid(ctx, body.vid);
        if ('response' in bound) return bound.response;
        try {
          await service.linkVisitor(bound.vid, uid);
        } catch (error) {
          const code = error instanceof CommerceError ? error.code : 'link_failed';
          return Response.json(
            { error: code },
            { status: code === 'vid_link_conflict' ? 409 : 400 },
          );
        }
        return Response.json({ linked: 'vid' });
      }
      if (typeof body.email === 'string' && typeof body.token === 'string') {
        const ok = await service.redeemEmailClaim(body.email, body.token, uid);
        return Response.json({ linked: ok ? 'email' : null }, { status: ok ? 200 : 400 });
      }
      return bad('vid_or_email_token_required');
    },
  });
  app.end(`${prefix}/subscriptions`, {
    POST: async (ctx: Ctx) => {
      const uid = await uidOf(ctx);
      if (!uid) return unauthorized();
      const parsed = await readJson(ctx);
      if ('response' in parsed) return parsed.response;
      const body = parsed.body;
      if (typeof body.sku !== 'string') return bad('sku_required');
      let vid: string | undefined;
      if (body.vid !== undefined) {
        const bound = await boundVid(ctx, body.vid);
        if ('response' in bound) return bound.response;
        vid = bound.vid;
      }
      try {
        return Response.json(
          await service.initiateSubscription({
            uid,
            sku: body.sku,
            vid,
            email: typeof body.email === 'string' ? body.email : undefined,
          }),
        );
      } catch (error) {
        return bad(error instanceof CommerceError ? error.code : 'subscription_failed');
      }
    },
  });
  app.end(`${prefix}/subscriptions/cancel`, {
    POST: async (ctx: Ctx) => {
      const uid = await uidOf(ctx);
      if (!uid) return unauthorized();
      const parsed = await readJson(ctx);
      if ('response' in parsed) return parsed.response;
      if (typeof parsed.body.subscriptionId !== 'string') return bad('subscription_id_required');
      try {
        await service.cancelSubscription(uid, parsed.body.subscriptionId);
        return Response.json({ canceled: true });
      } catch (error) {
        return bad(error instanceof CommerceError ? error.code : 'cancel_failed');
      }
    },
  });
  app.end(`${prefix}/refunds`, {
    POST: async (ctx: Ctx) => {
      const uid = await uidOf(ctx);
      if (!uid) return unauthorized();
      const parsed = await readJson(ctx);
      if ('response' in parsed) return parsed.response;
      if (typeof parsed.body.sourceId !== 'string') return bad('source_id_required');
      const record = await service.requestRefund({
        uid,
        sourceId: parsed.body.sourceId,
        reason: typeof parsed.body.reason === 'string' ? parsed.body.reason : '',
      });
      return Response.json(record, { status: record.status === 'refused' ? 400 : 200 });
    },
  });
}

/** Design-contract alias (docs/eande.design.md §8). */
export const createEandE = createEandEService;
export type EandE = EandEService;

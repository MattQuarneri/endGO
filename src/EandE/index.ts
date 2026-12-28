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
 * are PII-minimized (allowlisted shape, PII keys stripped, bounded
 * batch/field sizes). Entitlements derive from the commerce ledger;
 * EandE never grants access on its own say-so.
 */
import {
  CommerceError,
  deriveEntitlements,
  type Commerce,
  type CommerceProvider,
  type Entitlement,
} from '../commerce/index.js';

export interface ConsentRecord {
  vid: string;
  tracking: boolean;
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
}

export interface EandEService {
  recordConsent(vid: string, tracking: boolean): Promise<ConsentRecord>;
  consentFor(vid: string): Promise<ConsentRecord | undefined>;
  ingestUsage(
    vid: string,
    events: readonly UsageEvent[],
  ): Promise<{ accepted: number; reason?: string }>;
  usageFor(vid: string): Promise<readonly UsageEvent[]>;
  offers(input: { uid?: string; vid?: string }): Promise<readonly Offer[]>;
  entitlements(uid: string): Promise<readonly Entitlement[]>;
  hasEntitlement(uid: string, capability: string): Promise<boolean>;
  /** Link a visitor's purchases to an account (VID -> UID recovery). */
  linkVisitor(vid: string, uid: string): Promise<void>;
  /** Issue an email claim token via the mailer seam; token is hashed at rest. */
  requestEmailClaim(email: string): Promise<{ sent: boolean }>;
  /** Redeem a claim token, linking that email's purchases to uid. */
  redeemEmailClaim(email: string, token: string, uid: string): Promise<boolean>;
  initiateSubscription(input: {
    uid: string;
    vid?: string;
    email?: string;
    sku: string;
  }): Promise<{ checkoutUrl?: string; transactionId?: string }>;
  cancelSubscription(uid: string, subscriptionId: string): Promise<void>;
  requestRefund(input: { uid: string; sourceId: string; reason: string }): Promise<RefundRequest>;
  auditLog(): Promise<readonly { id: string; value: unknown }[]>;
}

const PII_KEYS = new Set([
  'email', 'name', 'phone', 'ip', 'address', 'password', 'token', 'ssn', 'dob',
]);
const MAX_PROP_KEYS = 16;
const MAX_PROP_VALUE_LEN = 128;
const MAX_EVENT_NAME_LEN = 64;

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

let counter = 0;
function defaultIdGen(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
  return c?.randomUUID?.() ?? `eande_${Date.now()}_${++counter}`;
}

export function createEandEService(options: EandEOptions): EandEService {
  const { commerce } = options;
  const store = commerce.store;
  const now = options.now ?? (() => Date.now());
  const idGen = options.idGen ?? defaultIdGen;
  const refundWindowMs = options.refundWindowMs ?? 30 * 24 * 60 * 60 * 1000;
  const maxUsageBatch = options.maxUsageBatch ?? 50;
  const claimTtlMs = options.claimTokenTtlMs ?? 60 * 60 * 1000;

  const audit = async (kind: string, detail: Record<string, unknown>) => {
    const id = idGen();
    await store.putRecord('eande:audit', id, { kind, at: now(), ...detail });
  };

  const links = async (): Promise<{
    vidToUid: Record<string, string>;
    emailToUid: Record<string, string>;
  }> => {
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

  // Entitlements with EandE recovery links applied on top of the
  // commerce ledger derivation.
  const deriveLinked = async () => {
    return deriveEntitlements(commerce.catalog, await store.listEvents(), {
      links: await links(),
      now: now(),
    });
  };

  const service: EandEService = {
    async recordConsent(vid, tracking) {
      if (!vid) throw new CommerceError('vid_required', 'consent requires a vid');
      const record: ConsentRecord = { vid, tracking: tracking === true, updatedAt: now() };
      await store.putRecord('eande:consent', vid, record);
      if (!record.tracking) await store.deleteRecord('eande:usage', vid);
      return record;
    },
    consentFor: (vid) => store.getRecord<ConsentRecord>('eande:consent', vid),

    async ingestUsage(vid, events) {
      // Server-side gate: stored consent decides, never the client's
      // claim in the same request. No consent => nothing stored.
      const consent = await service.consentFor(vid);
      if (!consent?.tracking) return { accepted: 0, reason: 'no_consent' };
      if (!Array.isArray(events) || events.length === 0) return { accepted: 0, reason: 'empty' };
      if (events.length > maxUsageBatch) return { accepted: 0, reason: 'batch_too_large' };
      const clean: UsageEvent[] = [];
      for (const event of events) {
        if (!event || typeof event.name !== 'string' || event.name.length > MAX_EVENT_NAME_LEN) {
          return { accepted: 0, reason: 'bad_event' };
        }
        const props: Record<string, string | number | boolean> = {};
        for (const [k, v] of Object.entries(event.props ?? {}).slice(0, MAX_PROP_KEYS)) {
          if (PII_KEYS.has(k.toLowerCase())) continue; // PII minimization
          if (typeof v === 'string') props[k] = v.slice(0, MAX_PROP_VALUE_LEN);
          else if (typeof v === 'number' || typeof v === 'boolean') props[k] = v;
        }
        clean.push({ name: event.name, at: typeof event.at === 'number' ? event.at : now(), props });
      }
      const existing = (await store.getRecord<UsageEvent[]>('eande:usage', vid)) ?? [];
      const merged = [...existing, ...clean].slice(-1000); // bounded retention
      await store.putRecord('eande:usage', vid, merged);
      return { accepted: clean.length };
    },
    usageFor: async (vid) =>
      (await store.getRecord<UsageEvent[]>('eande:usage', vid)) ?? [],

    async offers(input) {
      const owned = new Set<string>();
      if (input.uid) {
        for (const e of await service.entitlements(input.uid)) owned.add(e.capability);
      }
      const usage = input.vid ? await service.usageFor(input.vid) : [];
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

    async linkVisitor(vid, uid) {
      if (!vid || !uid) throw new CommerceError('link_required', 'linkVisitor requires vid and uid');
      await store.putRecord('eande:vid-links', vid, { uid, at: now() });
      await audit('visitor_linked', { vid, uid });
    },

    async requestEmailClaim(email) {
      const normalized = email.trim().toLowerCase();
      if (!normalized.includes('@')) throw new CommerceError('bad_email', 'claim requires an email');
      if (!options.mailer) {
        throw new CommerceError('mailer_not_bound', 'no claim mailer bound; failing closed');
      }
      const tokenBytes = crypto.getRandomValues(new Uint8Array(24));
      const token = [...tokenBytes].map((b) => b.toString(16).padStart(2, '0')).join('');
      await store.putRecord('eande:claims', normalized, {
        tokenHash: await sha256Hex(token),
        expiresAt: now() + claimTtlMs,
      });
      await options.mailer.sendClaimToken(normalized, token);
      await audit('claim_requested', { email: normalized });
      return { sent: true };
    },

    async redeemEmailClaim(email, token, uid) {
      const normalized = email.trim().toLowerCase();
      const claim = await store.getRecord<{ tokenHash: string; expiresAt: number }>(
        'eande:claims',
        normalized,
      );
      if (!claim || claim.expiresAt <= now()) return false;
      if ((await sha256Hex(token)) !== claim.tokenHash) return false;
      await store.deleteRecord('eande:claims', normalized);
      await store.putRecord('eande:email-links', normalized, { uid, at: now() });
      await audit('claim_redeemed', { email: normalized, uid });
      return true;
    },

    async initiateSubscription(input) {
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
      const owned = (await service.entitlements(uid)).some(
        (e) => e.kind === 'subscription' && e.sourceId === subscriptionId,
      );
      if (!owned) {
        throw new CommerceError('subscription_not_owned', 'subscription does not belong to uid');
      }
      if (!options.provider?.cancelSubscription) {
        throw new CommerceError('provider_not_bound', 'provider cannot cancel; failing closed');
      }
      await options.provider.cancelSubscription(subscriptionId);
      await audit('subscription_cancel_requested', { uid, subscriptionId });
    },

    async requestRefund(input) {
      const id = idGen();
      const base = { id, uid: input.uid, sourceId: input.sourceId, reason: input.reason, createdAt: now() };
      const entries = await store.listEvents();
      const purchase = entries.find(
        (e) => e.event.type === 'purchase.completed' && e.event.sourceId === input.sourceId,
      );
      const refuse = async (refusal: string): Promise<RefundRequest> => {
        const record: RefundRequest = { ...base, status: 'refused', refusal };
        await store.putRecord('eande:refunds', id, record);
        await audit('refund_refused', { uid: input.uid, sourceId: input.sourceId, refusal });
        return record;
      };
      if (!purchase) return refuse('purchase_not_found');
      const buyerUid = purchase.event.buyer.uid;
      const { vidToUid, emailToUid } = await links();
      const resolved =
        buyerUid ??
        (purchase.event.buyer.vid ? vidToUid[purchase.event.buyer.vid] : undefined) ??
        (purchase.event.buyer.email
          ? emailToUid[purchase.event.buyer.email.toLowerCase()]
          : undefined);
      if (resolved !== input.uid) return refuse('purchase_not_owned');
      if (now() - purchase.event.occurredAt > refundWindowMs) return refuse('outside_refund_window');
      const already = entries.some(
        (e) => e.event.type === 'purchase.refunded' && e.event.sourceId === input.sourceId,
      );
      if (already) return refuse('already_refunded');
      let status: RefundRequest['status'] = 'pending_review';
      if (options.provider?.refundPurchase) {
        await options.provider.refundPurchase(input.sourceId, purchase.event.amountMinor);
        status = 'submitted';
      }
      const record: RefundRequest = { ...base, status };
      await store.putRecord('eande:refunds', id, record);
      await audit('refund_requested', { uid: input.uid, sourceId: input.sourceId, status });
      return record;
    },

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
}

interface MountableApp {
  end(path: string, handler: Record<string, (ctx: never) => Promise<Response>>): unknown;
}

type Ctx = { request: { raw: Request } };

async function readJson(ctx: Ctx): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await ctx.request.raw.json();
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function mountEandE(app: MountableApp, service: EandEService, options: EandEMountOptions = {}): void {
  const prefix = (options.prefix ?? '/eande').replace(/\/$/, '');
  const uidOf = async (ctx: Ctx) => options.resolveUid?.(ctx);
  const unauthorized = () => Response.json({ error: 'unauthorized' }, { status: 401 });
  const bad = (error: string) => Response.json({ error }, { status: 400 });

  app.end(`${prefix}/consent`, {
    POST: async (ctx: Ctx) => {
      const body = await readJson(ctx);
      if (typeof body.vid !== 'string') return bad('vid_required');
      const record = await service.recordConsent(body.vid, body.tracking === true);
      return Response.json(record);
    },
  });
  app.end(`${prefix}/usage`, {
    POST: async (ctx: Ctx) => {
      const body = await readJson(ctx);
      if (typeof body.vid !== 'string' || !Array.isArray(body.events)) return bad('vid_and_events_required');
      const result = await service.ingestUsage(body.vid, body.events as UsageEvent[]);
      return Response.json(result, { status: result.accepted > 0 ? 200 : 403 });
    },
  });
  app.end(`${prefix}/events`, {
    POST: async (ctx: Ctx) => {
      const body = await readJson(ctx);
      if (typeof body.vid !== 'string' || !Array.isArray(body.events)) return bad('vid_and_events_required');
      const result = await service.ingestUsage(body.vid, body.events as UsageEvent[]);
      return Response.json(result, { status: result.accepted > 0 ? 200 : 403 });
    },
  });
  app.end(`${prefix}/offers`, {
    GET: async (ctx: Ctx) => {
      const url = new URL(ctx.request.raw.url);
      const uid = await uidOf(ctx);
      return Response.json({
        offers: await service.offers({ uid, vid: url.searchParams.get('vid') ?? undefined }),
      });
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
      const body = await readJson(ctx);
      if (typeof body.vid === 'string') {
        await service.linkVisitor(body.vid, uid);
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
      const body = await readJson(ctx);
      if (typeof body.sku !== 'string') return bad('sku_required');
      try {
        return Response.json(
          await service.initiateSubscription({
            uid,
            sku: body.sku,
            vid: typeof body.vid === 'string' ? body.vid : undefined,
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
      const body = await readJson(ctx);
      if (typeof body.subscriptionId !== 'string') return bad('subscription_id_required');
      try {
        await service.cancelSubscription(uid, body.subscriptionId);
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
      const body = await readJson(ctx);
      if (typeof body.sourceId !== 'string') return bad('source_id_required');
      const record = await service.requestRefund({
        uid,
        sourceId: body.sourceId,
        reason: typeof body.reason === 'string' ? body.reason : '',
      });
      return Response.json(record, { status: record.status === 'refused' ? 400 : 200 });
    },
  });
}

/** Design-contract alias (docs/eande.design.md §8). */
export const createEandE = createEandEService;
export type EandE = EandEService;

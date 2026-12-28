/**
 * endGO digital commerce — append-only ledger, storage seam, and
 * entitlement derivation.
 *
 * Webhooks are the only thing that grants or revokes access; browser
 * checkout events are UX hints, never proof of payment. Every verified
 * provider event is appended to the ledger first (deduplicated on
 * event id), and entitlements are a pure, replayable derivation over
 * the ledger: replaying the same ledger always converges to the same
 * entitlements, out-of-order delivery included, because derivation
 * orders by provider `occurredAt` (then ledger sequence) and lets the
 * newest state per source win.
 *
 * Storage is a cloudC-shaped seam: append/list for the ledger plus
 * small named records (consent, mandates, audit). The in-memory
 * reference implementation ships here; durable bindings (D1/KV/SQLite
 * via cloudC) implement the same interface — no fake D1/KV ships.
 */
import { CommerceError, type Catalog, type CommerceProviderId } from './catalog.js';

export type CommerceEventType =
  | 'purchase.completed'
  | 'purchase.refunded'
  | 'purchase.chargeback'
  | 'purchase.chargeback_reversed'
  | 'subscription.state'
  | 'customer.updated'
  | 'unknown';

export type SubscriptionStatus =
  | 'trialing'
  | 'active'
  | 'past_due'
  | 'paused'
  | 'canceled'
  | 'incomplete';

export interface CommerceEventItem {
  providerPriceId?: string;
  sku?: string;
  quantity: number;
  /** Provider-reported line amount in minor units, when known. */
  amountMinor?: number;
}

export interface BuyerHints {
  uid?: string;
  vid?: string;
  email?: string;
  providerCustomerId?: string;
}

export interface CommerceEvent {
  /** Provider event id; the dedupe key. */
  eventId: string;
  provider: CommerceProviderId;
  type: CommerceEventType;
  /** Provider event name before normalization, e.g. 'transaction.completed'. */
  rawType: string;
  /** Provider occurrence time, epoch ms. Orders derivation. */
  occurredAt: number;
  buyer: BuyerHints;
  /** Transaction id for purchases/refunds, subscription id for subscription.state. */
  sourceId?: string;
  items: readonly CommerceEventItem[];
  amountMinor?: number;
  currency?: string;
  subscription?: {
    id: string;
    status: SubscriptionStatus;
    currentPeriodEndsAt?: number;
    cancelAtPeriodEnd?: boolean;
  };
}

export interface LedgerEntry {
  seq: number;
  receivedAt: number;
  event: CommerceEvent;
}

/**
 * cloudC-shaped storage seam. Implementations must make `appendEvent`
 * atomic on `event.eventId` (unique constraint in durable stores) and
 * return entries in append order from `listEvents`.
 */
export interface CommerceStore {
  appendEvent(event: CommerceEvent, receivedAt: number): Promise<'inserted' | 'duplicate'>;
  listEvents(): Promise<readonly LedgerEntry[]>;
  putRecord(collection: string, id: string, value: unknown): Promise<void>;
  getRecord<T = unknown>(collection: string, id: string): Promise<T | undefined>;
  listRecords<T = unknown>(collection: string): Promise<readonly { id: string; value: T }[]>;
  deleteRecord(collection: string, id: string): Promise<void>;
}

/** In-memory reference store. Durable deployments bind cloudC storage. */
export class InMemoryCommerceStore implements CommerceStore {
  private entries: LedgerEntry[] = [];
  private seen = new Set<string>();
  private records = new Map<string, Map<string, unknown>>();

  async appendEvent(event: CommerceEvent, receivedAt: number): Promise<'inserted' | 'duplicate'> {
    if (!event || typeof event.eventId !== 'string' || event.eventId === '') {
      throw new CommerceError('ledger_event_id', 'ledger event requires an eventId');
    }
    if (this.seen.has(event.eventId)) return 'duplicate';
    this.seen.add(event.eventId);
    this.entries.push(Object.freeze({ seq: this.entries.length + 1, receivedAt, event }));
    return 'inserted';
  }

  async listEvents(): Promise<readonly LedgerEntry[]> {
    return [...this.entries];
  }

  async putRecord(collection: string, id: string, value: unknown): Promise<void> {
    let col = this.records.get(collection);
    if (!col) this.records.set(collection, (col = new Map()));
    col.set(id, value);
  }

  async getRecord<T = unknown>(collection: string, id: string): Promise<T | undefined> {
    return this.records.get(collection)?.get(id) as T | undefined;
  }

  async listRecords<T = unknown>(collection: string): Promise<readonly { id: string; value: T }[]> {
    return [...(this.records.get(collection) ?? new Map()).entries()].map(([id, value]) => ({
      id,
      value: value as T,
    }));
  }

  async deleteRecord(collection: string, id: string): Promise<void> {
    this.records.get(collection)?.delete(id);
  }
}

export interface EntitlementPolicy {
  /**
   * past_due handling. Default 'revoke' (immediate, the MonyTyme
   * policy Matthew kept); 'grace' grants until the current period
   * ends. Configurable, never buried logic.
   */
  pastDue?: 'revoke' | 'grace';
  /** Partial refund revokes only at >=100% cumulative unless true. */
  partialRefundRevokes?: boolean;
}

export interface Entitlement {
  uid: string;
  capability: string;
  sku: string;
  /** Purchase transaction id or subscription id that sourced the grant. */
  sourceId: string;
  kind: 'purchase' | 'subscription';
  grantedAt: number;
  expiresAt?: number;
}

export interface DerivationResult {
  entitlements: readonly Entitlement[];
  /** Buyers flagged by an open chargeback; agent intents refuse them. */
  disputedUids: readonly string[];
  /** Human-readable reasons grants were withheld (unmapped, tampered). */
  notes: readonly string[];
}

export interface IdentityLinks {
  vidToUid?: Readonly<Record<string, string>>;
  emailToUid?: Readonly<Record<string, string>>;
}

function resolveUid(buyer: BuyerHints, links: IdentityLinks): string | undefined {
  if (buyer.uid) return buyer.uid;
  if (buyer.vid && links.vidToUid?.[buyer.vid]) return links.vidToUid[buyer.vid];
  if (buyer.email && links.emailToUid?.[buyer.email.toLowerCase()]) {
    return links.emailToUid[buyer.email.toLowerCase()];
  }
  return undefined;
}

interface GrantState extends Entitlement {
  revoked: boolean;
}

/**
 * Derive entitlements by replaying ledger entries. Pure: same input,
 * same output, regardless of delivery order or duplicate deliveries
 * (duplicates never reach the ledger; stale subscription states lose
 * to newer ones by occurredAt ordering).
 */
export function deriveEntitlements(
  catalog: Catalog,
  entries: readonly LedgerEntry[],
  options: { policy?: EntitlementPolicy; links?: IdentityLinks; now?: number } = {},
): DerivationResult {
  const policy = options.policy ?? {};
  const links = options.links ?? {};
  const now = options.now ?? Date.now();
  const ordered = [...entries].sort(
    (a, b) => a.event.occurredAt - b.event.occurredAt || a.seq - b.seq,
  );
  const grants = new Map<string, GrantState>();
  const purchaseAmounts = new Map<string, number>();
  const refundedBySource = new Map<string, number>();
  const chargebackSources = new Set<string>();
  const disputed = new Set<string>();
  const notes: string[] = [];
  const key = (uid: string, cap: string, sourceId: string) => `${uid}|${cap}|${sourceId}`;

  const grantItems = (
    event: CommerceEvent,
    uid: string,
    sourceId: string,
    kind: 'purchase' | 'subscription',
    expiresAt: number | undefined,
  ) => {
    for (const line of event.items) {
      const item =
        (line.sku ? catalog.bySku(line.sku) : undefined) ??
        (line.providerPriceId
          ? catalog.byProviderPriceId(event.provider, line.providerPriceId)
          : undefined);
      if (!item) {
        // Unmapped provider prices are ledger-recorded, grant nothing.
        notes.push(
          `unmapped item grants nothing: ${line.providerPriceId ?? line.sku ?? '?'} (${event.rawType})`,
        );
        continue;
      }
      const qty = Number.isInteger(line.quantity) && line.quantity > 0 ? line.quantity : 1;
      // Catalog truth: a provider line amount below catalog price x
      // quantity is treated as tampering/misbinding and grants
      // nothing (fail closed). Absent amounts (subscription states)
      // are not amount-checked; the provider state is the evidence.
      if (
        kind === 'purchase' &&
        line.amountMinor !== undefined &&
        line.amountMinor < item.priceMinor * qty
      ) {
        notes.push(
          `amount below catalog truth grants nothing: ${item.sku} paid ${line.amountMinor} < ${item.priceMinor * qty}`,
        );
        continue;
      }
      for (const capability of item.grants) {
        const k = key(uid, capability, sourceId);
        grants.set(k, {
          uid,
          capability,
          sku: item.sku,
          sourceId,
          kind,
          grantedAt: event.occurredAt,
          expiresAt:
            expiresAt ?? (item.grantTtlMs ? event.occurredAt + item.grantTtlMs : undefined),
          revoked: chargebackSources.has(sourceId),
        });
      }
    }
  };

  const revokeSource = (sourceId: string) => {
    for (const grant of grants.values()) {
      if (grant.sourceId === sourceId) grant.revoked = true;
    }
  };

  for (const { event } of ordered) {
    const uid = resolveUid(event.buyer, links);
    switch (event.type) {
      case 'purchase.completed': {
        if (!uid || !event.sourceId) {
          notes.push(`purchase without resolvable buyer grants nothing: ${event.eventId}`);
          break;
        }
        if (event.amountMinor !== undefined) purchaseAmounts.set(event.sourceId, event.amountMinor);
        grantItems(event, uid, event.sourceId, 'purchase', undefined);
        break;
      }
      case 'subscription.state': {
        const sub = event.subscription;
        if (!uid || !sub) break;
        // Newest state replaces the subscription's grants wholesale.
        revokeSource(sub.id);
        const periodEnd = sub.currentPeriodEndsAt;
        let grantsNow = false;
        let expiresAt: number | undefined;
        if (sub.status === 'active' || sub.status === 'trialing') {
          grantsNow = true;
          expiresAt = periodEnd;
        } else if (sub.status === 'past_due') {
          // Default: immediate revoke. Grace: grant to period end.
          grantsNow = policy.pastDue === 'grace' && periodEnd !== undefined && periodEnd > now;
          expiresAt = periodEnd;
        } else if (sub.status === 'canceled') {
          // Scheduled cancel keeps access until period end; immediate
          // cancel (no future period end) revokes now.
          grantsNow =
            sub.cancelAtPeriodEnd === true && periodEnd !== undefined && periodEnd > now;
          expiresAt = periodEnd;
        }
        // paused / incomplete grant nothing.
        if (grantsNow) grantItems(event, uid, sub.id, 'subscription', expiresAt);
        break;
      }
      case 'purchase.refunded': {
        if (!event.sourceId) break;
        const refunded = (refundedBySource.get(event.sourceId) ?? 0) + (event.amountMinor ?? 0);
        refundedBySource.set(event.sourceId, refunded);
        const original = purchaseAmounts.get(event.sourceId);
        const full =
          event.amountMinor === undefined ||
          original === undefined ||
          refunded >= original;
        // Source-scoped: only this purchase's grants revoke.
        if (full || policy.partialRefundRevokes) revokeSource(event.sourceId);
        else notes.push(`partial refund keeps grants: ${event.sourceId}`);
        break;
      }
      case 'purchase.chargeback': {
        if (!event.sourceId) break;
        chargebackSources.add(event.sourceId);
        revokeSource(event.sourceId);
        if (uid) disputed.add(uid);
        break;
      }
      case 'purchase.chargeback_reversed': {
        if (!event.sourceId) break;
        chargebackSources.delete(event.sourceId);
        for (const grant of grants.values()) {
          if (grant.sourceId === event.sourceId) grant.revoked = false;
        }
        if (uid) disputed.delete(uid);
        break;
      }
      default:
        break; // customer.updated / unknown: recorded, no grant effect
    }
  }

  const entitlements = [...grants.values()]
    .filter((g) => !g.revoked && (g.expiresAt === undefined || g.expiresAt > now))
    .map(({ revoked: _revoked, ...rest }) => Object.freeze(rest))
    .sort((a, b) => a.uid.localeCompare(b.uid) || a.capability.localeCompare(b.capability));
  return Object.freeze({
    entitlements: Object.freeze(entitlements),
    disputedUids: Object.freeze([...disputed].sort()),
    notes: Object.freeze(notes),
  });
}

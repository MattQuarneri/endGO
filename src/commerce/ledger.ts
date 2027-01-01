/**
 * endGO digital commerce — append-only ledger, storage seam, and
 * entitlement derivation.
 *
 * Webhooks are the only thing that grants or revokes access; browser
 * checkout events are UX hints, never proof of payment. Every verified
 * provider event is appended to the ledger first (deduplicated on
 * event id), and entitlements are a pure, replayable derivation over
 * the ledger: replaying the same ledger always converges to the same
 * entitlements, out-of-order delivery included.
 *
 * Derivation is fail-closed against adversarial-but-verified events
 * (misbindings, tampered custom data, provider quirks):
 *  - kind/event matching: a subscription SKU in a one-time transaction
 *    grants nothing (never lifetime), and a digital/service SKU in a
 *    subscription-state event grants nothing. Subscription access
 *    comes only from subscription state, keyed to the subscription id
 *    and expiring at the period end.
 *  - identity conflicts quarantine: when uid/vid/email hints resolve
 *    to different uids, or a source (transaction/subscription) is
 *    re-presented under a different uid than its first owner, the
 *    event grants nothing and the conflict is recorded.
 *  - revocations are per-source and per-reason: a chargeback reversal
 *    clears only the chargeback revocation, never a refund; the
 *    disputed flag is derived per open-chargeback source from the
 *    ledger buyer of that purchase, not from the chargeback event's
 *    own buyer hints.
 *  - ordering: a revocation that arrives before its purchase is a
 *    pending revocation applied when the purchase lands; occurredAt
 *    beyond clock-skew of ingest is clamped to ingest time (a future
 *    timestamp cannot make a grant unrevocable); a missing occurredAt
 *    sorts before known times (never "newest"), tie-broken by ledger
 *    sequence.
 *  - amounts/currency: purchase lines must be verifiable against
 *    catalog truth in the catalog currency — an absent line amount is
 *    allocated from the transaction total, and anything unverifiable
 *    grants nothing.
 *
 * Storage is a cloudC-shaped seam: append/list for the ledger plus
 * small named records (consent, mandates, audit). The in-memory
 * reference implementation ships here; the D1 durable binding ships
 * in src/commerce/cloudflare.ts (`endgo/commerce/cloudflare`).
 * Records/events are deep-cloned and deep-frozen on ingest so caller
 * mutation can never rewrite history.
 */
import {
  CommerceError,
  type Catalog,
  type CatalogItem,
  type CommerceProviderId,
} from './catalog.js';

export type CommerceEventType =
  | 'purchase.completed'
  | 'purchase.refunded'
  | 'purchase.chargeback'
  | 'purchase.chargeback_reversed'
  | 'purchase.chargeback_warning'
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
  /** Intent/order correlation id round-tripped in provider custom data. */
  orderRef?: string;
  agentId?: string;
}

export interface CommerceEvent {
  /** Provider event id; the dedupe key. */
  eventId: string;
  provider: CommerceProviderId;
  type: CommerceEventType;
  /** Provider event name before normalization, e.g. 'transaction.completed'. */
  rawType: string;
  /**
   * Provider occurrence time, epoch ms. Orders derivation. Absent when
   * the provider sent none/invalid — derivation then treats the event
   * as older than any timed event (sequence tiebreak), never newest.
   */
  occurredAt?: number;
  buyer: BuyerHints;
  /** Transaction id for purchases/refunds, subscription id for subscription.state. */
  sourceId?: string;
  /** Subscription this transaction belongs to, when the provider says so. */
  subscriptionId?: string;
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
 *
 * `putRecordIfAbsent` / `compareAndSwapRecord` are the atomic record
 * primitives single-use claims, refund reservations, and intent
 * checkout claims need across instances. Durable bindings should
 * implement them (unique insert / conditional update); when absent,
 * callers fall back to in-process serialization, which is only safe
 * for single-instance deployments.
 */
export interface CommerceStore {
  appendEvent(event: CommerceEvent, receivedAt: number): Promise<'inserted' | 'duplicate'>;
  listEvents(): Promise<readonly LedgerEntry[]>;
  putRecord(collection: string, id: string, value: unknown): Promise<void>;
  getRecord<T = unknown>(collection: string, id: string): Promise<T | undefined>;
  listRecords<T = unknown>(collection: string): Promise<readonly { id: string; value: T }[]>;
  deleteRecord(collection: string, id: string): Promise<void>;
  /** Insert only if absent; resolves true when this call inserted. */
  putRecordIfAbsent?(collection: string, id: string, value: unknown): Promise<boolean>;
  /**
   * Replace `expected` (deep-equal) with `value` (undefined deletes);
   * resolves true when the swap happened.
   */
  compareAndSwapRecord?(
    collection: string,
    id: string,
    expected: unknown,
    value: unknown,
  ): Promise<boolean>;
}

/** Deep-clone plain data (objects/arrays/primitives) and freeze it. */
export function freezeClone<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return Object.freeze(value.map((v) => freezeClone(v))) as T;
  }
  const proto = Object.getPrototypeOf(value) as unknown;
  if (proto !== Object.prototype && proto !== null) {
    // Non-plain object (Date, class instance): freeze in place rather
    // than guessing a clone; ledger/record data is plain by contract.
    return Object.freeze(value);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    // defineProperty, not assignment: an own '__proto__' key (legal
    // JSON) must round-trip as data, not silently set the prototype
    // and vanish.
    Object.defineProperty(out, k, {
      value: freezeClone(v), enumerable: true, writable: true, configurable: true,
    });
  }
  return Object.freeze(out) as T;
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const aKeys = Object.keys(a as Record<string, unknown>);
  const bKeys = Object.keys(b as Record<string, unknown>);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (k) =>
      Object.prototype.hasOwnProperty.call(b, k) &&
      deepEqual(
        (a as Record<string, unknown>)[k],
        (b as Record<string, unknown>)[k],
      ),
  );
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
    // Clone+freeze: mutating the caller's event object after ingest
    // must not rewrite the ledger.
    this.entries.push(
      Object.freeze({ seq: this.entries.length + 1, receivedAt, event: freezeClone(event) }),
    );
    return 'inserted';
  }

  async listEvents(): Promise<readonly LedgerEntry[]> {
    return [...this.entries];
  }

  private collection(name: string): Map<string, unknown> {
    let col = this.records.get(name);
    if (!col) this.records.set(name, (col = new Map()));
    return col;
  }

  async putRecord(collection: string, id: string, value: unknown): Promise<void> {
    this.collection(collection).set(id, freezeClone(value));
  }

  async putRecordIfAbsent(collection: string, id: string, value: unknown): Promise<boolean> {
    const col = this.collection(collection);
    if (col.has(id)) return false;
    col.set(id, freezeClone(value));
    return true;
  }

  async compareAndSwapRecord(
    collection: string,
    id: string,
    expected: unknown,
    value: unknown,
  ): Promise<boolean> {
    const col = this.collection(collection);
    if (!deepEqual(col.get(id), expected)) return false;
    if (value === undefined) col.delete(id);
    else col.set(id, freezeClone(value));
    return true;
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
   * past_due handling. Default 'revoke' (immediate, MonyTyme's policy,
   * kept as the built default pending Matthew's ratification for
   * endGO); 'grace' grants until the current period ends.
   * Configurable, never buried logic.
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
  /** Identity conflicts quarantined during derivation (granted nothing). */
  conflicts: readonly string[];
  /** Surfaced warnings (e.g. chargeback_warning) that grant/revoke nothing. */
  warnings: readonly string[];
}

/**
 * Identity links. A value may be a list when two link sources disagree
 * (e.g. commerce-declared vs EandE recovery links): resolution then
 * sees both claims and quarantines on conflict instead of one source
 * silently overwriting the other.
 */
export interface IdentityLinks {
  vidToUid?: Readonly<Record<string, string | readonly string[]>>;
  emailToUid?: Readonly<Record<string, string | readonly string[]>>;
}

export interface BuyerResolution {
  uid?: string;
  /** True when hints resolve to more than one distinct uid. */
  conflict: boolean;
  /** Every distinct uid the hints claimed. */
  claimedUids: readonly string[];
}

function linkClaims(
  map: IdentityLinks['vidToUid'],
  key: string | undefined,
): string[] {
  if (!map || !key) return [];
  const value = map[key];
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value]).filter(
    (v): v is string => typeof v === 'string' && v !== '',
  );
}

/**
 * Resolve a buyer from uid/vid/email hints. All hints must agree:
 * a direct uid that contradicts a vid/email link (or links that
 * contradict each other) is a conflict — the caller must quarantine
 * (grant nothing), never pick a winner.
 */
export function resolveBuyerUid(buyer: BuyerHints, links: IdentityLinks): BuyerResolution {
  const claimed = new Set<string>();
  if (buyer.uid) claimed.add(buyer.uid);
  for (const uid of linkClaims(links.vidToUid, buyer.vid)) claimed.add(uid);
  for (const uid of linkClaims(links.emailToUid, buyer.email?.toLowerCase())) claimed.add(uid);
  const claimedUids = [...claimed];
  if (claimedUids.length === 1) return { uid: claimedUids[0], conflict: false, claimedUids };
  return { conflict: claimedUids.length > 1, claimedUids };
}

/** Merge link sources, preserving disagreements as multi-claims. */
export function mergeIdentityLinks(
  ...sources: readonly (IdentityLinks | undefined)[]
): IdentityLinks {
  const merge = (
    pick: (links: IdentityLinks) => IdentityLinks['vidToUid'],
  ): Record<string, string | readonly string[]> => {
    const out: Record<string, Set<string>> = {};
    for (const source of sources) {
      if (!source) continue;
      const map = pick(source);
      if (!map) continue;
      for (const [key, value] of Object.entries(map)) {
        const set = (out[key] ??= new Set());
        for (const uid of Array.isArray(value) ? value : [value]) {
          if (typeof uid === 'string' && uid !== '') set.add(uid);
        }
      }
    }
    const result: Record<string, string | readonly string[]> = {};
    for (const [key, set] of Object.entries(out)) {
      const values = [...set];
      result[key] = values.length === 1 ? values[0] : values;
    }
    return result;
  };
  return {
    vidToUid: merge((l) => l.vidToUid),
    emailToUid: merge((l) => l.emailToUid),
  };
}

/** Clock-skew allowance before a future occurredAt is clamped to ingest. */
export const OCCURRED_AT_SKEW_MS = 5 * 60 * 1000;

/**
 * Effective occurrence time for display/expiry: provider time clamped
 * to ingest+skew; missing/invalid falls back to ingest time.
 */
export function effectiveOccurredAt(entry: LedgerEntry): number {
  const at = entry.event.occurredAt;
  if (typeof at !== 'number' || !Number.isFinite(at)) return entry.receivedAt;
  // Beyond skew in the future: treated as ingest time, so it cannot
  // outrank revocations that arrive after it.
  return at > entry.receivedAt + OCCURRED_AT_SKEW_MS ? entry.receivedAt : at;
}

/**
 * Sort key for derivation order. Missing/invalid occurredAt sorts
 * before every timed event (it is never the newest state), and a
 * future occurredAt beyond skew is clamped to ingest time so it
 * cannot outrank later revocations. Sequence breaks ties.
 */
function sortTime(entry: LedgerEntry): number {
  const at = entry.event.occurredAt;
  if (typeof at !== 'number' || !Number.isFinite(at)) return Number.NEGATIVE_INFINITY;
  return at > entry.receivedAt + OCCURRED_AT_SKEW_MS ? entry.receivedAt : at;
}

interface GrantState extends Entitlement {
  refundRevoked: boolean;
  chargebackRevoked: boolean;
}

interface SourceState {
  /** First uid that owned this source; later different uids quarantine. */
  ownerUid?: string;
  purchaseSeen: boolean;
  purchaseAmountMinor?: number;
  purchaseCurrency?: string;
  refundedTotalMinor: number;
  /** Full-refund revocation (incl. pending, before the purchase lands). */
  refundRevoked: boolean;
  /** Open chargeback (incl. pending, before the purchase lands). */
  chargebackOpen: boolean;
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
  const ordered = [...entries].sort((a, b) => {
    const ta = sortTime(a);
    const tb = sortTime(b);
    if (ta !== tb) return ta < tb ? -1 : 1;
    return a.seq - b.seq;
  });
  const grants = new Map<string, GrantState>();
  const sources = new Map<string, SourceState>();
  const notes: string[] = [];
  const conflicts: string[] = [];
  const warnings: string[] = [];
  const key = (uid: string, cap: string, sourceId: string) => `${uid}|${cap}|${sourceId}`;

  const sourceOf = (sourceId: string): SourceState => {
    let source = sources.get(sourceId);
    if (!source) {
      source = {
        purchaseSeen: false,
        refundedTotalMinor: 0,
        refundRevoked: false,
        chargebackOpen: false,
      };
      sources.set(sourceId, source);
    }
    return source;
  };

  const syncRevocation = (sourceId: string) => {
    const source = sourceOf(sourceId);
    for (const grant of grants.values()) {
      if (grant.sourceId !== sourceId) continue;
      grant.refundRevoked = source.refundRevoked;
      grant.chargebackRevoked = source.chargebackOpen;
    }
  };

  const revokeSourceGrants = (sourceId: string) => {
    // Subscription state replacement: prior grants for the source die
    // regardless of refund/chargeback flags.
    for (const [k, grant] of grants) {
      if (grant.sourceId === sourceId) grants.delete(k);
    }
  };

  interface ResolvedLine {
    item: CatalogItem;
    quantity: number;
    amountMinor?: number;
  }

  const grantItems = (
    event: CommerceEvent,
    entry: LedgerEntry,
    uid: string,
    sourceId: string,
    kind: 'purchase' | 'subscription',
    expiresAt: number | undefined,
  ) => {
    const source = sourceOf(sourceId);
    const lines: ResolvedLine[] = [];
    for (const line of event.items) {
      const bySku = line.sku ? catalog.bySku(line.sku) : undefined;
      const byPrice = line.providerPriceId
        ? catalog.byProviderPriceId(event.provider, line.providerPriceId)
        : undefined;
      if (bySku && byPrice && bySku.sku !== byPrice.sku) {
        conflicts.push(
          `line sku/price conflict grants nothing: sku ${line.sku} vs price ${line.providerPriceId} (${event.rawType})`,
        );
        continue;
      }
      const item = bySku ?? byPrice;
      if (!item) {
        // Unmapped provider prices are ledger-recorded, grant nothing.
        notes.push(
          `unmapped item grants nothing: ${line.providerPriceId ?? line.sku ?? '?'} (${event.rawType})`,
        );
        continue;
      }
      if (item.provider !== event.provider) {
        notes.push(
          `provider mismatch grants nothing: ${item.sku} is bound to ${item.provider}, event from ${event.provider}`,
        );
        continue;
      }
      // Kind/event matching: subscription SKUs grant only via
      // subscription state (period-bounded, never lifetime from a
      // one-time transaction); digital/service SKUs grant only via a
      // completed purchase, never via subscription state.
      const kindOk =
        kind === 'purchase'
          ? item.kind === 'digital' || item.kind === 'service'
          : item.kind === 'subscription';
      if (!kindOk) {
        notes.push(
          `kind/event mismatch grants nothing: ${item.sku} (${item.kind}) in ${event.rawType}`,
        );
        continue;
      }
      if (!Number.isInteger(line.quantity) || line.quantity < 1) {
        notes.push(`bad quantity grants nothing: ${item.sku} quantity ${String(line.quantity)}`);
        continue;
      }
      // Currency must match catalog truth. Purchases must declare it;
      // subscription state may omit it (provider state is evidence)
      // but a declared mismatch grants nothing.
      const currency = event.currency?.toUpperCase();
      if (currency !== item.currency && (kind === 'purchase' || currency !== undefined)) {
        notes.push(
          `currency mismatch grants nothing: ${item.sku} catalog ${item.currency}, event ${currency ?? 'absent'}`,
        );
        continue;
      }
      lines.push({ item, quantity: line.quantity, amountMinor: line.amountMinor });
    }

    // Amount verification (purchases): every line must be verifiable
    // against catalog truth. Explicit line amounts check directly;
    // absent line amounts are allocated from the transaction total
    // (residual after explicit lines must cover their catalog total);
    // anything else is unverifiable and grants nothing.
    let absentLinesVerified = false;
    if (kind === 'purchase') {
      const absent = lines.filter((l) => l.amountMinor === undefined);
      if (absent.length > 0) {
        const total = event.amountMinor;
        const explicitSum = lines.reduce(
          (sum, l) => sum + (l.amountMinor !== undefined && Number.isFinite(l.amountMinor) ? l.amountMinor : 0),
          0,
        );
        const absentExpected = absent.reduce(
          (sum, l) => sum + l.item.priceMinor * l.quantity,
          0,
        );
        absentLinesVerified =
          total !== undefined &&
          Number.isFinite(total) &&
          total - explicitSum >= absentExpected;
      }
    }

    const grantedAt = effectiveOccurredAt(entry);
    for (const line of lines) {
      if (kind === 'purchase') {
        if (line.amountMinor !== undefined) {
          if (
            !Number.isFinite(line.amountMinor) ||
            line.amountMinor < line.item.priceMinor * line.quantity
          ) {
            notes.push(
              `amount below catalog truth grants nothing: ${line.item.sku} paid ${line.amountMinor} < ${line.item.priceMinor * line.quantity}`,
            );
            continue;
          }
        } else if (!absentLinesVerified) {
          notes.push(
            `unverifiable amount grants nothing: ${line.item.sku} has no line amount and the transaction total does not cover catalog truth`,
          );
          continue;
        }
      }
      for (const capability of line.item.grants) {
        const k = key(uid, capability, sourceId);
        grants.set(k, {
          uid,
          capability,
          sku: line.item.sku,
          sourceId,
          kind,
          grantedAt,
          expiresAt:
            expiresAt ??
            (line.item.grantTtlMs ? grantedAt + line.item.grantTtlMs : undefined),
          refundRevoked: source.refundRevoked,
          chargebackRevoked: source.chargebackOpen,
        });
      }
    }
  };

  /**
   * Claim/check source ownership. Returns true when `uid` may act as
   * this source's owner; a different established owner quarantines.
   */
  const claimOwnership = (
    sourceId: string,
    uid: string,
    event: CommerceEvent,
  ): boolean => {
    const source = sourceOf(sourceId);
    if (source.ownerUid === undefined) {
      source.ownerUid = uid;
      return true;
    }
    if (source.ownerUid === uid) return true;
    conflicts.push(
      `identity conflict quarantined: source ${sourceId} owned by ${source.ownerUid}, ` +
        `${event.rawType} claims ${uid}; grants nothing`,
    );
    return false;
  };

  for (const entry of ordered) {
    const { event } = entry;
    const resolution = resolveBuyerUid(event.buyer, links);
    const uid = resolution.uid;
    if (resolution.conflict) {
      conflicts.push(
        `identity conflict quarantined: ${event.rawType} ${event.eventId} hints claim ` +
          `${resolution.claimedUids.join(', ')}; grants nothing`,
      );
    }
    switch (event.type) {
      case 'purchase.completed': {
        if (!event.sourceId) {
          notes.push(`purchase without source id grants nothing: ${event.eventId}`);
          break;
        }
        if (!uid) {
          notes.push(
            `purchase without resolvable buyer grants nothing: ${event.eventId}`,
          );
          break;
        }
        // Duplicate transaction under a different uid: second grants
        // nothing (first owner stands).
        if (!claimOwnership(event.sourceId, uid, event)) break;
        const source = sourceOf(event.sourceId);
        const firstPurchase = !source.purchaseSeen;
        source.purchaseSeen = true;
        if (firstPurchase) {
          const lineSum = event.items.every(
            (l) => l.amountMinor !== undefined && Number.isFinite(l.amountMinor),
          )
            ? event.items.reduce((sum, l) => sum + (l.amountMinor ?? 0), 0)
            : undefined;
          source.purchaseAmountMinor =
            event.amountMinor !== undefined &&
            Number.isFinite(event.amountMinor) &&
            event.amountMinor >= 0
              ? event.amountMinor
              : lineSum;
          source.purchaseCurrency = event.currency?.toUpperCase();
          // Pending partial refunds that landed before the purchase:
          // cumulative >= purchase total revokes from the start.
          if (
            !source.refundRevoked &&
            source.refundedTotalMinor > 0 &&
            (policy.partialRefundRevokes ||
              source.purchaseAmountMinor === undefined ||
              source.refundedTotalMinor >= source.purchaseAmountMinor)
          ) {
            source.refundRevoked = true;
          }
        }
        grantItems(event, entry, uid, event.sourceId, 'purchase', undefined);
        break;
      }
      case 'subscription.state': {
        const sub = event.subscription;
        if (!sub || !sub.id) break;
        if (event.items.length === 0) {
          // An empty-items state (provider partial payload) must not
          // revoke or re-own an existing subscription.
          notes.push(`empty-items subscription event ignored: ${sub.id} (${event.rawType})`);
          break;
        }
        const periodEnd = sub.currentPeriodEndsAt;
        const periodUsable =
          periodEnd !== undefined && Number.isFinite(periodEnd) && periodEnd > now;
        let grantsNow = false;
        if (sub.status === 'active' || sub.status === 'trialing') {
          // Period-bounded only: an active state with no period end
          // would otherwise grant lifetime access.
          grantsNow = periodUsable;
          if (!periodUsable) {
            notes.push(
              `subscription ${sub.id} ${sub.status} without a future period end grants nothing`,
            );
          }
        } else if (sub.status === 'past_due') {
          // Default: immediate revoke. Grace: grant to period end.
          grantsNow = policy.pastDue === 'grace' && periodUsable;
        } else if (sub.status === 'canceled') {
          // Scheduled cancel keeps access until period end; immediate
          // cancel (no future period end) revokes now.
          grantsNow = sub.cancelAtPeriodEnd === true && periodUsable;
        }
        // paused / incomplete grant nothing.
        if (!uid) {
          // No resolvable buyer (provider payload without custom_data
          // is the realistic shape for lifecycle events): the state
          // still applies to the established owner of this
          // subscription — otherwise a past_due/canceled event that
          // names nobody would leave the grant standing forever.
          // Conflicting hints (e.g. custom_data uid=u1 while the vid
          // was later linked to u2 by shared-browser recovery)
          // quarantine GRANTING as before — grants never transfer or
          // re-own on conflict. But a revoking state is provider
          // truth about the subscription itself (same rule as the
          // different-single-uid claim below): it still revokes the
          // established owner's grants, or a signed cancel/past_due
          // would leave the grant standing to period end. With no
          // owner established there is nothing to grant or revoke.
          const ownerUid = sourceOf(sub.id).ownerUid;
          if (!ownerUid) {
            notes.push(`subscription without resolvable buyer grants nothing: ${event.eventId}`);
            break;
          }
          if (resolution.conflict && grantsNow) break;
          revokeSourceGrants(sub.id);
          if (grantsNow) grantItems(event, entry, ownerUid, sub.id, 'subscription', periodEnd);
          break;
        }
        // Re-grant/re-state under a different uid quarantines: grants
        // never transfer. But a revoking state is provider truth
        // about the subscription itself, so it still revokes the
        // established owner's grants.
        if (!claimOwnership(sub.id, uid, event)) {
          if (!grantsNow) revokeSourceGrants(sub.id);
          break;
        }
        // Newest state replaces the subscription's grants wholesale.
        revokeSourceGrants(sub.id);
        if (grantsNow) grantItems(event, entry, uid, sub.id, 'subscription', periodEnd);
        break;
      }
      case 'purchase.refunded': {
        if (!event.sourceId) break;
        const source = sourceOf(event.sourceId);
        // Absent/negative/non-finite refund amounts fail closed: the
        // refund is treated as full. A negative amount must never
        // offset later refunds or resurrect grants.
        const amountUsable =
          event.amountMinor !== undefined &&
          Number.isFinite(event.amountMinor) &&
          event.amountMinor >= 0;
        const currencyMismatch =
          event.currency !== undefined &&
          source.purchaseCurrency !== undefined &&
          event.currency.toUpperCase() !== source.purchaseCurrency;
        if (!amountUsable || currencyMismatch) {
          source.refundRevoked = true;
          notes.push(
            `refund with ${currencyMismatch ? 'mismatched currency' : 'absent/invalid amount'} revokes fully: ${event.sourceId}`,
          );
        } else {
          source.refundedTotalMinor += event.amountMinor as number;
          // Before the purchase lands this is a pending partial: it
          // revokes only once the purchase total is known (checked
          // when the purchase arrives), unless policy revokes on any
          // partial. After the purchase, an unknown original total
          // means partial cannot be proven — revoke.
          const original = source.purchaseAmountMinor;
          const full =
            original === undefined
              ? source.purchaseSeen
              : source.refundedTotalMinor >= original;
          if (full || policy.partialRefundRevokes) source.refundRevoked = true;
          else notes.push(`partial refund keeps grants: ${event.sourceId}`);
        }
        syncRevocation(event.sourceId);
        break;
      }
      case 'purchase.chargeback': {
        if (!event.sourceId) break;
        const source = sourceOf(event.sourceId);
        source.chargebackOpen = true;
        syncRevocation(event.sourceId);
        break;
      }
      case 'purchase.chargeback_reversed': {
        if (!event.sourceId) break;
        const source = sourceOf(event.sourceId);
        // Reverses ONLY the chargeback revocation. A refund revocation
        // on the same source stands. A reversal with no open
        // chargeback is a no-op (no credit against future chargebacks).
        if (source.chargebackOpen) {
          source.chargebackOpen = false;
          syncRevocation(event.sourceId);
        } else {
          notes.push(`chargeback reversal without open chargeback ignored: ${event.sourceId}`);
        }
        break;
      }
      case 'purchase.chargeback_warning': {
        warnings.push(
          `chargeback_warning for ${event.sourceId ?? 'unknown source'} (${event.rawType}): ` +
            'refund proactively to avert a chargeback',
        );
        break;
      }
      default:
        break; // customer.updated / unknown: recorded, no grant effect
    }
  }

  // Disputed = owners of sources with an open chargeback, taken from
  // the ledger purchase owner — never from the chargeback event's own
  // buyer hints (which could flag a victim). Per-source: reversing one
  // chargeback does not clear another open one.
  const disputed = new Set<string>();
  for (const source of sources.values()) {
    if (source.chargebackOpen && source.ownerUid) disputed.add(source.ownerUid);
  }

  const entitlements = [...grants.values()]
    .filter(
      (g) =>
        !g.refundRevoked &&
        !g.chargebackRevoked &&
        (g.expiresAt === undefined || g.expiresAt > now),
    )
    .map(({ refundRevoked: _r, chargebackRevoked: _c, ...rest }) => Object.freeze(rest))
    .sort((a, b) => a.uid.localeCompare(b.uid) || a.capability.localeCompare(b.capability));
  return Object.freeze({
    entitlements: Object.freeze(entitlements),
    disputedUids: Object.freeze([...disputed].sort()),
    notes: Object.freeze(notes),
    conflicts: Object.freeze(conflicts),
    warnings: Object.freeze(warnings),
  });
}

/**
 * endGO digital commerce — Cloudflare bindings (`endgo/commerce/cloudflare`).
 *
 * Durable `CommerceStore` over D1 plus a KV entitlement cache. Design:
 * docs/paddle-cloudflare.design.md §3.1–3.2.
 *
 * Structural binding types only (the pattern of
 * src/adapters/cloudflare.ts): a Worker passes its real `D1Database` /
 * `KVNamespace` bindings; core keeps no `@cloudflare/workers-types`
 * dependency. Assignability of the real bindings is pinned in
 * type-tests/platform-workers.ts.
 *
 * D1 is truth: the append-only ledger and the named records live here.
 * Atomicity rests on single-statement semantics — `INSERT OR IGNORE`
 * uniqueness for append/insert-if-absent, conditional `UPDATE`/`DELETE
 * ... WHERE value_json = ?` for compare-and-swap. Record JSON is
 * canonicalized (recursively sorted keys) on every write, so the CAS
 * string comparison is a deep-equal comparison regardless of caller
 * key order. A lost CAS race returns false; it never blind-overwrites.
 *
 * KV is a derived-entitlement cache only, with bounded staleness
 * (policy TTL, 0 disables). Cache errors fall through to derivation;
 * the cache can delay a revocation by at most the TTL, it can never
 * mint a grant.
 */
import { CommerceError } from './catalog.js';
import {
  freezeClone,
  type CommerceEvent,
  type CommerceStore,
  type Entitlement,
  type LedgerEntry,
} from './ledger.js';

// ---------------------------------------------------------------------------
// Structural binding types (real D1/KV bindings are assignable)
// ---------------------------------------------------------------------------

export interface CommerceD1ResultLike<Row = Record<string, unknown>> {
  success?: boolean;
  results?: Row[];
  meta?: { changes?: number };
}

export interface CommerceD1PreparedStatementLike {
  bind(...values: unknown[]): CommerceD1PreparedStatementLike;
  first<Row = Record<string, unknown>>(column?: string): Promise<Row | null>;
  all<Row = Record<string, unknown>>(): Promise<CommerceD1ResultLike<Row>>;
  run<Row = Record<string, unknown>>(): Promise<CommerceD1ResultLike<Row>>;
}

export interface CommerceD1DatabaseLike {
  prepare(sql: string): CommerceD1PreparedStatementLike;
  exec(sql: string): Promise<unknown>;
}

export interface CommerceKVNamespaceLike {
  get(key: string, type?: 'text'): Promise<string | null>;
  put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void>;
  delete(key: string): Promise<void>;
}

// ---------------------------------------------------------------------------
// Schema
// ---------------------------------------------------------------------------

/**
 * D1 schema for the commerce store. The example migration
 * (examples/paddle-cloudflare/migrations/0001_commerce.sql) must equal
 * this string; a test pins the equality. `commerce_events` keeps the
 * implicit `rowid` as the append sequence (`listEvents` order + `seq`).
 */
export const COMMERCE_D1_SCHEMA_SQL = `CREATE TABLE IF NOT EXISTS commerce_events (
  event_id TEXT PRIMARY KEY,
  received_at INTEGER NOT NULL,
  event_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS commerce_records (
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  value_json TEXT NOT NULL,
  PRIMARY KEY (collection, id)
);
`;

// ---------------------------------------------------------------------------
// D1 store
// ---------------------------------------------------------------------------

/** Canonical JSON: recursively sorted object keys, so string equality is deep equality. */
function canonicalJson(value: unknown): string {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new CommerceError('record_non_finite', 'commerce record numbers must be finite');
  }
  if (value === null || typeof value !== 'object') {
    const json = JSON.stringify(value);
    if (json === undefined) {
      throw new CommerceError('record_undefined', 'commerce record value must not be undefined');
    }
    return json;
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(',')}}`;
}

export interface D1CommerceStore extends CommerceStore {
  /** Create tables if absent (local dev convenience; production uses migrations). */
  ensureSchema(): Promise<void>;
}

export function createD1CommerceStore(db: CommerceD1DatabaseLike): D1CommerceStore {
  if (!db || typeof db.prepare !== 'function') {
    throw new CommerceError('d1_binding', 'D1 commerce store requires a D1 database binding');
  }
  const changes = (result: CommerceD1ResultLike): number => result.meta?.changes ?? 0;
  const putIfAbsent = async (collection: string, id: string, value: unknown): Promise<boolean> => {
    const result = await db
      .prepare(
        'INSERT OR IGNORE INTO commerce_records (collection, id, value_json) VALUES (?, ?, ?)',
      )
      .bind(collection, id, canonicalJson(value))
      .run();
    return changes(result) > 0;
  };

  const store: D1CommerceStore = {
    async ensureSchema(): Promise<void> {
      await db.exec(COMMERCE_D1_SCHEMA_SQL);
    },

    async appendEvent(event: CommerceEvent, receivedAt: number): Promise<'inserted' | 'duplicate'> {
      if (!event || typeof event.eventId !== 'string' || event.eventId === '') {
        throw new CommerceError('ledger_event_id', 'ledger event requires an eventId');
      }
      const result = await db
        .prepare(
          'INSERT OR IGNORE INTO commerce_events (event_id, received_at, event_json) VALUES (?, ?, ?)',
        )
        .bind(event.eventId, receivedAt, JSON.stringify(event))
        .run();
      return changes(result) > 0 ? 'inserted' : 'duplicate';
    },

    async listEvents(): Promise<readonly LedgerEntry[]> {
      const result = await db
        .prepare(
          'SELECT rowid AS seq, received_at, event_json FROM commerce_events ORDER BY rowid ASC',
        )
        .all<{ seq: number; received_at: number; event_json: string }>();
      return (result.results ?? []).map((row) =>
        Object.freeze({
          seq: row.seq,
          receivedAt: row.received_at,
          event: freezeClone(JSON.parse(row.event_json) as CommerceEvent),
        }),
      );
    },

    async putRecord(collection: string, id: string, value: unknown): Promise<void> {
      await db
        .prepare(
          'INSERT INTO commerce_records (collection, id, value_json) VALUES (?, ?, ?) ' +
            'ON CONFLICT(collection, id) DO UPDATE SET value_json = excluded.value_json',
        )
        .bind(collection, id, canonicalJson(value))
        .run();
    },

    putRecordIfAbsent: putIfAbsent,

    async compareAndSwapRecord(
      collection: string,
      id: string,
      expected: unknown,
      value: unknown,
    ): Promise<boolean> {
      if (expected === undefined) {
        if (value === undefined) {
          // Absent -> absent: claim with a sentinel insert, then remove
          // only our sentinel. If a concurrent writer overwrote it in
          // between, the conditional delete leaves their value alone
          // and this swap still linearizes at the insert.
          const inserted = await putIfAbsent(collection, id, null);
          if (!inserted) return false;
          await db
            .prepare(
              'DELETE FROM commerce_records WHERE collection = ? AND id = ? AND value_json = ?',
            )
            .bind(collection, id, canonicalJson(null))
            .run();
          return true;
        }
        return putIfAbsent(collection, id, value);
      }
      const expectedJson = canonicalJson(expected);
      if (value === undefined) {
        const result = await db
          .prepare(
            'DELETE FROM commerce_records WHERE collection = ? AND id = ? AND value_json = ?',
          )
          .bind(collection, id, expectedJson)
          .run();
        return changes(result) > 0;
      }
      const result = await db
        .prepare(
          'UPDATE commerce_records SET value_json = ? WHERE collection = ? AND id = ? AND value_json = ?',
        )
        .bind(canonicalJson(value), collection, id, expectedJson)
        .run();
      return changes(result) > 0;
    },

    async getRecord<T = unknown>(collection: string, id: string): Promise<T | undefined> {
      const row = await db
        .prepare('SELECT value_json FROM commerce_records WHERE collection = ? AND id = ?')
        .bind(collection, id)
        .first<{ value_json: string }>();
      if (!row) return undefined;
      return freezeClone(JSON.parse(row.value_json) as T);
    },

    async listRecords<T = unknown>(
      collection: string,
    ): Promise<readonly { id: string; value: T }[]> {
      const result = await db
        .prepare(
          'SELECT id, value_json FROM commerce_records WHERE collection = ? ORDER BY id ASC',
        )
        .bind(collection)
        .all<{ id: string; value_json: string }>();
      return (result.results ?? []).map((row) => ({
        id: row.id,
        value: freezeClone(JSON.parse(row.value_json) as T),
      }));
    },

    async deleteRecord(collection: string, id: string): Promise<void> {
      await db
        .prepare('DELETE FROM commerce_records WHERE collection = ? AND id = ?')
        .bind(collection, id)
        .run();
    },
  };
  return Object.freeze(store);
}

// ---------------------------------------------------------------------------
// KV entitlement cache
// ---------------------------------------------------------------------------

export interface EntitlementCache {
  /** Cached entitlements for uid, expiry-filtered; undefined = derive. */
  get(uid: string): Promise<readonly Entitlement[] | undefined>;
  put(uid: string, entitlements: readonly Entitlement[]): Promise<void>;
  invalidate(uid: string): Promise<void>;
}

export interface KvEntitlementCachePolicy {
  /**
   * Cache TTL in seconds. 0 disables the cache (always derive from
   * D1). KV's minimum expirationTtl is 60; smaller positive values
   * are raised to 60. Shipped default in the Worker example is 60 —
   * an unratified default, not a decision (design §5).
   */
  ttlSec: number;
  now?: () => number;
}

interface CachedEntitlements {
  derivedAt: number;
  entitlements: Entitlement[];
}

export function createKvEntitlementCache(
  kv: CommerceKVNamespaceLike,
  policy: KvEntitlementCachePolicy,
): EntitlementCache {
  const ttlSec = policy.ttlSec;
  const now = policy.now ?? (() => Date.now());
  const key = (uid: string) => `ent:${uid}`;
  return Object.freeze({
    async get(uid: string): Promise<readonly Entitlement[] | undefined> {
      if (!(ttlSec > 0)) return undefined;
      try {
        const raw = await kv.get(key(uid), 'text');
        if (!raw) return undefined;
        const parsed = JSON.parse(raw) as Partial<CachedEntitlements>;
        if (!Array.isArray(parsed.entitlements)) return undefined;
        const at = now();
        // A cached grant never outlives its own expiry.
        return parsed.entitlements.filter(
          (e) => e && typeof e.capability === 'string' && (e.expiresAt === undefined || e.expiresAt > at),
        );
      } catch {
        return undefined; // cache failure falls through to derivation
      }
    },
    async put(uid: string, entitlements: readonly Entitlement[]): Promise<void> {
      if (!(ttlSec > 0)) return;
      try {
        const value: CachedEntitlements = { derivedAt: now(), entitlements: [...entitlements] };
        await kv.put(key(uid), JSON.stringify(value), {
          expirationTtl: Math.max(60, Math.floor(ttlSec)),
        });
      } catch {
        // Cache write failure must not fail the entitlement read.
      }
    },
    async invalidate(uid: string): Promise<void> {
      try {
        await kv.delete(key(uid));
      } catch {
        // Bounded staleness (TTL) covers a failed invalidation.
      }
    },
  });
}

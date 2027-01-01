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

/**
 * Canonical JSON: recursively sorted object keys, so string equality
 * is deep equality. Only plain JSON data is storable: non-finite
 * numbers, bigint/function/symbol, non-plain objects (Date, class
 * instances — JSON would silently flatten them to `{}`), and circular
 * structures are rejected with CommerceError, never silently mangled.
 */
function canonicalJson(value: unknown, seen: Set<object> = new Set()): string {
  if (typeof value === 'number' && !Number.isFinite(value)) {
    throw new CommerceError('record_non_finite', 'commerce record numbers must be finite');
  }
  if (value === null || typeof value !== 'object') {
    if (
      typeof value !== 'string' &&
      typeof value !== 'number' &&
      typeof value !== 'boolean' &&
      value !== null
    ) {
      throw new CommerceError(
        'record_undefined',
        'commerce record value must be plain JSON data (no undefined/bigint/function/symbol)',
      );
    }
    return JSON.stringify(value);
  }
  if (seen.has(value)) {
    throw new CommerceError('record_circular', 'commerce record value must not be circular');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      // Sparse arrays and arrays carrying extra own keys would be
      // silently mangled (holes join into invalid JSON that then
      // reads back as record_corrupt forever). Reject, per contract.
      for (let i = 0; i < value.length; i++) {
        if (!(i in value)) {
          throw new CommerceError('record_sparse', 'commerce record arrays must not be sparse');
        }
      }
      if (Object.keys(value).length !== value.length) {
        throw new CommerceError(
          'record_non_plain',
          'commerce record arrays must not carry extra own keys',
        );
      }
      return `[${value.map((v) => canonicalJson(v === undefined ? null : v, seen)).join(',')}]`;
    }
    const proto = Object.getPrototypeOf(value) as unknown;
    if (proto !== Object.prototype && proto !== null) {
      throw new CommerceError(
        'record_non_plain',
        'commerce record value must be plain JSON data (no Date/class instances)',
      );
    }
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v, seen)}`).join(',')}}`;
  } finally {
    seen.delete(value);
  }
}

/**
 * Collection/id must be non-empty strings. Real D1 rejects undefined
 * binds and `INSERT OR IGNORE` silently swallows NOT NULL violations
 * (changes=0 looks exactly like a duplicate/absent result), so bad
 * keys are refused here instead of being misreported downstream.
 */
function assertRecordKey(collection: unknown, id?: unknown, requireId = true): void {
  if (typeof collection !== 'string' || collection === '') {
    throw new CommerceError('record_key', 'commerce record collection must be a non-empty string');
  }
  if (requireId && (typeof id !== 'string' || id === '')) {
    throw new CommerceError('record_key', 'commerce record id must be a non-empty string');
  }
}

function parseStoredJson<T>(json: string, what: string): T {
  try {
    return JSON.parse(json) as T;
  } catch {
    throw new CommerceError('record_corrupt', `stored commerce ${what} is not valid JSON`);
  }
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
    assertRecordKey(collection, id);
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
      // A non-finite receivedAt would bind as NULL in SQLite and
      // INSERT OR IGNORE would swallow the NOT NULL violation,
      // reporting 'duplicate' for an event that was never stored —
      // silent ledger loss acked as success. Refuse instead, so the
      // webhook fails (500) and the provider retries.
      if (typeof receivedAt !== 'number' || !Number.isFinite(receivedAt)) {
        throw new CommerceError('ledger_received_at', 'ledger receivedAt must be a finite number');
      }
      const result = await db
        .prepare(
          'INSERT OR IGNORE INTO commerce_events (event_id, received_at, event_json) VALUES (?, ?, ?)',
        )
        .bind(event.eventId, receivedAt, canonicalJson(event))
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
          event: freezeClone(parseStoredJson<CommerceEvent>(row.event_json, 'event')),
        }),
      );
    },

    async putRecord(collection: string, id: string, value: unknown): Promise<void> {
      assertRecordKey(collection, id);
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
      assertRecordKey(collection, id);
      if (expected === undefined) {
        if (value === undefined) {
          // Absent -> absent: a pure existence check, linearizing at
          // the read. (An earlier sentinel insert+delete could crash
          // between the two statements and leave a permanent `null`
          // record poisoning the id: getRecord returned null instead
          // of undefined and putRecordIfAbsent failed forever.)
          const row = await db
            .prepare('SELECT value_json FROM commerce_records WHERE collection = ? AND id = ?')
            .bind(collection, id)
            .first<{ value_json: string }>();
          return !row;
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
      assertRecordKey(collection, id);
      const row = await db
        .prepare('SELECT value_json FROM commerce_records WHERE collection = ? AND id = ?')
        .bind(collection, id)
        .first<{ value_json: string }>();
      if (!row) return undefined;
      return freezeClone(parseStoredJson<T>(row.value_json, 'record'));
    },

    async listRecords<T = unknown>(
      collection: string,
    ): Promise<readonly { id: string; value: T }[]> {
      assertRecordKey(collection, undefined, false);
      const result = await db
        .prepare(
          'SELECT id, value_json FROM commerce_records WHERE collection = ? ORDER BY id ASC',
        )
        .bind(collection)
        .all<{ id: string; value_json: string }>();
      return (result.results ?? []).map((row) => ({
        id: row.id,
        value: freezeClone(parseStoredJson<T>(row.value_json, 'record')),
      }));
    },

    async deleteRecord(collection: string, id: string): Promise<void> {
      assertRecordKey(collection, id);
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

/**
 * Hard ceiling on entitlement-cache staleness, in seconds. Config may
 * narrow the TTL, never widen it past this: an unbounded TTL would
 * let a cached grant survive revocation for as long as the config
 * typo says. Shipped ceiling, unratified (design §5).
 */
export const MAX_ENTITLEMENT_CACHE_TTL_SEC = 3600;

export interface KvEntitlementCachePolicy {
  /**
   * Cache TTL in seconds. 0 disables the cache (always derive from
   * D1). KV's minimum expirationTtl is 60; smaller positive values
   * are raised to 60, and values above
   * MAX_ENTITLEMENT_CACHE_TTL_SEC are clamped to it. Shipped default
   * in the Worker example is 60 — an unratified default, not a
   * decision (design §5).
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
  const ttlSec =
    Number.isFinite(policy.ttlSec) && policy.ttlSec > 0
      ? Math.min(policy.ttlSec, MAX_ENTITLEMENT_CACHE_TTL_SEC)
      : 0;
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
        // Freshness is enforced from derivedAt, not trusted to KV
        // expiration alone: an entry written under a longer TTL (or
        // whose expiration KV has not yet honored) must not outlive
        // the currently configured bound. Future derivedAt (clock
        // skew) is tolerated up to the TTL.
        if (
          typeof parsed.derivedAt !== 'number' ||
          !Number.isFinite(parsed.derivedAt) ||
          at - parsed.derivedAt > ttlSec * 1000
        ) {
          return undefined;
        }
        // A cached grant never outlives its own expiry, and an entry
        // naming a different uid is never served for this uid.
        return parsed.entitlements.filter(
          (e) =>
            e &&
            e.uid === uid &&
            typeof e.capability === 'string' &&
            (e.expiresAt === undefined ||
              (typeof e.expiresAt === 'number' && e.expiresAt > at)),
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

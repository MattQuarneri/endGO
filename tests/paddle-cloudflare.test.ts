/**
 * Paddle-on-Cloudflare slice tests (docs/paddle-cloudflare.design.md).
 *
 * Fake D1 is a minimal interpreter for the exact statements the D1
 * store issues — unknown SQL throws, so statement shapes are pinned.
 * It simulates SQLite semantics that matter here: INSERT OR IGNORE
 * uniqueness, conditional UPDATE/DELETE changes counts, rowid append
 * order. It does not prove real D1 behavior (pending truth 28).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import {
  COMMERCE_D1_SCHEMA_SQL,
  createD1CommerceStore,
  createKvEntitlementCache,
  type CommerceD1DatabaseLike,
  type CommerceKVNamespaceLike,
} from '../src/commerce/cloudflare.js';
import type { CommerceEvent, Entitlement } from '../src/commerce/index.js';

// ---------------------------------------------------------------------------
// Fakes
// ---------------------------------------------------------------------------

interface FakeStatement {
  bind(...values: unknown[]): FakeStatement;
  first<Row = Record<string, unknown>>(column?: string): Promise<Row | null>;
  all<Row = Record<string, unknown>>(): Promise<{ results: Row[]; meta: { changes: number } }>;
  run<Row = Record<string, unknown>>(): Promise<{ results: Row[]; meta: { changes: number } }>;
}

export class FakeD1 implements CommerceD1DatabaseLike {
  events: { rowid: number; event_id: string; received_at: number; event_json: string }[] = [];
  records = new Map<string, string>(); // `${collection}\0${id}` -> value_json
  execSql: string[] = [];
  private nextRowid = 1;

  async exec(sql: string): Promise<unknown> {
    this.execSql.push(sql);
    return { count: 0, duration: 0 };
  }

  prepare(sql: string): FakeStatement {
    const db = this;
    const norm = sql.replace(/\s+/g, ' ').trim();
    let bound: unknown[] = [];
    const key = (collection: unknown, id: unknown) => `${String(collection)}\0${String(id)}`;
    const execute = (): { rows: Record<string, unknown>[]; changes: number } => {
      if (norm === 'SELECT 1 AS ok') return { rows: [{ ok: 1 }], changes: 0 };
      if (
        norm ===
        'INSERT OR IGNORE INTO commerce_events (event_id, received_at, event_json) VALUES (?, ?, ?)'
      ) {
        const [event_id, received_at, event_json] = bound as [string, number, string];
        if (db.events.some((e) => e.event_id === event_id)) return { rows: [], changes: 0 };
        db.events.push({ rowid: db.nextRowid++, event_id, received_at, event_json });
        return { rows: [], changes: 1 };
      }
      if (
        norm ===
        'SELECT rowid AS seq, received_at, event_json FROM commerce_events ORDER BY rowid ASC'
      ) {
        return {
          rows: [...db.events]
            .sort((a, b) => a.rowid - b.rowid)
            .map((e) => ({ seq: e.rowid, received_at: e.received_at, event_json: e.event_json })),
          changes: 0,
        };
      }
      if (
        norm ===
        'INSERT INTO commerce_records (collection, id, value_json) VALUES (?, ?, ?) ' +
          'ON CONFLICT(collection, id) DO UPDATE SET value_json = excluded.value_json'
      ) {
        db.records.set(key(bound[0], bound[1]), bound[2] as string);
        return { rows: [], changes: 1 };
      }
      if (
        norm ===
        'INSERT OR IGNORE INTO commerce_records (collection, id, value_json) VALUES (?, ?, ?)'
      ) {
        const k = key(bound[0], bound[1]);
        if (db.records.has(k)) return { rows: [], changes: 0 };
        db.records.set(k, bound[2] as string);
        return { rows: [], changes: 1 };
      }
      if (norm === 'SELECT value_json FROM commerce_records WHERE collection = ? AND id = ?') {
        const value = db.records.get(key(bound[0], bound[1]));
        return { rows: value === undefined ? [] : [{ value_json: value }], changes: 0 };
      }
      if (
        norm ===
        'SELECT id, value_json FROM commerce_records WHERE collection = ? ORDER BY id ASC'
      ) {
        const prefix = `${String(bound[0])}\0`;
        const rows = [...db.records.entries()]
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, value_json]) => ({ id: k.slice(prefix.length), value_json }))
          .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
        return { rows, changes: 0 };
      }
      if (norm === 'DELETE FROM commerce_records WHERE collection = ? AND id = ?') {
        return { rows: [], changes: db.records.delete(key(bound[0], bound[1])) ? 1 : 0 };
      }
      if (
        norm ===
        'UPDATE commerce_records SET value_json = ? WHERE collection = ? AND id = ? AND value_json = ?'
      ) {
        const k = key(bound[1], bound[2]);
        if (db.records.get(k) !== bound[3]) return { rows: [], changes: 0 };
        db.records.set(k, bound[0] as string);
        return { rows: [], changes: 1 };
      }
      if (
        norm ===
        'DELETE FROM commerce_records WHERE collection = ? AND id = ? AND value_json = ?'
      ) {
        const k = key(bound[0], bound[1]);
        if (db.records.get(k) !== bound[2]) return { rows: [], changes: 0 };
        db.records.delete(k);
        return { rows: [], changes: 1 };
      }
      throw new Error(`FakeD1: unrecognized SQL: ${norm}`);
    };
    const statement: FakeStatement = {
      bind(...values: unknown[]) {
        bound = values;
        return statement;
      },
      async first<Row = Record<string, unknown>>() {
        const { rows } = execute();
        return (rows[0] as Row | undefined) ?? null;
      },
      async all<Row = Record<string, unknown>>() {
        const { rows, changes } = execute();
        return { results: rows as Row[], meta: { changes } };
      },
      async run<Row = Record<string, unknown>>() {
        const { rows, changes } = execute();
        return { results: rows as Row[], meta: { changes } };
      },
    };
    return statement;
  }
}

export class FakeKV implements CommerceKVNamespaceLike {
  store = new Map<string, { value: string; expiresAt: number }>();
  nowMs = Date.now();
  puts: { key: string; expirationTtl?: number }[] = [];

  async get(key: string): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAt <= this.nowMs) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async put(
    key: string,
    value: string,
    options?: { expirationTtl?: number },
  ): Promise<void> {
    this.puts.push({ key, expirationTtl: options?.expirationTtl });
    this.store.set(key, {
      value,
      expiresAt: this.nowMs + (options?.expirationTtl ?? 3600) * 1000,
    });
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

function event(eventId: string, over: Partial<CommerceEvent> = {}): CommerceEvent {
  return {
    eventId,
    provider: 'paddle',
    type: 'purchase.completed',
    rawType: 'transaction.completed',
    occurredAt: 1000,
    buyer: { uid: 'u1' },
    sourceId: 'txn_1',
    items: [{ providerPriceId: 'pri_pro', quantity: 1, amountMinor: 2000 }],
    amountMinor: 2000,
    currency: 'USD',
    ...over,
  };
}

// ---------------------------------------------------------------------------
// D1 store
// ---------------------------------------------------------------------------

describe('D1 commerce store', () => {
  test('appendEvent inserts once; duplicate event_id is duplicate, ledger unchanged', async () => {
    const store = createD1CommerceStore(new FakeD1());
    expect(await store.appendEvent(event('evt_1'), 5000)).toBe('inserted');
    expect(await store.appendEvent(event('evt_1'), 6000)).toBe('duplicate');
    const entries = await store.listEvents();
    expect(entries.length).toBe(1);
    expect(entries[0].receivedAt).toBe(5000);
    expect(entries[0].event.eventId).toBe('evt_1');
  });

  test('appendEvent rejects missing eventId', async () => {
    const store = createD1CommerceStore(new FakeD1());
    await expect(store.appendEvent(event(''), 1)).rejects.toThrow(/eventId/);
  });

  test('listEvents is append order with increasing seq, frozen clones', async () => {
    const store = createD1CommerceStore(new FakeD1());
    await store.appendEvent(event('evt_b'), 2000);
    await store.appendEvent(event('evt_a'), 1000);
    const entries = await store.listEvents();
    expect(entries.map((e) => e.event.eventId)).toEqual(['evt_b', 'evt_a']);
    expect(entries[1].seq).toBeGreaterThan(entries[0].seq);
    expect(Object.isFrozen(entries[0].event)).toBe(true);
    expect(Object.isFrozen(entries[0].event.buyer)).toBe(true);
  });

  test('records round-trip, overwrite, delete, deterministic list order', async () => {
    const store = createD1CommerceStore(new FakeD1());
    await store.putRecord('c', 'b', { n: 2 });
    await store.putRecord('c', 'a', { n: 1 });
    await store.putRecord('other', 'a', { n: 99 });
    expect(await store.getRecord('c', 'a')).toEqual({ n: 1 });
    await store.putRecord('c', 'a', { n: 3 });
    expect(await store.getRecord('c', 'a')).toEqual({ n: 3 });
    expect((await store.listRecords('c')).map((r) => r.id)).toEqual(['a', 'b']);
    await store.deleteRecord('c', 'a');
    expect(await store.getRecord('c', 'a')).toBeUndefined();
    expect(await store.getRecord('missing', 'x')).toBeUndefined();
  });

  test('putRecordIfAbsent: first wins, second loses, value untouched', async () => {
    const store = createD1CommerceStore(new FakeD1());
    expect(await store.putRecordIfAbsent!('c', 'id', { v: 1 })).toBe(true);
    expect(await store.putRecordIfAbsent!('c', 'id', { v: 2 })).toBe(false);
    expect(await store.getRecord('c', 'id')).toEqual({ v: 1 });
  });

  test('compareAndSwapRecord: success, stale-expected failure, absent, delete', async () => {
    const store = createD1CommerceStore(new FakeD1());
    // Absent -> insert via expected undefined.
    expect(await store.compareAndSwapRecord!('c', 'id', undefined, { v: 1 })).toBe(true);
    // Now present: expected undefined must fail.
    expect(await store.compareAndSwapRecord!('c', 'id', undefined, { v: 2 })).toBe(false);
    // Correct expected (different key order: canonical JSON deep-equal).
    await store.putRecord('c', 'obj', { a: 1, b: { x: 1, y: 2 } });
    expect(
      await store.compareAndSwapRecord!('c', 'obj', { b: { y: 2, x: 1 }, a: 1 }, { a: 9 }),
    ).toBe(true);
    expect(await store.getRecord('c', 'obj')).toEqual({ a: 9 });
    // Stale expected fails and does not overwrite.
    expect(await store.compareAndSwapRecord!('c', 'obj', { a: 1 }, { a: 10 })).toBe(false);
    expect(await store.getRecord('c', 'obj')).toEqual({ a: 9 });
    // Swap to undefined deletes, only on match.
    expect(await store.compareAndSwapRecord!('c', 'obj', { a: 1 }, undefined)).toBe(false);
    expect(await store.compareAndSwapRecord!('c', 'obj', { a: 9 }, undefined)).toBe(true);
    expect(await store.getRecord('c', 'obj')).toBeUndefined();
    // Absent -> absent is a successful no-op swap.
    expect(await store.compareAndSwapRecord!('c', 'obj', undefined, undefined)).toBe(true);
    expect(await store.getRecord('c', 'obj')).toBeUndefined();
  });

  test('undefined record values are rejected, not stored as absent', async () => {
    const store = createD1CommerceStore(new FakeD1());
    await expect(store.putRecord('c', 'id', undefined)).rejects.toThrow(/undefined/);
    await expect(store.putRecordIfAbsent!('c', 'id', undefined)).rejects.toThrow(/undefined/);
  });

  test('schema constant matches example migration file', () => {
    const migration = readFileSync(
      new URL('../examples/paddle-cloudflare/migrations/0001_commerce.sql', import.meta.url),
      'utf8',
    );
    expect(migration.trim()).toBe(COMMERCE_D1_SCHEMA_SQL.trim());
    expect(COMMERCE_D1_SCHEMA_SQL).toContain('commerce_events');
    expect(COMMERCE_D1_SCHEMA_SQL).toContain('commerce_records');
  });

  test('ensureSchema execs the schema constant', async () => {
    const db = new FakeD1();
    const store = createD1CommerceStore(db);
    await store.ensureSchema();
    expect(db.execSql).toEqual([COMMERCE_D1_SCHEMA_SQL]);
  });
});

// ---------------------------------------------------------------------------
// KV entitlement cache
// ---------------------------------------------------------------------------

const ENT: Entitlement = {
  uid: 'u1',
  capability: 'app.pro',
  sku: 'app.pro',
  sourceId: 'txn_1',
  kind: 'purchase',
  grantedAt: 1000,
};

describe('KV entitlement cache', () => {
  test('put/get round-trip with TTL; invalidate deletes', async () => {
    const kv = new FakeKV();
    const cache = createKvEntitlementCache(kv, { ttlSec: 60, now: () => kv.nowMs });
    expect(await cache.get('u1')).toBeUndefined();
    await cache.put('u1', [ENT]);
    expect(kv.puts[0].expirationTtl).toBe(60);
    expect(await cache.get('u1')).toEqual([ENT]);
    await cache.invalidate('u1');
    expect(await cache.get('u1')).toBeUndefined();
  });

  test('expired entitlements are filtered on read even inside TTL', async () => {
    const kv = new FakeKV();
    const cache = createKvEntitlementCache(kv, { ttlSec: 3600, now: () => kv.nowMs });
    await cache.put('u1', [{ ...ENT, expiresAt: kv.nowMs + 1000 }, ENT]);
    kv.nowMs += 2000;
    const got = await cache.get('u1');
    expect(got?.length).toBe(1);
    expect(got?.[0].expiresAt).toBeUndefined();
  });

  test('ttlSec 0 disables reads and writes (always derive)', async () => {
    const kv = new FakeKV();
    const cache = createKvEntitlementCache(kv, { ttlSec: 0, now: () => kv.nowMs });
    await cache.put('u1', [ENT]);
    expect(kv.puts.length).toBe(0);
    expect(await cache.get('u1')).toBeUndefined();
  });

  test('malformed cache value and KV errors fall through to undefined', async () => {
    const kv = new FakeKV();
    kv.store.set('ent:u1', { value: 'not json', expiresAt: kv.nowMs + 60000 });
    const cache = createKvEntitlementCache(kv, { ttlSec: 60, now: () => kv.nowMs });
    expect(await cache.get('u1')).toBeUndefined();
    const broken: CommerceKVNamespaceLike = {
      get: async () => { throw new Error('kv down'); },
      put: async () => { throw new Error('kv down'); },
      delete: async () => { throw new Error('kv down'); },
    };
    const brokenCache = createKvEntitlementCache(broken, { ttlSec: 60 });
    expect(await brokenCache.get('u1')).toBeUndefined();
    await brokenCache.put('u1', [ENT]); // must not throw
    await brokenCache.invalidate('u1'); // must not throw
  });
});

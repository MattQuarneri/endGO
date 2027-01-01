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
  queries: string[] = [];
  /** False simulates a D1 with no migrations applied. */
  tablesPresent = true;
  private nextRowid = 1;

  async exec(sql: string): Promise<unknown> {
    this.execSql.push(sql);
    return { count: 0, duration: 0 };
  }

  prepare(sql: string): FakeStatement {
    const db = this;
    const norm = sql.replace(/\s+/g, ' ').trim();
    db.queries.push(norm);
    let bound: unknown[] = [];
    const key = (collection: unknown, id: unknown) => `${String(collection)}\0${String(id)}`;
    const execute = (): { rows: Record<string, unknown>[]; changes: number } => {
      if (
        norm ===
        'SELECT (SELECT COUNT(*) FROM commerce_events) AS events, ' +
          '(SELECT COUNT(*) FROM commerce_records) AS records'
      ) {
        if (!db.tablesPresent) throw new Error('no such table: commerce_events');
        return { rows: [{ events: db.events.length, records: db.records.size }], changes: 0 };
      }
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
    await expect(store.putRecord('c', 'id', { n: Number.NaN })).rejects.toThrow(/finite/);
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

// ---------------------------------------------------------------------------
// Worker (examples/paddle-cloudflare)
// ---------------------------------------------------------------------------

import {
  createPaddleCloudflareWorker,
  type PaddleCloudflareEnv,
} from '../examples/paddle-cloudflare/src/worker.js';
import type { FetchSeam } from '../src/commerce/paddle.js';

const NOW = Date.parse('2026-12-31T12:00:00Z');
const SECRETS = {
  apiKey: 'pdl_sdbx_apikey_0123456789abcdef',
  webhook: 'pdl_ntfset_0123456789abcdef',
  service: 'service-token-0123456789abcdef',
  vid: 'vid-secret-0123456789abcdef',
};
const CATALOG_JSON = JSON.stringify([
  {
    sku: 'app.pro', kind: 'digital', provider: 'paddle',
    providerPriceId: 'pri_01pro000000000000000000', grants: ['app.pro'],
    priceMinor: 2000, currency: 'USD', agentPurchasable: true,
  },
  {
    sku: 'app.sub', kind: 'subscription', provider: 'paddle',
    providerPriceId: 'pri_01sub000000000000000000', grants: ['app.sub'],
    priceMinor: 1000, currency: 'USD', agentPurchasable: true,
  },
]);

function makeEnv(over: Partial<PaddleCloudflareEnv> = {}) {
  const db = new FakeD1();
  const kv = new FakeKV();
  kv.nowMs = NOW;
  const env: PaddleCloudflareEnv = {
    DB: db,
    ENTITLEMENT_CACHE: kv,
    PADDLE_ENVIRONMENT: 'sandbox',
    PADDLE_API_KEY: SECRETS.apiKey,
    PADDLE_WEBHOOK_SECRETS: SECRETS.webhook,
    PADDLE_CLIENT_TOKEN: 'test_0123456789abcdef',
    ENDGO_CATALOG_JSON: CATALOG_JSON,
    ENDGO_SERVICE_TOKEN: SECRETS.service,
    ENDGO_VID_SECRET: SECRETS.vid,
    ...over,
  };
  return { env, db, kv };
}

function makeWorker(over: Partial<PaddleCloudflareEnv> = {}) {
  const { env, db, kv } = makeEnv(over);
  const calls: { url: string; body: string }[] = [];
  let counter = 0;
  const fetchSeam: FetchSeam = async (url, init) => {
    calls.push({ url, body: init.body ?? '' });
    return {
      ok: true,
      status: 201,
      json: async () => ({
        data: { id: `txn_fake_${++counter}`, checkout: { url: 'https://checkout.paddle.com/x' } },
      }),
    };
  };
  const worker = createPaddleCloudflareWorker(env, {
    fetch: fetchSeam,
    now: () => NOW,
    idGen: () => `id_${++counter}`,
  });
  const req = (
    path: string,
    opts: {
      method?: string;
      token?: string;
      uid?: string;
      cookie?: string;
      body?: unknown;
      headers?: Record<string, string>;
    } = {},
  ) =>
    worker.fetch(
      new Request(`https://worker.example${path}`, {
        method: opts.method ?? 'GET',
        headers: {
          ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
          ...(opts.uid ? { 'x-endgo-uid': opts.uid } : {}),
          ...(opts.cookie ? { cookie: opts.cookie } : {}),
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
          ...opts.headers,
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      }),
    );
  return { worker, env, db, kv, calls, req };
}

async function signWebhook(body: string, tsSec = Math.floor(NOW / 1000), secret = SECRETS.webhook) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${tsSec}:${body}`));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `ts=${tsSec};h1=${hex}`;
}

function purchasePayload(over: Record<string, unknown> = {}, dataOver: Record<string, unknown> = {}) {
  return JSON.stringify({
    event_id: 'evt_buy_1',
    event_type: 'transaction.completed',
    occurred_at: new Date(NOW).toISOString(),
    data: {
      id: 'txn_1', status: 'completed', customer_id: 'ctm_1', currency_code: 'USD',
      custom_data: { uid: 'u1' },
      items: [{ price: { id: 'pri_01pro000000000000000000' }, quantity: 1, totals: { total: '2000' } }],
      details: { totals: { grand_total: '2000' } },
      ...dataOver,
    },
    ...over,
  });
}

function subscriptionPayload(eventType: string, eventId: string, status: string) {
  return JSON.stringify({
    event_id: eventId,
    event_type: eventType,
    occurred_at: new Date(NOW).toISOString(),
    data: {
      id: 'sub_1', status, customer_id: 'ctm_1', currency_code: 'USD',
      custom_data: { uid: 'u1' },
      items: [{ price: { id: 'pri_01sub000000000000000000' }, quantity: 1, totals: { total: '1000' } }],
      current_billing_period: {
        starts_at: new Date(NOW).toISOString(),
        ends_at: new Date(NOW + 30 * 24 * 3600 * 1000).toISOString(),
      },
    },
  });
}

// Raw-body webhook helper (req() JSON-stringifies; webhooks need raw).
async function webhook(worker: ReturnType<typeof makeWorker>['worker'], body: string, sig?: string) {
  return worker.fetch(
    new Request('https://worker.example/webhooks/paddle', {
      method: 'POST',
      headers: { 'paddle-signature': sig ?? (await signWebhook(body)) },
      body,
    }),
  );
}

async function entitlements(req: ReturnType<typeof makeWorker>['req'], uid = 'u1') {
  const res = await req(`/entitlements?uid=${uid}`, { token: SECRETS.service });
  expect(res.status).toBe(200);
  const json = (await res.json()) as { entitlements: { capability: string }[] };
  return json.entitlements.map((e) => e.capability);
}

describe('worker health/meta/page', () => {
  test('health checks D1; meta lists skus without price ids or secrets', async () => {
    const { req } = makeWorker();
    const health = await req('/health');
    expect(health.status).toBe(200);
    expect(((await health.json()) as { ok: boolean }).ok).toBe(true);
    const meta = await req('/meta');
    expect(meta.status).toBe(200);
    const text = await meta.text();
    expect(text).toContain('app.pro');
    expect(text).toContain('sandbox');
    expect(text).not.toContain('pri_01');
    for (const secret of Object.values(SECRETS)) expect(text).not.toContain(secret);
  });

  test('checkout page carries client token + environment, never secrets', async () => {
    const { req } = makeWorker();
    const res = await req('/');
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('test_0123456789abcdef');
    expect(html).toContain('sandbox');
    expect(html).toContain('Paddle');
    for (const secret of Object.values(SECRETS)) expect(html).not.toContain(secret);
  });
});

describe('worker config fail-closed', () => {
  test('typo environment, missing secret, placeholder price in live, cross-env token: 503 names only', async () => {
    const cases: Partial<PaddleCloudflareEnv>[] = [
      { PADDLE_ENVIRONMENT: 'sandbx' },
      { PADDLE_ENVIRONMENT: undefined },
      { PADDLE_API_KEY: undefined },
      { ENDGO_SERVICE_TOKEN: 'placeholder-service-token' },
      {
        PADDLE_ENVIRONMENT: 'live',
        PADDLE_API_KEY: 'pdl_live_apikey_0123456789abcdef',
        PADDLE_CLIENT_TOKEN: 'live_0123456789abcdef',
        ENDGO_CATALOG_JSON: JSON.stringify([
          {
            sku: 'app.pro', kind: 'digital', provider: 'paddle',
            providerPriceId: 'pri_placeholder_replace_me', grants: ['app.pro'],
            priceMinor: 2000, currency: 'USD',
          },
        ]),
      },
      { PADDLE_CLIENT_TOKEN: 'live_0123456789abcdef' }, // live token, sandbox env
      { ENDGO_CATALOG_JSON: 'not json' },
      { ENDGO_PAST_DUE_POLICY: 'sometimes' },
    ];
    for (const over of cases) {
      const { req } = makeWorker(over);
      const res = await req('/health');
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(text).toContain('config_error');
      for (const secret of Object.values(SECRETS)) expect(text).not.toContain(secret);
    }
  });
});

describe('worker checkout + webhook grant', () => {
  test('checkout requires service token; creates sandbox transaction with uid custom_data', async () => {
    const { req, calls } = makeWorker();
    const denied = await req('/checkout', { method: 'POST', body: { sku: 'app.pro', uid: 'u1' } });
    expect(denied.status).toBe(401);
    const res = await req('/checkout', {
      method: 'POST', token: SECRETS.service, body: { sku: 'app.pro', uid: 'u1' },
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as { transactionId: string };
    expect(json.transactionId).toBeTruthy();
    expect(calls[0].url).toBe('https://sandbox-api.paddle.com/transactions');
    const customData = JSON.parse(calls[0].body).custom_data;
    expect(customData.uid).toBe('u1');
    expect(customData.order_ref).toBeTruthy();
    const unknown = await req('/checkout', {
      method: 'POST', token: SECRETS.service, body: { sku: 'nope', uid: 'u1' },
    });
    expect(unknown.status).toBe(400);
  });

  test('verified webhook grants; duplicate does not double-grant', async () => {
    const { worker, req } = makeWorker();
    const body = purchasePayload();
    const first = await webhook(worker, body);
    expect(first.status).toBe(200);
    expect(await entitlements(req)).toEqual(['app.pro']);
    const dup = await webhook(worker, body);
    expect(((await dup.json()) as { duplicate: boolean }).duplicate).toBe(true);
    expect(await entitlements(req)).toEqual(['app.pro']);
  });

  test('forged signature and stale replay grant nothing', async () => {
    const { worker, req } = makeWorker();
    const body = purchasePayload();
    const forged = await webhook(worker, body, await signWebhook(body, Math.floor(NOW / 1000), 'wrong-secret-0123456789'));
    expect(forged.status).toBe(400);
    const stale = await webhook(worker, body, await signWebhook(body, Math.floor(NOW / 1000) - 3600));
    expect(stale.status).toBe(400);
    expect(await entitlements(req)).toEqual([]);
  });

  test('unknown price and amount mismatch grant nothing', async () => {
    const { worker, req } = makeWorker();
    const unknownPrice = purchasePayload(
      { event_id: 'evt_unknown_price' },
      { items: [{ price: { id: 'pri_01unknown00000000000000' }, quantity: 1, totals: { total: '2000' } }] },
    );
    expect((await webhook(worker, unknownPrice)).status).toBe(200);
    const mismatch = purchasePayload(
      { event_id: 'evt_mismatch' },
      {
        id: 'txn_2',
        items: [{ price: { id: 'pri_01pro000000000000000000' }, quantity: 1, totals: { total: '100' } }],
        details: { totals: { grand_total: '100' } },
      },
    );
    expect((await webhook(worker, mismatch)).status).toBe(200);
    expect(await entitlements(req)).toEqual([]);
  });
});

describe('worker past-due policy (shipped default revoke, unratified)', () => {
  test('default: past_due revokes immediately; grace policy grants to period end', async () => {
    const a = makeWorker();
    await webhook(a.worker, subscriptionPayload('subscription.activated', 'evt_sub_1', 'active'));
    expect(await entitlements(a.req)).toEqual(['app.sub']);
    await webhook(a.worker, subscriptionPayload('subscription.past_due', 'evt_sub_2', 'past_due'));
    expect(await entitlements(a.req)).toEqual([]);

    const b = makeWorker({ ENDGO_PAST_DUE_POLICY: 'grace' });
    await webhook(b.worker, subscriptionPayload('subscription.activated', 'evt_sub_1', 'active'));
    await webhook(b.worker, subscriptionPayload('subscription.past_due', 'evt_sub_2', 'past_due'));
    expect(await entitlements(b.req)).toEqual(['app.sub']);
  });
});

describe('worker entitlement auth + VID recovery', () => {
  test('no token 401; uid header mismatch 403', async () => {
    const { req } = makeWorker();
    expect((await req('/entitlements?uid=u1')).status).toBe(401);
    expect(
      (await req('/entitlements?uid=u1', { token: SECRETS.service, uid: 'u2' })).status,
    ).toBe(403);
    expect(
      (await req('/entitlements?uid=u1', { token: 'wrong-token-0123456789abcdef' })).status,
    ).toBe(401);
  });

  test('signed VID: purchase by vid, recover links to uid, entitlements follow', async () => {
    const { worker, req } = makeWorker();
    const vidRes = await req('/vid', { method: 'POST' });
    expect(vidRes.status).toBe(200);
    const cookie = vidRes.headers.get('set-cookie') ?? '';
    expect(cookie).toContain('endgo_vid=');
    const { vid } = (await vidRes.json()) as { vid: string };
    const cookiePair = cookie.split(';')[0];

    const body = purchasePayload({}, { custom_data: { vid } });
    expect((await webhook(worker, body)).status).toBe(200);

    // Unlinked vid: no entitlements yet.
    const before = await req('/entitlements', { cookie: cookiePair });
    expect(before.status).toBe(200);
    expect(((await before.json()) as { entitlements: unknown[] }).entitlements).toEqual([]);

    // Recovery requires service-token uid + signed vid cookie.
    const noAuth = await req('/eande/recover', {
      method: 'POST', cookie: cookiePair, body: { vid },
    });
    expect(noAuth.status).toBe(401);
    const linked = await req('/eande/recover', {
      method: 'POST', token: SECRETS.service, uid: 'u1', cookie: cookiePair, body: { vid },
    });
    expect(linked.status).toBe(200);

    const after = await req('/entitlements', { cookie: cookiePair });
    const caps = ((await after.json()) as { entitlements: { capability: string }[] })
      .entitlements.map((e) => e.capability);
    expect(caps).toEqual(['app.pro']);
    expect(await entitlements(req)).toEqual(['app.pro']);

    // Forged cookie fails closed.
    const forged = await req('/entitlements', { cookie: `endgo_vid=${vid}.deadbeef` });
    expect(forged.status).toBe(401);
  });
});

describe('worker agent intents under mandate', () => {
  const mandate = {
    id: 'mandate_1', agentId: 'agent_1', buyerUid: 'u1',
    maxPerPurchaseMinor: 5000, maxPerPeriodMinor: 10000, periodMs: 30 * 24 * 3600 * 1000,
    allowRecurring: false, approvalThresholdMinor: 1500,
    expiresAt: NOW + 30 * 24 * 3600 * 1000, currency: 'USD',
  };

  test('unregistered mandate refused; registered under threshold checks out', async () => {
    const { req } = makeWorker();
    const refused = await req('/intents', {
      method: 'POST', token: SECRETS.service,
      body: { mandate, request: { sku: 'app.sub' } },
    });
    const refusedJson = (await refused.json()) as { status: string; reason?: string };
    expect(refusedJson.status).toBe('refused');
    expect(refusedJson.reason).toBe('mandate_not_registered');

    const registered = await req('/mandates', {
      method: 'POST', token: SECRETS.service, body: { mandate },
    });
    expect(registered.status).toBe(200);
    const intent = await req('/intents', {
      method: 'POST', token: SECRETS.service,
      body: { mandate, request: { sku: 'app.sub' } },
    });
    const intentJson = (await intent.json()) as {
      status: string; checkout?: { transactionId?: string }; reason?: string;
    };
    // app.sub is recurring and mandate.allowRecurring is false: refused.
    expect(intentJson.status).toBe('refused');
  });

  test('above approval threshold waits; owner approval then checkout', async () => {
    const { req, calls } = makeWorker();
    await req('/mandates', { method: 'POST', token: SECRETS.service, body: { mandate } });
    const intent = await req('/intents', {
      method: 'POST', token: SECRETS.service,
      body: { mandate, request: { sku: 'app.pro' } }, // 2000 > threshold 1500
    });
    const intentJson = (await intent.json()) as {
      id: string; status: string; checkout?: unknown;
    };
    expect(intentJson.status).toBe('awaiting_approval');
    expect(intentJson.checkout).toBeUndefined();
    expect(calls.length).toBe(0);

    const wrongApprover = await req('/intents/approve', {
      method: 'POST', token: SECRETS.service,
      body: { intentId: intentJson.id, approvedByUid: 'agent_1' },
    });
    expect(wrongApprover.status).toBe(400);

    const approved = await req('/intents/approve', {
      method: 'POST', token: SECRETS.service,
      body: { intentId: intentJson.id, approvedByUid: 'u1' },
    });
    expect(approved.status).toBe(200);
    const checkout = await req('/intents/checkout', {
      method: 'POST', token: SECRETS.service, body: { intentId: intentJson.id },
    });
    const checkoutJson = (await checkout.json()) as { checkout?: { transactionId?: string } };
    expect(checkoutJson.checkout?.transactionId).toBeTruthy();
    expect(calls.length).toBe(1);
  });
});

describe('worker subscription cancel ownership', () => {
  test('only ledger owner can cancel', async () => {
    const { worker, req, calls } = makeWorker();
    await webhook(worker, subscriptionPayload('subscription.activated', 'evt_sub_1', 'active'));
    const wrong = await req('/subscriptions/cancel', {
      method: 'POST', token: SECRETS.service, body: { uid: 'u2', subscriptionId: 'sub_1' },
    });
    expect(wrong.status).toBe(400);
    const ok = await req('/subscriptions/cancel', {
      method: 'POST', token: SECRETS.service, body: { uid: 'u1', subscriptionId: 'sub_1' },
    });
    expect(ok.status).toBe(200);
    expect(calls.some((c) => c.url.includes('/subscriptions/sub_1/cancel'))).toBe(true);
  });
});

describe('worker KV cache behavior', () => {
  test('second read is cached; webhook for uid invalidates', async () => {
    const { worker, req, db } = makeWorker();
    await webhook(worker, purchasePayload());
    expect(await entitlements(req)).toEqual(['app.pro']);
    const eventQueries = () =>
      db.queries.filter((q) => q.includes('FROM commerce_events')).length;
    const afterFirst = eventQueries();
    expect(await entitlements(req)).toEqual(['app.pro']);
    expect(eventQueries()).toBe(afterFirst); // served from KV

    const refund = JSON.stringify({
      event_id: 'evt_refund_1',
      event_type: 'adjustment.created',
      occurred_at: new Date(NOW).toISOString(),
      data: {
        action: 'refund', status: 'approved', transaction_id: 'txn_1',
        custom_data: { uid: 'u1' }, totals: { total: '2000' },
      },
    });
    expect((await webhook(worker, refund)).status).toBe(200);
    expect(await entitlements(req)).toEqual([]);
  });

  test('cache TTL 0 always derives', async () => {
    const { worker, req, db } = makeWorker({ ENDGO_ENTITLEMENT_CACHE_TTL_SEC: '0' });
    await webhook(worker, purchasePayload());
    expect(await entitlements(req)).toEqual(['app.pro']);
    const eventQueries = () =>
      db.queries.filter((q) => q.includes('FROM commerce_events')).length;
    const afterFirst = eventQueries();
    expect(await entitlements(req)).toEqual(['app.pro']);
    expect(eventQueries()).toBeGreaterThan(afterFirst);
  });
});

// ---------------------------------------------------------------------------
// Adversarial regressions (2026-12-31 review of this branch)
// ---------------------------------------------------------------------------

describe('adversarial: D1 store failure shapes', () => {
  test('CAS absent->absent writes nothing and cannot poison the id', async () => {
    const db = new FakeD1();
    const store = createD1CommerceStore(db);
    expect(await store.compareAndSwapRecord!('c', 'id', undefined, undefined)).toBe(true);
    expect(db.records.size).toBe(0); // no sentinel left behind
    expect(await store.getRecord('c', 'id')).toBeUndefined();
    expect(await store.putRecordIfAbsent!('c', 'id', { v: 1 })).toBe(true);
    // Present -> absent->absent is false.
    expect(await store.compareAndSwapRecord!('c', 'id', undefined, undefined)).toBe(false);
  });

  test('appendEvent refuses non-finite receivedAt instead of reporting duplicate', async () => {
    const store = createD1CommerceStore(new FakeD1());
    await expect(store.appendEvent(event('evt_nan'), Number.NaN)).rejects.toThrow(/receivedAt/);
    await expect(store.appendEvent(event('evt_inf'), Number.POSITIVE_INFINITY)).rejects.toThrow(
      /receivedAt/,
    );
    expect((await store.listEvents()).length).toBe(0);
  });

  test('non-plain record values reject, never silently flatten', async () => {
    const store = createD1CommerceStore(new FakeD1());
    await expect(store.putRecord('c', 'date', { at: new Date(0) })).rejects.toThrow(/plain/);
    await expect(store.putRecord('c', 'bigint', { n: 10n })).rejects.toThrow(/plain/);
    await expect(store.putRecord('c', 'fn', { f: () => 1 })).rejects.toThrow(/plain/);
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    await expect(store.putRecord('c', 'circ', circular)).rejects.toThrow(/circular/);
    expect(await store.getRecord('c', 'date')).toBeUndefined();
  });

  test('bad record keys reject instead of binding undefined into D1', async () => {
    const store = createD1CommerceStore(new FakeD1());
    await expect(store.getRecord('c', undefined as never)).rejects.toThrow(/record id/);
    await expect(store.putRecordIfAbsent!('', 'id', { v: 1 })).rejects.toThrow(/collection/);
    await expect(store.deleteRecord('c', '')).rejects.toThrow(/record id/);
  });

  test('corrupted stored JSON surfaces as CommerceError, not SyntaxError', async () => {
    const db = new FakeD1();
    db.records.set('c\0id', 'not json');
    const store = createD1CommerceStore(db);
    await expect(store.getRecord('c', 'id')).rejects.toThrow(/not valid JSON/);
  });
});

describe('adversarial: KV cache freshness bounds', () => {
  test('entry older than the configured TTL is not served (derivedAt enforced)', async () => {
    const kv = new FakeKV();
    kv.nowMs = NOW;
    kv.store.set('ent:u1', {
      value: JSON.stringify({ derivedAt: NOW - 3600_000, entitlements: [ENT] }),
      expiresAt: NOW + 3600_000, // KV expiration has not fired
    });
    const cache = createKvEntitlementCache(kv, { ttlSec: 60, now: () => NOW });
    expect(await cache.get('u1')).toBeUndefined();
  });

  test('entry naming a different uid is never served for this uid', async () => {
    const kv = new FakeKV();
    kv.nowMs = NOW;
    kv.store.set('ent:u2', {
      value: JSON.stringify({ derivedAt: NOW, entitlements: [ENT] }), // ENT.uid is u1
      expiresAt: NOW + 60_000,
    });
    const cache = createKvEntitlementCache(kv, { ttlSec: 60, now: () => NOW });
    expect(await cache.get('u2')).toEqual([]);
  });

  test('TTL is clamped to the ceiling; non-finite TTL disables', async () => {
    const kv = new FakeKV();
    kv.nowMs = NOW;
    const cache = createKvEntitlementCache(kv, { ttlSec: 99_999_999, now: () => NOW });
    await cache.put('u1', [ENT]);
    expect(kv.puts[0].expirationTtl).toBe(3600);
    const disabled = createKvEntitlementCache(kv, {
      ttlSec: Number.POSITIVE_INFINITY,
      now: () => NOW,
    });
    await disabled.put('u1', [ENT]);
    expect(kv.puts.length).toBe(1); // no second put
    expect(await disabled.get('u1')).toBeUndefined();
  });
});

function subscriptionPayloadNoCustom(eventType: string, eventId: string, status: string) {
  return JSON.stringify({
    event_id: eventId,
    event_type: eventType,
    occurred_at: new Date(NOW).toISOString(),
    data: {
      id: 'sub_1', status, customer_id: 'ctm_1', currency_code: 'USD',
      // No custom_data: the realistic lifecycle-payload shape.
      items: [{ price: { id: 'pri_01sub000000000000000000' }, quantity: 1, totals: { total: '1000' } }],
      current_billing_period: {
        starts_at: new Date(NOW).toISOString(),
        ends_at: new Date(NOW + 30 * 24 * 3600 * 1000).toISOString(),
      },
    },
  });
}

describe('adversarial: webhook revocation without custom_data', () => {
  test('refund adjustment with no custom_data revokes and invalidates cache', async () => {
    const { worker, req } = makeWorker();
    await webhook(worker, purchasePayload());
    expect(await entitlements(req)).toEqual(['app.pro']); // now cached
    const refund = JSON.stringify({
      event_id: 'evt_refund_nocustom',
      event_type: 'adjustment.created',
      occurred_at: new Date(NOW).toISOString(),
      data: {
        action: 'refund', status: 'approved', transaction_id: 'txn_1',
        customer_id: 'ctm_1', totals: { total: '2000' },
      },
    });
    expect((await webhook(worker, refund)).status).toBe(200);
    expect(await entitlements(req)).toEqual([]);
  });

  test('past_due with no custom_data revokes the established owner', async () => {
    const { worker, req } = makeWorker();
    await webhook(worker, subscriptionPayload('subscription.activated', 'evt_sub_1', 'active'));
    expect(await entitlements(req)).toEqual(['app.sub']); // now cached
    await webhook(worker, subscriptionPayloadNoCustom('subscription.past_due', 'evt_sub_2', 'past_due'));
    expect(await entitlements(req)).toEqual([]);
  });

  test('canceled claiming a different uid revokes owner, grants claimant nothing', async () => {
    const { worker, req } = makeWorker({ ENDGO_ENTITLEMENT_CACHE_TTL_SEC: '0' });
    await webhook(worker, subscriptionPayload('subscription.activated', 'evt_sub_1', 'active'));
    expect(await entitlements(req)).toEqual(['app.sub']);
    const canceled = JSON.parse(subscriptionPayload('subscription.canceled', 'evt_sub_2', 'canceled'));
    canceled.data.custom_data = { uid: 'u2' };
    canceled.data.current_billing_period = undefined;
    await webhook(worker, JSON.stringify(canceled));
    expect(await entitlements(req)).toEqual([]);
    expect(await entitlements(req, 'u2')).toEqual([]);
  });

  test('vid-only purchase after linking invalidates the cached empty answer', async () => {
    const { worker, req } = makeWorker();
    const vidRes = await req('/vid', { method: 'POST' });
    const cookie = (vidRes.headers.get('set-cookie') ?? '').split(';')[0];
    const { vid } = (await vidRes.json()) as { vid: string };
    const linked = await req('/eande/recover', {
      method: 'POST', token: SECRETS.service, uid: 'u1', cookie, body: { vid },
    });
    expect(linked.status).toBe(200);
    expect(await entitlements(req)).toEqual([]); // cached empty
    await webhook(worker, purchasePayload({}, { custom_data: { vid } }));
    expect(await entitlements(req)).toEqual(['app.pro']);
  });
});

describe('adversarial: quantity and catalog config', () => {
  test('direct checkout quantity is capped even without maxQuantityPerOrder', async () => {
    const { req, calls } = makeWorker();
    const over = await req('/checkout', {
      method: 'POST', token: SECRETS.service,
      body: { sku: 'app.pro', uid: 'u1', quantity: 1_000_000 },
    });
    expect(over.status).toBe(400);
    expect(calls.length).toBe(0);
    const atCap = await req('/checkout', {
      method: 'POST', token: SECRETS.service,
      body: { sku: 'app.pro', uid: 'u1', quantity: 100 },
    });
    expect(atCap.status).toBe(200);
  });

  test('agent intent quantity is capped even without maxQuantityPerOrder', async () => {
    const { req, calls } = makeWorker();
    const mandate = {
      id: 'mandate_big', agentId: 'agent_1', buyerUid: 'u1',
      maxPerPurchaseMinor: 100_000_000, maxPerPeriodMinor: 100_000_000,
      periodMs: 30 * 24 * 3600 * 1000, allowRecurring: false,
      approvalThresholdMinor: 100_000_000, expiresAt: NOW + 30 * 24 * 3600 * 1000,
      currency: 'USD',
    };
    await req('/mandates', { method: 'POST', token: SECRETS.service, body: { mandate } });
    const intent = await req('/intents', {
      method: 'POST', token: SECRETS.service,
      body: { mandate, request: { sku: 'app.pro', quantity: 101 } },
    });
    const json = (await intent.json()) as { status: string; reason?: string };
    expect(json.status).toBe('refused');
    expect(json.reason).toBe('quantity_over_limit');
    expect(calls.length).toBe(0);
  });

  test('catalog/config confusion fails closed: unknown key, string boolean, non-pri id, identical secrets, huge TTL, prefix-less live key', async () => {
    const item = {
      sku: 'app.pro', kind: 'digital', provider: 'paddle',
      providerPriceId: 'pri_01pro000000000000000000', grants: ['app.pro'],
      priceMinor: 2000, currency: 'USD',
    };
    const cases: Partial<PaddleCloudflareEnv>[] = [
      { ENDGO_CATALOG_JSON: JSON.stringify([{ ...item, maxQuantityPerOrdre: 1 }]) },
      { ENDGO_CATALOG_JSON: JSON.stringify([{ ...item, agentPurchasable: 'false' }]) },
      { ENDGO_CATALOG_JSON: JSON.stringify([{ ...item, providerPriceId: 'abc123def456' }]) },
      { ENDGO_CATALOG_JSON: JSON.stringify([{ ...item, grants: ['app.pro', 'app.pro'] }]) },
      { ENDGO_SERVICE_TOKEN: SECRETS.vid },
      { ENDGO_ENTITLEMENT_CACHE_TTL_SEC: '3601' },
      {
        PADDLE_ENVIRONMENT: 'live',
        PADDLE_API_KEY: 'totally-fake-key-0123456789',
        PADDLE_CLIENT_TOKEN: 'live_0123456789abcdef',
      },
      { PADDLE_CLIENT_TOKEN: 'test_x' },
    ];
    for (const over of cases) {
      const { req } = makeWorker(over);
      const res = await req('/health');
      expect(res.status).toBe(503);
      const text = await res.text();
      expect(text).toContain('config_error');
      for (const secret of Object.values(SECRETS)) expect(text).not.toContain(secret);
    }
  });
});

describe('adversarial: concurrent intents and response headers', () => {
  test('concurrent intents under a one-purchase period cap: exactly one proceeds', async () => {
    const { req, calls } = makeWorker();
    const mandate = {
      id: 'mandate_race', agentId: 'agent_1', buyerUid: 'u1',
      maxPerPurchaseMinor: 5000, maxPerPeriodMinor: 2000,
      periodMs: 30 * 24 * 3600 * 1000, allowRecurring: false,
      approvalThresholdMinor: 999_999, expiresAt: NOW + 30 * 24 * 3600 * 1000,
      currency: 'USD',
    };
    await req('/mandates', { method: 'POST', token: SECRETS.service, body: { mandate } });
    const [a, b] = await Promise.all([
      req('/intents', { method: 'POST', token: SECRETS.service, body: { mandate, request: { sku: 'app.pro' } } }),
      req('/intents', { method: 'POST', token: SECRETS.service, body: { mandate, request: { sku: 'app.pro' } } }),
    ]);
    const statuses = [
      ((await a.json()) as { status: string }).status,
      ((await b.json()) as { status: string }).status,
    ].sort();
    expect(statuses).toEqual(['ready', 'refused']);
    expect(calls.length).toBe(1); // exactly one provider checkout
  });

  test('sensitive responses carry cache-control: no-store', async () => {
    const { req } = makeWorker();
    for (const res of [
      await req('/meta'),
      await req('/'),
      await req('/entitlements?uid=u1', { token: SECRETS.service }),
      await req('/health'),
    ]) {
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    }
  });
});

// ---------------------------------------------------------------------------
// Verified-catch regressions (2026-12-31 evening re-probe)
// ---------------------------------------------------------------------------

describe('verified catch: secret equal to a published value fails closed', () => {
  test('vid/service/webhook secret = client token or price id: 503, value never served', async () => {
    const clientToken = 'test_0123456789abcdef';
    const priceId = 'pri_01pro000000000000000000';
    const cases: Partial<PaddleCloudflareEnv>[] = [
      { ENDGO_VID_SECRET: clientToken },
      { ENDGO_SERVICE_TOKEN: clientToken },
      { PADDLE_WEBHOOK_SECRETS: clientToken },
      { ENDGO_SERVICE_TOKEN: priceId },
      { ENDGO_VID_SECRET: priceId },
      { PADDLE_WEBHOOK_SECRETS: priceId },
    ];
    for (const over of cases) {
      const { req } = makeWorker(over);
      for (const path of ['/health', '/']) {
        const res = await req(path);
        expect(res.status).toBe(503);
        const text = await res.text();
        expect(text).toContain('config_error');
      }
    }
  });

  test('secret equal to a published grant capability fails closed', async () => {
    const catalog = JSON.stringify([
      {
        sku: 'app.pro', kind: 'digital', provider: 'paddle',
        providerPriceId: 'pri_01pro000000000000000000',
        grants: [SECRETS.service], priceMinor: 2000, currency: 'USD',
      },
    ]);
    const { req } = makeWorker({ ENDGO_CATALOG_JSON: catalog });
    expect((await req('/health')).status).toBe(503);
  });
});

describe('verified catch: conflicting identity hints still revoke', () => {
  async function conflictSetup() {
    const w = makeWorker({ ENDGO_ENTITLEMENT_CACHE_TTL_SEC: '0' });
    const vidRes = await w.req('/vid', { method: 'POST' });
    const cookie = (vidRes.headers.get('set-cookie') ?? '').split(';')[0];
    const { vid } = (await vidRes.json()) as { vid: string };
    // Activation names u1 alone, establishing source ownership in
    // derivation replay; the conflicting hints arrive on the later
    // lifecycle event (uid u1 + a vid since linked to u2).
    const activated = JSON.parse(subscriptionPayload('subscription.activated', 'evt_sub_1', 'active'));
    activated.data.custom_data = { uid: 'u1' };
    await webhook(w.worker, JSON.stringify(activated));
    expect(await entitlements(w.req)).toEqual(['app.sub']);
    // Shared-browser recovery links the vid to a second uid.
    const linked = await w.req('/eande/recover', {
      method: 'POST', token: SECRETS.service, uid: 'u2', cookie, body: { vid },
    });
    expect(linked.status).toBe(200);
    return { ...w, vid };
  }

  test('signed canceled with conflicting hints revokes owner, grants nobody', async () => {
    const { worker, req, vid } = await conflictSetup();
    const canceled = JSON.parse(subscriptionPayload('subscription.canceled', 'evt_sub_2', 'canceled'));
    canceled.data.custom_data = { uid: 'u1', vid };
    canceled.data.current_billing_period = undefined;
    expect((await webhook(worker, JSON.stringify(canceled))).status).toBe(200);
    expect(await entitlements(req)).toEqual([]);
    expect(await entitlements(req, 'u2')).toEqual([]);
  });

  test('signed past_due with conflicting hints revokes owner (default policy)', async () => {
    const { worker, req, vid } = await conflictSetup();
    const pastDue = JSON.parse(subscriptionPayload('subscription.past_due', 'evt_sub_2', 'past_due'));
    pastDue.data.custom_data = { uid: 'u1', vid };
    expect((await webhook(worker, JSON.stringify(pastDue))).status).toBe(200);
    expect(await entitlements(req)).toEqual([]);
    expect(await entitlements(req, 'u2')).toEqual([]);
  });

  test('granting state with conflicting hints transfers nothing', async () => {
    const { worker, req, vid } = await conflictSetup();
    const restated = JSON.parse(subscriptionPayload('subscription.activated', 'evt_sub_2', 'active'));
    restated.data.custom_data = { uid: 'u1', vid };
    await webhook(worker, JSON.stringify(restated));
    expect(await entitlements(req)).toEqual(['app.sub']); // owner stands
    expect(await entitlements(req, 'u2')).toEqual([]); // never transfers
  });
});

describe('verified catch: LOWs', () => {
  test('/health fails when migrations were never applied', async () => {
    const { req, db } = makeWorker();
    expect((await req('/health')).status).toBe(200);
    db.tablesPresent = false;
    const res = await req('/health');
    expect(res.status).toBe(503);
    expect(((await res.json()) as { ok: boolean }).ok).toBe(false);
  });

  test('trailing-slash recover still invalidates the entitlement cache', async () => {
    const { worker, req } = makeWorker();
    const vidRes = await req('/vid', { method: 'POST' });
    const cookie = (vidRes.headers.get('set-cookie') ?? '').split(';')[0];
    const { vid } = (await vidRes.json()) as { vid: string };
    await webhook(worker, purchasePayload({}, { custom_data: { vid } }));
    expect(await entitlements(req)).toEqual([]); // cached empty for u1
    const linked = await req('/eande/recover/', {
      method: 'POST', token: SECRETS.service, uid: 'u1', cookie, body: { vid },
    });
    expect(linked.status).toBe(200);
    expect(await entitlements(req)).toEqual(['app.pro']); // not stale until TTL
  });

  test('VID cookie expiry is enforced server-side; old format fails closed', async () => {
    const { req } = makeWorker();
    const hmac = async (message: string) => {
      const enc = new TextEncoder();
      const key = await crypto.subtle.importKey(
        'raw', enc.encode(SECRETS.vid), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
      );
      const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
      return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
    };
    const nowSec = Math.floor(NOW / 1000);
    // Correctly signed but expired.
    const expired = `vid_x.${nowSec - 60}.${await hmac(`vid:vid_x:${nowSec - 60}`)}`;
    expect((await req('/entitlements', { cookie: `endgo_vid=${expired}` })).status).toBe(401);
    // Tampered expiry (signature was for the past value).
    const tampered = `vid_x.${nowSec + 3600}.${await hmac(`vid:vid_x:${nowSec - 60}`)}`;
    expect((await req('/entitlements', { cookie: `endgo_vid=${tampered}` })).status).toBe(401);
    // Pre-expiry format, correctly signed under the old scheme.
    const oldFormat = `vid_x.${await hmac('vid:vid_x')}`;
    expect((await req('/entitlements', { cookie: `endgo_vid=${oldFormat}` })).status).toBe(401);
    // Correctly signed and unexpired is accepted (unlinked: empty).
    const valid = `vid_x.${nowSec + 3600}.${await hmac(`vid:vid_x:${nowSec + 3600}`)}`;
    const ok = await req('/entitlements', { cookie: `endgo_vid=${valid}` });
    expect(ok.status).toBe(200);
    // Lifetime policy var: widening past the ceiling is a config error.
    const widened = makeWorker({ ENDGO_VID_LIFETIME_SEC: String(401 * 24 * 3600) });
    expect((await widened.req('/health')).status).toBe(503);
  });

  test('D1 canonical JSON: sparse arrays reject; __proto__ keys round-trip as data', async () => {
    const store = createD1CommerceStore(new FakeD1());
    const sparse: unknown[] = [];
    sparse[2] = 1;
    await expect(store.putRecord('c', 'sparse', { a: sparse })).rejects.toThrow(/sparse/);
    expect(await store.getRecord('c', 'sparse')).toBeUndefined();
    const withProto = JSON.parse('{"__proto__":{"polluted":true},"n":1}') as unknown;
    await store.putRecord('c', 'proto', withProto);
    const got = (await store.getRecord('c', 'proto')) as Record<string, unknown>;
    expect(Object.prototype.hasOwnProperty.call(got, '__proto__')).toBe(true);
    expect(got.n).toBe(1);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
  });
});

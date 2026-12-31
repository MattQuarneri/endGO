import { describe, expect, test } from 'bun:test';
import { endGO } from '../src/index.js';
import {
  createCommerce,
  InMemoryCommerceStore,
  type CatalogItem,
} from '../src/commerce/index.js';
import {
  buildPaddleCheckoutConfig,
  createPaddleProvider,
  mountPaddleWebhook,
  normalizePaddleEvent,
  paddleWebhookHandler,
  verifyPaddleSignature,
  type FetchSeam,
} from '../src/commerce/paddle.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const SECRET = 'pdl_ntfset_testsecret';

async function sign(secret: string, ts: number, body: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(`${ts}:${body}`));
  const hex = [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return `ts=${ts};h1=${hex}`;
}

const catalog: CatalogItem[] = [{
  sku: 'app.pro', kind: 'digital', provider: 'paddle', providerPriceId: 'pri_pro',
  grants: ['app.pro'], priceMinor: 2000, currency: 'USD', agentPurchasable: true,
}];

function txnPayload(over: Record<string, unknown> = {}) {
  return JSON.stringify({
    event_id: 'evt_1',
    event_type: 'transaction.completed',
    occurred_at: new Date(NOW).toISOString(),
    data: {
      id: 'txn_1', status: 'completed', customer_id: 'ctm_1', currency_code: 'USD',
      custom_data: { vid: 'vid_1', uid: 'u1', order_ref: 'intent_1' },
      items: [{ price: { id: 'pri_pro' }, quantity: 1, totals: { total: '2000' } }],
      details: { totals: { grand_total: '2000' } },
      ...over,
    },
  });
}

describe('paddle checkout config', () => {
  test('customData is camelCase with vid/uid; custom_data spelling is not used client-side', () => {
    const config = buildPaddleCheckoutConfig({
      items: [{ priceId: 'pri_pro', quantity: 1 }],
      vid: 'vid_1', uid: 'u1', orderRef: 'intent_1', customerEmail: 'a@example.com',
    });
    expect(config.customData).toEqual({ vid: 'vid_1', uid: 'u1', order_ref: 'intent_1' });
    expect('custom_data' in config).toBe(false);
    expect(config.customer).toEqual({ email: 'a@example.com' });
    expect(() => buildPaddleCheckoutConfig({ items: [{ priceId: 'pri_pro', quantity: 1 }] }))
      .toThrow(/customData/);
  });
});

describe('paddle signature verification', () => {
  test('valid signature passes; tampered body and wrong secret fail', async () => {
    const body = txnPayload();
    const ts = Math.floor(NOW / 1000);
    const header = await sign(SECRET, ts, body);
    expect((await verifyPaddleSignature(body, header, [SECRET], { now: NOW })).ok).toBe(true);
    expect((await verifyPaddleSignature(body + ' ', header, [SECRET], { now: NOW })).ok).toBe(false);
    // Re-serialized JSON (different bytes) must fail: raw body is the contract.
    const reserialized = JSON.stringify(JSON.parse(body), null, 2);
    expect((await verifyPaddleSignature(reserialized, header, [SECRET], { now: NOW })).ok).toBe(false);
    expect((await verifyPaddleSignature(body, header, ['wrong'], { now: NOW })).reason)
      .toBe('bad_signature');
  });

  test('rotation: multiple secrets and multiple h1 values, any match passes', async () => {
    const body = txnPayload();
    const ts = Math.floor(NOW / 1000);
    const oldHeader = await sign('old_secret', ts, body);
    expect(
      (await verifyPaddleSignature(body, oldHeader, ['new_secret', 'old_secret'], { now: NOW })).ok,
    ).toBe(true);
    const h1 = oldHeader.split('h1=')[1];
    const multiH1 = `ts=${ts};h1=${'0'.repeat(64)};h1=${h1}`;
    expect((await verifyPaddleSignature(body, multiH1, ['old_secret'], { now: NOW })).ok).toBe(true);
  });

  test('stale timestamp is a replay rejection; malformed/missing fail closed', async () => {
    const body = txnPayload();
    const staleTs = Math.floor(NOW / 1000) - 3600;
    const header = await sign(SECRET, staleTs, body);
    expect((await verifyPaddleSignature(body, header, [SECRET], { now: NOW })).reason)
      .toBe('stale_timestamp');
    expect((await verifyPaddleSignature(body, null, [SECRET], { now: NOW })).reason)
      .toBe('missing_header');
    expect((await verifyPaddleSignature(body, 'garbage', [SECRET], { now: NOW })).reason)
      .toBe('malformed_header');
    expect((await verifyPaddleSignature(body, header, [], { now: NOW })).reason).toBe('no_secrets');
  });
});

describe('paddle webhook handler', () => {
  test('verify -> ledger -> 200; duplicate acknowledged; bad signature stores nothing', async () => {
    const store = new InMemoryCommerceStore();
    const handler = paddleWebhookHandler({ secrets: [SECRET], store, now: () => NOW });
    const body = txnPayload();
    const header = await sign(SECRET, Math.floor(NOW / 1000), body);
    const req = () =>
      new Request('https://example.com/commerce/webhooks/paddle', {
        method: 'POST', headers: { 'paddle-signature': header }, body,
      });
    const first = await handler(req());
    expect(first.status).toBe(200);
    expect(await first.json()).toEqual({ received: true, duplicate: false });
    const dup = await handler(req());
    expect(await dup.json()).toEqual({ received: true, duplicate: true });
    expect(await store.listEvents()).toHaveLength(1);

    const bad = await handler(
      new Request('https://example.com/commerce/webhooks/paddle', {
        method: 'POST', headers: { 'paddle-signature': 'ts=1;h1=abc' }, body,
      }),
    );
    expect(bad.status).toBe(400);
    expect(await store.listEvents()).toHaveLength(1);

    const commerce = createCommerce({ catalog, store, now: () => NOW });
    expect(await commerce.hasEntitlement('u1', 'app.pro')).toBe(true);
  });

  test('mounts on an endGO app and reads the raw body', async () => {
    const store = new InMemoryCommerceStore();
    const app = new endGO();
    mountPaddleWebhook(app as never, '/commerce/webhooks/paddle', {
      secrets: [SECRET], store, now: () => NOW,
    });
    const body = txnPayload();
    const header = await sign(SECRET, Math.floor(NOW / 1000), body);
    const res = await app.fetch(
      new Request('https://example.com/commerce/webhooks/paddle', {
        method: 'POST', headers: { 'paddle-signature': header }, body,
      }),
    );
    expect(res.status).toBe(200);
    expect(await store.listEvents()).toHaveLength(1);
  });

  test('empty secrets fail closed at construction', () => {
    expect(() => paddleWebhookHandler({ secrets: [], store: new InMemoryCommerceStore() }))
      .toThrow(/fail closed/);
  });
});

describe('paddle event mapping', () => {
  test('transaction, subscription, adjustment refund/chargeback map to normalized events', () => {
    const txn = normalizePaddleEvent(JSON.parse(txnPayload()));
    expect(txn.type).toBe('purchase.completed');
    expect(txn.buyer).toMatchObject({ uid: 'u1', vid: 'vid_1' });
    expect(txn.items[0]).toMatchObject({ providerPriceId: 'pri_pro', amountMinor: 2000 });

    const sub = normalizePaddleEvent({
      event_id: 'evt_2', event_type: 'subscription.past_due',
      occurred_at: new Date(NOW).toISOString(),
      data: {
        id: 'sub_1', status: 'past_due', custom_data: { uid: 'u1' },
        items: [{ price: { id: 'pri_plus' }, quantity: 1 }],
        current_billing_period: { ends_at: new Date(NOW + 86400000).toISOString() },
        scheduled_change: { action: 'cancel' },
      },
    });
    expect(sub.type).toBe('subscription.state');
    expect(sub.subscription?.status).toBe('past_due');
    expect(sub.subscription?.cancelAtPeriodEnd).toBe(true);

    const refund = normalizePaddleEvent({
      event_id: 'evt_3', event_type: 'adjustment.created',
      occurred_at: new Date(NOW).toISOString(),
      data: { action: 'refund', status: 'approved', transaction_id: 'txn_1', totals: { total: '2000' } },
    });
    expect(refund.type).toBe('purchase.refunded');
    expect(refund.amountMinor).toBe(2000);

    const chargeback = normalizePaddleEvent({
      event_id: 'evt_4', event_type: 'adjustment.created',
      occurred_at: new Date(NOW).toISOString(),
      data: { action: 'chargeback', status: 'approved', transaction_id: 'txn_1', totals: { total: '2000' } },
    });
    expect(chargeback.type).toBe('purchase.chargeback');

    const pending = normalizePaddleEvent({
      event_id: 'evt_5', event_type: 'adjustment.created',
      occurred_at: new Date(NOW).toISOString(),
      data: { action: 'refund', status: 'pending_approval', transaction_id: 'txn_1', totals: { total: '2000' } },
    });
    expect(pending.type).toBe('unknown');
  });
});

describe('paddle server transaction creation (fake fetch, no live calls)', () => {
  test('creates transaction with snake_case custom_data and returns checkout', async () => {
    const calls: { url: string; body: string }[] = [];
    const fakeFetch: FetchSeam = async (url, init) => {
      calls.push({ url, body: init.body ?? '' });
      return {
        ok: true, status: 201,
        json: async () => ({ data: { id: 'txn_9', checkout: { url: 'https://checkout.paddle.com/x' } } }),
      };
    };
    const provider = createPaddleProvider({ apiKey: 'test_key', environment: 'sandbox', fetch: fakeFetch });
    const result = await provider.createCheckout({
      item: catalog[0], quantity: 1, buyerUid: 'u1',
      customData: { uid: 'u1', vid: 'vid_1', order_ref: 'intent_1' },
    });
    expect(result.transactionId).toBe('txn_9');
    expect(result.checkoutUrl).toContain('checkout.paddle.com');
    expect(calls[0].url).toBe('https://sandbox-api.paddle.com/transactions');
    const sent = JSON.parse(calls[0].body);
    expect(sent.items).toEqual([{ price_id: 'pri_pro', quantity: 1 }]);
    expect(sent.custom_data).toEqual({ uid: 'u1', vid: 'vid_1', order_ref: 'intent_1' });
    expect('customData' in sent).toBe(false);
  });

  test('API failure and missing key fail closed', async () => {
    expect(() => createPaddleProvider({ apiKey: '', environment: 'sandbox' })).toThrow(/fail closed/);
    const failing: FetchSeam = async () => ({ ok: false, status: 500, json: async () => ({}) });
    const provider = createPaddleProvider({ apiKey: 'k', environment: 'sandbox', fetch: failing });
    await expect(
      provider.createCheckout({ item: catalog[0], quantity: 1, buyerUid: 'u1', customData: { uid: 'u1' } }),
    ).rejects.toThrow(/500/);
  });
});

describe('paddle environment is explicit (graduated pending truths 5-6)', () => {
  test('environment typo from config throws at construction, never live', () => {
    expect(() =>
      createPaddleProvider({ apiKey: 'k', environment: 'sandbx' } as never),
    ).toThrow(/environment/);
  });

  test('environment omitted throws at construction, never defaults live', () => {
    expect(() => createPaddleProvider({ apiKey: 'k' } as never)).toThrow(/environment/);
  });

  test('explicit live selects the live API host', async () => {
    const urls: string[] = [];
    const provider = createPaddleProvider({
      apiKey: 'k',
      environment: 'live',
      fetch: async (url: string) => {
        urls.push(url);
        return { ok: true, status: 201, json: async () => ({ data: { id: 'txn_live' } }) };
      },
    });
    await provider.createCheckout({
      item: catalog[0], quantity: 1, buyerUid: 'u1', customData: { uid: 'u1' },
    });
    expect(urls[0]).toBe('https://api.paddle.com/transactions');
  });
});

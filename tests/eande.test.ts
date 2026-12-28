import { describe, expect, test } from 'bun:test';
import { endGO } from '../src/index.js';
import {
  createCommerce,
  type CatalogItem,
  type CommerceEvent,
  type CommerceProvider,
} from '../src/commerce/index.js';
import { createEandEService, mountEandE } from '../src/EandE/index.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const DAY = 24 * 60 * 60 * 1000;

const catalog: CatalogItem[] = [
  {
    sku: 'app.pro', kind: 'digital', provider: 'paddle', providerPriceId: 'pri_pro',
    grants: ['app.pro'], priceMinor: 2000, currency: 'USD', agentPurchasable: true,
  },
  {
    sku: 'app.plus', kind: 'subscription', provider: 'paddle', providerPriceId: 'pri_plus',
    grants: ['app.plus'], priceMinor: 1000, currency: 'USD', agentPurchasable: true,
  },
];

function purchase(over: Partial<CommerceEvent> = {}): CommerceEvent {
  return {
    eventId: 'evt_buy', provider: 'paddle', type: 'purchase.completed',
    rawType: 'transaction.completed', occurredAt: NOW,
    buyer: { vid: 'vid_1', email: 'buyer@example.com' },
    sourceId: 'txn_1',
    items: [{ providerPriceId: 'pri_pro', quantity: 1, amountMinor: 2000 }],
    amountMinor: 2000, currency: 'USD', ...over,
  };
}

function setup(provider?: CommerceProvider) {
  let n = 0;
  const commerce = createCommerce({ catalog, now: () => NOW });
  const sent: { email: string; token: string }[] = [];
  const service = createEandEService({
    commerce,
    provider,
    mailer: { sendClaimToken: async (email, token) => { sent.push({ email, token }); } },
    now: () => NOW,
    idGen: () => `id_${++n}`,
  });
  return { commerce, service, sent };
}

describe('EandE consent-gated tracking', () => {
  test('no consent = no tracking, server-side; consent enables; withdrawal purges', async () => {
    const { service } = setup();
    const refused = await service.ingestUsage('vid_1', [{ name: 'page.view', at: NOW }]);
    expect(refused).toEqual({ accepted: 0, reason: 'no_consent' });
    expect(await service.usageFor('vid_1')).toHaveLength(0);

    await service.recordConsent('vid_1', true);
    const accepted = await service.ingestUsage('vid_1', [
      { name: 'capability:app.pro', at: NOW, props: { email: 'x@example.com', page: '/pricing' } },
    ]);
    expect(accepted.accepted).toBe(1);
    const stored = await service.usageFor('vid_1');
    expect(stored[0].props).toEqual({ page: '/pricing' }); // PII stripped

    await service.recordConsent('vid_1', false);
    expect(await service.usageFor('vid_1')).toHaveLength(0);
    expect((await service.ingestUsage('vid_1', [{ name: 'page.view', at: NOW }])).accepted).toBe(0);
  });

  test('usage ingest is bounded', async () => {
    const { service } = setup();
    await service.recordConsent('vid_1', true);
    const big = Array.from({ length: 51 }, () => ({ name: 'page.view', at: NOW }));
    expect(await service.ingestUsage('vid_1', big)).toEqual({ accepted: 0, reason: 'batch_too_large' });
  });
});

describe('EandE offers + entitlements', () => {
  test('offers are deterministic and explainable; owned capabilities are not re-offered', async () => {
    const { commerce, service } = setup();
    await service.recordConsent('vid_1', true);
    await service.ingestUsage('vid_1', [
      { name: 'capability:app.plus', at: NOW },
      { name: 'capability:app.plus', at: NOW },
    ]);
    const offers = await service.offers({ vid: 'vid_1' });
    expect(offers[0].sku).toBe('app.plus');
    expect(offers[0].reasons.join(' ')).toMatch(/used app\.plus 2 times/);
    expect(await service.offers({ vid: 'vid_1' })).toEqual(offers);

    await commerce.ingest(purchase({ buyer: { uid: 'u1' } }));
    expect(await service.hasEntitlement('u1', 'app.pro')).toBe(true);
    const after = await service.offers({ uid: 'u1', vid: 'vid_1' });
    expect(after.map((o) => o.sku)).toEqual(['app.plus']);
  });
});

describe('EandE purchase recovery', () => {
  test('VID -> UID linking surfaces visitor purchases as entitlements', async () => {
    const { commerce, service } = setup();
    await commerce.ingest(purchase());
    expect(await service.entitlements('u1')).toHaveLength(0);
    await service.linkVisitor('vid_1', 'u1');
    expect((await service.entitlements('u1')).map((e) => e.capability)).toEqual(['app.pro']);
  });

  test('email claim token: hashed, single-use, wrong token refused', async () => {
    const { commerce, service, sent } = setup();
    await commerce.ingest(purchase({ buyer: { email: 'buyer@example.com' } }));
    await service.requestEmailClaim('Buyer@Example.com');
    expect(sent).toHaveLength(1);
    expect(await service.redeemEmailClaim('buyer@example.com', 'wrong', 'u1')).toBe(false);
    expect(await service.redeemEmailClaim('buyer@example.com', sent[0].token, 'u1')).toBe(true);
    expect(await service.hasEntitlement('u1', 'app.pro')).toBe(true);
    expect(await service.redeemEmailClaim('buyer@example.com', sent[0].token, 'u2')).toBe(false);
  });
});

describe('EandE subscriptions + refunds', () => {
  test('initiate/cancel go through the provider seam; cancel requires ownership', async () => {
    const calls: string[] = [];
    const provider: CommerceProvider = {
      id: 'paddle',
      createCheckout: async () => ({ provider: 'paddle', transactionId: 'txn_sub', checkoutUrl: 'https://x' }),
      cancelSubscription: async (id) => { calls.push(`cancel:${id}`); },
      refundPurchase: async (id) => { calls.push(`refund:${id}`); },
    };
    const { commerce, service } = setup(provider);
    const started = await service.initiateSubscription({ uid: 'u1', sku: 'app.plus' });
    expect(started.transactionId).toBe('txn_sub');
    await expect(service.initiateSubscription({ uid: 'u1', sku: 'app.pro' }))
      .rejects.toThrow(/not a subscription/);

    await commerce.ingest({
      eventId: 'evt_sub', provider: 'paddle', type: 'subscription.state',
      rawType: 'subscription.active', occurredAt: NOW, buyer: { uid: 'u1' },
      sourceId: 'sub_1', items: [{ providerPriceId: 'pri_plus', quantity: 1 }],
      subscription: { id: 'sub_1', status: 'active', currentPeriodEndsAt: NOW + 30 * DAY },
    });
    await expect(service.cancelSubscription('u2', 'sub_1')).rejects.toThrow(/does not belong/);
    await service.cancelSubscription('u1', 'sub_1');
    expect(calls).toEqual(['cancel:sub_1']);
  });

  test('refund flow is policy-checked and audit-logged', async () => {
    const calls: string[] = [];
    const provider: CommerceProvider = {
      id: 'paddle',
      createCheckout: async () => ({ provider: 'paddle' }),
      refundPurchase: async (id) => { calls.push(id); },
    };
    const { commerce, service } = setup(provider);
    await commerce.ingest(purchase({ buyer: { uid: 'u1' } }));
    expect((await service.requestRefund({ uid: 'u2', sourceId: 'txn_1', reason: 'x' })).refusal)
      .toBe('purchase_not_owned');
    expect((await service.requestRefund({ uid: 'u1', sourceId: 'txn_nope', reason: 'x' })).refusal)
      .toBe('purchase_not_found');
    const ok = await service.requestRefund({ uid: 'u1', sourceId: 'txn_1', reason: 'changed mind' });
    expect(ok.status).toBe('submitted');
    expect(calls).toEqual(['txn_1']);
    const audit = await service.auditLog();
    expect(audit.length).toBeGreaterThanOrEqual(3);
  });

  test('refund outside the policy window is refused', async () => {
    const { commerce, service } = setup();
    await commerce.ingest(purchase({ buyer: { uid: 'u1' }, occurredAt: NOW - 40 * DAY }));
    const result = await service.requestRefund({ uid: 'u1', sourceId: 'txn_1', reason: 'late' });
    expect(result).toMatchObject({ status: 'refused', refusal: 'outside_refund_window' });
  });
});

describe('EandE mounted endpoints', () => {
  test('consent/usage/entitlements over HTTP; uid endpoints fail closed without resolver', async () => {
    const { commerce, service } = setup();
    await commerce.ingest(purchase({ buyer: { uid: 'u1' } }));

    const locked = new endGO();
    mountEandE(locked as never, service);
    const denied = await locked.fetch(new Request('https://example.com/eande/entitlements'));
    expect(denied.status).toBe(401);

    const app = new endGO();
    mountEandE(app as never, service, {
      resolveUid: ({ request }) => request.raw.headers.get('x-test-uid') ?? undefined,
      resolveVid: () => 'vid_9',
    });
    const usageBeforeConsent = await app.fetch(
      new Request('https://example.com/eande/usage', {
        method: 'POST', body: JSON.stringify({ vid: 'vid_9', events: [{ name: 'page.view', at: NOW }] }),
      }),
    );
    expect(usageBeforeConsent.status).toBe(403);

    const consent = await app.fetch(
      new Request('https://example.com/eande/consent', {
        method: 'POST', body: JSON.stringify({ vid: 'vid_9', tracking: true }),
      }),
    );
    expect(consent.status).toBe(200);

    const ent = await app.fetch(
      new Request('https://example.com/eande/entitlements', { headers: { 'x-test-uid': 'u1' } }),
    );
    expect(ent.status).toBe(200);
    const body = (await ent.json()) as { entitlements: { capability: string }[] };
    expect(body.entitlements.map((e) => e.capability)).toEqual(['app.pro']);
  });
});

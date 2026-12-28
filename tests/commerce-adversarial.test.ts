/**
 * Adversarial-review regressions for commerce + EandE. Each test maps
 * to a finding: kind/event matching, per-reason revocation, identity
 * quarantine, recovery conflicts, mandate spend/approval/checkout
 * re-evaluation, refund idempotency, amount/currency verification,
 * ordering clamps, and the medium hardening batch.
 */
import { describe, expect, test } from 'bun:test';
import { endGO } from '../src/index.js';
import {
  createCatalog,
  createCommerce,
  createIntentCheckout,
  deriveEntitlements,
  InMemoryCommerceStore,
  type AgentMandate,
  type CatalogItem,
  type CommerceEvent,
  type CommerceProvider,
} from '../src/commerce/index.js';
import { normalizePaddleEvent, paddleWebhookHandler } from '../src/commerce/paddle.js';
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
  {
    sku: 'app.gift', kind: 'digital', provider: 'paddle', providerPriceId: 'pri_gift',
    grants: ['app.gift'], priceMinor: 500, currency: 'USD', agentPurchasable: true,
  },
];
const cat = createCatalog(catalog);

let seq = 0;
function event(partial: Partial<CommerceEvent>): CommerceEvent {
  return {
    eventId: `evt_adv_${++seq}`,
    provider: 'paddle',
    type: 'purchase.completed',
    rawType: 'transaction.completed',
    occurredAt: NOW,
    buyer: { uid: 'u1' },
    sourceId: 'txn_1',
    items: [{ providerPriceId: 'pri_pro', quantity: 1, amountMinor: 2000 }],
    amountMinor: 2000,
    currency: 'USD',
    ...partial,
  };
}

async function derive(events: CommerceEvent[], opts: Parameters<typeof deriveEntitlements>[2] = {}) {
  const store = new InMemoryCommerceStore();
  for (const e of events) await store.appendEvent(e, e.occurredAt ?? NOW);
  return deriveEntitlements(cat, await store.listEvents(), { now: NOW + DAY, ...opts });
}

const subEvent = (partial: Partial<CommerceEvent> = {}): CommerceEvent =>
  event({
    type: 'subscription.state',
    rawType: 'subscription.active',
    sourceId: 'sub_1',
    items: [{ providerPriceId: 'pri_plus', quantity: 1 }],
    amountMinor: undefined,
    subscription: { id: 'sub_1', status: 'active', currentPeriodEndsAt: NOW + 30 * DAY },
    ...partial,
  });

describe('H1 kind/event matching', () => {
  test('subscription SKU via transaction.completed grants nothing (no lifetime)', async () => {
    const result = await derive([
      event({
        items: [{ providerPriceId: 'pri_plus', quantity: 1, amountMinor: 1000 }],
        amountMinor: 1000,
        subscriptionId: 'sub_1',
      }),
    ]);
    expect(result.entitlements).toHaveLength(0);
    expect(result.notes.join(' ')).toMatch(/kind\/event mismatch/);
  });

  test('digital SKU in a subscription event grants nothing', async () => {
    const result = await derive([
      subEvent({ items: [{ providerPriceId: 'pri_pro', quantity: 1, amountMinor: 2000 }] }),
    ]);
    expect(result.entitlements).toHaveLength(0);
  });

  test('subscription payment + subscription state grants period-bounded only', async () => {
    const result = await derive([
      event({
        items: [{ providerPriceId: 'pri_plus', quantity: 1, amountMinor: 1000 }],
        amountMinor: 1000,
        subscriptionId: 'sub_1',
      }),
      subEvent({ occurredAt: NOW + 1 }),
    ]);
    expect(result.entitlements).toHaveLength(1);
    expect(result.entitlements[0]).toMatchObject({
      capability: 'app.plus', kind: 'subscription', sourceId: 'sub_1',
      expiresAt: NOW + 30 * DAY,
    });
  });

  test('active subscription without a period end grants nothing', async () => {
    const result = await derive([
      subEvent({ subscription: { id: 'sub_1', status: 'active' } }),
    ]);
    expect(result.entitlements).toHaveLength(0);
  });
});

describe('H2 chargeback reversal + disputed per-source', () => {
  test('reversal clears only chargeback, never a refund revocation', async () => {
    const result = await derive([
      event({}),
      event({ type: 'purchase.refunded', rawType: 'adjustment.created', occurredAt: NOW + 1, items: [], amountMinor: 2000 }),
      event({ type: 'purchase.chargeback', rawType: 'adjustment.created', occurredAt: NOW + 2, items: [], amountMinor: 2000 }),
      event({ type: 'purchase.chargeback_reversed', rawType: 'adjustment.created', occurredAt: NOW + 3, items: [], amountMinor: 2000 }),
    ]);
    expect(result.entitlements).toHaveLength(0);
    expect(result.disputedUids).toEqual([]);
  });

  test('two chargebacks: reversing one leaves the buyer disputed', async () => {
    const buy2 = event({
      sourceId: 'txn_2', occurredAt: NOW + 1,
      items: [{ providerPriceId: 'pri_gift', quantity: 1, amountMinor: 500 }], amountMinor: 500,
    });
    const cb = (sourceId: string, at: number) =>
      event({ type: 'purchase.chargeback', rawType: 'adjustment.created', occurredAt: at, sourceId, items: [], amountMinor: 1 });
    const result = await derive([
      event({}), buy2, cb('txn_1', NOW + 2), cb('txn_2', NOW + 3),
      event({ type: 'purchase.chargeback_reversed', rawType: 'adjustment.created', occurredAt: NOW + 4, sourceId: 'txn_1', items: [], amountMinor: 1 }),
    ]);
    expect(result.disputedUids).toEqual(['u1']);
    expect(result.entitlements.map((e) => e.capability)).toEqual(['app.pro']);
  });

  test('disputed flag comes from the ledger buyer, not chargeback hints', async () => {
    const result = await derive([
      event({}),
      event({
        type: 'purchase.chargeback', rawType: 'adjustment.created', occurredAt: NOW + 1,
        buyer: { uid: 'victim' }, items: [], amountMinor: 2000,
      }),
    ]);
    expect(result.disputedUids).toEqual(['u1']);
  });
});

describe('H3 identity conflicts quarantine', () => {
  test('uid claim conflicting with vid link grants nothing and records conflict', async () => {
    const result = await derive(
      [event({ buyer: { uid: 'u2', vid: 'vid_1' } })],
      { links: { vidToUid: { vid_1: 'u1' } } },
    );
    expect(result.entitlements).toHaveLength(0);
    expect(result.conflicts.join(' ')).toMatch(/identity conflict/);
  });

  test('vid link conflicting with email link grants nothing', async () => {
    const result = await derive(
      [event({ buyer: { vid: 'vid_1', email: 'a@example.com' } })],
      { links: { vidToUid: { vid_1: 'u1' }, emailToUid: { 'a@example.com': 'u2' } } },
    );
    expect(result.entitlements).toHaveLength(0);
    expect(result.conflicts.length).toBeGreaterThan(0);
  });

  test('subscription re-grant to a different uid is quarantined, owner intact', async () => {
    const result = await derive([
      subEvent({}),
      subEvent({ occurredAt: NOW + DAY, buyer: { uid: 'u2' } }),
    ]);
    expect(result.entitlements.map((e) => e.uid)).toEqual(['u1']);
    expect(result.conflicts.join(' ')).toMatch(/quarantined/);
  });

  test('duplicate transaction under a different uid: second grants nothing', async () => {
    const result = await derive([
      event({}),
      event({ occurredAt: NOW + 1, buyer: { uid: 'u2' } }),
    ]);
    expect(result.entitlements.map((e) => e.uid)).toEqual(['u1']);
    expect(result.conflicts.length).toBeGreaterThan(0);
  });
});

describe('H7 amount + currency verification', () => {
  test('absent line amount allocated from a covering total grants', async () => {
    const result = await derive([
      event({ items: [{ providerPriceId: 'pri_pro', quantity: 1 }], amountMinor: 2000 }),
    ]);
    expect(result.entitlements).toHaveLength(1);
  });

  test('absent line amount with insufficient/absent total grants nothing', async () => {
    const short = await derive([
      event({ items: [{ providerPriceId: 'pri_pro', quantity: 1 }], amountMinor: 100 }),
    ]);
    expect(short.entitlements).toHaveLength(0);
    const absent = await derive([
      event({ items: [{ providerPriceId: 'pri_pro', quantity: 1 }], amountMinor: undefined }),
    ]);
    expect(absent.entitlements).toHaveLength(0);
    expect(absent.notes.join(' ')).toMatch(/unverifiable amount/);
  });

  test('currency mismatch or absent currency grants nothing', async () => {
    expect((await derive([event({ currency: 'EUR' })])).entitlements).toHaveLength(0);
    expect((await derive([event({ currency: undefined })])).entitlements).toHaveLength(0);
  });
});

describe('H8 ordering', () => {
  test('refund before purchase is a pending revocation', async () => {
    const result = await derive([
      event({ type: 'purchase.refunded', rawType: 'adjustment.created', occurredAt: NOW - DAY, items: [], amountMinor: 2000 }),
      event({}),
    ]);
    expect(result.entitlements).toHaveLength(0);
  });

  test('chargeback before purchase revokes and disputes the buyer', async () => {
    const result = await derive([
      event({ type: 'purchase.chargeback', rawType: 'adjustment.created', occurredAt: NOW - DAY, items: [], amountMinor: 2000 }),
      event({}),
    ]);
    expect(result.entitlements).toHaveLength(0);
    expect(result.disputedUids).toEqual(['u1']);
  });

  test('future occurredAt is clamped to ingest: later revocation still wins', async () => {
    const store = new InMemoryCommerceStore();
    // Purchase claims to occur a year out but is ingested at NOW.
    await store.appendEvent(event({ occurredAt: NOW + 365 * DAY }), NOW);
    await store.appendEvent(
      event({ type: 'purchase.refunded', rawType: 'adjustment.created', occurredAt: NOW + DAY, items: [], amountMinor: 2000 }),
      NOW + DAY,
    );
    const result = deriveEntitlements(cat, await store.listEvents(), { now: NOW + 2 * DAY });
    expect(result.entitlements).toHaveLength(0);
  });

  test('missing occurredAt is not newest: timed state wins', async () => {
    const cancelNoTime = subEvent({
      rawType: 'subscription.canceled', occurredAt: undefined,
      subscription: { id: 'sub_1', status: 'canceled' },
    });
    const activeTimed = subEvent({ occurredAt: NOW });
    const result = await derive([activeTimed, cancelNoTime]);
    expect(result.entitlements).toHaveLength(1);

    const activeNoTime = subEvent({ occurredAt: undefined });
    const cancelTimed = subEvent({
      rawType: 'subscription.canceled', occurredAt: NOW,
      subscription: { id: 'sub_1', status: 'canceled' },
    });
    expect((await derive([activeNoTime, cancelTimed])).entitlements).toHaveLength(0);
  });

  test('partial refund with absent/negative amount fails closed (full revoke)', async () => {
    const absent = await derive([
      event({}),
      event({ type: 'purchase.refunded', rawType: 'adjustment.created', occurredAt: NOW + 1, items: [], amountMinor: undefined }),
    ]);
    expect(absent.entitlements).toHaveLength(0);
    const negative = await derive([
      event({}),
      event({ type: 'purchase.refunded', rawType: 'adjustment.created', occurredAt: NOW + 1, items: [], amountMinor: -500 }),
      event({ type: 'purchase.refunded', rawType: 'adjustment.created', occurredAt: NOW + 2, items: [], amountMinor: 500 }),
    ]);
    expect(negative.entitlements).toHaveLength(0);
  });

  test('empty-items subscription event does not revoke', async () => {
    const result = await derive([
      subEvent({}),
      subEvent({
        occurredAt: NOW + DAY, rawType: 'subscription.canceled', items: [],
        subscription: { id: 'sub_1', status: 'canceled' },
      }),
    ]);
    expect(result.entitlements).toHaveLength(1);
  });

  test('ledger events are deep-cloned/frozen on ingest', async () => {
    const store = new InMemoryCommerceStore();
    const e = event({});
    await store.appendEvent(e, NOW);
    e.buyer.uid = 'attacker';
    (e.items[0] as { amountMinor: number }).amountMinor = 1;
    const entries = await store.listEvents();
    expect(Object.isFrozen(entries[0].event)).toBe(true);
    expect(Object.isFrozen(entries[0].event.items)).toBe(true);
    expect(Object.isFrozen(entries[0].event.buyer)).toBe(true);
    const result = deriveEntitlements(cat, entries, { now: NOW });
    expect(result.entitlements.map((x) => x.uid)).toEqual(['u1']);
  });
});

describe('catalog mediums', () => {
  test('placeholder price patterns incl pri_… and pri_test are boot errors', () => {
    for (const providerPriceId of ['pri_…', 'pri_test_123', 'pri_test123', 'pri_...', 'pri_example']) {
      expect(() => createCatalog([{ ...catalog[0], providerPriceId }])).toThrow();
    }
  });

  test('duplicate providerPriceId is a boot error', () => {
    expect(() =>
      createCatalog([catalog[0], { ...catalog[2], providerPriceId: 'pri_pro' }]),
    ).toThrow(/duplicate provider price/);
  });
});

describe('paddle normalization mediums', () => {
  const adjustment = (data: Record<string, unknown>) =>
    normalizePaddleEvent({
      event_id: 'evt_adj', event_type: 'adjustment.created',
      occurred_at: new Date(NOW).toISOString(), data,
    });

  test('missing adjustment status is pending, not approved', () => {
    const e = adjustment({ action: 'refund', transaction_id: 'txn_1', totals: { total: '2000' } });
    expect(e.type).toBe('unknown');
  });

  test('chargeback_warning is surfaced as a warning, grants/revokes nothing', async () => {
    const warning = adjustment({
      action: 'chargeback_warning', status: 'approved',
      transaction_id: 'txn_1', totals: { total: '2000' },
    });
    expect(warning.type).toBe('purchase.chargeback_warning');
    const result = await derive([event({}), { ...warning, occurredAt: NOW + 1 }]);
    expect(result.entitlements).toHaveLength(1);
    expect(result.warnings.join(' ')).toMatch(/chargeback_warning/);
    expect(result.disputedUids).toEqual([]);
  });

  test('subscription.canceled event type wins over data.status', () => {
    const e = normalizePaddleEvent({
      event_id: 'evt_sub', event_type: 'subscription.canceled',
      occurred_at: new Date(NOW).toISOString(),
      data: {
        id: 'sub_1', status: 'active', custom_data: { uid: 'u1' },
        items: [{ price: { id: 'pri_plus' }, quantity: 1 }],
      },
    });
    expect(e.subscription?.status).toBe('canceled');
  });

  test('missing occurred_at stays absent; order_ref/agent_id round-trip', () => {
    const e = normalizePaddleEvent({
      event_id: 'evt_x', event_type: 'transaction.completed',
      data: {
        id: 'txn_1', currency_code: 'usd',
        custom_data: { uid: 'u1', order_ref: 'intent_9', agent_id: 'agent-1' },
        items: [], details: { totals: { grand_total: '2000' } },
      },
    });
    expect(e.occurredAt).toBeUndefined();
    expect(e.buyer.orderRef).toBe('intent_9');
    expect(e.buyer.agentId).toBe('agent-1');
    expect(e.currency).toBe('USD');
  });

  test('webhook body cap: declared length and streamed overflow both 413', async () => {
    const handler = paddleWebhookHandler({
      secrets: ['s'], store: new InMemoryCommerceStore(), maxBodyBytes: 16, now: () => NOW,
    });
    const declared = await handler(
      new Request('https://example.com/hook', {
        method: 'POST', headers: { 'content-length': '999999' }, body: '{}',
      }),
    );
    expect(declared.status).toBe(413);
    const streamed = await handler(
      new Request('https://example.com/hook', {
        method: 'POST', body: 'x'.repeat(1024),
      }),
    );
    expect(streamed.status).toBe(413);
  });
});

// ---------------------------------------------------------------------------
// Mandates / intents (H5)
// ---------------------------------------------------------------------------

describe('H5 mandates: derived spend, approval, checkout re-evaluation', () => {
  const providerCalls: string[] = [];
  const fakeProvider: CommerceProvider = {
    id: 'paddle',
    createCheckout: async (req) => {
      providerCalls.push(req.item.sku);
      return { provider: 'paddle', checkoutUrl: 'https://checkout.example/x', transactionId: 'txn_new' };
    },
  };
  const mandate = (over: Partial<AgentMandate> = {}): AgentMandate => ({
    id: 'm1', agentId: 'agent-1', buyerUid: 'u1',
    maxPerPurchaseMinor: 5000, maxPerPeriodMinor: 3000, periodMs: 30 * DAY,
    allowRecurring: true, approvalThresholdMinor: 5000, expiresAt: NOW + 30 * DAY,
    currency: 'USD',
    ...over,
  });
  const commerce = () => {
    let n = 0;
    return createCommerce({
      catalog, providers: { paddle: fakeProvider }, now: () => NOW,
      idGen: () => `intent_${++n}`,
    });
  };

  test('period spend derives from persisted intents; caller cannot lower it', async () => {
    const c = commerce();
    const first = await c.createIntent(mandate(), { sku: 'app.pro' }); // 2000 ready
    expect(first.status).toBe('ready');
    // Second 2000 would exceed the 3000 period cap from stored spend,
    // even though the caller claims zero spent.
    const second = await c.createIntent(mandate(), { sku: 'app.pro' }, { spentInPeriodMinor: 0 });
    expect(second.reason).toBe('over_period_cap');
  });

  test('period spend derives from the purchase ledger', async () => {
    const c = commerce();
    await c.ingest(event({})); // u1 bought app.pro 2000 in period
    const intent = await c.createIntent(mandate(), { sku: 'app.pro' });
    expect(intent.reason).toBe('over_period_cap');
  });

  test('concurrent intents cannot both pass the period cap', async () => {
    const c = commerce();
    const [a, b] = await Promise.all([
      c.createIntent(mandate(), { sku: 'app.pro' }),
      c.createIntent(mandate(), { sku: 'app.pro' }),
    ]);
    expect([a.status, b.status].sort()).toEqual(['ready', 'refused']);
  });

  test('approval: only mandate owner, never the agent', async () => {
    const c = commerce();
    const pending = await c.createIntent(mandate({ approvalThresholdMinor: 100 }), { sku: 'app.gift' });
    expect(pending.status).toBe('awaiting_approval');
    await expect(c.approveIntent(pending.id, 'agent-1')).rejects.toThrow(/only the mandate owner/);
    await expect(c.approveIntent(pending.id, 'someone-else')).rejects.toThrow(/only the mandate owner/);
    await expect(c.checkoutIntent(pending.id)).rejects.toThrow(/approval/);
    await c.approveIntent(pending.id, 'u1');
    expect((await c.checkoutIntent(pending.id)).checkout).toBeDefined();
  });

  test('fabricated intent/mandate cannot mint checkout', async () => {
    const c = commerce();
    const pending = await c.createIntent(mandate({ approvalThresholdMinor: 100 }), { sku: 'app.pro' });
    // Fabricated cheaper intent object for the same id.
    await expect(
      createIntentCheckout(cat, { paddle: fakeProvider }, { ...pending, amountMinor: 1 }, { store: c.store, now: NOW }),
    ).rejects.toThrow(/does not match/);
    // Unpersisted intent.
    await expect(
      createIntentCheckout(cat, { paddle: fakeProvider }, { ...pending, id: 'intent_fake' }, { store: c.store, now: NOW }),
    ).rejects.toThrow(/not persisted/);
    // No store at all.
    await expect(
      createIntentCheckout(cat, { paddle: fakeProvider }, pending, { now: NOW }),
    ).rejects.toThrow(/store/);
  });

  test('richer caller mandate terms refuse as mandate_mismatch', async () => {
    const c = commerce();
    await c.registerMandate(mandate({ maxPerPeriodMinor: 3000 }));
    const intent = await c.createIntent(mandate({ maxPerPeriodMinor: 999999 }), { sku: 'app.pro' });
    expect(intent.reason).toBe('mandate_mismatch');
  });

  test('checkout re-evaluates: mandate revoked after approval refuses', async () => {
    const c = commerce();
    const pending = await c.createIntent(mandate({ approvalThresholdMinor: 100 }), { sku: 'app.gift' });
    await c.approveIntent(pending.id, 'u1');
    await c.revokeMandate('m1');
    const result = await c.checkoutIntent(pending.id);
    expect(result.status).toBe('refused');
    expect(result.reason).toBe('mandate_revoked');
    expect(result.checkout).toBeUndefined();
  });

  test('mandate numbers must be finite; currency must match', async () => {
    for (const over of [
      { maxPerPurchaseMinor: Number.NaN },
      { maxPerPeriodMinor: Number.POSITIVE_INFINITY },
      { periodMs: Number.NaN },
      { approvalThresholdMinor: Number.NaN },
      { expiresAt: Number.POSITIVE_INFINITY },
    ]) {
      const intent = await commerce().createIntent(mandate(over), { sku: 'app.pro' });
      expect(intent.reason).toBe('mandate_invalid');
    }
    const wrongCurrency = await commerce().createIntent(
      mandate({ currency: 'EUR' }), { sku: 'app.pro' },
    );
    expect(wrongCurrency.reason).toBe('currency_mismatch');
  });

  test('requireRegisteredMandate refuses first-seen mandates', async () => {
    let n = 0;
    const c = createCommerce({
      catalog, providers: { paddle: fakeProvider }, now: () => NOW,
      idGen: () => `intent_${++n}`, requireRegisteredMandate: true,
    });
    expect((await c.createIntent(mandate(), { sku: 'app.gift' })).reason)
      .toBe('mandate_not_registered');
    await c.registerMandate(mandate());
    expect((await c.createIntent(mandate(), { sku: 'app.gift' })).status).toBe('ready');
  });

  test('concurrent checkout creates one provider checkout', async () => {
    let calls = 0;
    const slow: CommerceProvider = {
      id: 'paddle',
      createCheckout: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
        return { provider: 'paddle', transactionId: 'txn_slow' };
      },
    };
    let n = 0;
    const c = createCommerce({
      catalog, providers: { paddle: slow }, now: () => NOW, idGen: () => `intent_${++n}`,
    });
    const pending = await c.createIntent(mandate({ approvalThresholdMinor: 100 }), { sku: 'app.gift' });
    await c.approveIntent(pending.id, 'u1');
    const [a, b] = await Promise.all([c.checkoutIntent(pending.id), c.checkoutIntent(pending.id)]);
    expect(calls).toBe(1);
    expect(a.checkout?.transactionId).toBe('txn_slow');
    expect(b.checkout?.transactionId).toBe('txn_slow');
  });
});

// ---------------------------------------------------------------------------
// EandE recovery / refunds / consent / mounting (H4, H6, mediums)
// ---------------------------------------------------------------------------

describe('H4/H6 + EandE mediums', () => {
  function setup(provider?: CommerceProvider, policy?: { pastDue: 'grace' }) {
    let n = 0;
    let clock = NOW;
    const commerce = createCommerce({ catalog, now: () => clock, policy });
    const sent: { email: string; token: string }[] = [];
    const service = createEandEService({
      commerce,
      provider,
      mailer: { sendClaimToken: async (email, token) => { sent.push({ email, token }); } },
      now: () => clock,
      idGen: () => `id_${++n}`,
    });
    return { commerce, service, sent, advance: (ms: number) => { clock += ms; } };
  }
  const purchase = (over: Partial<CommerceEvent> = {}): CommerceEvent =>
    event({ buyer: { vid: 'vid_1', email: 'buyer@example.com' }, ...over });

  test('linkVisitor conflict refused; same-uid relink idempotent', async () => {
    const { service } = setup();
    await service.linkVisitor('vid_1', 'u1');
    await service.linkVisitor('vid_1', 'u1');
    await expect(service.linkVisitor('vid_1', 'u2')).rejects.toThrow(/already linked/);
  });

  test('claim redeem conflict: email linked to another uid refuses', async () => {
    const { service, sent, advance } = setup();
    await service.requestEmailClaim('buyer@example.com');
    expect(await service.redeemEmailClaim('buyer@example.com', sent[0].token, 'u1')).toBe(true);
    advance(61 * 1000); // past cooldown: a fresh token may be issued
    await service.requestEmailClaim('buyer@example.com');
    expect(sent).toHaveLength(2);
    expect(await service.redeemEmailClaim('buyer@example.com', sent[1].token, 'u2')).toBe(false);
  });

  test('concurrent claim redeem: exactly one wins', async () => {
    const { service, sent } = setup();
    await service.requestEmailClaim('buyer@example.com');
    const results = await Promise.all([
      service.redeemEmailClaim('buyer@example.com', sent[0].token, 'u1'),
      service.redeemEmailClaim('buyer@example.com', sent[0].token, 'u2'),
    ]);
    expect(results.filter(Boolean)).toHaveLength(1);
  });

  test('claim cooldown keeps live token; wrong guesses invalidate', async () => {
    const { service, sent, advance } = setup();
    await service.requestEmailClaim('buyer@example.com');
    const again = await service.requestEmailClaim('buyer@example.com');
    expect(again.sent).toBe(false);
    expect(sent).toHaveLength(1);
    // Original token still works after the spam re-request.
    expect(await service.redeemEmailClaim('buyer@example.com', sent[0].token, 'u1')).toBe(true);

    const second = setup();
    await second.service.requestEmailClaim('buyer@example.com');
    for (let i = 0; i < 5; i++) {
      expect(await second.service.redeemEmailClaim('buyer@example.com', 'wrong', 'u1')).toBe(false);
    }
    expect(
      await second.service.redeemEmailClaim('buyer@example.com', second.sent[0].token, 'u1'),
    ).toBe(false);
    void advance;
  });

  test('refund: prior record, ledger refund, and chargeback all block duplicates', async () => {
    const calls: string[] = [];
    const provider: CommerceProvider = {
      id: 'paddle',
      createCheckout: async () => ({ provider: 'paddle' }),
      refundPurchase: async (id) => { calls.push(id); },
    };
    const { commerce, service } = setup(provider);
    await commerce.ingest(purchase({ buyer: { uid: 'u1' } }));
    expect((await service.requestRefund({ uid: 'u1', sourceId: 'txn_1', reason: 'x' })).status).toBe('submitted');
    const dup = await service.requestRefund({ uid: 'u1', sourceId: 'txn_1', reason: 'x' });
    expect(dup.refusal).toBe('refund_already_requested');
    expect(calls).toEqual(['txn_1']);

    const ledgerRefunded = setup(provider);
    await ledgerRefunded.commerce.ingest(purchase({ buyer: { uid: 'u1' } }));
    await ledgerRefunded.commerce.ingest(event({
      type: 'purchase.refunded', rawType: 'adjustment.created', occurredAt: NOW + 1,
      items: [], amountMinor: 500,
    }));
    expect(
      (await ledgerRefunded.service.requestRefund({ uid: 'u1', sourceId: 'txn_1', reason: 'x' })).refusal,
    ).toBe('already_refunded');

    const chargedBack = setup(provider);
    await chargedBack.commerce.ingest(purchase({ buyer: { uid: 'u1' } }));
    await chargedBack.commerce.ingest(event({
      type: 'purchase.chargeback', rawType: 'adjustment.created', occurredAt: NOW + 1,
      items: [], amountMinor: 2000,
    }));
    expect(
      (await chargedBack.service.requestRefund({ uid: 'u1', sourceId: 'txn_1', reason: 'x' })).refusal,
    ).toBe('chargeback_open');
  });

  test('concurrent refund requests submit once', async () => {
    let calls = 0;
    const provider: CommerceProvider = {
      id: 'paddle',
      createCheckout: async () => ({ provider: 'paddle' }),
      refundPurchase: async () => {
        calls++;
        await new Promise((r) => setTimeout(r, 20));
      },
    };
    const { commerce, service } = setup(provider);
    await commerce.ingest(purchase({ buyer: { uid: 'u1' } }));
    const [a, b] = await Promise.all([
      service.requestRefund({ uid: 'u1', sourceId: 'txn_1', reason: 'x' }),
      service.requestRefund({ uid: 'u1', sourceId: 'txn_1', reason: 'x' }),
    ]);
    expect(calls).toBe(1);
    expect([a.status, b.status].sort()).toEqual(['refused', 'submitted']);
  });

  test('cancel allowed for past_due/paused owners via ledger ownership', async () => {
    const calls: string[] = [];
    const provider: CommerceProvider = {
      id: 'paddle',
      createCheckout: async () => ({ provider: 'paddle' }),
      cancelSubscription: async (id) => { calls.push(id); },
    };
    for (const status of ['past_due', 'paused'] as const) {
      const { commerce, service } = setup(provider);
      await commerce.ingest(subEvent({
        subscription: { id: 'sub_1', status, currentPeriodEndsAt: NOW + 30 * DAY },
      }));
      expect(await service.hasEntitlement('u1', 'app.plus')).toBe(false);
      await service.cancelSubscription('u1', 'sub_1');
      await expect(service.cancelSubscription('u2', 'sub_1')).rejects.toThrow(/does not belong/);
    }
    expect(calls).toEqual(['sub_1', 'sub_1']);
  });

  test('EandE derivation uses commerce policy + recovery links (single path)', async () => {
    const { commerce, service } = setup(undefined, { pastDue: 'grace' });
    await commerce.ingest(subEvent({
      buyer: { vid: 'vid_1' },
      subscription: { id: 'sub_1', status: 'past_due', currentPeriodEndsAt: NOW + 30 * DAY },
    }));
    await service.linkVisitor('vid_1', 'u1');
    // Grace policy from commerce options applies through EandE reads.
    expect(await service.hasEntitlement('u1', 'app.plus')).toBe(true);
  });

  test('consent categories, event allowlist, timestamp clamp, PII patterns', async () => {
    let n = 0;
    const commerce = createCommerce({ catalog, now: () => NOW });
    const service = createEandEService({
      commerce, now: () => NOW, idGen: () => `id_${++n}`,
      usageEventAllowlist: ['page.view', 'capability:app.plus'],
    });
    await service.recordConsent('vid_1', { tracking: true, personalization: false });
    const accepted = await service.ingestUsage('vid_1', [
      {
        name: 'capability:app.plus', at: NOW + 365 * DAY,
        props: {
          userEmail: 'a@example.com', contact_phone: '555', note: 'mail me at a@example.com',
          page: '/pricing',
        },
      },
      { name: 'secret.event', at: NOW },
    ]);
    expect(accepted.accepted).toBe(1);
    const stored = await service.usageFor('vid_1');
    expect(stored[0].at).toBe(NOW); // future clamped
    expect(stored[0].props).toEqual({ page: '/pricing' });
    // Personalization off: usage does not boost offers.
    const offers = await service.offers({ vid: 'vid_1' });
    expect(offers.find((o) => o.sku === 'app.plus')?.reasons.join(' ')).not.toMatch(/you used/);
    expect(await service.ingestUsage('vid_1', [{ name: 'nope', at: NOW }]))
      .toEqual({ accepted: 0, reason: 'event_not_allowed' });
  });

  test('VID endpoints fail closed without resolveVid; mismatch refused; body capped', async () => {
    const { service } = setup();
    const locked = new endGO();
    mountEandE(locked as never, service, { resolveUid: () => 'u1' });
    const consent = await locked.fetch(new Request('https://example.com/eande/consent', {
      method: 'POST', body: JSON.stringify({ vid: 'vid_1', tracking: true }),
    }));
    expect(consent.status).toBe(401);
    const usage = await locked.fetch(new Request('https://example.com/eande/usage', {
      method: 'POST', body: JSON.stringify({ vid: 'vid_1', events: [] }),
    }));
    expect(usage.status).toBe(401);
    const offers = await locked.fetch(new Request('https://example.com/eande/offers?vid=vid_1'));
    expect(offers.status).toBe(401);

    const app = new endGO();
    mountEandE(app as never, service, {
      resolveUid: () => 'u1', resolveVid: () => 'vid_1', maxBodyBytes: 64,
    });
    const mismatch = await app.fetch(new Request('https://example.com/eande/consent', {
      method: 'POST', body: JSON.stringify({ vid: 'vid_other', tracking: true }),
    }));
    expect(mismatch.status).toBe(403);
    const tooLarge = await app.fetch(new Request('https://example.com/eande/consent', {
      method: 'POST', body: JSON.stringify({ vid: 'vid_1', tracking: true, pad: 'x'.repeat(256) }),
    }));
    expect(tooLarge.status).toBe(413);
  });
});

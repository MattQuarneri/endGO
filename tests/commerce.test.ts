import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  createCommerce,
  deriveEntitlements,
  InMemoryCommerceStore,
  parkedProvider,
  type AgentMandate,
  type CatalogItem,
  type CommerceEvent,
  type CommerceProvider,
} from '../src/commerce/index.js';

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
    grants: ['app.gift'], priceMinor: 500, currency: 'USD',
  },
];

let seq = 0;
function event(partial: Partial<CommerceEvent>): CommerceEvent {
  return {
    eventId: `evt_${++seq}`,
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

async function ledgerOf(events: CommerceEvent[]) {
  const store = new InMemoryCommerceStore();
  // Ingest at occurrence time (a webhook cannot be received before it
  // occurred; future-dated events are clamped to ingest in derivation).
  for (const e of events) await store.appendEvent(e, e.occurredAt ?? NOW);
  return store.listEvents();
}

describe('commerce catalog boot validation', () => {
  test('physical bound to Paddle is rejected at boot', () => {
    expect(() =>
      createCommerce({
        catalog: [{
          sku: 'shirt', kind: 'physical', provider: 'paddle', providerPriceId: 'pri_x',
          grants: [], priceMinor: 3000, currency: 'USD',
        }],
      }),
    ).toThrow(/physical.*Paddle|Paddle.*digital/i);
  });

  test('physical on ANY provider is a boot error in v1 (Shopify parked)', () => {
    for (const provider of ['paddle', 'stripe', 'shopify'] as const) {
      expect(() =>
        createCommerce({
          catalog: [...catalog, {
            sku: 'shirt', kind: 'physical', provider,
            grants: [], priceMinor: 3000, currency: 'USD', agentPurchasable: true,
          }],
        }),
      ).toThrow(/physical|digital-only/i);
    }
    expect(parkedProvider('shopify').id).toBe('shopify');
  });

  test('duplicate sku, placeholder price, grant-less digital all fail closed', () => {
    expect(() => createCommerce({ catalog: [catalog[0], catalog[0]] })).toThrow();
    expect(() =>
      createCommerce({ catalog: [{ ...catalog[0], providerPriceId: 'pri_PLACEHOLDER' }] }),
    ).toThrow();
    expect(() => createCommerce({ catalog: [{ ...catalog[0], grants: [] }] })).toThrow();
    expect(() => createCommerce({ catalog: [] })).toThrow();
  });
});

describe('commerce ledger + entitlement derivation', () => {
  test('purchase grants; duplicate delivery dedupes; replay converges', async () => {
    const commerce = createCommerce({ catalog, now: () => NOW });
    const e = event({});
    expect(await commerce.ingest(e)).toBe('inserted');
    expect(await commerce.ingest(e)).toBe('duplicate');
    expect(await commerce.hasEntitlement('u1', 'app.pro')).toBe(true);
    const first = await commerce.derive();
    const second = await commerce.derive();
    expect(second.entitlements).toEqual(first.entitlements);
    expect(first.entitlements).toHaveLength(1);
  });

  test('unmapped price grants nothing; amount below catalog truth grants nothing', async () => {
    const entries = await ledgerOf([
      event({ sourceId: 'txn_unmapped', items: [{ providerPriceId: 'pri_nope', quantity: 1, amountMinor: 9999 }] }),
      event({ sourceId: 'txn_tamper', items: [{ providerPriceId: 'pri_pro', quantity: 1, amountMinor: 1 }] }),
    ]);
    const { createCatalog } = await import('../src/commerce/index.js');
    const result = deriveEntitlements(createCatalog(catalog), entries, { now: NOW });
    expect(result.entitlements).toHaveLength(0);
    expect(result.notes.join(' ')).toMatch(/unmapped/);
    expect(result.notes.join(' ')).toMatch(/catalog truth/);
  });

  test('subscription machine: trialing/active grant, past_due revokes by default, grace configurable', async () => {
    const sub = (status: string, at: number, extra = {}) =>
      event({
        type: 'subscription.state', rawType: `subscription.${status}`, occurredAt: at,
        sourceId: 'sub_1', items: [{ providerPriceId: 'pri_plus', quantity: 1 }],
        subscription: { id: 'sub_1', status: status as never, currentPeriodEndsAt: NOW + 30 * DAY, ...extra },
      });
    const { createCatalog } = await import('../src/commerce/index.js');
    const cat = createCatalog(catalog);
    const trial = deriveEntitlements(cat, await ledgerOf([sub('trialing', NOW)]), { now: NOW });
    expect(trial.entitlements.map((e) => e.capability)).toEqual(['app.plus']);

    const pastDue = deriveEntitlements(
      cat, await ledgerOf([sub('active', NOW), sub('past_due', NOW + DAY)]), { now: NOW + DAY },
    );
    expect(pastDue.entitlements).toHaveLength(0);

    const grace = deriveEntitlements(
      cat, await ledgerOf([sub('active', NOW), sub('past_due', NOW + DAY)]),
      { now: NOW + DAY, policy: { pastDue: 'grace' } },
    );
    expect(grace.entitlements).toHaveLength(1);
  });

  test('cancel at period end keeps access until period end; immediate cancel revokes', async () => {
    const sub = (extra: object, at = NOW) =>
      event({
        type: 'subscription.state', rawType: 'subscription.canceled', occurredAt: at,
        sourceId: 'sub_1', items: [{ providerPriceId: 'pri_plus', quantity: 1 }],
        subscription: { id: 'sub_1', status: 'canceled' as never, ...extra },
      });
    const { createCatalog } = await import('../src/commerce/index.js');
    const cat = createCatalog(catalog);
    const scheduled = deriveEntitlements(
      cat, await ledgerOf([sub({ cancelAtPeriodEnd: true, currentPeriodEndsAt: NOW + 10 * DAY })]),
      { now: NOW },
    );
    expect(scheduled.entitlements).toHaveLength(1);
    expect(scheduled.entitlements[0].expiresAt).toBe(NOW + 10 * DAY);
    const afterEnd = deriveEntitlements(
      cat, await ledgerOf([sub({ cancelAtPeriodEnd: true, currentPeriodEndsAt: NOW + 10 * DAY })]),
      { now: NOW + 11 * DAY },
    );
    expect(afterEnd.entitlements).toHaveLength(0);
    const immediate = deriveEntitlements(cat, await ledgerOf([sub({})]), { now: NOW });
    expect(immediate.entitlements).toHaveLength(0);
  });

  test('out-of-order subscription events: newest occurredAt wins regardless of delivery order', async () => {
    const sub = (status: string, at: number) =>
      event({
        type: 'subscription.state', rawType: `subscription.${status}`, occurredAt: at,
        sourceId: 'sub_1', items: [{ providerPriceId: 'pri_plus', quantity: 1 }],
        subscription: { id: 'sub_1', status: status as never, currentPeriodEndsAt: NOW + 30 * DAY },
      });
    const { createCatalog } = await import('../src/commerce/index.js');
    const cat = createCatalog(catalog);
    // canceled (newer) delivered before active (older)
    const result = deriveEntitlements(
      cat, await ledgerOf([sub('canceled', NOW + DAY), sub('active', NOW)]), { now: NOW + DAY },
    );
    expect(result.entitlements).toHaveLength(0);
  });

  test('refund is source-scoped; partial keeps grants; chargeback revokes + flags, reversal restores', async () => {
    const { createCatalog } = await import('../src/commerce/index.js');
    const cat = createCatalog(catalog);
    const buy1 = event({ sourceId: 'txn_1' });
    const buy2 = event({
      sourceId: 'txn_2', occurredAt: NOW + 1,
      items: [{ providerPriceId: 'pri_gift', quantity: 1, amountMinor: 500 }], amountMinor: 500,
    });
    const refund1 = event({
      type: 'purchase.refunded', rawType: 'adjustment.created', occurredAt: NOW + 2,
      sourceId: 'txn_1', items: [], amountMinor: 2000,
    });
    const refunded = deriveEntitlements(cat, await ledgerOf([buy1, buy2, refund1]), { now: NOW + 3 });
    expect(refunded.entitlements.map((e) => e.capability)).toEqual(['app.gift']);

    const partial = event({
      type: 'purchase.refunded', rawType: 'adjustment.created', occurredAt: NOW + 2,
      sourceId: 'txn_1', items: [], amountMinor: 500,
    });
    const partialResult = deriveEntitlements(cat, await ledgerOf([buy1, partial]), { now: NOW + 3 });
    expect(partialResult.entitlements).toHaveLength(1);

    const chargeback = event({
      type: 'purchase.chargeback', rawType: 'adjustment.created', occurredAt: NOW + 2,
      sourceId: 'txn_1', items: [], amountMinor: 2000,
    });
    const disputed = deriveEntitlements(cat, await ledgerOf([buy1, chargeback]), { now: NOW + 3 });
    expect(disputed.entitlements).toHaveLength(0);
    expect(disputed.disputedUids).toEqual(['u1']);

    const reversal = event({
      type: 'purchase.chargeback_reversed', rawType: 'adjustment.created', occurredAt: NOW + 4,
      sourceId: 'txn_1', items: [], amountMinor: 2000,
    });
    const restored = deriveEntitlements(
      cat, await ledgerOf([buy1, chargeback, reversal]), { now: NOW + 5 },
    );
    expect(restored.entitlements).toHaveLength(1);
    expect(restored.disputedUids).toEqual([]);
  });
});

describe('commerce agent mandates + intents', () => {
  const fakeProvider: CommerceProvider = {
    id: 'paddle',
    createCheckout: async (req) => ({
      provider: 'paddle', checkoutUrl: 'https://checkout.example/x',
      transactionId: 'txn_new', clientConfig: { sku: req.item.sku },
    }),
  };
  const mandate = (over: Partial<AgentMandate> = {}): AgentMandate => ({
    id: 'm1', agentId: 'agent-1', buyerUid: 'u1',
    maxPerPurchaseMinor: 5000, maxPerPeriodMinor: 6000, periodMs: 30 * DAY,
    allowRecurring: false, approvalThresholdMinor: 1500, expiresAt: NOW + 30 * DAY,
    ...over,
  });
  const commerce = () => {
    let n = 0;
    return createCommerce({
      catalog, providers: { paddle: fakeProvider }, now: () => NOW,
      idGen: () => `intent_${++n}`,
    });
  };

  test('under threshold: ready with checkout link, priced from catalog truth', async () => {
    const intent = await commerce().createIntent(
      mandate({ approvalThresholdMinor: 5000 }), { sku: 'app.pro' },
    );
    expect(intent.status).toBe('ready');
    expect(intent.amountMinor).toBe(2000);
    expect(intent.checkout?.checkoutUrl).toContain('checkout.example');
  });

  test('above threshold: no checkout until buyer approves in a separate recorded step', async () => {
    const c = commerce();
    const pending = await c.createIntent(mandate(), { sku: 'app.pro' });
    expect(pending.status).toBe('awaiting_approval');
    expect(pending.checkout).toBeUndefined();
    // Checkout before approval refuses; approval alone creates none.
    await expect(c.checkoutIntent(pending.id)).rejects.toThrow(/approval/);
    const approved = await c.approveIntent(pending.id, 'u1');
    expect(approved.status).toBe('ready');
    expect(approved.checkout).toBeUndefined();
    const checkedOut = await c.checkoutIntent(pending.id);
    expect(checkedOut.status).toBe('ready');
    expect(checkedOut.checkout).toBeDefined();
  });

  test('caps, allowlist, recurring, expiry, revocation, tamper all refuse', async () => {
    // Fresh commerce per mandate: stored mandate terms are truth, so
    // presenting different terms for the same id refuses (mismatch).
    expect((await commerce().createIntent(mandate({ maxPerPurchaseMinor: 100 }), { sku: 'app.pro' })).reason)
      .toBe('over_per_purchase_cap');
    expect((await commerce().createIntent(mandate(), { sku: 'app.pro' }, { spentInPeriodMinor: 5000 })).reason)
      .toBe('over_period_cap');
    expect((await commerce().createIntent(mandate({ allowedSkus: ['app.plus'] }), { sku: 'app.pro' })).reason)
      .toBe('sku_not_allowed');
    expect((await commerce().createIntent(mandate(), { sku: 'app.plus' })).reason)
      .toBe('recurring_not_allowed');
    expect((await commerce().createIntent(mandate({ expiresAt: NOW - 1 }), { sku: 'app.pro' })).reason)
      .toBe('mandate_expired');
    expect((await commerce().createIntent(mandate({ revoked: true }), { sku: 'app.pro' })).reason)
      .toBe('mandate_revoked');
    expect((await commerce().createIntent(mandate(), { sku: 'app.pro', claimedAmountMinor: 1 })).reason)
      .toBe('amount_mismatch_catalog_truth');
    expect((await commerce().createIntent(mandate(), { sku: 'app.gift' })).reason)
      .toBe('not_agent_purchasable');
    expect((await commerce().createIntent(mandate({ allowRecurring: true, approvalThresholdMinor: 5000 }), { sku: 'app.plus' })).status)
      .toBe('ready');
  });
});

describe('commerce naming + package exports', () => {
  test('exports declare commerce, commerce/paddle, and exact-case EandE', () => {
    const pkg = JSON.parse(readFileSync(join(import.meta.dir, '..', 'package.json'), 'utf8'));
    expect(pkg.name).toBe('endgo');
    expect(pkg.exports['./commerce'].import).toBe('./dist/commerce/index.js');
    expect(pkg.exports['./commerce/paddle'].import).toBe('./dist/commerce/paddle.js');
    expect(pkg.exports['./EandE'].import).toBe('./dist/EandE/index.js');
    expect(pkg.exports['./eande']).toBeUndefined();
  });
});

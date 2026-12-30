/**
 * PENDING truths — docs/policy.design.md §2, step 2 of the TDD procedure.
 *
 * Every test here asserts a desired functional truth and MUST FAIL against
 * the current code, for the reason stated in its name. Failure is the
 * checked-in measurement of the gap between intention (step 1) and code
 * (step 4); it is acceptable and productive, per Matthew 2026-12-30:
 * "validation can be checked in and need not pass for merge to be
 * productive... but it must fail."
 *
 * Run explicitly: `npm run test:pending`. The default suite (`npm test`)
 * does not discover this file (no `.test.` infix), so the merge gate stays
 * green while the gap stays named. When a truth becomes true, move its
 * test into `tests/` in the same commit as the code that makes it pass.
 */
import { describe, expect, test } from 'bun:test';
import {
  cors,
  evaluateAccessControl,
  evaluateMcpAccess,
} from '../src/builtins/index.js';
import { defineConnectionEndpoint } from '../src/connections/index.js';
import { createCatalog, deriveEntitlements } from '../src/commerce/index.js';
import { createPaddleProvider } from '../src/commerce/paddle.js';
import { defineEndpoint } from '../src/endpoint.js';

const anon = { requestor: { user: null } } as never;

describe('pending: omission never opens a door (policy.design §2.7)', () => {
  test('accessControl HTTP default denies like MCP when defaultPolicy omitted', () => {
    const http = evaluateAccessControl({}, '/unmatched', 'GET', anon);
    const mcp = evaluateMcpAccess(
      {},
      { kind: 'tool', name: 'anything' },
      anon,
    );
    // MCP already denies by omission; HTTP must match.
    expect(mcp.allowed).toBe(false);
    expect(http.allowed).toBe(false);
  });

  test('CORS by omission does not allow any origin', async () => {
    const mw = cors() as never as (
      ctx: unknown,
      next: () => Promise<Response>,
    ) => Promise<Response>;
    const res = await mw(
      {
        request: {
          resolved: new Request('https://api.example.com/data', {
            headers: { origin: 'https://evil.example.com' },
          }),
        },
      },
      async () => new Response('ok'),
    );
    expect(res.headers.get('Access-Control-Allow-Origin')).not.toBe('*');
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });

  test('credentialed CORS by omission does not reflect arbitrary origin', async () => {
    const mw = cors({ credentials: true }) as never as (
      ctx: unknown,
      next: () => Promise<Response>,
    ) => Promise<Response>;
    const res = await mw(
      {
        request: {
          resolved: new Request('https://api.example.com/data', {
            headers: { origin: 'https://evil.example.com' },
          }),
        },
      },
      async () => new Response('ok'),
    );
    expect(res.headers.get('Access-Control-Allow-Origin')).toBeNull();
  });
});

describe('pending: unknown keys are boot errors (policy.design §2.4)', () => {
  test('defineConnectionEndpoint rejects unknown option key maxMesageBytes', () => {
    expect(() =>
      defineConnectionEndpoint({
        id: 'pending-unknown-key',
        transport: 'tcp',
        // Typo'd key as it would arrive from a config file.
        maxMesageBytes: 123,
      } as never),
    ).toThrow(/maxMesageBytes|unknown/i);
  });
});

describe('pending: environment selection explicit (policy.design §2.8)', () => {
  test('Paddle environment typo from config is rejected, not live', async () => {
    const seen: string[] = [];
    const provider = createPaddleProvider({
      apiKey: 'test-key',
      // As parsed from a config file/env: a typo must boot-error.
      environment: 'sandbx',
      fetch: async (url: string) => {
        seen.push(String(url));
        return new Response(JSON.stringify({ data: { id: 'txn_1' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      },
    } as never);
    // Desired: construction (above) throws. If it did not, the checkout
    // must at least never reach the live API host.
    await provider
      .createCheckout({
        item: { sku: 'app.pro', providerPriceId: 'pri_pro' },
        quantity: 1,
        customData: {},
      } as never)
      .catch(() => undefined);
    expect(seen.some((u) => u.startsWith('https://api.paddle.com'))).toBe(
      false,
    );
    // Reaching here without a construction throw is itself the failure.
    expect('environment validated at construction').toBe('thrown');
  });

  test('Paddle environment omitted is rejected, not defaulted live', () => {
    expect(() =>
      createPaddleProvider({ apiKey: 'test-key' } as never),
    ).toThrow(/environment/i);
  });
});

describe('pending: money-path tolerance is policy (policy.design §2.9)', () => {
  test('amountToleranceMinor policy grants a within-tolerance purchase', () => {
    const catalog = createCatalog([
      {
        sku: 'app.pro',
        kind: 'digital',
        provider: 'paddle',
        providerPriceId: 'pri_pro',
        grants: ['app.pro'],
        priceMinor: 2000,
        currency: 'USD',
      },
    ] as never);
    const now = Date.parse('2026-12-30T12:00:00Z');
    const entry = {
      seq: 1,
      receivedAt: now,
      event: {
        eventId: 'evt_pending_tolerance',
        provider: 'paddle',
        type: 'purchase.completed',
        rawType: 'transaction.completed',
        occurredAt: now,
        buyer: { uid: 'u1' },
        sourceId: 'txn_pending',
        // Coupon: paid 1900 against catalog truth 2000.
        items: [{ providerPriceId: 'pri_pro', quantity: 1, amountMinor: 1900 }],
        amountMinor: 1900,
        currency: 'USD',
      },
    };
    const result = deriveEntitlements(catalog, [entry] as never, {
      now,
      policy: { amountToleranceMinor: 100 },
    } as never);
    expect(result.entitlements.map((e) => e.capability)).toContain('app.pro');
  });
});

describe('pending: policy root exists (policy.design §2.1-2.2)', () => {
  test('definePolicy and DEFAULT_*_POLICY are exported', async () => {
    const root = (await import('../src/index.js')) as Record<string, unknown>;
    expect(typeof root.definePolicy).toBe('function');
    const commerce = (await import('../src/commerce/index.js')) as Record<
      string,
      unknown
    >;
    expect(commerce.DEFAULT_COMMERCE_POLICY).toBeDefined();
    const connections = (await import(
      '../src/connections/index.js'
    )) as Record<string, unknown>;
    expect(connections.DEFAULT_CONNECTION_POLICY).toBeDefined();
  });

  test('definePolicy rejects unknown keys and widens nothing', async () => {
    const root = (await import('../src/index.js')) as Record<string, any>;
    expect(typeof root.definePolicy).toBe('function');
    expect(() => root.definePolicy({ commerces: {} })).toThrow(/unknown/i);
  });
});

describe('pending: numeric options boot-validated (policy.design §2.10)', () => {
  test('defineEndpoint rejects timeoutMs NaN at definition time', () => {
    expect(() =>
      defineEndpoint({
        path: '/pending-timeout',
        timeoutMs: Number.NaN,
        actions: { GET: () => 'ok' },
      } as never),
    ).toThrow(/timeoutMs/i);
  });

  test('defineEndpoint rejects non-finite timeoutMs', () => {
    expect(() =>
      defineEndpoint({
        path: '/pending-timeout-inf',
        timeoutMs: Number.POSITIVE_INFINITY,
        actions: { GET: () => 'ok' },
      } as never),
    ).toThrow(/timeoutMs/i);
  });
});

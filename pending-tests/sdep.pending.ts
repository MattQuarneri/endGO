/**
 * PENDING truths — docs/sdep-canonical.design.md §1 (b), step 2 of the
 * TDD procedure. Every test here asserts a desired functional truth
 * about SDEP and MUST FAIL against the current code, for the reason
 * stated in its name. Run explicitly: `npm run test:pending`. When a
 * truth becomes true, move its test into `tests/` in the same commit
 * as the code that makes it pass.
 *
 * Durable persistence, signed uploads, and wasm execution pending
 * truths already live in pending-tests/deployment.pending.ts.
 */
import { describe, expect, test } from 'bun:test';
import {
  createSdep,
  parseSdepStatement,
  type SdepActor,
} from '../src/sdep.js';

const actor: SdepActor = { subject: 'ci', scopes: [] };

function harness(opts: Record<string, unknown> = {}) {
  let now = Date.parse('2026-12-12T08:50:00Z');
  const sdep = createSdep({
    now: () => now,
    allowUnauthenticated: true,
    random: () => 0.75,
    ...opts,
  } as never);
  return {
    sdep,
    plane: sdep.plane,
    advance: (ms: number) => {
      now += ms;
    },
    exec: (s: string) => sdep.plane.execute(parseSdepStatement(s), actor),
  };
}

describe('pending: webhook delivery engine (sdep-canonical §1 #22)', () => {
  test('subscription webhook receives a signed HTTP POST delivery', async () => {
    const deliveries: Array<{ url: string; headers: Headers; body: string }> = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
      deliveries.push({
        url: String(url),
        headers: new Headers(init?.headers),
        body: String(init?.body ?? ''),
      });
      return new Response('ok');
    }) as typeof fetch;
    try {
      const h = harness();
      h.plane.registerHandler('sha256:aaa', { handler: () => new Response('v1') });
      await h.exec(
        'SUBSCRIBE DEPLOYED FOR /svc TO "https://hooks.example/sdep" SECRET vault://sdep/hmac;',
      );
      await h.exec(
        'DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE sha256:aaa TO STAGE FLOW IMMEDIATE;',
      );
      await new Promise((r) => setTimeout(r, 10));
      // Today events reach only the sink/outbox; no HTTP delivery exists.
      expect(deliveries).toHaveLength(1);
      expect(deliveries[0].url).toBe('https://hooks.example/sdep');
      expect(deliveries[0].headers.get('x-sdep-signature')).toMatch(/^sha256=/);
      expect(JSON.parse(deliveries[0].body).event_type).toBe('DEPLOYED');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('pending: IMMEDIATE guard watch (sdep-canonical §1 #23)', () => {
  test('IMMEDIATE deploy with GUARD rolls back when the watch window breaches', async () => {
    const h = harness();
    h.plane.registerHandler('sha256:aaa', { handler: () => new Response('v1') });
    h.plane.registerHandler('sha256:bbb', {
      handler: () => new Response('boom', { status: 500 }),
    });
    await h.exec(
      'DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE sha256:aaa TO LIVE FLOW IMMEDIATE;',
    );
    h.advance(60_000);
    await h.exec(
      'DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES SOURCE sha256:bbb TO LIVE FLOW IMMEDIATE GUARD (ERROR_RATE < 10%) ON_BREACH ROLLBACK;',
    );
    for (let i = 0; i < 5; i++) {
      await h.sdep.dispatch(new Request('https://x/svc'));
    }
    await h.plane.tick();
    // Today IMMEDIATE stores the guard and never watches: still v2/500.
    const res = await h.sdep.dispatch(new Request('https://x/svc'));
    expect(await res.text()).toBe('v1');
  });
});

describe('pending: AFFINITY pinning (sdep-canonical §1 #24)', () => {
  test('AFFINITY SESSION pins a session to one version across a split', async () => {
    let flip = false;
    const h = harness({
      random: () => {
        flip = !flip;
        return flip ? 0.1 : 0.9;
      },
    });
    h.plane.registerHandler('sha256:aaa', { handler: () => new Response('v1') });
    h.plane.registerHandler('sha256:bbb', { handler: () => new Response('v2') });
    await h.exec(
      'DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES AFFINITY SESSION SOURCE sha256:aaa TO LIVE FLOW IMMEDIATE;',
    );
    h.advance(60_000);
    await h.exec(
      'DEPLOY /svc RUNTIME wasm SIGNATURE REQ_RES AFFINITY SESSION SOURCE sha256:bbb TO STAGE FLOW IMMEDIATE;',
    );
    await h.exec(
      'ROUTE /svc IN LIVE SPLIT @2026-12-12T08:50:00Z WEIGHT 50%, @2026-12-12T08:51:00Z WEIGHT 50% BY RANDOM;',
    );
    const bodies = new Set<string>();
    for (let i = 0; i < 6; i++) {
      const res = await h.sdep.dispatch(new Request('https://x/svc'), {
        sessionId: 'session-1',
        actor: { subject: 'alice', scopes: [] },
      });
      bodies.add(await res.text());
    }
    // Today affinity is recorded, not enforced: RANDOM split flips.
    expect(bodies.size).toBe(1);
  });
});

describe('pending: rate limiting (sdep-canonical §1 #25)', () => {
  test('control plane returns 429 RATE_LIMITED past the configured limit', async () => {
    const h = harness({ rateLimit: { maxRequests: 2, windowMs: 60_000 } });
    const post = () =>
      h.sdep.control(
        new Request('https://x/v1/sdep', {
          method: 'POST',
          headers: { 'content-type': 'application/sdep' },
          body: 'META CAPABILITIES;',
        }),
      );
    expect((await post()).status).toBe(200);
    expect((await post()).status).toBe(200);
    const limited = await post();
    // Today RATE_LIMITED is only an error-table entry; no limiter exists.
    expect(limited.status).toBe(429);
    expect(((await limited.json()) as any).error.code).toBe('RATE_LIMITED');
  });
});

describe('pending: RESUME grammar (sdep-canonical §1 #26)', () => {
  test('RESUME verb parses and un-pauses a transition over the wire', () => {
    // Today RESUME is an unknown verb (plane.resume() is in-process only).
    const stmt = parseSdepStatement('RESUME /svc IN LIVE;') as { command: string };
    expect(stmt.command).toBe('RESUME');
  });
});

describe('pending: META POLICY provenance (sdep-canonical §1 #27)', () => {
  test('META POLICY reports effective policy with per-value provenance', async () => {
    const h = harness({ policy: { deploy: { allowToLive: false } } });
    const res = await h.exec('META POLICY;');
    // Today META POLICY does not parse.
    expect((res.data as any).policy.deploy.allowToLive).toBe(false);
    expect((res.data as any).provenance['deploy.allowToLive']).toBe('configured');
    expect((res.data as any).provenance['dispatch.stageHeader']).toBe('default');
  });
});

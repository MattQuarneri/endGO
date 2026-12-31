/**
 * PENDING truths — docs/paddle-cloudflare.design.md §2, step 2 of the
 * TDD procedure. Every test here asserts a desired functional truth and
 * MUST FAIL against the current environment, for the reason stated.
 * Failure is the checked-in measurement of the gap; it is acceptable
 * and productive (Matthew 2026-12-30). Run: `npm run test:pending`.
 * The default suite does not discover this file (no `.test.` infix).
 *
 * These two truths need live accounts (Paddle sandbox, Cloudflare)
 * that this environment does not have. They graduate when Matthew
 * runs the runbook (examples/paddle-cloudflare/README.md) and the
 * evidence is recorded — not by weakening the assertions.
 */
import { describe, expect, test } from 'bun:test';

describe('pending: live Paddle sandbox end-to-end (truth 27)', () => {
  test('sandbox checkout webhook grants, past-due/cancel revokes per policy', () => {
    // Requires: PADDLE_SANDBOX_E2E=1, a deployed Worker (truth 28) or
    // tunnelled dev server, sandbox catalog/client token/API key/
    // webhook secret, and a completed test-card checkout whose signed
    // webhook was observed granting the entitlement. None of that
    // exists in this environment, so this must fail here.
    expect(process.env.PADDLE_SANDBOX_E2E).toBe('1');
    expect(process.env.PADDLE_SANDBOX_E2E_EVIDENCE).toBeTruthy();
  });
});

describe('pending: live Cloudflare deploy (truth 28)', () => {
  test('wrangler deploy + remote D1 migrations + /health green on deployed URL', () => {
    // Requires: ENDGO_CLOUDFLARE_E2E=1, wrangler authenticated to a
    // real Cloudflare account, D1 database created with migrations
    // applied remotely, secrets put, Worker deployed, /health 200 on
    // the deployed URL. Wrangler is not even installed here.
    expect(process.env.ENDGO_CLOUDFLARE_E2E).toBe('1');
    expect(process.env.ENDGO_CLOUDFLARE_E2E_URL).toMatch(/^https:\/\//);
  });
});

/**
 * PENDING truths 34-36 — docs/deployment-targets.design.md §2.
 * Live Lambda/container/Azure verification needs real accounts,
 * registries, and Docker, none of which exist in this environment,
 * so these must fail here. They graduate on recorded live evidence,
 * not by weakening the assertion. Run: npm run test:pending.
 * (GCP/AWS provider adapters are truths 32/33 in
 * cloud-management.pending.ts and are not duplicated here.)
 */
import { describe, expect, test } from 'bun:test';

describe('pending: live Lambda deploy (truth 34)', () => {
  test('endGO app behind a live Function URL and API Gateway HTTP API matches synthetic-event shapes', async () => {
    expect(process.env.ENDGO_LAMBDA_E2E).toBe('1');
    const functionUrl = process.env.ENDGO_LAMBDA_FUNCTION_URL ?? '';
    const apiGatewayUrl = process.env.ENDGO_LAMBDA_API_GATEWAY_URL ?? '';
    expect(functionUrl).toMatch(/^https:\/\//);
    expect(apiGatewayUrl).toMatch(/^https:\/\//);
    for (const base of [functionUrl, apiGatewayUrl]) {
      const res = await fetch(`${base.replace(/\/$/, '')}/health`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ status: 'ok' });
    }
  });
});

describe('pending: live container deploy (truth 35)', () => {
  test('examples/container image built, pushed, and serving on GCP Cloud Run (first named target)', async () => {
    expect(process.env.ENDGO_CONTAINER_E2E).toBe('1');
    // Image digest proves a real build+push happened; the URL proves
    // the deployed revision serves. ECS/Container Apps follow.
    expect(process.env.ENDGO_CONTAINER_IMAGE_DIGEST).toMatch(/^sha256:[a-f0-9]{64}$/);
    const url = process.env.ENDGO_CONTAINER_CLOUD_RUN_URL ?? '';
    expect(url).toMatch(/^https:\/\//);
    const res = await fetch(`${url.replace(/\/$/, '')}/health`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
  });
});

describe('pending: Azure provider (truth 36)', () => {
  test('an azure provider exists behind the cloud-management seam and is live-verified', async () => {
    const mod = (await import('../src/cloud-management/index.js')) as Record<string, unknown>;
    expect(typeof mod.createAzureProvider).toBe('function');
    expect(process.env.ENDGO_CLOUD_AZURE_E2E).toBe('1');
  });
});

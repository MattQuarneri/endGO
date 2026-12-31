/**
 * PENDING truths — docs/deployment.design.md §2/§7, step 2 of the TDD
 * procedure.
 *
 * Every test here asserts a desired functional truth about deployment
 * and MUST FAIL against the current code, for the reason stated in its
 * name. Failure is the checked-in measurement of the gap between
 * intention (step 1) and code (step 4).
 *
 * Run explicitly: `npm run test:pending`. The default suite does not
 * discover this file (no `.test.` infix), so the merge gate stays
 * green while the gap stays named. When a truth becomes true, move its
 * test into `tests/` in the same commit as the code that makes it pass.
 */
import { describe, expect, test } from 'bun:test';
import {
  buildPackage,
  createDeploymentApp,
  samplePackage,
} from '../examples/deployment/app.js';
import { parseSdepStatement } from '../src/sdep.js';

const TOKEN = 'pending-deploy-token';

async function promoteV1(app: ReturnType<typeof createDeploymentApp>) {
  await app.manager.uploadPackage(await samplePackage('v1'));
  await app.manager.practice('1.0.0');
  await app.manager.promote('1.0.0');
}
async function promoteV2(app: ReturnType<typeof createDeploymentApp>) {
  await app.manager.uploadPackage(await samplePackage('v2'));
  await app.manager.practice('2.0.0');
  await app.manager.promote('2.0.0');
}

describe('pending: deployment survives restart (deployment.design §7)', () => {
  test('persistent deployment store: a restarted manager still serves LIVE and remembers the ledger', async () => {
    // A shared store object stands in for the durable binding (D1/KV/R2)
    // the design calls for. Today createDeploymentApp ignores `store`:
    // everything is in-memory and a restart loses the deployment.
    const store = new Map<string, string>();
    const first = createDeploymentApp({ authToken: TOKEN, store } as never);
    await promoteV1(first);
    expect(first.manager.status().live?.versionLabel).toBe('1.0.0');

    const restarted = createDeploymentApp({ authToken: TOKEN, store } as never);
    expect(restarted.manager.status().live?.versionLabel).toBe('1.0.0');
    expect(restarted.manager.ledger().length).toBeGreaterThan(0);
    const res = await restarted.fetch(new Request('https://x/api/health'));
    expect(res.status).toBe(200);
  });

  test('durable PREVIOUS: the big hook still has a target after restart', async () => {
    const store = new Map<string, string>();
    const first = createDeploymentApp({ authToken: TOKEN, store } as never);
    await promoteV1(first);
    await promoteV2(first);

    const restarted = createDeploymentApp({ authToken: TOKEN, store } as never);
    const hooked = await restarted.manager.bigHook('after restart');
    expect(hooked.live.versionLabel).toBe('1.0.0');
  });
});

describe('pending: upload trust (deployment.design §5, §7)', () => {
  test('signed upload verification: a manifest with an invalid signature is refused before code loads', async () => {
    const app = createDeploymentApp({ authToken: TOKEN });
    const pkg = await samplePackage('v1');
    const forged = {
      ...pkg,
      manifest: { ...pkg.manifest, signature: 'forged-signature' },
    };
    // Today the signature is ignored and the package uploads: uploaded
    // code is trusted code execution gated only by the bearer token.
    await expect(app.manager.uploadPackage(forged as never)).rejects.toMatchObject({
      code: 'SIGNATURE_INVALID',
    });
  });
});

describe('pending: the gate belongs to the protocol (deployment.design §3, §7)', () => {
  test('SDEP core enforces the practice gate: direct PROMOTE via the plane without practice is refused', async () => {
    const app = createDeploymentApp({ authToken: TOKEN });
    const up = await app.manager.uploadPackage(await samplePackage('v1'));
    // Bypass the manager entirely and speak SDEP to the plane.
    // Amended 2026-12-30 (sdep-canonical.design.md #5): the desired
    // truth is not a magic gate in an unconfigured plane — it is the
    // manager wiring options.promoteGuard by default, so its plane
    // enforces the same practice rules as manager.promote(). Until
    // that wiring lands this still succeeds without any practice
    // performance and the test fails, as a pending truth must. When
    // it passes, it graduates to tests/sdep-deployment-proof.test.ts.
    await expect(
      app.plane.execute(
        parseSdepStatement(`PROMOTE /api/*${up.sdepVersion} TO LIVE FLOW IMMEDIATE;`),
        { subject: 'bypasser', scopes: [] },
      ),
    ).rejects.toMatchObject({ code: expect.any(String) });
  });
});

describe('pending: polyglot packages (deployment.design §7)', () => {
  test('wasm package execution: a RUNTIME wasm package deploys and serves', async () => {
    const app = createDeploymentApp({ authToken: TOKEN });
    // Minimal wasm module bytes (magic + version), base64 in the file.
    const pkg = await buildPackage({
      name: 'notes-api',
      versionLabel: 'wasm-1',
      entry: 'entry.wasm',
      files: { 'entry.wasm': 'AGFzbQEAAAA=' },
      criteria: { minRequests: 1 },
    });
    const withRuntime = {
      ...pkg,
      manifest: { ...pkg.manifest, runtime: 'wasm' },
    };
    // Today only JS handlers run; RUNTIME wasm is a label SDEP checks
    // against the advertised list and nothing is executed as wasm.
    const up = await app.manager.uploadPackage(withRuntime as never);
    expect(up.versionLabel).toBe('wasm-1');
    const report = await app.manager.practice('wasm-1');
    expect(report.passed).toBe(true);
  });
});

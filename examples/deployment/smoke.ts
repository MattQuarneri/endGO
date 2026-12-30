/**
 * Scripted end-to-end story for the deployment example, headless:
 *
 *   bun examples/deployment/smoke.ts
 *
 * upload v1 -> practice -> promote -> live v1
 * upload v2 (changed files) -> promote REFUSED (no practice)
 * -> practice -> promote -> live v2 -> big hook -> live v1 again.
 *
 * Exits non-zero if any stage does not behave as printed.
 */
import { createDeploymentApp, samplePackage } from './app.js';

const app = createDeploymentApp({ authToken: 'smoke-token' });
const { manager } = app;

function check(label: string, condition: boolean): void {
  console.log(`  ${condition ? 'ok' : 'FAIL'}  ${label}`);
  if (!condition) process.exitCode = 1;
}

async function live(path: string): Promise<{ status: number; body: any; version: string | null }> {
  const res = await app.fetch(new Request(`https://smoke.example${path}`));
  return {
    status: res.status,
    body: await res.json().catch(() => null),
    version: res.headers.get('x-package-version'),
  };
}

console.log('1. Upload v1 package (endpoints + middleware) to STAGE');
const up1 = await manager.uploadPackage(await samplePackage('v1'));
console.log(
  `   digest ${up1.digest.slice(0, 12)}…  SDEP ${up1.sdepVersion}  ` +
    `added: ${up1.changedFiles.added.join(', ')}`,
);
check('live has nothing before promotion', (await live('/api/notes')).status === 404);

console.log('2. Practice performance against STAGE (criteria from the manifest)');
const report1 = await manager.practice('1.0.0');
console.log(
  `   ${report1.passed ? 'PASSED' : 'FAILED'}: ${report1.requests} requests, ` +
    `errorRate ${report1.errorRate}, p95 ${report1.p95Ms.toFixed(1)}ms`,
);
check('v1 practice passed', report1.passed);

console.log('3. Promote v1 to LIVE');
await manager.promote('1.0.0');
let res = await live('/api/notes');
console.log(`   GET /api/notes -> ${res.status}, x-package-version ${res.version}`);
check('live serves v1', res.status === 200 && res.version === '1.0.0');
check('practice notes did not pollute live', !JSON.stringify(res.body).includes('[practice]'));

console.log('4. Upload v2 — only changed files are new');
const up2 = await manager.uploadPackage(await samplePackage('v2'));
console.log(
  `   changed: ${up2.changedFiles.changed.join(', ')}; ` +
    `unchanged: ${up2.changedFiles.unchanged.join(', ')}`,
);
check(
  'diff names entry.js + notes.js, middleware unchanged',
  up2.changedFiles.changed.join(',') === 'entry.js,notes.js' &&
    up2.changedFiles.unchanged.join(',') === 'middleware.js',
);
res = await live('/api/health');
check('live still serves v1 while v2 is staged', res.body?.version === '1.0.0');

console.log('5. Promote v2 before practice — must be refused');
try {
  await manager.promote('2.0.0');
  check('promotion refused without practice', false);
} catch (err) {
  const code = (err as { code?: string }).code;
  console.log(`   refused: ${code} — ${(err as Error).message}`);
  check('promotion refused without practice', code === 'PRACTICE_REQUIRED');
}

console.log('6. Practice v2, then promote');
const report2 = await manager.practice('2.0.0');
console.log(
  `   ${report2.passed ? 'PASSED' : 'FAILED'}: ${report2.requests} requests, ` +
    `errorRate ${report2.errorRate}, p95 ${report2.p95Ms.toFixed(1)}ms`,
);
check('v2 practice passed', report2.passed);
await manager.promote('2.0.0');
res = await live('/api/notes');
console.log(`   GET /api/notes -> ${res.status}, x-package-version ${res.version}`);
check('live serves v2 with summary field', res.version === '2.0.0' && 'summary' in res.body.notes[0]);

console.log('7. The big hook: pull v2, restore the previous working act');
const hooked = await manager.bigHook('smoke: v2 is bombing');
console.log(`   live is ${hooked.live.versionLabel} again`);
res = await live('/api/health');
check('live serves v1 after the hook', res.body?.version === '1.0.0');

console.log('8. Ledger');
for (const entry of manager.ledger()) {
  console.log(`   #${entry.seq} ${entry.type}: ${entry.detail}`);
}

console.log(process.exitCode ? '\nSMOKE FAILED' : '\nSMOKE OK');

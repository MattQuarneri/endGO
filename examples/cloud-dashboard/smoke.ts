/**
 * Scripted end-to-end story for the cloud dashboard, headless:
 *
 *   bun examples/cloud-dashboard/smoke.ts
 *
 * Demo provider only (no keys, no network): status -> services ->
 * stage -> promote REFUSED (no practice) -> practice -> confirm ->
 * promote -> big hook -> ledger verify. Exits non-zero on any
 * unexpected stage.
 */
import { dashboardFromEnv } from './app.js';

const TOKEN = 'smoke-dashboard-token';
const { dashboard } = dashboardFromEnv({
  ENDGO_CLOUD_DASHBOARD_TOKEN: TOKEN,
  ENDGO_CLOUD_DEMO: '1',
});

function check(label: string, condition: boolean): void {
  console.log(`  ${condition ? 'ok' : 'FAIL'}  ${label}`);
  if (!condition) process.exitCode = 1;
}

async function call(
  method: string,
  path: string,
  body?: unknown,
  token: string | null = TOKEN,
): Promise<{ status: number; body: any }> {
  const res = await dashboard.fetch(new Request(`http://127.0.0.1${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
  return { status: res.status, body: await res.json().catch(() => null) };
}

console.log('1. Dashboard HTML + token gate');
const html = await dashboard.fetch(new Request('http://127.0.0.1/'));
check('GET / serves HTML', html.status === 200 && (await html.text()).includes('endGO Cloud Management'));
check('API without token is 401', (await call('GET', '/api/status', undefined, null)).status === 401);

console.log('2. Status (demo labelled) + services');
const status = await call('GET', '/api/status');
check('mode is demo', status.body.mode === 'demo' && status.body.demo === true);
const services = await call('GET', '/api/services?provider=demo');
check('demo services listed', services.body.services.some((s: any) => s.name === 'demo-api' && s.demo === true));

console.log('3. Stage a new version (confirm required)');
const stageBody = {
  action: 'stage', provider: 'demo', service: 'demo-api',
  upload: {
    mainModule: 'index.js',
    code: 'export default { fetch: () => new Response("v3 demo") };',
    compatibilityDate: '2026-01-01',
    message: 'smoke v3',
  },
};
check('stage without confirmation refused', (await call('POST', '/api/actions', stageBody)).status === 409);
const stageConfirm = await call('POST', '/api/confirm', stageBody);
console.log(`   confirm: ${stageConfirm.body.summary}`);
const staged = await call('POST', '/api/actions', { ...stageBody, confirmId: stageConfirm.body.confirmId });
const versionId = staged.body.version.id;
check('staged version id returned', typeof versionId === 'string' && staged.body.demo === true);

console.log('4. Promote before practice — must be refused');
const promoteBody = { action: 'promote', provider: 'demo', service: 'demo-api', versionId };
const promoteConfirm = await call('POST', '/api/confirm', promoteBody);
const refused = await call('POST', '/api/actions', { ...promoteBody, confirmId: promoteConfirm.body.confirmId });
check('promotion refused without practice', refused.status === 409 && refused.body.error.code === 'PRACTICE_REQUIRED');

console.log('5. Practice, then confirm + promote');
const practice = await call('POST', '/api/actions', { action: 'practice', provider: 'demo', service: 'demo-api', versionId });
check('practice passed', practice.body.passed === true);
const promoteConfirm2 = await call('POST', '/api/confirm', promoteBody);
const promoted = await call('POST', '/api/actions', { ...promoteBody, confirmId: promoteConfirm2.body.confirmId });
check('promoted deployment at 100%', promoted.body.deployment.versions[0].versionId === versionId);
check('confirmation replay refused',
  (await call('POST', '/api/actions', { ...promoteBody, confirmId: promoteConfirm2.body.confirmId })).status === 409);

console.log('6. Big hook back to the previous deployment');
const hookBody = { action: 'big-hook', provider: 'demo', service: 'demo-api', reason: 'smoke' };
const hookConfirm = await call('POST', '/api/confirm', hookBody);
const hooked = await call('POST', '/api/actions', { ...hookBody, confirmId: hookConfirm.body.confirmId });
check('restored a previous version', hooked.body.restoredVersionIds.length === 1 && hooked.body.restoredVersionIds[0] !== versionId);

console.log('7. Audit ledger');
const ledger = await call('GET', '/api/ledger');
for (const entry of ledger.body.entries) {
  console.log(`   #${entry.seq} ${entry.action} ${entry.outcome}: ${entry.detail}`);
}
check('ledger chain verifies', await dashboard.manager.verifyLedger());
check('no token in ledger', !JSON.stringify(ledger.body).includes(TOKEN));

console.log(process.exitCode ? '\nSMOKE FAILED' : '\nSMOKE OK');

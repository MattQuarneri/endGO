/**
 * endGO Cloud Management dashboard — local Bun app factory.
 *
 *   GET  /              single-file dashboard HTML (no external assets)
 *   GET  /api/status    provider connection status + policy summary
 *   GET  /api/services?provider=<id>
 *   GET  /api/versions?provider=<id>&service=<name>
 *   GET  /api/ledger    hash-chained audit ledger
 *   POST /api/confirm   {action, provider, service, versionId, upload}
 *                       -> {confirmId, summary, expiresAt}
 *   POST /api/actions   {action, provider, ..., confirmId, actionId}
 *
 * /api/* requires `Authorization: Bearer <ENDGO_CLOUD_DASHBOARD_TOKEN>`
 * and fails closed when no token is configured. Provider credentials
 * are never accepted over HTTP (unknown fields are rejected; bindings
 * are refused) and never appear in responses. The dashboard holds no
 * provider reference: every call goes through the CloudManager, where
 * policy/confirm/practice gates live. Design:
 * docs/cloud-management.design.md.
 */
import { endGO } from '../../src/index.js';
import {
  CloudManagementError,
  cloudflareProviderFromEnv,
  createCloudManager,
  createDemoProvider,
  type ActionParams,
  type CloudAction,
  type CloudManager,
} from '../../src/cloud-management/index.js';

export interface CloudDashboard {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly manager: CloudManager;
}

const MAX_BODY_BYTES = 12 * 1024 * 1024;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function errorJson(err: unknown): Response {
  if (err instanceof CloudManagementError) {
    return json(err.httpStatus, { error: { code: err.code, message: err.message } });
  }
  return json(500, {
    error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) },
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown>> {
  const declared = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    throw new CloudManagementError('BODY_TOO_LARGE', `request body exceeds ${MAX_BODY_BYTES} bytes`, 413);
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).length > MAX_BODY_BYTES) {
    throw new CloudManagementError('BODY_TOO_LARGE', `request body exceeds ${MAX_BODY_BYTES} bytes`, 413);
  }
  if (!text) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CloudManagementError('BAD_JSON', 'request body is not valid JSON', 400);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new CloudManagementError('BAD_JSON', 'request body must be a JSON object', 400);
  }
  return parsed as Record<string, unknown>;
}

const ACTION_BODY_KEYS = new Set([
  'action', 'provider', 'service', 'versionId', 'upload', 'message', 'reason',
  'confirmId', 'actionId',
]);

function actionParamsFromBody(body: Record<string, unknown>): {
  action: CloudAction;
  params: ActionParams;
  confirmId?: string;
  actionId?: string;
} {
  for (const key of Object.keys(body)) {
    if (!ACTION_BODY_KEYS.has(key)) {
      // Notably: there is no field for provider credentials, and
      // inventing one is refused rather than ignored.
      throw new CloudManagementError('INVALID_PARAMS', `unknown field '${key}'`, 400);
    }
  }
  const upload = body.upload as Record<string, unknown> | undefined;
  if (upload && typeof upload === 'object' && 'bindings' in upload) {
    throw new CloudManagementError(
      'INVALID_PARAMS',
      'bindings are not accepted through the dashboard (they can carry secret values); use the module API',
      400,
    );
  }
  return {
    action: body.action as CloudAction,
    params: {
      provider: body.provider as string,
      service: body.service as string | undefined,
      versionId: body.versionId as string | undefined,
      upload: body.upload as ActionParams['upload'],
      message: body.message as string | undefined,
      reason: body.reason as string | undefined,
    },
    confirmId: body.confirmId as string | undefined,
    actionId: body.actionId as string | undefined,
  };
}

export function createCloudDashboard(options: {
  manager: CloudManager;
  authToken?: string;
}): CloudDashboard {
  const { manager, authToken } = options;
  const app = new endGO();

  const authorized = (request: Request): boolean => {
    if (!authToken) return false;
    const header = request.headers.get('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    return presented.length > 0 && constantTimeEqual(presented, authToken);
  };

  app.mid('*', async (_context, next) => {
    const response = await next();
    const headers = new Headers(response.headers);
    headers.set('cache-control', 'no-store');
    headers.set('x-content-type-options', 'nosniff');
    headers.set('referrer-policy', 'no-referrer');
    headers.set('x-frame-options', 'DENY');
    headers.set(
      'content-security-policy',
      "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; " +
        "connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
    );
    return new Response(response.body, { status: response.status, headers });
  });

  app.mid('/api/*', ({ request }, next) => {
    if (!authToken) {
      return json(503, {
        error: {
          code: 'DASHBOARD_TOKEN_NOT_CONFIGURED',
          message: 'dashboard API is disabled: set ENDGO_CLOUD_DASHBOARD_TOKEN (fail closed)',
        },
      });
    }
    if (!authorized(request.raw)) {
      return json(401, {
        error: { code: 'UNAUTHORIZED', message: 'dashboard API requires the local bearer token' },
      });
    }
    return next();
  });

  app.end('/', {
    GET: () =>
      new Response(DASHBOARD_HTML, {
        status: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
  });

  app.end('/api/status', {
    GET: async () => {
      try {
        const providers = [];
        for (const described of manager.describeProviders()) {
          try {
            const status = (await manager.status(described.id)) as Record<string, unknown>;
            providers.push({ ...described, ok: status.ok === true, detail: status.detail });
          } catch (err) {
            providers.push({
              ...described,
              ok: false,
              detail: err instanceof CloudManagementError ? `${err.code}: ${err.message}` : 'status check failed',
            });
          }
        }
        const mode = providers.length === 0
          ? 'unconfigured'
          : providers.every((p) => p.demo)
            ? 'demo'
            : 'live';
        return json(200, {
          name: 'endGO Cloud Management dashboard',
          mode,
          demo: mode === 'demo',
          providers,
          policy: {
            readOnly: manager.policy.readOnly,
            allowedActions: [...manager.policy.allowedActions],
            confirmBeforeDeploy: manager.policy.confirmBeforeDeploy,
            requirePractice: manager.policy.requirePractice,
          },
          ledger: manager.ledgerInfo(),
          ...(mode === 'unconfigured'
            ? { hint: 'No provider configured. Set CLOUDFLARE_API_TOKEN + CLOUDFLARE_ACCOUNT_ID, or ENDGO_CLOUD_DEMO=1 for the labelled demo provider, then restart.' }
            : {}),
        });
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/api/services', {
    GET: async ({ request }) => {
      try {
        const provider = request.resolved.query.provider;
        if (!provider) throw new CloudManagementError('INVALID_PARAMS', 'provider query param is required');
        return json(200, await manager.listServices(provider));
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/api/versions', {
    GET: async ({ request }) => {
      try {
        const { provider, service } = request.resolved.query;
        if (!provider || !service) {
          throw new CloudManagementError('INVALID_PARAMS', 'provider and service query params are required');
        }
        return json(200, await manager.listVersions(provider, service));
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/api/ledger', {
    GET: () => json(200, { entries: manager.ledger(), info: manager.ledgerInfo() }),
  });

  app.end('/api/confirm', {
    POST: async ({ request }) => {
      try {
        const { action, params } = actionParamsFromBody(await readJsonBody(request.raw));
        return json(200, await manager.requestConfirmation(action, params));
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  app.end('/api/actions', {
    POST: async ({ request }) => {
      try {
        const { action, params, confirmId, actionId } =
          actionParamsFromBody(await readJsonBody(request.raw));
        return json(200, await manager.execute(action, params, { confirmId, actionId }));
      } catch (err) {
        return errorJson(err);
      }
    },
  });

  return { fetch: (request) => app.fetch(request), manager };
}

// ---------------------------------------------------------------------------
// Env wiring (server.ts). Credentials from environment variables only.
// ---------------------------------------------------------------------------

export function isLoopbackHost(host: string): boolean {
  const h = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h === '::1' || /^127(?:\.\d{1,3}){3}$/.test(h);
}

export interface DashboardEnvConfig {
  dashboard: CloudDashboard;
  host: string;
  port: number;
  mode: 'demo' | 'live' | 'unconfigured';
  readOnly: boolean;
}

export function dashboardFromEnv(env: Record<string, string | undefined>): DashboardEnvConfig {
  const authToken = env.ENDGO_CLOUD_DASHBOARD_TOKEN;
  if (!authToken || authToken.length < 8) {
    throw new CloudManagementError(
      'DASHBOARD_TOKEN_NOT_CONFIGURED',
      'Refusing to start: set ENDGO_CLOUD_DASHBOARD_TOKEN to a long random value you choose (fail closed)',
      503,
    );
  }
  const host = env.ENDGO_CLOUD_DASHBOARD_HOST ?? '127.0.0.1';
  if (!isLoopbackHost(host) && env.ENDGO_CLOUD_DASHBOARD_ALLOW_REMOTE !== '1') {
    throw new CloudManagementError(
      'REMOTE_BIND_REFUSED',
      `Refusing to bind non-loopback host '${host}': the dashboard holds provider credentials. ` +
        'Set ENDGO_CLOUD_DASHBOARD_ALLOW_REMOTE=1 only if you understand the exposure.',
      503,
    );
  }
  const port = Number(env.ENDGO_CLOUD_DASHBOARD_PORT ?? '3210');
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new CloudManagementError('INVALID_PARAMS', 'ENDGO_CLOUD_DASHBOARD_PORT must be an integer 0..65535');
  }
  const demo = env.ENDGO_CLOUD_DEMO === '1';
  const hasCfToken = Boolean(env.CLOUDFLARE_API_TOKEN);
  const hasCfAccount = Boolean(env.CLOUDFLARE_ACCOUNT_ID);
  if (demo && (hasCfToken || hasCfAccount)) {
    throw new CloudManagementError(
      'DEMO_AMBIGUOUS',
      'ENDGO_CLOUD_DEMO=1 with Cloudflare credentials also present: refusing to start. ' +
        'Demo and real must never be ambiguous — unset one side.',
      503,
    );
  }
  if (!demo && hasCfToken !== hasCfAccount) {
    throw new CloudManagementError(
      'PROVIDER_NOT_CONFIGURED',
      `Cloudflare needs both CLOUDFLARE_API_TOKEN and CLOUDFLARE_ACCOUNT_ID; ` +
        `${hasCfToken ? 'CLOUDFLARE_ACCOUNT_ID' : 'CLOUDFLARE_API_TOKEN'} is missing (fail closed)`,
      503,
    );
  }
  const readOnly = env.ENDGO_CLOUD_READ_ONLY === '1';
  const providers = demo
    ? [createDemoProvider()]
    : hasCfToken
      ? [cloudflareProviderFromEnv(env)]
      : [];
  const manager = createCloudManager({
    providers,
    policy: { readOnly },
    secretsToRedact: [authToken, ...(env.CLOUDFLARE_API_TOKEN ? [env.CLOUDFLARE_API_TOKEN] : [])],
  });
  return {
    dashboard: createCloudDashboard({ manager, authToken }),
    host,
    port,
    mode: demo ? 'demo' : hasCfToken ? 'live' : 'unconfigured',
    readOnly,
  };
}

// ---------------------------------------------------------------------------
// Single-file dashboard HTML. No external assets; the local token is
// typed by the operator and kept in page memory only (never stored,
// never embedded by the server). All provider data is rendered via
// textContent/escaping — provider strings are untrusted input.
// ---------------------------------------------------------------------------

const DASHBOARD_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>endGO Cloud Management</title>
<style>
  body { font-family: system-ui, sans-serif; margin: 1.5rem auto; max-width: 62rem; padding: 0 1rem; line-height: 1.45; }
  h1 { font-size: 1.4rem; } h2 { font-size: 1.1rem; margin-top: 2rem; }
  table { border-collapse: collapse; width: 100%; margin: .5rem 0; }
  th, td { border: 1px solid #8886; padding: .35rem .5rem; text-align: left; font-size: .92rem; }
  button { cursor: pointer; padding: .3rem .7rem; margin-right: .35rem; }
  input, select, textarea { padding: .3rem; margin: .15rem .35rem .15rem 0; }
  textarea { width: 100%; min-height: 7rem; font-family: ui-monospace, monospace; }
  .banner { padding: .7rem 1rem; border-radius: .4rem; margin: 1rem 0; display: none; }
  .demo { background: #f5c54233; border: 1px solid #b58900; }
  .warn { background: #e5484d22; border: 1px solid #e5484d; }
  .ok { color: #18794e; } .bad { color: #cd2b31; }
  dialog { max-width: 34rem; } .mono { font-family: ui-monospace, monospace; font-size: .85rem; }
  #log { white-space: pre-wrap; background: #8881; padding: .7rem; border-radius: .4rem; min-height: 2rem; }
</style>
</head>
<body>
<h1>endGO Cloud Management</h1>
<p>Local dashboard. Provider credentials stay in this process's environment;
they are sent only to the provider API. Mutations ask for explicit
confirmation, and promote requires a passing practice first.</p>
<div id="demoBanner" class="banner demo"><strong>DEMO MODE</strong> — in-memory demo
provider. No real cloud account is connected; nothing here affects production.</div>
<div id="unconfiguredBanner" class="banner warn"><strong>No provider configured.</strong>
Set <span class="mono">CLOUDFLARE_API_TOKEN</span> + <span class="mono">CLOUDFLARE_ACCOUNT_ID</span>,
or <span class="mono">ENDGO_CLOUD_DEMO=1</span>, then restart. Actions fail closed until then.</div>

<label>Local dashboard token
  <input id="token" type="password" autocomplete="off" placeholder="ENDGO_CLOUD_DASHBOARD_TOKEN">
</label>
<button id="connect">Connect</button>
<span id="mode"></span>

<h2>Providers</h2>
<div id="providers">Not connected yet.</div>
<label>Provider <select id="provider"></select></label>
<button id="refreshServices">List services</button>

<h2>Services</h2>
<div id="services"></div>

<h2>Versions &amp; deployments</h2>
<div id="versions">Pick a service.</div>

<h2>Stage a new version</h2>
<label>Service <input id="stageService" placeholder="my-worker"></label>
<label>Module <input id="stageModule" value="index.js"></label>
<label>Compatibility date <input id="stageCompat" type="date"></label>
<label>Message <input id="stageMessage" placeholder="optional"></label>
<textarea id="stageCode" spellcheck="false">export default { fetch: () =&gt; new Response("hello from endGO Cloud Management") };</textarea>
<button id="stage">Stage (upload, no traffic)</button>

<h2>Audit ledger</h2>
<button id="refreshLedger">Refresh ledger</button>
<div id="ledger"></div>

<h2>Result</h2>
<div id="log"></div>

<dialog id="confirmDialog">
  <h3>Confirm action</h3>
  <p id="confirmSummary"></p>
  <p class="mono" id="confirmExpiry"></p>
  <button id="confirmYes">Yes, do it</button>
  <button id="confirmNo">Cancel</button>
</dialog>

<script>
"use strict";
const $ = (id) => document.getElementById(id);
let token = "";
let currentService = "";
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]));
function log(value) { $("log").textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2); }
async function api(path, opts = {}) {
  const res = await fetch(path, {
    method: opts.method || "GET",
    headers: { "authorization": "Bearer " + token, "content-type": "application/json" },
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error((data.error && data.error.code + ": " + data.error.message) || ("HTTP " + res.status));
  return data;
}
const providerId = () => $("provider").value;

async function connect() {
  token = $("token").value;
  try {
    const status = await api("/api/status");
    $("mode").textContent = "mode: " + status.mode + (status.policy.readOnly ? " (read-only)" : "");
    $("demoBanner").style.display = status.mode === "demo" ? "block" : "none";
    $("unconfiguredBanner").style.display = status.mode === "unconfigured" ? "block" : "none";
    $("providers").innerHTML = status.providers.length
      ? "<table><tr><th>Provider</th><th>Label</th><th>Status</th><th>Detail</th></tr>" +
        status.providers.map((p) => "<tr><td>" + esc(p.id) + (p.demo ? " (DEMO)" : "") + "</td><td>" + esc(p.label) +
          "</td><td class='" + (p.ok ? "ok" : "bad") + "'>" + (p.ok ? "connected" : "not ok") + "</td><td>" + esc(p.detail || "") + "</td></tr>").join("") + "</table>"
      : "No providers configured.";
    $("provider").innerHTML = status.providers.map((p) => "<option value='" + esc(p.id) + "'>" + esc(p.id) + (p.demo ? " (DEMO)" : "") + "</option>").join("");
    log(status);
    if (status.providers.length) await listServices();
    await refreshLedger();
  } catch (err) { log("Error: " + err.message); }
}

async function listServices() {
  try {
    const data = await api("/api/services?provider=" + encodeURIComponent(providerId()));
    $("services").innerHTML = data.services.length
      ? "<table><tr><th>Service</th><th>Live version(s)</th><th></th></tr>" +
        data.services.map((s) => "<tr><td>" + esc(s.name) + (s.demo ? " (DEMO)" : "") + "</td><td class='mono'>" +
          esc((s.liveVersionIds || []).join(", ") || "—") + "</td><td><button data-service='" + esc(s.name) + "'>Versions</button></td></tr>").join("") + "</table>"
      : "No services.";
    document.querySelectorAll("[data-service]").forEach((b) => b.addEventListener("click", () => listVersions(b.dataset.service)));
    log(data);
  } catch (err) { log("Error: " + err.message); }
}

async function listVersions(service) {
  currentService = service;
  $("stageService").value = service;
  try {
    const data = await api("/api/versions?provider=" + encodeURIComponent(providerId()) + "&service=" + encodeURIComponent(service));
    const rows = data.versions.map((v) =>
      "<tr><td class='mono'>" + esc(v.id) + "</td><td>" + esc(v.number ?? "") + "</td><td>" + esc(v.message || "") +
      "</td><td>" + (v.livePercentage !== undefined ? esc(v.livePercentage) + "% live" : "") + "</td>" +
      "<td><button data-practice='" + esc(v.id) + "'>Practice</button>" +
      "<button data-promote='" + esc(v.id) + "'>Promote</button>" +
      "<button data-hook='" + esc(v.id) + "'>Big hook to this</button></td></tr>").join("");
    $("versions").innerHTML =
      "<p><strong>" + esc(service) + "</strong>" + (data.demo ? " (DEMO)" : "") +
      " <button id='bigHook'>Big hook (previous deployment)</button></p>" +
      "<table><tr><th>Version</th><th>#</th><th>Message</th><th>Traffic</th><th>Actions</th></tr>" + rows + "</table>" +
      "<p>Deployments: " + data.deployments.map((d) => esc(d.id) + " → " +
        d.versions.map((v) => esc(v.versionId) + "@" + esc(v.percentage) + "%").join(", ")).join(" · ") + "</p>";
    document.querySelectorAll("[data-practice]").forEach((b) => b.addEventListener("click", () => practice(b.dataset.practice)));
    document.querySelectorAll("[data-promote]").forEach((b) => b.addEventListener("click", () =>
      confirmed({ action: "promote", provider: providerId(), service, versionId: b.dataset.promote })));
    document.querySelectorAll("[data-hook]").forEach((b) => b.addEventListener("click", () =>
      confirmed({ action: "big-hook", provider: providerId(), service, versionId: b.dataset.hook })));
    $("bigHook").addEventListener("click", () =>
      confirmed({ action: "big-hook", provider: providerId(), service }));
    log(data);
  } catch (err) { log("Error: " + err.message); }
}

async function practice(versionId) {
  try {
    const report = await api("/api/actions", { method: "POST", body: { action: "practice", provider: providerId(), service: currentService, versionId } });
    log(report);
    await refreshLedger();
  } catch (err) { log("Error: " + err.message); }
}

// Explicit confirm: request a bound, single-use confirmation, show its
// summary, and only execute on an affirmative click.
async function confirmed(body) {
  try {
    const confirmation = await api("/api/confirm", { method: "POST", body });
    $("confirmSummary").textContent = confirmation.summary;
    $("confirmExpiry").textContent = "confirmation expires " + confirmation.expiresAt;
    const dialog = $("confirmDialog");
    dialog.showModal();
    const yes = await new Promise((resolve) => {
      $("confirmYes").onclick = () => { dialog.close(); resolve(true); };
      $("confirmNo").onclick = () => { dialog.close(); resolve(false); };
    });
    if (!yes) { log("Cancelled; confirmation not used."); return; }
    const result = await api("/api/actions", { method: "POST", body: { ...body, confirmId: confirmation.confirmId } });
    log(result);
    if (currentService) await listVersions(currentService);
    await refreshLedger();
  } catch (err) { log("Error: " + err.message); await refreshLedger().catch(() => {}); }
}

async function refreshLedger() {
  const data = await api("/api/ledger");
  $("ledger").innerHTML = data.entries.length
    ? "<table><tr><th>#</th><th>At</th><th>Action</th><th>Provider</th><th>Service</th><th>Outcome</th><th>Detail</th></tr>" +
      data.entries.map((e) => "<tr><td>" + esc(e.seq) + "</td><td>" + esc(e.at) + "</td><td>" + esc(e.action) +
        "</td><td>" + esc(e.provider) + (e.demo ? " (DEMO)" : "") + "</td><td>" + esc(e.service || "") +
        "</td><td>" + esc(e.outcome) + "</td><td>" + esc(e.detail) + "</td></tr>").join("") + "</table>"
    : "No management actions yet.";
}

$("connect").addEventListener("click", connect);
$("refreshServices").addEventListener("click", listServices);
$("refreshLedger").addEventListener("click", () => refreshLedger().catch((e) => log("Error: " + e.message)));
$("stage").addEventListener("click", () => confirmed({
  action: "stage",
  provider: providerId(),
  service: $("stageService").value,
  upload: {
    mainModule: $("stageModule").value,
    code: $("stageCode").value,
    compatibilityDate: $("stageCompat").value,
    message: $("stageMessage").value || undefined,
  },
}));
$("stageCompat").value = new Date().toISOString().slice(0, 10);
</script>
</body>
</html>
`;

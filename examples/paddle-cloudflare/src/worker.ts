/**
 * endGO Paddle-on-Cloudflare Worker (example).
 *
 * Design: docs/paddle-cloudflare.design.md. Runbook: ../README.md.
 *
 * Per-request composition from `env`, fail closed: any missing,
 * invalid, placeholder, or cross-environment config value yields
 * `503 {error:'config_error', missing:[...names...]}` — names only,
 * never values. Secrets never appear in any response.
 *
 * Identity: the host service authenticates with ENDGO_SERVICE_TOKEN
 * and asserts the uid (`x-endgo-uid` header or explicit uid field;
 * both present must agree). Browsers carry an HMAC-signed VID cookie
 * issued by POST /vid. Webhooks grant/revoke; nothing else does.
 *
 * Imports are relative so the example typechecks/tests against this
 * checkout with no install step. Published-package consumers swap:
 *   ../../../src/index.js              -> endgo
 *   ../../../src/commerce/index.js     -> endgo/commerce
 *   ../../../src/commerce/paddle.js    -> endgo/commerce/paddle
 *   ../../../src/commerce/cloudflare.js-> endgo/commerce/cloudflare
 *   ../../../src/EandE/index.js        -> endgo/EandE
 */
import { endGO } from '../../../src/index.js';
import {
  CommerceError,
  createCommerce,
  DEFAULT_MAX_QUANTITY_PER_ORDER,
  readBodyCapped,
  type AgentMandate,
  type CatalogItem,
  type EntitlementPolicy,
  type IntentRequest,
} from '../../../src/commerce/index.js';
import {
  createPaddleProvider,
  normalizePaddleEvent,
  paddleWebhookHandler,
  type FetchSeam,
} from '../../../src/commerce/paddle.js';
import {
  createD1CommerceStore,
  createKvEntitlementCache,
  MAX_ENTITLEMENT_CACHE_TTL_SEC,
  type CommerceD1DatabaseLike,
  type CommerceKVNamespaceLike,
  type EntitlementCache,
} from '../../../src/commerce/cloudflare.js';
import { createEandEService, mountEandE } from '../../../src/EandE/index.js';

export interface PaddleCloudflareEnv {
  DB?: CommerceD1DatabaseLike;
  ENTITLEMENT_CACHE?: CommerceKVNamespaceLike;
  /** Var: explicit 'sandbox' | 'live'. No default, ever. */
  PADDLE_ENVIRONMENT?: string;
  /** Secret: Paddle API key (pdl_sdbx_… / pdl_live_…). */
  PADDLE_API_KEY?: string;
  /** Secret: comma-separated webhook secret rotation list. */
  PADDLE_WEBHOOK_SECRETS?: string;
  /** Var (publishable): Paddle.js client token (test_… / live_…). */
  PADDLE_CLIENT_TOKEN?: string;
  /** Var: JSON array of catalog items with real pri_… bindings. */
  ENDGO_CATALOG_JSON?: string;
  /** Secret: host service-to-service token. */
  ENDGO_SERVICE_TOKEN?: string;
  /** Secret: HMAC key for signed VID cookies. */
  ENDGO_VID_SECRET?: string;
  /** Policy var: 'revoke' (shipped default, unratified) | 'grace'. */
  ENDGO_PAST_DUE_POLICY?: string;
  /** Policy var: entitlement cache TTL seconds; 0 disables. Default 60 (unratified). */
  ENDGO_ENTITLEMENT_CACHE_TTL_SEC?: string;
  /** Policy var: signed VID lifetime seconds. Default 400d (unratified), ceiling 400d. */
  ENDGO_VID_LIFETIME_SEC?: string;
}

export interface PaddleCloudflareDeps {
  /** Paddle API fetch seam (tests inject a fake; no live calls in suite). */
  fetch?: FetchSeam;
  now?: () => number;
  idGen?: () => string;
}

interface Config {
  environment: 'sandbox' | 'live';
  apiKey: string;
  webhookSecrets: string[];
  clientToken: string;
  catalog: CatalogItem[];
  serviceToken: string;
  vidSecret: string;
  policy: EntitlementPolicy;
  pastDue: 'revoke' | 'grace';
  cacheTtlSec: number;
  vidLifetimeSec: number;
}

const PLACEHOLDER = /placeholder|changeme|replace|example|xxx|your[_-]/i;

/** Shipped default VID lifetime ceiling: 400 days (unratified). */
const VID_MAX_AGE_SEC = 400 * 24 * 3600;

function usableSecret(value: string | undefined): value is string {
  return typeof value === 'string' && value.length >= 16 && !PLACEHOLDER.test(value);
}

/** Parse env into config, collecting problem NAMES only (never values). */
function parseConfig(env: PaddleCloudflareEnv): { config: Config } | { problems: string[] } {
  const problems: string[] = [];
  const environment = env.PADDLE_ENVIRONMENT;
  if (environment !== 'sandbox' && environment !== 'live') problems.push('PADDLE_ENVIRONMENT');

  if (!usableSecret(env.PADDLE_API_KEY)) problems.push('PADDLE_API_KEY');
  else if (
    (environment === 'sandbox' && !env.PADDLE_API_KEY.startsWith('pdl_sdbx_')) ||
    (environment === 'live' && !env.PADDLE_API_KEY.startsWith('pdl_live_'))
  ) {
    // The key prefix must positively match the environment: a
    // prefix-less or cross-environment key is a config error, not a
    // key that merely fails later at the Paddle API while webhooks
    // keep granting.
    problems.push('PADDLE_API_KEY');
  }

  const webhookSecrets = (env.PADDLE_WEBHOOK_SECRETS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (webhookSecrets.length === 0 || !webhookSecrets.every(usableSecret)) {
    problems.push('PADDLE_WEBHOOK_SECRETS');
  }

  const clientToken = env.PADDLE_CLIENT_TOKEN;
  const expectedPrefix = environment === 'live' ? 'live_' : 'test_';
  if (
    typeof clientToken !== 'string' ||
    PLACEHOLDER.test(clientToken) ||
    (environment === 'sandbox' || environment === 'live'
      ? !new RegExp(`^${expectedPrefix}[A-Za-z0-9_-]{8,}$`).test(clientToken)
      : true)
  ) {
    problems.push('PADDLE_CLIENT_TOKEN');
  }

  let catalog: CatalogItem[] = [];
  try {
    if ((env.ENDGO_CATALOG_JSON?.length ?? 0) > 64 * 1024) {
      throw new Error('catalog JSON too large');
    }
    const parsed: unknown = JSON.parse(env.ENDGO_CATALOG_JSON ?? '');
    if (!Array.isArray(parsed)) throw new Error('catalog must be a JSON array');
    catalog = parsed as CatalogItem[];
    // This Worker is the Paddle binding; other providers fail closed.
    // Unknown keys are config errors (a typo'd maxQuantityPerOrder
    // must not silently drop the cap), and price bindings must be
    // Paddle-shaped pri_ ids.
    const CATALOG_KEYS = new Set([
      'sku', 'kind', 'provider', 'providerPriceId', 'grants', 'priceMinor',
      'currency', 'agentPurchasable', 'maxQuantityPerOrder', 'grantTtlMs',
    ]);
    if (
      catalog.some(
        (item) =>
          !item ||
          typeof item !== 'object' ||
          Array.isArray(item) ||
          item.provider !== 'paddle' ||
          Object.keys(item).some((k) => !CATALOG_KEYS.has(k)) ||
          typeof item.providerPriceId !== 'string' ||
          !/^pri_[A-Za-z0-9][A-Za-z0-9_-]{7,}$/.test(item.providerPriceId),
      )
    ) {
      problems.push('ENDGO_CATALOG_JSON');
    }
  } catch {
    problems.push('ENDGO_CATALOG_JSON');
  }

  if (!usableSecret(env.ENDGO_SERVICE_TOKEN)) problems.push('ENDGO_SERVICE_TOKEN');
  if (!usableSecret(env.ENDGO_VID_SECRET)) problems.push('ENDGO_VID_SECRET');
  // Secrets must be distinct: one value serving as service token,
  // VID HMAC key, webhook secret, and/or API key collapses every
  // trust boundary into a single compromise.
  const namedSecrets: [string, string | undefined][] = [
    ['PADDLE_API_KEY', env.PADDLE_API_KEY],
    ['ENDGO_SERVICE_TOKEN', env.ENDGO_SERVICE_TOKEN],
    ['ENDGO_VID_SECRET', env.ENDGO_VID_SECRET],
    ...webhookSecrets.map((s): [string, string] => ['PADDLE_WEBHOOK_SECRETS', s]),
  ];
  for (let i = 0; i < namedSecrets.length; i++) {
    for (let j = i + 1; j < namedSecrets.length; j++) {
      if (
        namedSecrets[i][1] &&
        namedSecrets[i][1] === namedSecrets[j][1] &&
        namedSecrets[i][0] !== namedSecrets[j][0]
      ) {
        problems.push(namedSecrets[j][0]);
      }
    }
  }
  // No secret may equal a PUBLISHED value. The client token and
  // catalog price IDs are embedded in unauthenticated GET / (and the
  // client token returned by /checkout); SKUs/grants are in /meta.
  // A secret set to one of those passes distinctness yet is served
  // publicly — VID cookies forgeable, service token / webhook secret
  // readable off the checkout page. Fail closed, names only.
  const published = new Set<string>();
  if (typeof clientToken === 'string' && clientToken !== '') published.add(clientToken);
  for (const item of catalog) {
    if (!item || typeof item !== 'object') continue;
    for (const v of [item.providerPriceId, item.sku]) {
      if (typeof v === 'string' && v !== '') published.add(v);
    }
    if (Array.isArray(item.grants)) {
      for (const g of item.grants) if (typeof g === 'string' && g !== '') published.add(g);
    }
  }
  for (const [name, value] of namedSecrets) {
    if (value && published.has(value)) problems.push(name);
  }
  if (!env.DB || typeof env.DB.prepare !== 'function') problems.push('DB');
  if (
    env.ENTITLEMENT_CACHE !== undefined &&
    (typeof env.ENTITLEMENT_CACHE.get !== 'function' ||
      typeof env.ENTITLEMENT_CACHE.put !== 'function' ||
      typeof env.ENTITLEMENT_CACHE.delete !== 'function')
  ) {
    problems.push('ENTITLEMENT_CACHE');
  }

  const pastDueRaw = env.ENDGO_PAST_DUE_POLICY ?? 'revoke';
  if (pastDueRaw !== 'revoke' && pastDueRaw !== 'grace') problems.push('ENDGO_PAST_DUE_POLICY');

  let cacheTtlSec = 60;
  if (env.ENDGO_ENTITLEMENT_CACHE_TTL_SEC !== undefined) {
    const parsed = Number(env.ENDGO_ENTITLEMENT_CACHE_TTL_SEC);
    // 0 disables; KV's minimum expirationTtl is 60; the ceiling keeps
    // a config typo from delaying revocation by years.
    if (
      !Number.isInteger(parsed) ||
      parsed < 0 ||
      (parsed > 0 && parsed < 60) ||
      parsed > MAX_ENTITLEMENT_CACHE_TTL_SEC
    ) {
      problems.push('ENDGO_ENTITLEMENT_CACHE_TTL_SEC');
    } else {
      cacheTtlSec = parsed;
    }
  }

  let vidLifetimeSec = VID_MAX_AGE_SEC;
  if (env.ENDGO_VID_LIFETIME_SEC !== undefined) {
    const parsed = Number(env.ENDGO_VID_LIFETIME_SEC);
    // Positive, ceiling = shipped default: config may narrow the
    // signed-cookie lifetime, never widen it past 400 days.
    if (!Number.isInteger(parsed) || parsed <= 0 || parsed > VID_MAX_AGE_SEC) {
      problems.push('ENDGO_VID_LIFETIME_SEC');
    } else {
      vidLifetimeSec = parsed;
    }
  }

  if (problems.length > 0) return { problems: [...new Set(problems)] };
  return {
    config: {
      environment: environment as 'sandbox' | 'live',
      apiKey: env.PADDLE_API_KEY as string,
      webhookSecrets,
      clientToken: clientToken as string,
      catalog,
      serviceToken: env.ENDGO_SERVICE_TOKEN as string,
      vidSecret: env.ENDGO_VID_SECRET as string,
      pastDue: pastDueRaw as 'revoke' | 'grace',
      policy: { pastDue: pastDueRaw as 'revoke' | 'grace' },
      cacheTtlSec,
      vidLifetimeSec,
    },
  };
}

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

function json(status: number, body: unknown): Response {
  return Response.json(body, { status });
}

function constantTimeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const VID_COOKIE = 'endgo_vid';

/**
 * Signed VID cookie: `<vid>.<expiresAtSec>.<hmac(vid:expiresAtSec)>`.
 * Expiry is inside the signed value and enforced server-side — the
 * cookie Max-Age attribute alone meant a copied cookie was accepted
 * indefinitely. Pre-expiry-format cookies fail closed (POST /vid
 * reissues). No secret-rotation list yet (known-issues).
 */
async function signVid(secret: string, vid: string, expiresAtSec: number): Promise<string> {
  return `${vid}.${expiresAtSec}.${await hmacHex(secret, `vid:${vid}:${expiresAtSec}`)}`;
}

async function verifyVid(
  secret: string,
  cookieHeader: string | null,
  nowMs: number,
): Promise<string | undefined> {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== VID_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    const parts = value.split('.');
    if (parts.length !== 3) return undefined;
    const [vid, expRaw, sig] = parts;
    if (!vid || !/^\d+$/.test(expRaw)) return undefined;
    const expiresAtSec = Number(expRaw);
    if (!Number.isSafeInteger(expiresAtSec) || expiresAtSec * 1000 <= nowMs) return undefined;
    const expected = await hmacHex(secret, `vid:${vid}:${expiresAtSec}`);
    return constantTimeEqual(expected, sig) ? vid : undefined;
  }
  return undefined;
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | Response> {
  const capped = await readBodyCapped(request, 64 * 1024);
  if (!capped.ok) return json(413, { error: 'body_too_large' });
  try {
    const value: unknown = JSON.parse(capped.text || '{}');
    return value && typeof value === 'object' && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : {};
  } catch {
    return json(400, { error: 'invalid_json' });
  }
}

function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// ---------------------------------------------------------------------------
// Worker factory
// ---------------------------------------------------------------------------

interface ComposedWorker {
  app: InstanceType<typeof endGO>;
  cache?: EntitlementCache;
  assertedUid: (req: Request) => string | undefined;
  fingerprint: string;
  db: unknown;
  kv: unknown;
}

const DEFAULT_DEPS: PaddleCloudflareDeps = {};

/**
 * Composition cache, keyed by env identity + deps identity.
 *
 * Config is still parsed (and fail-closed checked) on every request,
 * but the composed commerce/EandE/app are reused while the config
 * fingerprint and bindings are unchanged. This matters for safety,
 * not just speed: commerce/EandE serialize mandate, intent, claim,
 * and usage mutations with in-process mutexes, and recomposing per
 * request silently discarded that serialization within the isolate
 * (concurrent intents both evaluated against the same pre-spend
 * snapshot and then both refused at checkout re-evaluation — the
 * period cap held, but legitimate concurrent intents destroyed each
 * other). Cross-isolate concurrency still rests on the D1 atomic
 * primitives (append/insert-if-absent/CAS), which fail closed.
 */
const composedByEnv = new WeakMap<object, WeakMap<object, ComposedWorker>>();

/** Sensitive responses are never stored by any cache. */
function withNoStore(response: Response): Response {
  try {
    response.headers.set('cache-control', 'no-store');
    if (!response.headers.has('x-content-type-options')) {
      response.headers.set('x-content-type-options', 'nosniff');
    }
    if (!response.headers.has('referrer-policy')) {
      response.headers.set('referrer-policy', 'no-referrer');
    }
  } catch {
    // Immutable headers: return the response as-is.
  }
  return response;
}

export function createPaddleCloudflareWorker(
  env: PaddleCloudflareEnv,
  deps: PaddleCloudflareDeps = DEFAULT_DEPS,
): { fetch: (request: Request) => Promise<Response> } {
  const fetch = async (request: Request): Promise<Response> => {
    const parsed = parseConfig(env);
    if ('problems' in parsed) {
      return withNoStore(json(503, { error: 'config_error', missing: parsed.problems }));
    }
    const config = parsed.config;
    const fingerprint = JSON.stringify(config);
    const cacheable = typeof env === 'object' && env !== null;
    let byDeps = cacheable ? composedByEnv.get(env) : undefined;
    let composed = byDeps?.get(deps);
    if (
      !composed ||
      composed.fingerprint !== fingerprint ||
      composed.db !== env.DB ||
      composed.kv !== env.ENTITLEMENT_CACHE
    ) {
      try {
        composed = composeWorker(env, config, deps, fingerprint);
      } catch (error) {
        if (error instanceof CommerceError) {
          // Catalog/config shape errors name the var, never its values.
          return withNoStore(json(503, { error: 'config_error', missing: ['ENDGO_CATALOG_JSON'] }));
        }
        return withNoStore(json(500, { error: 'internal' }));
      }
      if (cacheable) {
        if (!byDeps) {
          byDeps = new WeakMap();
          composedByEnv.set(env, byDeps);
        }
        byDeps.set(deps, composed);
      }
    }
    try {
      const response = await composed.app.fetch(request);
      // Recovery linking / refund requests change derived entitlements:
      // drop the acting uid's cache entry after the handler completes.
      // Router normalization serves trailing-slash variants too; the
      // invalidation check must match what was actually served.
      const path = new URL(request.url).pathname.replace(/\/+$/, '') || '/';
      if (
        composed.cache &&
        (path === '/eande/recover' ||
          path === '/eande/refunds' ||
          path === '/eande/subscriptions/cancel')
      ) {
        const uid = composed.assertedUid(request);
        if (uid) await composed.cache.invalidate(uid);
      }
      return withNoStore(response);
    } catch {
      return withNoStore(json(500, { error: 'internal' }));
    }
  };
  return Object.freeze({ fetch });
}

function composeWorker(
  env: PaddleCloudflareEnv,
  config: Config,
  deps: PaddleCloudflareDeps,
  fingerprint: string,
): ComposedWorker {
  const now = deps.now ?? (() => Date.now());
  let counter = 0;
  const idGen =
    deps.idGen ??
    (() => {
      const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
      return c?.randomUUID?.() ?? `id_${now()}_${++counter}`;
    });
  const store = createD1CommerceStore(env.DB as CommerceD1DatabaseLike);
  const provider = createPaddleProvider({
    apiKey: config.apiKey,
    environment: config.environment,
    fetch: deps.fetch,
  });
  const commerce = createCommerce({
    catalog: config.catalog, // placeholder price IDs fail here, fail closed
    providers: { paddle: provider },
    store,
    policy: config.policy,
    // Mandates change only via the service-token owner action.
    requireRegisteredMandate: true,
    now,
    idGen,
  });
  const eande = createEandEService({ commerce, provider, now, idGen });
  const cache: EntitlementCache | undefined = env.ENTITLEMENT_CACHE
    ? createKvEntitlementCache(env.ENTITLEMENT_CACHE, { ttlSec: config.cacheTtlSec, now })
    : undefined;

  const serviceAuthed = (req: Request): boolean => {
    const header = req.headers.get('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    return presented.length > 0 && constantTimeEqual(presented, config.serviceToken);
  };
  /** Service-token uid assertion; undefined when unauthenticated. */
  const assertedUid = (req: Request): string | undefined => {
    if (!serviceAuthed(req)) return undefined;
    const uid = req.headers.get('x-endgo-uid');
    return uid && uid.trim() !== '' ? uid : undefined;
  };
  const resolveUid = (ctx: { request: { raw: Request } }) => assertedUid(ctx.request.raw);
  const resolveVid = (ctx: { request: { raw: Request } }) =>
    verifyVid(config.vidSecret, ctx.request.raw.headers.get('cookie'), now());

  const entitlementsFor = async (uid: string) => {
    const cached = await cache?.get(uid);
    if (cached) return cached;
    const derived = await eande.entitlements(uid);
    await cache?.put(uid, derived);
    return derived;
  };

  const app = new endGO();

  app.end('/health', {
    GET: async () => {
      try {
        // Probe the commerce tables, not SELECT 1: /health is the
        // runbook's deploy gate, and a forgotten migrations apply
        // must fail it (table-less D1 otherwise greens while
        // webhook/entitlements 500).
        const row = await (env.DB as CommerceD1DatabaseLike)
          .prepare(
            'SELECT (SELECT COUNT(*) FROM commerce_events) AS events, ' +
              '(SELECT COUNT(*) FROM commerce_records) AS records',
          )
          .first<{ events: number; records: number }>();
        return row !== null && typeof row.events === 'number' && typeof row.records === 'number'
          ? json(200, { ok: true, environment: config.environment })
          : json(503, { ok: false, error: 'database_unavailable' });
      } catch {
        return json(503, { ok: false, error: 'database_unavailable' });
      }
    },
  });

  app.end('/meta', {
    GET: async () =>
      json(200, {
        name: 'endGO paddle-cloudflare',
        environment: config.environment,
        skus: commerce.catalog.items.map((item) => ({
          sku: item.sku,
          kind: item.kind,
          grants: item.grants,
          priceMinor: item.priceMinor,
          currency: item.currency,
        })),
        policy: {
          pastDue: config.pastDue,
          entitlementCacheTtlSec: config.cacheTtlSec,
          requireRegisteredMandate: true,
          note: 'shipped defaults awaiting ratification, not decisions',
        },
        capabilities: [
          'checkout', 'webhooks', 'entitlements', 'agent-intents',
          'subscription-cancel', 'vid-recovery', 'eande',
        ],
      }),
  });

  app.end('/', {
    GET: async () => {
      // Publishable values only: client token, environment, price IDs
      // Paddle.js needs. No secret ever reaches this page.
      const items = commerce.catalog.items.map((item) => ({
        sku: item.sku,
        priceId: item.providerPriceId,
        priceMinor: item.priceMinor,
        currency: item.currency,
      }));
      const boot = JSON.stringify({
        environment: config.environment,
        clientToken: config.clientToken,
        items,
      }).replaceAll('<', '\\u003c');
      const buttons = items
        .map(
          (item) =>
            `<button data-sku="${escapeHtml(item.sku)}">Buy ${escapeHtml(item.sku)} — ` +
            `${(item.priceMinor / 100).toFixed(2)} ${escapeHtml(item.currency)}</button>`,
        )
        .join('\n');
      const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<title>endGO checkout (${config.environment})</title>
<script src="https://cdn.paddle.com/paddle/v2/paddle.js"></script>
</head><body>
<h1>Checkout</h1>
<p>Environment: ${config.environment}. Payment is completed with Paddle;
access is granted by verified webhook, not by this page.</p>
${buttons}
<script>
const boot = ${boot};
if (boot.environment === 'sandbox') Paddle.Environment.set('sandbox');
Paddle.Initialize({ token: boot.clientToken });
document.querySelectorAll('button[data-sku]').forEach((button) => {
button.addEventListener('click', async () => {
  const item = boot.items.find((i) => i.sku === button.dataset.sku);
  const vidRes = await fetch('/vid', { method: 'POST' });
  const { vid } = await vidRes.json();
  Paddle.Checkout.open({
    items: [{ priceId: item.priceId, quantity: 1 }],
    customData: { vid },
  });
});
});
</script>
</body></html>`;
      return new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } });
    },
  });

  app.end('/vid', {
    POST: async ({ request }: { request: { raw: Request } }) => {
      const existing = await verifyVid(config.vidSecret, request.raw.headers.get('cookie'), now());
      const vid = existing ?? `vid_${idGen()}`;
      const expiresAtSec = Math.floor(now() / 1000) + config.vidLifetimeSec;
      const cookie =
        `${VID_COOKIE}=${await signVid(config.vidSecret, vid, expiresAtSec)}; HttpOnly; Secure; ` +
        `SameSite=Lax; Path=/; Max-Age=${config.vidLifetimeSec}`;
      return Response.json({ vid }, { headers: { 'set-cookie': cookie } });
    },
  });

  const webhookHandler = paddleWebhookHandler({
    secrets: config.webhookSecrets,
    store,
    now,
  });
  /**
   * Invalidate cached entitlements for every uid a verified event can
   * affect. The event's own custom_data is not enough: adjustment
   * (refund/chargeback) payloads may carry no custom_data at all, and
   * vid/email-only purchases name no uid — trusting custom_data.uid
   * alone left revoked grants (and fresh grants) stale in KV until
   * TTL. So resolve buyer hints through the VID/email link records
   * and through every prior ledger entry for the same source
   * (transaction/subscription), whose buyer hints identify the owner.
   */
  const invalidateForWebhook = async (payload: unknown): Promise<void> => {
    if (!cache) return;
    const uids = new Set<string>();
    try {
      const event = normalizePaddleEvent(payload);
      const linkMap = async (collection: string) =>
        new Map(
          (await store.listRecords<{ uid?: unknown }>(collection))
            .filter((r) => typeof r.value?.uid === 'string' && r.value.uid !== '')
            .map((r) => [r.id, r.value.uid as string]),
        );
      const vidLinks = await linkMap('eande:vid-links');
      const emailLinks = await linkMap('eande:email-links');
      const collect = (buyer: typeof event.buyer) => {
        if (buyer.uid) uids.add(buyer.uid);
        const byVid = buyer.vid ? vidLinks.get(buyer.vid) : undefined;
        if (byVid) uids.add(byVid);
        const byEmail = buyer.email ? emailLinks.get(buyer.email.toLowerCase()) : undefined;
        if (byEmail) uids.add(byEmail);
      };
      collect(event.buyer);
      const sourceIds = new Set(
        [event.sourceId, event.subscription?.id, event.subscriptionId].filter(
          (s): s is string => typeof s === 'string' && s !== '',
        ),
      );
      if (sourceIds.size > 0) {
        for (const entry of await store.listEvents()) {
          const prior = entry.event;
          if (
            (prior.sourceId && sourceIds.has(prior.sourceId)) ||
            (prior.subscription?.id && sourceIds.has(prior.subscription.id)) ||
            (prior.subscriptionId && sourceIds.has(prior.subscriptionId))
          ) {
            collect(prior.buyer);
          }
        }
      }
    } catch {
      // TTL bounds staleness when invalidation cannot be resolved.
    }
    for (const uid of uids) await cache.invalidate(uid);
  };
  app.end('/webhooks/paddle', {
    POST: async ({ request }: { request: { raw: Request } }) => {
      // Clone before the handler consumes the raw body, solely to
      // identify affected uids for cache invalidation after ingest.
      // Only read the clone on a 200 (body already capped+verified).
      const clone = request.raw.clone();
      const response = await webhookHandler(request.raw);
      if (response.status === 200 && cache) {
        try {
          await invalidateForWebhook(JSON.parse(await clone.text()));
        } catch {
          // TTL bounds staleness when the payload is unidentifiable.
        }
      }
      return response;
    },
  });

  /** Service-token gate + uid agreement check for body-uid routes. */
  const serviceUid = (
    req: Request,
    bodyUid: unknown,
  ): { uid: string } | { response: Response } => {
    if (!serviceAuthed(req)) return { response: json(401, { error: 'unauthorized' }) };
    const headerUid = req.headers.get('x-endgo-uid') ?? undefined;
    const uid = typeof bodyUid === 'string' && bodyUid !== '' ? bodyUid : headerUid;
    if (!uid) return { response: json(400, { error: 'uid_required' }) };
    if (headerUid && headerUid !== uid) return { response: json(403, { error: 'uid_mismatch' }) };
    return { uid };
  };

  app.end('/checkout', {
    POST: async ({ request }: { request: { raw: Request } }) => {
      const body = await readJsonBody(request.raw);
      if (body instanceof Response) return body;
      const gate = serviceUid(request.raw, body.uid);
      if ('response' in gate) return gate.response;
      const item = typeof body.sku === 'string' ? commerce.catalog.bySku(body.sku) : undefined;
      if (!item) return json(400, { error: 'unknown_sku' });
      const quantity = body.quantity === undefined ? 1 : body.quantity;
      if (
        !Number.isInteger(quantity) ||
        (quantity as number) < 1 ||
        (quantity as number) >
          (item.maxQuantityPerOrder ?? DEFAULT_MAX_QUANTITY_PER_ORDER)
      ) {
        return json(400, { error: 'quantity_invalid' });
      }
      try {
        const checkout = await provider.createCheckout({
          item,
          quantity: quantity as number,
          buyerUid: gate.uid,
          buyerVid: typeof body.vid === 'string' ? body.vid : undefined,
          buyerEmail: typeof body.email === 'string' ? body.email : undefined,
          customData: Object.freeze({
            uid: gate.uid,
            ...(typeof body.vid === 'string' ? { vid: body.vid } : {}),
            order_ref: idGen(),
          }),
        });
        return json(200, {
          ...checkout,
          environment: config.environment,
          clientToken: config.clientToken,
        });
      } catch (error) {
        return json(502, {
          error: error instanceof CommerceError ? error.code : 'provider_error',
        });
      }
    },
  });

  app.end('/mandates', {
    POST: async ({ request }: { request: { raw: Request } }) => {
      if (!serviceAuthed(request.raw)) return json(401, { error: 'unauthorized' });
      const body = await readJsonBody(request.raw);
      if (body instanceof Response) return body;
      try {
        const mandate = await commerce.registerMandate(body.mandate as AgentMandate);
        return json(200, { mandate });
      } catch (error) {
        return json(400, {
          error: error instanceof CommerceError ? error.code : 'mandate_invalid',
        });
      }
    },
  });

  app.end('/intents', {
    POST: async ({ request }: { request: { raw: Request } }) => {
      if (!serviceAuthed(request.raw)) return json(401, { error: 'unauthorized' });
      const body = await readJsonBody(request.raw);
      if (body instanceof Response) return body;
      try {
        const intent = await commerce.createIntent(
          body.mandate as AgentMandate,
          body.request as IntentRequest,
        );
        return json(200, intent);
      } catch (error) {
        return json(400, {
          error: error instanceof CommerceError ? error.code : 'intent_failed',
        });
      }
    },
  });

  app.end('/intents/approve', {
    POST: async ({ request }: { request: { raw: Request } }) => {
      if (!serviceAuthed(request.raw)) return json(401, { error: 'unauthorized' });
      const body = await readJsonBody(request.raw);
      if (body instanceof Response) return body;
      if (typeof body.intentId !== 'string' || typeof body.approvedByUid !== 'string') {
        return json(400, { error: 'intent_id_and_approver_required' });
      }
      try {
        return json(200, await commerce.approveIntent(body.intentId, body.approvedByUid));
      } catch (error) {
        return json(400, {
          error: error instanceof CommerceError ? error.code : 'approval_failed',
        });
      }
    },
  });

  app.end('/intents/checkout', {
    POST: async ({ request }: { request: { raw: Request } }) => {
      if (!serviceAuthed(request.raw)) return json(401, { error: 'unauthorized' });
      const body = await readJsonBody(request.raw);
      if (body instanceof Response) return body;
      if (typeof body.intentId !== 'string') return json(400, { error: 'intent_id_required' });
      try {
        return json(200, await commerce.checkoutIntent(body.intentId));
      } catch (error) {
        return json(400, {
          error: error instanceof CommerceError ? error.code : 'checkout_failed',
        });
      }
    },
  });

  app.end('/entitlements', {
    GET: async ({ request }: { request: { raw: Request } }) => {
      const url = new URL(request.raw.url);
      const queryUid = url.searchParams.get('uid') ?? undefined;
      if (serviceAuthed(request.raw)) {
        const gate = serviceUid(request.raw, queryUid);
        if ('response' in gate) return gate.response;
        return json(200, { uid: gate.uid, entitlements: await entitlementsFor(gate.uid) });
      }
      const vid = await verifyVid(config.vidSecret, request.raw.headers.get('cookie'), now());
      if (!vid) return json(401, { error: 'unauthorized' });
      if (queryUid !== undefined) return json(403, { error: 'uid_mismatch' });
      const link = await store.getRecord<{ uid: string }>('eande:vid-links', vid);
      if (!link?.uid) return json(200, { vid, linked: false, entitlements: [] });
      return json(200, {
        vid, linked: true, uid: link.uid, entitlements: await entitlementsFor(link.uid),
      });
    },
  });

  app.end('/subscriptions/cancel', {
    POST: async ({ request }: { request: { raw: Request } }) => {
      const body = await readJsonBody(request.raw);
      if (body instanceof Response) return body;
      const gate = serviceUid(request.raw, body.uid);
      if ('response' in gate) return gate.response;
      if (typeof body.subscriptionId !== 'string') {
        return json(400, { error: 'subscription_id_required' });
      }
      try {
        await eande.cancelSubscription(gate.uid, body.subscriptionId);
        await cache?.invalidate(gate.uid);
        return json(200, { canceled: true });
      } catch (error) {
        return json(400, {
          error: error instanceof CommerceError ? error.code : 'cancel_failed',
        });
      }
    },
  });

  // EandE: consent/usage/offers/entitlements/recover/subscriptions/
  // refunds under /eande, fail-closed resolveUid/resolveVid bindings.
  // Recovery linking also invalidates the uid's cached entitlements.
  mountEandE(app as never, eande, { prefix: '/eande', resolveUid, resolveVid });

  return {
    app,
    cache,
    assertedUid,
    fingerprint,
    db: env.DB,
    kv: env.ENTITLEMENT_CACHE,
  };
}

/** Cloudflare Workers entry: config parsed per request, composition cached per env. */
export default {
  fetch: (request: Request, env: PaddleCloudflareEnv): Promise<Response> =>
    createPaddleCloudflareWorker(env).fetch(request),
};

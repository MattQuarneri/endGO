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
  readBodyCapped,
  type AgentMandate,
  type CatalogItem,
  type EntitlementPolicy,
  type IntentRequest,
} from '../../../src/commerce/index.js';
import {
  createPaddleProvider,
  paddleWebhookHandler,
  type FetchSeam,
} from '../../../src/commerce/paddle.js';
import {
  createD1CommerceStore,
  createKvEntitlementCache,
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
}

const PLACEHOLDER = /placeholder|changeme|replace|example|xxx|your[_-]/i;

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
    (env.PADDLE_API_KEY.startsWith('pdl_sdbx_') && environment === 'live') ||
    (env.PADDLE_API_KEY.startsWith('pdl_live_') && environment === 'sandbox')
  ) {
    problems.push('PADDLE_API_KEY'); // cross-environment key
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
      ? !clientToken.startsWith(expectedPrefix)
      : true)
  ) {
    problems.push('PADDLE_CLIENT_TOKEN');
  }

  let catalog: CatalogItem[] = [];
  try {
    const parsed: unknown = JSON.parse(env.ENDGO_CATALOG_JSON ?? '');
    if (!Array.isArray(parsed)) throw new Error('catalog must be a JSON array');
    catalog = parsed as CatalogItem[];
    // This Worker is the Paddle binding; other providers fail closed.
    if (catalog.some((item) => !item || item.provider !== 'paddle')) {
      problems.push('ENDGO_CATALOG_JSON');
    }
  } catch {
    problems.push('ENDGO_CATALOG_JSON');
  }

  if (!usableSecret(env.ENDGO_SERVICE_TOKEN)) problems.push('ENDGO_SERVICE_TOKEN');
  if (!usableSecret(env.ENDGO_VID_SECRET)) problems.push('ENDGO_VID_SECRET');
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
    // 0 disables; KV's minimum expirationTtl is 60.
    if (!Number.isInteger(parsed) || parsed < 0 || (parsed > 0 && parsed < 60)) {
      problems.push('ENDGO_ENTITLEMENT_CACHE_TTL_SEC');
    } else {
      cacheTtlSec = parsed;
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
const VID_MAX_AGE_SEC = 400 * 24 * 3600; // shipped default, unratified

async function signVid(secret: string, vid: string): Promise<string> {
  return `${vid}.${await hmacHex(secret, `vid:${vid}`)}`;
}

async function verifyVid(secret: string, cookieHeader: string | null): Promise<string | undefined> {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0 || part.slice(0, eq).trim() !== VID_COOKIE) continue;
    const value = part.slice(eq + 1).trim();
    const dot = value.lastIndexOf('.');
    if (dot <= 0) return undefined;
    const vid = value.slice(0, dot);
    const expected = await hmacHex(secret, `vid:${vid}`);
    return constantTimeEqual(expected, value.slice(dot + 1)) ? vid : undefined;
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

export function createPaddleCloudflareWorker(
  env: PaddleCloudflareEnv,
  deps: PaddleCloudflareDeps = {},
): { fetch: (request: Request) => Promise<Response> } {
  const now = deps.now ?? (() => Date.now());
  let counter = 0;
  const idGen =
    deps.idGen ??
    (() => {
      const c = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto;
      return c?.randomUUID?.() ?? `id_${now()}_${++counter}`;
    });

  const fetch = async (request: Request): Promise<Response> => {
    const parsed = parseConfig(env);
    if ('problems' in parsed) {
      return json(503, { error: 'config_error', missing: parsed.problems });
    }
    const config = parsed.config;

    let commerce;
    let store;
    let provider;
    let eande;
    let cache: EntitlementCache | undefined;
    try {
      store = createD1CommerceStore(env.DB as CommerceD1DatabaseLike);
      provider = createPaddleProvider({
        apiKey: config.apiKey,
        environment: config.environment,
        fetch: deps.fetch,
      });
      commerce = createCommerce({
        catalog: config.catalog, // placeholder price IDs fail here, fail closed
        providers: { paddle: provider },
        store,
        policy: config.policy,
        // Mandates change only via the service-token owner action.
        requireRegisteredMandate: true,
        now,
        idGen,
      });
      eande = createEandEService({ commerce, provider, now, idGen });
      cache = env.ENTITLEMENT_CACHE
        ? createKvEntitlementCache(env.ENTITLEMENT_CACHE, { ttlSec: config.cacheTtlSec, now })
        : undefined;
    } catch (error) {
      if (error instanceof CommerceError) {
        // Catalog/config shape errors name the var, never its values.
        return json(503, { error: 'config_error', missing: ['ENDGO_CATALOG_JSON'] });
      }
      return json(500, { error: 'internal' });
    }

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
      verifyVid(config.vidSecret, ctx.request.raw.headers.get('cookie'));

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
          const row = await (env.DB as CommerceD1DatabaseLike)
            .prepare('SELECT 1 AS ok')
            .first<{ ok: number }>();
          return row?.ok === 1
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
        const existing = await verifyVid(config.vidSecret, request.raw.headers.get('cookie'));
        const vid = existing ?? `vid_${idGen()}`;
        const cookie =
          `${VID_COOKIE}=${await signVid(config.vidSecret, vid)}; HttpOnly; Secure; ` +
          `SameSite=Lax; Path=/; Max-Age=${VID_MAX_AGE_SEC}`;
        return Response.json({ vid }, { headers: { 'set-cookie': cookie } });
      },
    });

    const webhookHandler = paddleWebhookHandler({
      secrets: config.webhookSecrets,
      store,
      now,
    });
    app.end('/webhooks/paddle', {
      POST: async ({ request }: { request: { raw: Request } }) => {
        // Clone before the handler consumes the raw body, solely to
        // find the buyer uid for cache invalidation after ingest.
        const clone = request.raw.clone();
        const response = await webhookHandler(request.raw);
        if (response.status === 200 && cache) {
          try {
            const payload = JSON.parse(await clone.text()) as {
              data?: { custom_data?: { uid?: unknown } };
            };
            const uid = payload.data?.custom_data?.uid;
            if (typeof uid === 'string' && uid !== '') await cache.invalidate(uid);
          } catch {
            // TTL bounds staleness when the uid is not identifiable.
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
          (item.maxQuantityPerOrder !== undefined &&
            (quantity as number) > item.maxQuantityPerOrder)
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
        const vid = await verifyVid(config.vidSecret, request.raw.headers.get('cookie'));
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

    try {
      const response = await app.fetch(request);
      // Recovery linking / refund requests change derived entitlements:
      // drop the acting uid's cache entry after the handler completes.
      const path = new URL(request.url).pathname;
      if (cache && (path === '/eande/recover' || path === '/eande/refunds')) {
        const uid = assertedUid(request);
        if (uid) await cache.invalidate(uid);
      }
      return response;
    } catch {
      return json(500, { error: 'internal' });
    }
  };

  return Object.freeze({ fetch });
}

/** Cloudflare Workers entry: per-request compose from env. */
export default {
  fetch: (request: Request, env: PaddleCloudflareEnv): Promise<Response> =>
    createPaddleCloudflareWorker(env).fetch(request),
};

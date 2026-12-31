/**
 * endGO digital commerce — Paddle provider (`endgo/commerce/paddle`).
 *
 * Paddle is provider #1: merchant of record for digital goods,
 * services, and subscriptions (physical goods are rejected at catalog
 * boot; Shopify is parked for those). This module ships:
 *  - a Paddle.js checkout config builder (camelCase `customData`
 *    carrying VID/UID — the API/webhook spelling is `custom_data`;
 *    the wrong spelling is silently ignored by Paddle, so tests pin it),
 *  - server transaction creation through a structural fetch seam
 *    (fake fetch in tests, no live calls from the test suite),
 *  - a thin webhook handler mountable on an endGO app: raw body ->
 *    verify `Paddle-Signature` (ts/h1 HMAC-SHA256, secret-rotation
 *    list, replay window) -> append to ledger -> 200. Entitlements
 *    derive from the ledger on read, outside Paddle's response window.
 *  - event mapping for transaction/subscription/adjustment events.
 *
 * Zero runtime dependencies: Web Crypto for HMAC, fetch via seam.
 */
import { CommerceError } from './catalog.js';
import type { CommerceEvent, CommerceStore, SubscriptionStatus } from './ledger.js';
import type { CheckoutRequest, CheckoutResult, CommerceProvider } from './intents.js';
import { readBodyCapped } from './body.js';

/** Structural fetch seam: the subset of fetch this provider needs. */
export interface FetchSeamResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
export type FetchSeam = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string },
) => Promise<FetchSeamResponse>;

function defaultFetch(): FetchSeam {
  const f = (globalThis as { fetch?: unknown }).fetch;
  if (typeof f !== 'function') {
    throw new CommerceError('fetch_unavailable', 'no global fetch; inject a fetch seam');
  }
  return f as FetchSeam;
}

export interface PaddleCheckoutConfig {
  items: readonly { priceId: string; quantity: number }[];
  customer?: { email: string };
  /** camelCase for Paddle.js; round-trips as `custom_data` in webhooks. */
  customData: Readonly<Record<string, string>>;
  displayMode?: 'overlay' | 'inline';
  frameTarget?: string;
}

/**
 * Build the options object for `Paddle.Checkout.open(...)`. Only
 * opaque IDs ride in customData (vid/uid/order_ref/agent_id) — never
 * secrets or personal data beyond IDs.
 */
export function buildPaddleCheckoutConfig(input: {
  items: readonly { priceId: string; quantity: number }[];
  vid?: string;
  uid?: string;
  orderRef?: string;
  agentId?: string;
  customerEmail?: string;
  displayMode?: 'overlay' | 'inline';
  frameTarget?: string;
}): PaddleCheckoutConfig {
  if (!input.items.length) throw new CommerceError('checkout_items', 'checkout requires items');
  for (const item of input.items) {
    if (!item.priceId || !Number.isInteger(item.quantity) || item.quantity < 1) {
      throw new CommerceError('checkout_items', 'checkout items need priceId and positive quantity');
    }
  }
  const customData: Record<string, string> = {};
  if (input.vid) customData.vid = input.vid;
  if (input.uid) customData.uid = input.uid;
  if (input.orderRef) customData.order_ref = input.orderRef;
  if (input.agentId) customData.agent_id = input.agentId;
  if (Object.keys(customData).length === 0) {
    throw new CommerceError(
      'checkout_custom_data',
      'Paddle customData must carry at least one of vid/uid/order_ref/agent_id',
    );
  }
  return Object.freeze({
    items: Object.freeze(input.items.map((i) => Object.freeze({ ...i }))),
    ...(input.customerEmail ? { customer: { email: input.customerEmail } } : {}),
    customData: Object.freeze(customData),
    ...(input.displayMode ? { displayMode: input.displayMode } : {}),
    ...(input.frameTarget ? { frameTarget: input.frameTarget } : {}),
  });
}

// ---------------------------------------------------------------------------
// Webhook signature verification
// ---------------------------------------------------------------------------

export interface SignatureVerdict {
  ok: boolean;
  reason?: 'missing_header' | 'malformed_header' | 'stale_timestamp' | 'bad_signature' | 'no_secrets';
}

function constantTimeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function hmacHex(secret: string, message: string): Promise<string> {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode(message));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Verify a `Paddle-Signature: ts=<unix>;h1=<hex>` header over the raw
 * body exactly as received. Multiple `h1` values (rotation) and a
 * list of secrets are supported; any match passes. The timestamp
 * replay window defaults to 300s (Paddle retries carry a fresh
 * ts/signature; a captured replay has a stale ts and a known
 * event_id, which the ledger dedupes). Missing secrets fail closed.
 */
export async function verifyPaddleSignature(
  rawBody: string,
  header: string | null | undefined,
  secrets: readonly string[],
  options: { now?: number; toleranceSec?: number } = {},
): Promise<SignatureVerdict> {
  const usable = secrets.filter((s) => typeof s === 'string' && s.length > 0);
  if (usable.length === 0) return { ok: false, reason: 'no_secrets' };
  if (!header) return { ok: false, reason: 'missing_header' };
  let ts: string | undefined;
  const h1s: string[] = [];
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq < 0) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k === 'ts') ts = v;
    else if (k === 'h1') h1s.push(...v.split(',').map((s) => s.trim()).filter(Boolean));
  }
  if (!ts || !/^\d+$/.test(ts) || h1s.length === 0) {
    return { ok: false, reason: 'malformed_header' };
  }
  const nowSec = Math.floor((options.now ?? Date.now()) / 1000);
  const tolerance = options.toleranceSec ?? 300;
  if (Math.abs(nowSec - Number(ts)) > tolerance) {
    return { ok: false, reason: 'stale_timestamp' };
  }
  for (const secret of usable) {
    const expected = await hmacHex(secret, `${ts}:${rawBody}`);
    for (const h1 of h1s) {
      if (constantTimeEqualHex(expected, h1.toLowerCase())) return { ok: true };
    }
  }
  return { ok: false, reason: 'bad_signature' };
}

// ---------------------------------------------------------------------------
// Event mapping
// ---------------------------------------------------------------------------

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const minor = (v: unknown): number | undefined => {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.round(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v)) return Number(v);
  return undefined;
};
const timeMs = (v: unknown): number | undefined => {
  const s = str(v);
  if (!s) return undefined;
  const t = Date.parse(s);
  return Number.isNaN(t) ? undefined : t;
};

function buyerFrom(data: Obj) {
  const custom = obj(data.custom_data);
  return {
    uid: str(custom.uid),
    vid: str(custom.vid),
    email: str(obj(data.customer).email) ?? str(data.email),
    providerCustomerId: str(data.customer_id),
    orderRef: str(custom.order_ref),
    agentId: str(custom.agent_id),
  };
}

function itemsFrom(data: Obj) {
  const raw = Array.isArray(data.items) ? data.items : [];
  return raw.map((entry) => {
    const line = obj(entry);
    const price = obj(line.price);
    const totals = obj(line.totals);
    return {
      providerPriceId: str(price.id) ?? str(line.price_id),
      quantity: typeof line.quantity === 'number' && line.quantity > 0 ? line.quantity : 1,
      amountMinor: minor(totals.total) ?? minor(totals.subtotal),
    };
  });
}

const SUB_STATUSES: readonly string[] = ['trialing', 'active', 'past_due', 'paused', 'canceled'];

/** Normalize a verified Paddle webhook payload into a ledger event. */
export function normalizePaddleEvent(payload: unknown): CommerceEvent {
  const root = obj(payload);
  const data = obj(root.data);
  const rawType = str(root.event_type) ?? 'unknown';
  const base = {
    eventId: str(root.event_id) ?? '',
    provider: 'paddle' as const,
    rawType,
    // Missing/invalid occurred_at stays absent: derivation must not
    // treat it as the newest event (it sorts before timed events).
    occurredAt: timeMs(root.occurred_at),
    buyer: buyerFrom(data),
    items: itemsFrom(data),
    currency: str(data.currency_code)?.toUpperCase(),
  };
  if (rawType === 'transaction.completed' || rawType === 'transaction.paid') {
    const totals = obj(obj(data.details).totals);
    return {
      ...base,
      type: 'purchase.completed',
      sourceId: str(data.id),
      subscriptionId: str(data.subscription_id),
      amountMinor: minor(totals.grand_total) ?? minor(totals.total),
    };
  }
  if (rawType.startsWith('subscription.')) {
    // The event type wins over data.status for lifecycle suffixes:
    // a subscription.canceled whose payload still says "active" (stale
    // snapshot) is a cancellation, never a grant. created/updated
    // carry no lifecycle claim, so they fall back to data.status.
    const EVENT_STATUS: Record<string, SubscriptionStatus> = {
      'subscription.canceled': 'canceled',
      'subscription.past_due': 'past_due',
      'subscription.paused': 'paused',
      'subscription.trialing': 'trialing',
      'subscription.activated': 'active',
      'subscription.resumed': 'active',
    };
    const statusRaw =
      EVENT_STATUS[rawType] ?? str(data.status) ?? rawType.slice('subscription.'.length);
    const status: SubscriptionStatus = SUB_STATUSES.includes(statusRaw)
      ? (statusRaw as SubscriptionStatus)
      : 'incomplete';
    const period = obj(data.current_billing_period);
    const scheduled = obj(data.scheduled_change);
    return {
      ...base,
      type: 'subscription.state',
      sourceId: str(data.id),
      subscription: {
        id: str(data.id) ?? '',
        status,
        currentPeriodEndsAt: timeMs(period.ends_at),
        cancelAtPeriodEnd: scheduled.action === 'cancel',
      },
    };
  }
  if (rawType === 'adjustment.created' || rawType === 'adjustment.updated') {
    const action = str(data.action);
    // Only an explicitly approved adjustment moves money state. A
    // missing status is pending, never approved.
    const approved = str(data.status) === 'approved';
    if (action === 'chargeback_warning') {
      return {
        ...base,
        type: 'purchase.chargeback_warning',
        sourceId: str(data.transaction_id),
        amountMinor: minor(obj(data.totals).total),
      };
    }
    const totals = obj(data.totals);
    const amountMinor = minor(totals.total);
    if (approved && action === 'refund') {
      return { ...base, type: 'purchase.refunded', sourceId: str(data.transaction_id), amountMinor };
    }
    if (approved && action === 'chargeback') {
      return { ...base, type: 'purchase.chargeback', sourceId: str(data.transaction_id), amountMinor };
    }
    if (approved && action === 'chargeback_reverse') {
      return {
        ...base,
        type: 'purchase.chargeback_reversed',
        sourceId: str(data.transaction_id),
        amountMinor,
      };
    }
    return { ...base, type: 'unknown', sourceId: str(data.transaction_id) };
  }
  if (rawType.startsWith('customer.')) {
    return { ...base, type: 'customer.updated', buyer: { ...base.buyer, email: str(data.email) } };
  }
  // transaction.payment_failed / past_due / unknown: recorded, grants nothing.
  return { ...base, type: 'unknown', sourceId: str(data.id) };
}

// ---------------------------------------------------------------------------
// Provider + webhook handler
// ---------------------------------------------------------------------------

export interface PaddleProviderOptions {
  apiKey: string;
  /**
   * Explicit, required: 'sandbox' | 'live'. Omitted or typo'd values
   * (as they arrive from config files/env) throw at construction —
   * environment selection never defaults to live (policy.design §2.8;
   * graduated pending truths 5-6).
   */
  environment: 'sandbox' | 'live';
  fetch?: FetchSeam;
}

export function createPaddleProvider(options: PaddleProviderOptions): CommerceProvider {
  if (!options.apiKey) {
    throw new CommerceError('paddle_api_key', 'Paddle provider requires an apiKey (fail closed)');
  }
  if (options.environment !== 'sandbox' && options.environment !== 'live') {
    throw new CommerceError(
      'paddle_environment',
      "Paddle provider requires explicit environment 'sandbox' | 'live' (fail closed; never defaults live)",
    );
  }
  const fetchSeam = options.fetch ?? defaultFetch();
  const baseUrl =
    options.environment === 'sandbox' ? 'https://sandbox-api.paddle.com' : 'https://api.paddle.com';
  const call = async (path: string, body: unknown): Promise<Obj> => {
    const res = await fetchSeam(`${baseUrl}${path}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${options.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
    });
    const json = obj(await res.json().catch(() => ({})));
    if (!res.ok) {
      throw new CommerceError('paddle_api_error', `Paddle API ${path} failed with ${res.status}`);
    }
    return obj(json.data);
  };
  return Object.freeze({
    id: 'paddle' as const,
    async createCheckout(request: CheckoutRequest): Promise<CheckoutResult> {
      if (!request.item.providerPriceId) {
        throw new CommerceError('catalog_unbound_price', `sku ${request.item.sku} has no Paddle price`);
      }
      // Server-created transaction: custom_data is set at creation
      // (snake_case in the API), never alongside transactionId later.
      const data = await call('/transactions', {
        items: [{ price_id: request.item.providerPriceId, quantity: request.quantity }],
        custom_data: { ...request.customData },
        ...(request.buyerEmail ? { customer: { email: request.buyerEmail } } : {}),
      });
      const transactionId = str(data.id);
      const checkoutUrl = str(obj(data.checkout).url);
      if (!transactionId) {
        throw new CommerceError('paddle_api_error', 'Paddle transaction response missing id');
      }
      return Object.freeze({
        provider: 'paddle' as const,
        transactionId,
        ...(checkoutUrl ? { checkoutUrl } : {}),
        clientConfig: Object.freeze({ transactionId }),
      });
    },
    async cancelSubscription(subscriptionId: string): Promise<void> {
      await call(`/subscriptions/${encodeURIComponent(subscriptionId)}/cancel`, {
        effective_from: 'next_billing_period',
      });
    },
    async refundPurchase(sourceId: string, amountMinor?: number): Promise<void> {
      await call('/adjustments', {
        action: 'refund',
        transaction_id: sourceId,
        reason: 'other',
        ...(amountMinor !== undefined ? { amount: String(amountMinor) } : {}),
      });
    },
  });
}

export interface PaddleWebhookOptions {
  /** Rotation list; any matching secret passes. Empty fails closed at boot. */
  secrets: readonly string[];
  store: CommerceStore;
  toleranceSec?: number;
  maxBodyBytes?: number;
  now?: () => number;
}

/**
 * Thin webhook fetch handler: raw body -> verify -> ledger -> 200.
 * Bad signature: 400, nothing stored. Duplicate event_id: 200,
 * no reprocessing (derivation is replay-safe regardless).
 */
export function paddleWebhookHandler(
  options: PaddleWebhookOptions,
): (request: Request) => Promise<Response> {
  if (!options.secrets.some((s) => s)) {
    throw new CommerceError('paddle_webhook_secrets', 'webhook secrets required (fail closed)');
  }
  const maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
  const now = options.now ?? (() => Date.now());
  return async (request: Request): Promise<Response> => {
    const capped = await readBodyCapped(request, maxBodyBytes);
    if (!capped.ok) {
      return Response.json({ error: 'body_too_large' }, { status: 413 });
    }
    const rawBody = capped.text;
    const verdict = await verifyPaddleSignature(
      rawBody,
      request.headers.get('paddle-signature'),
      options.secrets,
      { now: now(), toleranceSec: options.toleranceSec },
    );
    if (!verdict.ok) {
      return Response.json({ error: 'invalid_signature', reason: verdict.reason }, { status: 400 });
    }
    let payload: unknown;
    try {
      payload = JSON.parse(rawBody);
    } catch {
      return Response.json({ error: 'invalid_json' }, { status: 400 });
    }
    const event = normalizePaddleEvent(payload);
    if (!event.eventId) {
      return Response.json({ error: 'missing_event_id' }, { status: 400 });
    }
    const result = await options.store.appendEvent(event, now());
    return Response.json({ received: true, duplicate: result === 'duplicate' }, { status: 200 });
  };
}

/** Structural endGO app shape needed to mount the webhook. */
export interface MountableApp {
  end(
    path: string,
    handler: { POST: (ctx: { request: { raw: Request } }) => Promise<Response> },
  ): unknown;
}

export function mountPaddleWebhook(
  app: MountableApp,
  path: string,
  options: PaddleWebhookOptions,
): void {
  const handler = paddleWebhookHandler(options);
  // request.raw is the unadulterated Request; body accessors must not
  // consume/re-serialize before signature verification.
  app.end(path, { POST: ({ request }) => handler(request.raw) });
}

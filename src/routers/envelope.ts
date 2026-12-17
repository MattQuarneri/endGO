/**
 * Envelope Router (Unified Event Model §3, Thin Envelope Rule).
 *
 * The runtime inspects only the connection path and a lightweight routing
 * key extracted per SHAPE — never arbitrary business payloads. Resolution
 * order: fine-grained route (`/chat/send`) → lifecycle hook
 * (`/chat/$message`, `/chat/$connect`, `/chat/$disconnect`) → nearest
 * parent wildcard (`/chat/*`).
 */
import type { EnvelopeShape, EventKind } from '../types.js';

/** How an envelope route resolved. */
export type EnvelopeResolutionVia = 'fine' | 'lifecycle' | 'wildcard';

export interface EnvelopeResolution {
  /** Registered route pattern that matched. */
  readonly matched: string;
  readonly via: EnvelopeResolutionVia;
  /** Original routing key, preserved even when a hook/wildcard matched. */
  readonly routeKey: string;
}

/** Lifecycle hook segment for an event kind, if any. */
export function lifecycleHookFor(kind: EventKind): string | undefined {
  switch (kind) {
    case 'conn.open':
      return '$connect';
    case 'msg.received':
      return '$message';
    case 'conn.close':
      return '$disconnect';
    case 'http.request':
      return undefined;
  }
}

function normalizeRouteKey(routeKey: string): string {
  if (!routeKey.startsWith('/')) return `/${routeKey}`;
  return routeKey.length > 1 && routeKey.endsWith('/')
    ? routeKey.slice(0, -1)
    : routeKey;
}

/**
 * Resolves a routing key against registered envelope routes.
 * Pure function: shells own registration, policy, and dispatch.
 */
export function resolveEnvelopeRoute(
  routes: Iterable<string>,
  routeKey: string,
  kind: EventKind = 'msg.received'
): EnvelopeResolution | undefined {
  const registered = new Set<string>();
  for (const route of routes) registered.add(normalizeRouteKey(route));
  const key = normalizeRouteKey(routeKey);

  // 1. Fine-grained exact route.
  if (registered.has(key)) {
    return { matched: key, via: 'fine', routeKey: key };
  }

  const segments = key.split('/').filter(Boolean);

  // 2. Lifecycle hook at each ancestor, nearest first.
  const hook = lifecycleHookFor(kind);
  if (hook) {
    for (let depth = segments.length; depth >= 0; depth--) {
      const candidate = `/${[...segments.slice(0, depth), hook].join('/')}`;
      if (registered.has(candidate)) {
        return { matched: candidate, via: 'lifecycle', routeKey: key };
      }
    }
  }

  // 3. Nearest parent wildcard, then root wildcard.
  for (let depth = segments.length - 1; depth >= 0; depth--) {
    const candidate =
      depth === 0 ? '/*' : `/${segments.slice(0, depth).join('/')}/*`;
    if (registered.has(candidate)) {
      return { matched: candidate, via: 'wildcard', routeKey: key };
    }
  }
  return undefined;
}

/** Routing key extracted from an envelope per its SHAPE. */
export interface ExtractedRouteKey {
  readonly routeKey: string;
  /** Decoded logical input when the shape carries one (JSON-RPC params etc.). */
  readonly input?: unknown;
  /** Correlation id when the shape carries one. */
  readonly id?: string;
}

function tryParseJson(payload: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(payload));
  } catch {
    return undefined;
  }
}

/**
 * Extracts the routing key from a logical message per SHAPE (Thin Envelope
 * Rule). `fallbackPath` is the connection/HTTP path.
 *
 * - `vendor:endgo-v1`: JSON frame `{ routeKey|op|method, input|params, id }`,
 *   else the fallback path.
 * - `std:json-rpc`: `method` (dotted methods map to `/a/b`), `params`, `id`.
 * - `std:cloudevents`: `type` (dotted types map to `/a/b`), `data`, `id`.
 * - `std:http-v1`: the HTTP path itself.
 */
export function extractRouteKey(
  shape: EnvelopeShape,
  payload: Uint8Array,
  fallbackPath: string
): ExtractedRouteKey {
  const fallback = normalizeRouteKey(fallbackPath || '/');
  if (shape === 'std:http-v1' || payload.length === 0) {
    return { routeKey: fallback };
  }
  const parsed = tryParseJson(payload);
  if (!parsed || typeof parsed !== 'object') return { routeKey: fallback };
  const record = parsed as Record<string, unknown>;

  if (shape === 'std:json-rpc') {
    const method = typeof record.method === 'string' ? record.method : undefined;
    return {
      routeKey: method
        ? normalizeRouteKey(
            method.startsWith('/') ? method : `/${method.replaceAll('.', '/')}`
          )
        : fallback,
      input: record.params,
      id:
        record.id !== undefined && record.id !== null
          ? String(record.id)
          : undefined,
    };
  }
  if (shape === 'std:cloudevents') {
    const type = typeof record.type === 'string' ? record.type : undefined;
    return {
      routeKey: type
        ? normalizeRouteKey(
            type.startsWith('/') ? type : `/${type.replaceAll('.', '/')}`
          )
        : fallback,
      input: record.data,
      id: typeof record.id === 'string' ? record.id : undefined,
    };
  }
  // vendor:endgo-v1
  const key =
    typeof record.routeKey === 'string'
      ? record.routeKey
      : typeof record.op === 'string'
        ? record.op
        : typeof record.method === 'string'
          ? record.method
          : undefined;
  return {
    routeKey: key ? normalizeRouteKey(key) : fallback,
    input: record.input ?? record.params,
    id:
      record.id !== undefined && record.id !== null
        ? String(record.id)
        : undefined,
  };
}

/**
 * Stateful envelope router: register handlers by route pattern, resolve
 * events by the Thin Envelope Rule. Policy evaluation stays with the shell
 * (accessControl) between resolution and invocation.
 */
export class EnvelopeRouter<THandler> {
  private readonly handlers = new Map<string, THandler>();

  register(route: string, handler: THandler): this {
    this.handlers.set(normalizeRouteKey(route), handler);
    return this;
  }

  unregister(route: string): boolean {
    return this.handlers.delete(normalizeRouteKey(route));
  }

  routes(): string[] {
    return [...this.handlers.keys()];
  }

  resolve(
    routeKey: string,
    kind: EventKind = 'msg.received'
  ): (EnvelopeResolution & { handler: THandler }) | undefined {
    const resolution = resolveEnvelopeRoute(this.handlers.keys(), routeKey, kind);
    if (!resolution) return undefined;
    return { ...resolution, handler: this.handlers.get(resolution.matched)! };
  }
}

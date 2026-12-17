/**
 * Effect constructors and the atomic effect executor (Unified Event Model).
 *
 * ACTOR_EVT_SRV handlers return declarative `Effect` intents instead of
 * mutating sockets; the shell validates the whole batch, then applies it in
 * order. The first `reply` fulfills a unary response; `emit` pushes to a
 * connection/session/topic via the sink; `setSession` patches durable
 * session state; `close` terminates the connection/stream after any
 * preceding reply has been delivered.
 */
import type { Effect, EmitTarget, ReplyHeaders } from './types.js';

/** Reply to the originating caller/request. */
export function reply<TOutput>(
  payload: TOutput,
  init?: { status?: number; headers?: ReplyHeaders }
): Effect<TOutput> {
  return { kind: 'reply', payload, ...init };
}

/** Push a payload to another connection, session, or topic. */
export function emit(target: EmitTarget, payload: unknown): Effect {
  return { kind: 'emit', target, payload };
}

/** Patch durable session state held by the runtime. */
export function setSession(
  patch: Readonly<Record<string, unknown>>
): Effect {
  return { kind: 'setSession', patch };
}

/** Cleanly terminate the connection or stream with code/reason. */
export function close(code: number, reason?: string): Effect {
  return { kind: 'close', code, reason };
}

/** Type guard for effect values. */
export function isEffect(value: unknown): value is Effect {
  if (!value || typeof value !== 'object') return false;
  const kind = (value as { kind?: unknown }).kind;
  return (
    kind === 'reply' || kind === 'emit' || kind === 'setSession' || kind === 'close'
  );
}

/** Normalizes a handler return value into an effect array. */
export function normalizeEffects<TOutput>(
  out:
    | Effect<TOutput>
    | readonly Effect<TOutput>[]
    | void
    | null
    | undefined
): readonly Effect<TOutput>[] {
  if (out === undefined || out === null) return [];
  return Array.isArray(out) ? out : [out as Effect<TOutput>];
}

/**
 * Host sink the shell provides to execute non-reply effects. All methods are
 * optional; an effect whose sink method is absent is recorded in the
 * execution result instead of being silently dropped.
 */
export interface EffectSink {
  emit?(target: EmitTarget, payload: unknown): void | Promise<void>;
  setSession?(patch: Readonly<Record<string, unknown>>): void | Promise<void>;
  close?(code: number, reason?: string): void | Promise<void>;
}

/** Outcome of executing one effect batch. */
export interface EffectExecution {
  /** First reply effect, if any (fulfills a unary response). */
  readonly reply?: Extract<Effect, { kind: 'reply' }>;
  /** Close effect, if any (applied after reply delivery). */
  readonly close?: Extract<Effect, { kind: 'close' }>;
  /** Emit effects applied (or recorded when no sink method exists). */
  readonly emitted: readonly Extract<Effect, { kind: 'emit' }>[];
  /** Session patches applied, in order. */
  readonly sessionPatches: readonly Readonly<Record<string, unknown>>[];
}

function validateEffect(effect: Effect): void {
  switch (effect.kind) {
    case 'reply':
      return;
    case 'emit': {
      const t = effect.target;
      if (!t || (t.type !== 'connection' && t.type !== 'session' && t.type !== 'topic')) {
        throw new TypeError('emit effect target must be connection, session, or topic');
      }
      const key = t.type === 'topic' ? t.name : t.id;
      if (typeof key !== 'string' || key.length === 0) {
        throw new TypeError('emit effect target requires a non-empty id/name');
      }
      return;
    }
    case 'setSession':
      if (!effect.patch || typeof effect.patch !== 'object') {
        throw new TypeError('setSession effect requires a patch object');
      }
      return;
    case 'close':
      if (!Number.isInteger(effect.code)) {
        throw new TypeError('close effect requires an integer code');
      }
      return;
    default:
      throw new TypeError(
        `Unknown effect kind: ${String((effect as { kind?: unknown }).kind)}`
      );
  }
}

/**
 * Executes an effect batch atomically from the caller's perspective: every
 * effect is validated before any is applied, then effects apply in order.
 * Returns the first reply / close plus what was emitted/patched so unary
 * shells can build a Response and stream shells can frame messages.
 */
export async function executeEffects(
  effects: readonly Effect[],
  sink: EffectSink = {}
): Promise<EffectExecution> {
  for (const effect of effects) validateEffect(effect);

  let replyEffect: Extract<Effect, { kind: 'reply' }> | undefined;
  let closeEffect: Extract<Effect, { kind: 'close' }> | undefined;
  const emitted: Extract<Effect, { kind: 'emit' }>[] = [];
  const sessionPatches: Readonly<Record<string, unknown>>[] = [];

  for (const effect of effects) {
    switch (effect.kind) {
      case 'reply':
        // First reply wins for unary fulfillment; later replies are the
        // shell's fan-out concern and are not executed here.
        if (!replyEffect) replyEffect = effect;
        break;
      case 'emit':
        emitted.push(effect);
        await sink.emit?.(effect.target, effect.payload);
        break;
      case 'setSession':
        sessionPatches.push(effect.patch);
        await sink.setSession?.(effect.patch);
        break;
      case 'close':
        if (!closeEffect) closeEffect = effect;
        break;
    }
  }
  // Close applies after reply/emit delivery.
  if (closeEffect) await sink.close?.(closeEffect.code, closeEffect.reason);

  return { reply: replyEffect, close: closeEffect, emitted, sessionPatches };
}

/**
 * Encodes a reply payload into a Web Standard Response:
 * Response passthrough, Uint8Array bytes, string text, otherwise JSON.
 */
export function effectReplyToResponse(
  effect: Extract<Effect, { kind: 'reply' }> | undefined,
  closeEffect?: Extract<Effect, { kind: 'close' }>
): Response {
  const extra = new Headers();
  if (closeEffect) {
    extra.set('x-endgo-close-code', String(closeEffect.code));
    if (closeEffect.reason) extra.set('x-endgo-close-reason', closeEffect.reason);
  }
  if (!effect) {
    return new Response(null, { status: 204, headers: extra });
  }
  const { payload, status = 200, headers } = effect;
  const merged = new Headers(headers as HeadersInit | undefined);
  for (const [k, v] of extra.entries()) merged.set(k, v);

  if (payload instanceof Response) {
    const out = new Headers(payload.headers);
    for (const [k, v] of merged.entries()) out.set(k, v);
    return new Response(payload.body, {
      status: effect.status ?? payload.status,
      headers: out,
    });
  }
  if (payload instanceof Uint8Array) {
    return new Response(payload as BodyInit, { status, headers: merged });
  }
  if (typeof payload === 'string') {
    if (!merged.has('content-type')) {
      merged.set('content-type', 'text/plain; charset=utf-8');
    }
    return new Response(payload, { status, headers: merged });
  }
  if (payload === undefined || payload === null) {
    return new Response(null, { status: effect.status ?? 204, headers: merged });
  }
  if (!merged.has('content-type')) {
    merged.set('content-type', 'application/json');
  }
  return new Response(JSON.stringify(payload), { status, headers: merged });
}

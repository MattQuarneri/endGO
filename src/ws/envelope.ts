/**
 * WebSocket frame envelope codec (`vendor:endgo-v1` default shape).
 *
 * Multiplexed frames are JSON text tagged `{ id, routeKey, shape, payload }`
 * (Unified Event Model §3.2). Binary payloads ride base64 with
 * `encoding: 'base64'`; logical JSON input rides `input`. The codec is
 * injectable — hosts may negotiate `std:json-rpc` / `std:cloudevents`
 * framing instead; routing-key extraction for those shapes lives in
 * `src/routers/envelope.ts`.
 */
import type { EnvelopeShape, EventKind } from '../types.js';

/** One multiplexed frame on a WebSocket connection. */
export interface WsFrame {
  readonly id?: string;
  readonly routeKey?: string;
  readonly shape?: EnvelopeShape;
  readonly kind?: EventKind;
  /** Logical JSON input (preferred for RPC-shaped messages). */
  readonly input?: unknown;
  /** Text payload, or base64 when `encoding === 'base64'`. */
  readonly payload?: string;
  readonly encoding?: 'text' | 'base64';
  readonly headers?: Readonly<Record<string, string>>;
  /** Reply/error/promotion frames. */
  readonly type?: 'reply' | 'emit' | 'error' | 'promote' | 'close';
  readonly error?: { readonly code: string; readonly message: string };
  readonly reason?: string;
  readonly code?: number;
}

/** Injectable frame codec seam. */
export interface WsFrameCodec {
  encode(frame: WsFrame): string;
  decode(data: string | Uint8Array): WsFrame;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function base64ToBytes(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

/** Default `vendor:endgo-v1` JSON frame codec. */
export const vendorEndgoFrameCodec: WsFrameCodec = {
  encode: (frame) => JSON.stringify(frame),
  decode: (data) => {
    const text =
      typeof data === 'string' ? data : new TextDecoder().decode(data);
    const parsed = JSON.parse(text) as WsFrame;
    if (!parsed || typeof parsed !== 'object') {
      throw new TypeError('WebSocket frame must be a JSON object');
    }
    return parsed;
  },
};

/** Payload bytes carried by a frame (input JSON, text, or base64). */
export function framePayloadBytes(frame: WsFrame): Uint8Array {
  if (frame.payload !== undefined) {
    return frame.encoding === 'base64'
      ? base64ToBytes(frame.payload)
      : new TextEncoder().encode(frame.payload);
  }
  if (frame.input !== undefined) {
    return new TextEncoder().encode(JSON.stringify(frame.input));
  }
  return new Uint8Array();
}

/** Builds a reply frame for an effect payload. */
export function replyFrame(id: string | undefined, payload: unknown): WsFrame {
  if (payload instanceof Uint8Array) {
    return {
      id,
      type: 'reply',
      payload: bytesToBase64(payload),
      encoding: 'base64',
    };
  }
  if (typeof payload === 'string') {
    return { id, type: 'reply', payload, encoding: 'text' };
  }
  return { id, type: 'reply', input: payload ?? null };
}

/** Builds an error frame (structured error codes for RPC clients). */
export function errorFrame(
  id: string | undefined,
  code: string,
  message: string
): WsFrame {
  return { id, type: 'error', error: { code, message } };
}

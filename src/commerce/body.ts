/**
 * Capped request-body reading for commerce/EandE endpoints.
 *
 * The cap is enforced before and during the read — a declared
 * Content-Length over the cap is refused without reading, and a
 * streamed body is aborted as soon as it exceeds the cap — so an
 * oversized body is never fully buffered first and measured after.
 */

export type CappedBody =
  | { ok: true; text: string }
  | { ok: false; reason: 'body_too_large' };

export async function readBodyCapped(
  request: Request,
  maxBytes: number,
): Promise<CappedBody> {
  const declared = request.headers.get('content-length');
  if (declared !== null) {
    const length = Number(declared);
    if (Number.isFinite(length) && length > maxBytes) {
      return { ok: false, reason: 'body_too_large' };
    }
  }
  const body = request.body;
  if (!body || typeof body.getReader !== 'function') {
    // Structural fallback (no stream exposed): still cap the result.
    const text = await request.text();
    return new TextEncoder().encode(text).length > maxBytes
      ? { ok: false, reason: 'body_too_large' }
      : { ok: true, text };
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, reason: 'body_too_large' };
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, text: new TextDecoder().decode(merged) };
}

/**
 * Minimal JWT (JWS compact) over WebCrypto. Zero-dependency.
 * Mint narrow (EdDSA only, Call 4); verify by plane: EdDSA + ES256
 * against allowlisted issuer keys. HS256/none are never accepted.
 */

export type VerifyAlg = 'EdDSA' | 'ES256';

export function b64urlEncode(data: Uint8Array | string): string {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(s: string): Uint8Array {
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export interface JwtHeader {
  alg: string;
  kid?: string;
  typ?: string;
}

export function parseJwt(token: string): { header: JwtHeader; payload: Record<string, unknown>; signingInput: string; signature: Uint8Array } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[0])));
    const payload = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])));
    if (typeof header !== 'object' || header === null || typeof payload !== 'object' || payload === null) return null;
    return { header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: b64urlDecode(parts[2]) };
  } catch {
    return null;
  }
}

export async function signEdDSA(header: JwtHeader, payload: Record<string, unknown>, key: CryptoKey): Promise<string> {
  const input = `${b64urlEncode(JSON.stringify({ ...header, alg: 'EdDSA' }))}.${b64urlEncode(JSON.stringify(payload))}`;
  const sig = await crypto.subtle.sign('Ed25519', key, new TextEncoder().encode(input));
  return `${input}.${b64urlEncode(new Uint8Array(sig))}`;
}

/** Verify signature for an allowlisted alg. Returns false on any mismatch. */
export async function verifySignature(alg: VerifyAlg, key: CryptoKey, signingInput: string, signature: Uint8Array): Promise<boolean> {
  try {
    const data = new TextEncoder().encode(signingInput);
    if (alg === 'EdDSA') return await crypto.subtle.verify('Ed25519', key, signature as BufferSource, data);
    return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, key, signature as BufferSource, data);
  } catch {
    return false;
  }
}

export async function importJwk(jwk: Record<string, unknown>): Promise<{ key: CryptoKey; alg: VerifyAlg } | null> {
  try {
    if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') {
      return { key: await crypto.subtle.importKey('jwk', jwk as JsonWebKey, 'Ed25519', true, ['verify']), alg: 'EdDSA' };
    }
    if (jwk.kty === 'EC' && jwk.crv === 'P-256') {
      return { key: await crypto.subtle.importKey('jwk', jwk as JsonWebKey, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']), alg: 'ES256' };
    }
    return null;
  } catch {
    return null;
  }
}

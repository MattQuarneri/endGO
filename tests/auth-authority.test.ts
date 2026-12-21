import { describe, expect, test } from 'bun:test';
import { LocalAuthAuthority, MemoryAuthorityStore, IssuanceError } from '../src/auth/index.js';
import { b64urlEncode } from '../src/auth/jwt.js';

const AUD = 'https://api.example.com';
let clock = Date.parse('2026-12-21T12:00:00Z');
const now = () => clock;

async function makeAuthority(kinds: ('visitor' | 'user' | 'service')[] = ['visitor', 'user', 'service']) {
  const store = new MemoryAuthorityStore();
  const auth = await new LocalAuthAuthority({ issuer: 'https://auth.example.com', kinds, store, now }).init();
  return { auth, store };
}

describe('conf-authority-local', () => {
  test('issue/verify roundtrip with principal + claims', async () => {
    const { auth } = await makeAuthority();
    const { token, jti } = await auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 600, claims: { roles: ['member'] }, heldRoles: ['member'] });
    const r = await auth.verify(token, AUD);
    expect(r.state).toBe('authenticated');
    if (r.state === 'authenticated') {
      expect(r.principal).toEqual({ kind: 'user', id: 'u1' });
      expect(r.claims.jti).toBe(jti);
      expect(r.claims.roles).toEqual(['member']);
      expect(r.claims.typ).toBe('endgo-user');
    }
  });

  test('jwks publishes key; kid rotation keeps live tokens valid', async () => {
    const { auth } = await makeAuthority();
    const { token } = await auth.issue({ kind: 'service', principalId: 'svc1', audience: AUD, ttlSeconds: 600 });
    await auth.rotate();
    const jwks = await auth.jwks();
    expect(jwks.keys.length).toBe(2);
    expect((await auth.verify(token, AUD)).state).toBe('authenticated');
    const fresh = await auth.issue({ kind: 'service', principalId: 'svc1', audience: AUD, ttlSeconds: 600 });
    expect((await auth.verify(fresh.token, AUD)).state).toBe('authenticated');
  });

  test('wrong audience / expired rejected', async () => {
    const { auth } = await makeAuthority();
    const { token } = await auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60 });
    expect((await auth.verify(token, 'https://other.example.com')).state).toBe('invalid');
    clock += 200_000;
    expect((await auth.verify(token, AUD)).state).toBe('invalid');
    clock -= 200_000;
  });

  test('ttl beyond policy refused', async () => {
    const { auth } = await makeAuthority();
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 99999 })).rejects.toThrow(IssuanceError);
  });
});

describe('sec-issuer-kind', () => {
  test('visitor issuer cannot mint user', async () => {
    const { auth } = await makeAuthority(['visitor']);
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60 })).rejects.toThrow(/not authorized to mint kind 'user'/);
  });

  test('token claiming user kind from visitor issuer rejected at verify', async () => {
    // Mint with full authority, verify with visitor-only authority sharing issuer name but different keys -> bad signature/kid.
    // Stronger: same authority reconfigured kinds is not possible; assert verify-side check via external issuer below.
    const store = new MemoryAuthorityStore();
    const full = await new LocalAuthAuthority({ issuer: 'https://auth.example.com', kinds: ['visitor', 'user'], store, now }).init();
    const { token } = await full.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60 });
    const visitorOnly = await new LocalAuthAuthority({ issuer: 'https://visitor.example.com', kinds: ['visitor'], now,
      externalIssuers: [{ iss: 'https://auth.example.com', kinds: ['visitor'], algs: ['EdDSA'], keys: (await full.jwks()).keys }] }).init();
    const r = await visitorOnly.verify(token, AUD);
    expect(r.state).toBe('invalid');
    if (r.state === 'invalid') expect(r.reason).toMatch(/not authorized for kind 'user'/);
  });
});

describe('sec-alg-confusion', () => {
  test('none and HS256 tokens rejected', async () => {
    const { auth } = await makeAuthority();
    const payload = { iss: 'https://auth.example.com', sub: 'u1', aud: AUD, kind: 'user', typ: 'endgo-user', exp: 9999999999, jti: 'x' };
    for (const alg of ['none', 'HS256', 'RS256']) {
      const t = `${b64urlEncode(JSON.stringify({ alg, typ: 'JWT' }))}.${b64urlEncode(JSON.stringify(payload))}.`;
      expect((await auth.verify(t, AUD)).state).toBe('invalid');
    }
  });

  test('ES256 accepted only from allowlisted external issuer', async () => {
    const pair = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
    const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as unknown as Record<string, unknown>;
    const nowSec = Math.floor(clock / 1000);
    const payload = { iss: 'https://idp.example.com', sub: 'ext1', aud: AUD, kind: 'user', typ: 'endgo-user', roles: [], iat: nowSec, nbf: nowSec, exp: nowSec + 600, jti: 'ext-jti' };
    const input = `${b64urlEncode(JSON.stringify({ alg: 'ES256', kid: 'k1', typ: 'JWT' }))}.${b64urlEncode(JSON.stringify(payload))}`;
    const sig = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, pair.privateKey, new TextEncoder().encode(input));
    const token = `${input}.${b64urlEncode(new Uint8Array(sig))}`;

    const trusting = await new LocalAuthAuthority({ issuer: 'https://auth.example.com', kinds: ['visitor'], now,
      externalIssuers: [{ iss: 'https://idp.example.com', kinds: ['user'], algs: ['ES256'], keys: [{ ...jwk, kid: 'k1' }] }] }).init();
    expect((await trusting.verify(token, AUD)).state).toBe('authenticated');

    const { auth: notTrusting } = await makeAuthority();
    expect((await notTrusting.verify(token, AUD)).state).toBe('invalid');
  });
});

describe('sec-forged-jwt', () => {
  test('tampered payload rejected as invalid, never downgraded', async () => {
    const { auth } = await makeAuthority();
    const { token } = await auth.issue({ kind: 'visitor', principalId: 'v1', audience: AUD, ttlSeconds: 600 });
    const [h, , s] = token.split('.');
    const nowSec = Math.floor(clock / 1000);
    const forgedPayload = b64urlEncode(JSON.stringify({ iss: 'https://auth.example.com', sub: 'v1', aud: AUD, kind: 'user', typ: 'endgo-user', roles: ['admin'], iat: nowSec, nbf: nowSec, exp: nowSec + 600, jti: 'forged' }));
    const r = await auth.verify(`${h}.${forgedPayload}.${s}`, AUD);
    expect(r.state).toBe('invalid');
  });
});

describe('sec-revoked-token', () => {
  test('revoked user token rejected; revokePrincipal kills earlier tokens', async () => {
    const { auth } = await makeAuthority();
    const a = await auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 600 });
    await auth.revoke(a.jti, 'sign-out', 'u1');
    expect((await auth.verify(a.token, AUD)).state).toBe('invalid');

    const b = await auth.issue({ kind: 'service', principalId: 'svc1', audience: AUD, ttlSeconds: 600 });
    clock += 1000;
    await auth.revokePrincipal('svc1', 'key compromise');
    expect((await auth.verify(b.token, AUD)).state).toBe('invalid');
    clock -= 1000;
  });

  test('visitor JWT is ttl-only (revocation not checked, Call 3)', async () => {
    const { auth } = await makeAuthority();
    const v = await auth.issue({ kind: 'visitor', principalId: 'v1', audience: AUD, ttlSeconds: 600 });
    await auth.revoke(v.jti, 'retire', 'v1');
    expect((await auth.verify(v.token, AUD)).state).toBe('authenticated');
  });
});

describe('sec-issuance-policy-audit', () => {
  test('issue refuses unheld roles', async () => {
    const { auth } = await makeAuthority();
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60, claims: { roles: ['admin'] }, heldRoles: ['member'] }))
      .rejects.toThrow(/does not hold role/);
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60, claims: { roles: ['admin'] } }))
      .rejects.toThrow(/does not hold role/);
  });

  test('issuance + revocation records searchable by principal', async () => {
    const { auth, store } = await makeAuthority();
    const { jti } = await auth.issue({ kind: 'user', principalId: 'u9', audience: AUD, ttlSeconds: 60 });
    await auth.revoke(jti, 'test', 'u9');
    const records = await store.auditFor('u9');
    expect(records.map((r) => r.type)).toEqual(['issuance', 'revocation']);
    expect(records[0].jti).toBe(jti);
  });
});

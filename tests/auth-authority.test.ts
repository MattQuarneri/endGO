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

  test('issue refuses unheld permissions', async () => {
    const { auth } = await makeAuthority();
    // The probe: permissions previously minted unchecked.
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60, claims: { permissions: ['admin:all'] }, heldPermissions: ['notes:read'] }))
      .rejects.toThrow(/does not hold permission\(s\) admin:all/);
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60, claims: { permissions: ['admin:all'] } }))
      .rejects.toThrow(/does not hold permission/);
    // heldRoles does not substitute for heldPermissions.
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60, claims: { permissions: ['notes:read'] }, heldRoles: ['notes:read'] }))
      .rejects.toThrow(/does not hold permission/);
  });

  test('held permission mints and verifies', async () => {
    const { auth, store } = await makeAuthority();
    const { token } = await auth.issue({
      kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60,
      claims: { roles: ['member'], permissions: ['notes:read'] },
      heldRoles: ['member'], heldPermissions: ['notes:read', 'notes:write'],
    });
    const r = await auth.verify(token, AUD);
    expect(r.state).toBe('authenticated');
    if (r.state === 'authenticated') expect(r.claims.permissions).toEqual(['notes:read']);
    const [rec] = await store.auditFor('u1');
    expect(rec.permissions).toEqual(['notes:read']);
  });

  test('permission escalation refused even when role + some permissions held', async () => {
    const { auth } = await makeAuthority();
    // Analog of the unheld-role test: one extra permission beyond held
    // refuses the whole issuance, naming the unheld grant.
    await expect(auth.issue({
      kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60,
      claims: { roles: ['member'], permissions: ['notes:read', 'admin:all'] },
      heldRoles: ['member'], heldPermissions: ['notes:read'],
    })).rejects.toThrow(/does not hold permission\(s\) admin:all/);
    // Service kind is gated the same way.
    await expect(auth.issue({ kind: 'service', principalId: 'svc1', audience: AUD, ttlSeconds: 60, claims: { permissions: ['admin:all'] } }))
      .rejects.toThrow(/does not hold permission/);
  });

  test('malformed heldPermissions refused (fail closed)', async () => {
    const { auth } = await makeAuthority();
    // A bare string would Set-iterate into characters; non-strings and
    // non-arrays must refuse with IssuanceError, never mint or throw raw.
    for (const bad of ['notes:read', [123], [null], null, {}, 42]) {
      await expect(auth.issue({
        kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60,
        claims: { permissions: ['notes:read'] }, heldPermissions: bad as never,
      })).rejects.toThrow(/heldPermissions must be an array of strings/);
    }
    // Malformed heldPermissions refuses even when minting no permissions.
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60, heldPermissions: 'notes:read' as never }))
      .rejects.toThrow(IssuanceError);
    // heldRoles gets the same fail-closed validation.
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60, claims: { roles: ['a'] }, heldRoles: 'admin' as never }))
      .rejects.toThrow(/heldRoles must be an array of strings/);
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

import { signEdDSA } from '../src/auth/jwt.js';
import { AuthConfigError } from '../src/auth/index.js';

/** External Ed25519 issuer harness: valid signatures over arbitrary payloads. */
async function externalHarness(kinds: ('visitor' | 'user' | 'service')[] = ['visitor', 'user', 'service']) {
  const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
  const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as unknown as Record<string, unknown>;
  const auth = await new LocalAuthAuthority({
    issuer: 'https://auth.example.com', kinds: ['visitor'], now,
    externalIssuers: [{ iss: 'https://ext.example.com', kinds, algs: ['EdDSA'], keys: [{ ...jwk, kid: 'ext1' }] }],
  }).init();
  const sign = (payload: Record<string, unknown>) =>
    signEdDSA({ alg: 'EdDSA', kid: 'ext1', typ: 'JWT' }, payload, pair.privateKey);
  const base = () => {
    const s = Math.floor(clock / 1000);
    return { iss: 'https://ext.example.com', sub: 'u1', aud: AUD, kind: 'user', typ: 'endgo-user', roles: [], permissions: [], iat: s, nbf: s, exp: s + 600, jti: 'j1' };
  };
  return { auth, sign, base, pair };
}

describe('wave1-review auth1 aliasing', () => {
  test('mutating returned JWKS does not forge own-issuer tokens', async () => {
    const { auth } = await makeAuthority();
    const attacker = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const attackerJwk = (await crypto.subtle.exportKey('jwk', attacker.publicKey)) as unknown as Record<string, unknown>;
    const jwks = await auth.jwks();
    const kid = jwks.keys[0].kid as string;
    jwks.keys[0].x = attackerJwk.x; // the probe: swap x under original kid
    const s = Math.floor(clock / 1000);
    const forged = await signEdDSA({ alg: 'EdDSA', kid, typ: 'JWT' },
      { iss: 'https://auth.example.com', sub: 'admin', aud: AUD, kind: 'user', typ: 'endgo-user', roles: ['admin'], iat: s, nbf: s, exp: s + 600, jti: 'forged' },
      attacker.privateKey);
    expect((await auth.verify(forged, AUD)).state).toBe('invalid');
    // And the real JWKS is unaffected on re-read.
    expect((await auth.jwks()).keys[0].x).not.toBe(attackerJwk.x);
  });

  test('mutating opts.kinds after construction does not widen minting', async () => {
    const kinds: ('visitor' | 'user')[] = ['visitor'];
    const auth = await new LocalAuthAuthority({ issuer: 'https://auth.example.com', kinds, now }).init();
    kinds.push('user');
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60 }))
      .rejects.toThrow(/not authorized to mint kind 'user'/);
  });

  test('audit records are copies in and out', async () => {
    const { auth, store } = await makeAuthority();
    await auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60 });
    const recs = await store.auditFor('u1');
    recs[0].principalId = 'someone-else';
    expect((await store.auditFor('u1')).length).toBe(1);
    expect((await store.auditFor('someone-else')).length).toBe(0);
  });
});

describe('wave1-review auth2 claim types / revocation bypass', () => {
  test('malformed sub/jti/iat/nbf/exp reject despite valid signature', async () => {
    const { auth, sign, base } = await externalHarness();
    const variants: Record<string, unknown>[] = [
      { ...base(), sub: 123 }, { ...base(), jti: 456 },
      { ...base(), iat: 'now' }, { ...base(), nbf: 'soon' },
      { ...base(), exp: 'later' }, { ...base(), sub: '' }, { ...base(), jti: '' },
    ];
    const noIat = base(); delete (noIat as Record<string, unknown>).iat; variants.push(noIat);
    for (const v of variants) {
      expect((await auth.verify(await sign(v), AUD)).state).toBe('invalid');
    }
    expect((await auth.verify(await sign(base()), AUD)).state).toBe('authenticated');
  });

  test('revoke/revokePrincipal cannot be dodged by claim types', async () => {
    const { auth, sign, base } = await externalHarness();
    await auth.revoke('j1', 'test', 'u1');
    await auth.revokePrincipal('u1', 'test');
    // String iat previously skipped principal revocation; numeric sub/jti
    // survived both. All must now reject (malformed or revoked).
    for (const v of [{ ...base(), iat: 'x' }, { ...base(), sub: 123 }, { ...base(), jti: 456 }, base()]) {
      expect((await auth.verify(await sign(v), AUD)).state).toBe('invalid');
    }
  });

  test('issue validates principalId/audience/ttl types', async () => {
    const { auth } = await makeAuthority();
    await expect(auth.issue({ kind: 'user', principalId: 123 as never, audience: AUD, ttlSeconds: 60 })).rejects.toThrow(IssuanceError);
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: '', ttlSeconds: 60 })).rejects.toThrow(IssuanceError);
    await expect(auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: NaN })).rejects.toThrow(IssuanceError);
  });

  test('verify never throws on non-string / oversized input; audience required', async () => {
    const { auth } = await makeAuthority();
    const { token } = await auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60 });
    expect((await auth.verify(undefined as never, AUD)).state).toBe('invalid');
    expect((await auth.verify('x'.repeat(100_000), AUD)).state).toBe('invalid');
    expect((await auth.verify(token, '')).state).toBe('invalid');
    expect((await auth.verify(token, undefined as never)).state).toBe('invalid');
  });
});

describe('wave1-review auth3 lifetime bound + key retirement', () => {
  test('external 10-year token rejected at verify', async () => {
    const { auth, sign, base } = await externalHarness();
    const s = Math.floor(clock / 1000);
    const long = { ...base(), exp: s + 10 * 365 * 24 * 3600 };
    const r = await auth.verify(await sign(long), AUD);
    expect(r.state).toBe('invalid');
    if (r.state === 'invalid') expect(r.reason).toMatch(/lifetime exceeds/);
  });

  test('future iat rejected', async () => {
    const { auth, sign, base } = await externalHarness();
    const s = Math.floor(clock / 1000);
    const future = { ...base(), iat: s + 3600, nbf: s, exp: s + 4200 };
    expect((await auth.verify(await sign(future), AUD)).state).toBe('invalid');
  });

  test('rotated key retires after grace window; JWKS drops it', async () => {
    const auth = await new LocalAuthAuthority({
      issuer: 'https://auth.example.com', kinds: ['user'], now, keyGraceSeconds: 120,
    }).init();
    const { token } = await auth.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 600 });
    await auth.rotate();
    expect((await auth.jwks()).keys.length).toBe(2);
    expect((await auth.verify(token, AUD)).state).toBe('authenticated'); // within grace
    clock += 121_000;
    try {
      expect((await auth.verify(token, AUD)).state).toBe('invalid'); // retired
      expect((await auth.jwks()).keys.length).toBe(1);
    } finally { clock -= 121_000; }
  });
});

describe('wave1-review auth4 boot config validation', () => {
  test('NaN skew / NaN ttl / bad kinds fail closed at construction', () => {
    const mk = (o: Record<string, unknown>) => () =>
      new LocalAuthAuthority({ issuer: 'https://auth.example.com', kinds: ['user'], now, ...o } as never);
    expect(mk({ clockSkewSeconds: NaN })).toThrow(AuthConfigError);
    expect(mk({ clockSkewSeconds: -1 })).toThrow(/Manifesting the intention/);
    expect(mk({ maxTtlSeconds: { user: NaN } })).toThrow(AuthConfigError);
    expect(mk({ maxTtlSeconds: { user: Infinity } })).toThrow(AuthConfigError);
    expect(mk({ keyGraceSeconds: NaN })).toThrow(AuthConfigError);
    expect(mk({ kinds: [] })).toThrow(AuthConfigError);
    expect(mk({ kinds: ['admin'] })).toThrow(AuthConfigError);
    expect(mk({ issuer: '' })).toThrow(AuthConfigError);
    expect(mk({ externalIssuers: [{ iss: 'https://x', kinds: [], algs: ['EdDSA'], keys: [{}] }] })).toThrow(AuthConfigError);
  });
});

describe('wave1-review auth5 kind/role binding + audit grant', () => {
  test('visitor issuance with roles/permissions refused', async () => {
    const { auth } = await makeAuthority();
    await expect(auth.issue({ kind: 'visitor', principalId: 'v1', audience: AUD, ttlSeconds: 60, claims: { roles: ['admin'] }, heldRoles: ['admin'] }))
      .rejects.toThrow(/visitor credentials cannot carry/);
    await expect(auth.issue({ kind: 'visitor', principalId: 'v1', audience: AUD, ttlSeconds: 60, claims: { permissions: ['*'] } }))
      .rejects.toThrow(/visitor credentials cannot carry/);
  });

  test('external visitor token with admin roles rejected at verify', async () => {
    const { auth, sign, base } = await externalHarness(['visitor']);
    const v = { ...base(), kind: 'visitor', typ: 'endgo-visitor', roles: ['admin'], permissions: ['*'] };
    expect((await auth.verify(await sign(v), AUD)).state).toBe('invalid');
  });

  test('extra claims stripped at issue and verify', async () => {
    const { auth } = await makeAuthority();
    const { token } = await auth.issue({
      kind: 'visitor', principalId: 'v1', audience: AUD, ttlSeconds: 60,
      claims: { principal: { kind: 'user', id: 'admin' }, admin: true } as never,
    });
    const r = await auth.verify(token, AUD);
    expect(r.state).toBe('authenticated');
    if (r.state === 'authenticated') {
      expect(r.principal).toEqual({ kind: 'visitor', id: 'v1' });
      expect((r.claims as Record<string, unknown>).admin).toBeUndefined();
      expect((r.claims as Record<string, unknown>).principal).toBeUndefined();
    }
  });

  test('issuance audit records the grant', async () => {
    const { auth, store } = await makeAuthority();
    await auth.issue({ kind: 'user', principalId: 'u7', audience: AUD, ttlSeconds: 60, claims: { roles: ['member'], permissions: ['notes:read'] }, heldRoles: ['member'], heldPermissions: ['notes:read'] });
    const [rec] = await store.auditFor('u7');
    expect(rec.roles).toEqual(['member']);
    expect(rec.permissions).toEqual(['notes:read']);
    expect(rec.audience).toBe(AUD);
  });
});

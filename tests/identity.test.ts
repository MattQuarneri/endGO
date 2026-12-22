import { describe, expect, test } from 'bun:test';
import { LocalAuthAuthority } from '../src/auth/authority.js';
import { Guard, RecordingMailer } from '../src/auth/guard.js';
import {
  IdentityResolver,
  VisitorSscProvider,
  createJwtProvider,
  createSessionProvider,
  evaluateCredentialPolicy,
  exchangeSscForJwt,
  ClaimError,
  type CredentialPolicyConfig,
} from '../src/auth/identity.js';
import { createCache, noneBacking } from '../src/cache.js';

const AUD = 'https://api.example.com';
let clock = Date.parse('2026-12-22T12:00:00Z');
const now = () => clock;

async function makeWorld(guard?: Guard) {
  clock = Date.parse('2026-12-22T12:00:00Z');
  const authority = await new LocalAuthAuthority({
    issuer: 'https://auth.example.com',
    kinds: ['visitor', 'user', 'service'],
    now,
  }).init();
  const cache = await createCache({ backing: noneBacking(), now });
  const visitors = new VisitorSscProvider({ cache, secret: 'test-secret-at-least-32-chars-long!!', now });
  const sessions = new Map<string, { id: string; roles?: string[] }>();
  const sessionProvider = createSessionProvider({
    resolveSession: async (token) => {
      const s = sessions.get(token);
      return s ? { principal: { kind: 'user', id: s.id }, roles: s.roles ?? [] } : null;
    },
  });
  const resolver = new IdentityResolver({
    providers: [createJwtProvider({ authority, audience: AUD }), sessionProvider, visitors],
    guard,
  });
  return { authority, cache, visitors, sessions, resolver };
}

const req = (headers: Record<string, string> = {}, path = '/api/cart') =>
  new Request(`https://app.example.com${path}`, { headers });

function cookiePair(setCookie: string): string {
  return setCookie.split(';')[0];
}

describe('conf-identity-provider tri-state', () => {
  test('no credential -> no-credential (anonymous), not invalid', async () => {
    const { resolver } = await makeWorld();
    const r = await resolver.resolve(req());
    expect(r.state).toBe('no-credential');
    if (r.state === 'no-credential') expect(r.principal).toEqual({ kind: 'anonymous', id: null });
  });

  test('forged JWT -> invalid, never downgraded to visitor even with valid SSC', async () => {
    const { resolver, visitors } = await makeWorld();
    const v = await visitors.issueVisitor();
    const r = await resolver.resolve(req({
      authorization: 'Bearer aaa.bbb.ccc',
      cookie: cookiePair(v.setCookie),
    }));
    expect(r.state).toBe('invalid');
  });

  test('tampered SSC -> invalid; SSC cookie is __Host- HttpOnly Secure SameSite, state keyed by hash', async () => {
    const { resolver, visitors, cache } = await makeWorld();
    const v = await visitors.issueVisitor();
    expect(v.setCookie).toContain('__Host-');
    expect(v.setCookie).toContain('HttpOnly');
    expect(v.setCookie).toContain('Secure');
    expect(v.setCookie).toContain('SameSite=Lax');
    const raw = cookiePair(v.setCookie).split('=')[1];
    // server state must not be keyed by the raw token/secret
    expect(await cache.get(`auth:ssc:${raw}`)).toBeNull();
    const ok = await resolver.resolve(req({ cookie: cookiePair(v.setCookie) }));
    expect(ok.state).toBe('authenticated');
    if (ok.state === 'authenticated') {
      expect(ok.identity.principal).toEqual({ kind: 'visitor', id: v.visitorId });
      expect(ok.identity.credential).toBe('ssc');
    }
    const tampered = cookiePair(v.setCookie).slice(0, -2) + 'xx';
    expect((await resolver.resolve(req({ cookie: tampered }))).state).toBe('invalid');
  });

  test('retired visitor SSC resolves invalid immediately (server-side revocation)', async () => {
    const { resolver, visitors } = await makeWorld();
    const v = await visitors.issueVisitor();
    await visitors.retire(req({ cookie: cookiePair(v.setCookie) }));
    expect((await resolver.resolve(req({ cookie: cookiePair(v.setCookie) }))).state).toBe('invalid');
  });
});

describe('sec-credential-precedence', () => {
  test('two credentials naming different principals reject', async () => {
    const { resolver, sessions, authority } = await makeWorld();
    sessions.set('sess-u1', { id: 'u1' });
    const { token } = await authority.issue({ kind: 'user', principalId: 'u2', audience: AUD, ttlSeconds: 600 });
    const r = await resolver.resolve(req({ authorization: `Bearer ${token}`, cookie: '__Host-endgo_session=sess-u1' }));
    expect(r.state).toBe('invalid');
    if (r.state === 'invalid') expect(r.reason).toContain('conflicting');
  });

  test('same principal via JWT + session authenticates; precedence picks JWT', async () => {
    const { resolver, sessions, authority } = await makeWorld();
    sessions.set('sess-u1', { id: 'u1' });
    const { token } = await authority.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 600 });
    const r = await resolver.resolve(req({ authorization: `Bearer ${token}`, cookie: '__Host-endgo_session=sess-u1' }));
    expect(r.state).toBe('authenticated');
    if (r.state === 'authenticated') {
      expect(r.identity.credential).toBe('jwt');
      expect(r.credentials).toContain('session');
    }
  });

  test('visitor never satisfies auth:true; undeclared route denied; kinds+credentials enforced', async () => {
    const { resolver, visitors } = await makeWorld();
    const v = await visitors.issueVisitor();
    const visitorRes = await resolver.resolve(req({ cookie: cookiePair(v.setCookie) }));
    const policy: CredentialPolicyConfig = {
      routes: {
        '/api/notes': { kinds: ['user'], credentials: { session: true, jwt: true, ssc: false } },
        '/api/cart': { kinds: ['visitor', 'user'], credentials: { session: true, jwt: true, ssc: true } },
        '/account': { auth: true },
      },
    };
    expect(evaluateCredentialPolicy(policy, '/api/cart', visitorRes).allowed).toBe(true);
    expect(evaluateCredentialPolicy(policy, '/api/notes', visitorRes).allowed).toBe(false);
    expect(evaluateCredentialPolicy(policy, '/account', visitorRes).allowed).toBe(false);
    const undeclared = evaluateCredentialPolicy(policy, '/internal/secret', visitorRes);
    expect(undeclared.allowed).toBe(false);
    expect(undeclared.code).toBe('undeclared_route');
    const anon = await resolver.resolve(req());
    expect(evaluateCredentialPolicy(policy, '/api/cart', anon).allowed).toBe(false);
    expect(evaluateCredentialPolicy(policy, '/api/cart', anon).status).toBe(401);
  });
});

describe('flow-visitor-claim + sec-claim-replay', () => {
  test('lazy visitor -> state -> claim merges, retires visitor, fresh visitor after sign-out', async () => {
    const { resolver, visitors } = await makeWorld();
    const v = await visitors.issueVisitor({ cart: { items: ['a'] }, prefs: { theme: 'dark' } });
    await visitors.setVisitorState(v.visitorId, 'cart', { items: ['a', 'b'] });
    const merged: Record<string, unknown> = {};
    const result = await visitors.claim({
      visitorCookie: cookiePair(v.setCookie),
      user: { kind: 'user', id: 'u1' },
      csrfToken: v.csrfToken,
      merge: async (family, value) => { merged[family] = value; },
    });
    expect(result.status).toBe('done');
    expect(merged).toEqual({ cart: { items: ['a', 'b'] }, prefs: { theme: 'dark' } });
    // visitor retired: old SSC no longer resolves
    expect((await resolver.resolve(req({ cookie: cookiePair(v.setCookie) }))).state).toBe('invalid');
    // sign-out -> fresh visitor, different id, old state unreachable
    const fresh = await visitors.issueVisitor();
    expect(fresh.visitorId).not.toBe(v.visitorId);
    expect(await visitors.getVisitorState(fresh.visitorId)).toEqual({});
  });

  test('claim without CSRF proof fails; second claim / different account fails', async () => {
    const { visitors } = await makeWorld();
    const v = await visitors.issueVisitor({ cart: { items: [] } });
    await expect(visitors.claim({
      visitorCookie: cookiePair(v.setCookie),
      user: { kind: 'user', id: 'u1' },
      csrfToken: 'wrong',
    })).rejects.toBeInstanceOf(ClaimError);
    await visitors.claim({ visitorCookie: cookiePair(v.setCookie), user: { kind: 'user', id: 'u1' }, csrfToken: v.csrfToken });
    await expect(visitors.claim({
      visitorCookie: cookiePair(v.setCookie),
      user: { kind: 'user', id: 'u2' },
      csrfToken: v.csrfToken,
    })).rejects.toBeInstanceOf(ClaimError);
    // same user replay is idempotent-done, not a second merge
    const replay = await visitors.claim({
      visitorCookie: cookiePair(v.setCookie),
      user: { kind: 'user', id: 'u1' },
      csrfToken: v.csrfToken,
    });
    expect(replay.status).toBe('done');
    expect(replay.alreadyClaimed).toBe(true);
  });
});

describe('sec-claim-concurrent', () => {
  test('parallel claims: exactly one winner', async () => {
    const { visitors } = await makeWorld();
    const v = await visitors.issueVisitor({ cart: { items: ['x'] } });
    const attempts = await Promise.allSettled([
      visitors.claim({ visitorCookie: cookiePair(v.setCookie), user: { kind: 'user', id: 'u1' }, csrfToken: v.csrfToken }),
      visitors.claim({ visitorCookie: cookiePair(v.setCookie), user: { kind: 'user', id: 'u2' }, csrfToken: v.csrfToken }),
      visitors.claim({ visitorCookie: cookiePair(v.setCookie), user: { kind: 'user', id: 'u3' }, csrfToken: v.csrfToken }),
    ]);
    expect(attempts.filter((a) => a.status === 'fulfilled').length).toBe(1);
    expect(attempts.filter((a) => a.status === 'rejected').length).toBe(2);
  });

  test('partial merge failure resumes, never half-merges or re-merges done families', async () => {
    const { visitors } = await makeWorld();
    const v = await visitors.issueVisitor({ cart: { n: 1 }, prefs: { n: 2 } });
    const calls: string[] = [];
    let failPrefs = true;
    const merge = async (family: string) => {
      calls.push(family);
      if (family === 'prefs' && failPrefs) throw new Error('store down');
    };
    await expect(visitors.claim({
      visitorCookie: cookiePair(v.setCookie), user: { kind: 'user', id: 'u1' }, csrfToken: v.csrfToken, merge,
    })).rejects.toThrow('store down');
    failPrefs = false;
    const resumed = await visitors.claim({
      visitorCookie: cookiePair(v.setCookie), user: { kind: 'user', id: 'u1' }, csrfToken: v.csrfToken, merge,
    });
    expect(resumed.status).toBe('done');
    expect(calls.filter((c) => c === 'cart').length).toBe(1); // not re-merged
    // different account cannot hijack the resumable claim
    const v2 = await visitors.issueVisitor({ cart: {} });
    await expect(visitors.claim({
      visitorCookie: cookiePair(v2.setCookie), user: { kind: 'user', id: 'u9' }, csrfToken: 'bad',
    })).rejects.toBeInstanceOf(ClaimError);
  });
});

describe('flow-ssc-jwt-exchange', () => {
  test('SSC exchanged for JWT where policy allows; denied where jwt:false', async () => {
    const { resolver, visitors, authority } = await makeWorld();
    const v = await visitors.issueVisitor();
    const res = await resolver.resolve(req({ cookie: cookiePair(v.setCookie) }));
    expect(res.state).toBe('authenticated');
    if (res.state !== 'authenticated') return;
    const policy: CredentialPolicyConfig = {
      routes: {
        '/api/cart': { kinds: ['visitor', 'user'], credentials: { ssc: true, jwt: true } },
        '/api/ssc-only': { kinds: ['visitor'], credentials: { ssc: true, jwt: false } },
      },
    };
    const { token } = await exchangeSscForJwt({ identity: res.identity, authority, audience: AUD, policy, path: '/api/cart' });
    const viaJwt = await resolver.resolve(req({ authorization: `Bearer ${token}` }));
    expect(viaJwt.state).toBe('authenticated');
    if (viaJwt.state === 'authenticated') {
      expect(viaJwt.identity.principal).toEqual({ kind: 'visitor', id: v.visitorId });
      expect(viaJwt.identity.credential).toBe('jwt');
    }
    // per-endpoint rules both ways: JWT not accepted on ssc-only route
    expect(evaluateCredentialPolicy(policy, '/api/ssc-only', viaJwt).allowed).toBe(false);
    await expect(exchangeSscForJwt({ identity: res.identity, authority, audience: AUD, policy, path: '/api/ssc-only' }))
      .rejects.toThrow(/jwt/);
  });
});

describe('guard wiring: authorized passed honestly', () => {
  test('unauthenticated forged token naming a user: suspect only, not suspended', async () => {
    const mailer = new RecordingMailer();
    const guard = new Guard({ mailer, emailFor: async () => 'u1@example.com', now });
    const { resolver, authority } = await makeWorld(guard);
    const { token } = await authority.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 600 });
    const forged = token.slice(0, -4) + 'AAAA';
    const r = await resolver.resolve(req({ authorization: `Bearer ${forged}` }));
    expect(r.state).toBe('invalid');
    expect(await guard.isSuspended('u1')).toBe(false);
    expect(await guard.isSuspect('u1')).toBe(true);
    expect(mailer.sent.length).toBe(0);
  });

  test('active hack while authenticated as principal suspends', async () => {
    const guard = new Guard({ mailer: new RecordingMailer(), emailFor: async () => 'u1@example.com', now });
    const { resolver, sessions, authority } = await makeWorld(guard);
    sessions.set('sess-u1', { id: 'u1' });
    const { token } = await authority.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 600 });
    const forged = token.slice(0, -4) + 'AAAA';
    const r = await resolver.resolve(req({
      authorization: `Bearer ${forged}`,
      cookie: '__Host-endgo_session=sess-u1',
    }));
    expect(r.state).toBe('invalid');
    expect(await guard.isSuspended('u1')).toBe(true);
  });

  test('expired token is benign: no flag', async () => {
    const guard = new Guard({ now });
    const { resolver, authority } = await makeWorld(guard);
    const { token } = await authority.issue({ kind: 'user', principalId: 'u1', audience: AUD, ttlSeconds: 60 });
    clock += 10 * 60 * 1000;
    expect((await resolver.resolve(req({ authorization: `Bearer ${token}` }))).state).toBe('invalid');
    expect(await guard.isSuspect('u1')).toBe(false);
  });

  test('suspended principal denied at resolution', async () => {
    const guard = new Guard({ mailer: new RecordingMailer(), emailFor: async () => 'u1@example.com', now });
    await guard.reportSuspicious({ kind: 'user', id: 'u1' }, 'forged-token', {}, { authorized: true });
    const { resolver, sessions } = await makeWorld(guard);
    sessions.set('sess-u1', { id: 'u1' });
    const r = await resolver.resolve(req({ cookie: '__Host-endgo_session=sess-u1' }));
    expect(r.state).toBe('invalid');
    if (r.state === 'invalid') expect(r.reason).toContain('suspended');
  });
});

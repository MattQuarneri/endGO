/**
 * Identity middleware (docs/identity.design.md + amendments,
 * docs/zero-trust.design.md §7 Calls 5/8, test-plan cases
 * flow-visitor-claim, sec-claim-replay, sec-claim-concurrent,
 * sec-credential-precedence, flow-ssc-jwt-exchange).
 *
 * Providers resolve credentials into one principal vocabulary.
 * Resolution is tri-state — authenticated | no-credential | invalid —
 * and invalid never downgrades to visitor/anonymous. Several
 * credentials naming different principals reject; precedence only
 * chooses which credential type is primary for the same principal.
 *
 * SSC (Secret Signed Cookie, Call 5): __Host- HttpOnly Secure
 * SameSite cookie carrying visitorId + random secret + HMAC
 * signature; server state in Cache keyed by SHA-256(secret), never
 * by the token itself, so retirement is immediate server-side.
 *
 * Guard wiring passes `authorized` honestly: true only when a valid
 * credential in the same request authenticates the very principal
 * the questionable action names. An unauthenticated forged token
 * naming a victim flags suspect/possibly-compromised, never suspends
 * (victim-lockout rule).
 */

import type { AuthAuthority, CredentialKind, Principal, PrincipalKind } from './types.js';
import { AuthConfigError } from './types.js';
import type { Guard, SuspiciousAction } from './guard.js';
import type { Cache } from '../cache.js';
import { b64urlEncode, parseJwt } from './jwt.js';

export type CredentialType = 'jwt' | 'ssc' | 'session';

export interface ResolvedIdentity {
  principal: Principal;
  credential: CredentialType;
  roles: string[];
  permissions: string[];
  authMethod?: string;
  /** Epoch ms of authentication (step-up policy input, Call 8). */
  authTime?: number;
  userVerified?: boolean;
  provider: string;
}

export interface ResolveContext {
  ip?: string;
  sensitive?: boolean;
}

export type ProviderResolution =
  | { state: 'authenticated'; identity: ResolvedIdentity; headers?: Record<string, string> }
  | { state: 'no-credential' }
  | {
      state: 'invalid';
      reason: string;
      /** Guard signal classification for this failure, if any. */
      action?: SuspiciousAction;
      /** Principal the credential *claims* (unverified). */
      claimedPrincipal?: Principal;
    };

export interface IdentityProvider {
  readonly name: string;
  readonly credential: CredentialType;
  resolve(request: Request, ctx?: ResolveContext): Promise<ProviderResolution>;
  /** Issuance hooks returning headers for middleware to merge (amendment 3). */
  issue?(principal: Principal): Promise<{ headers: Record<string, string> }>;
  refresh?(request: Request): Promise<{ headers: Record<string, string> } | null>;
  retire?(request: Request): Promise<{ headers: Record<string, string> }>;
}

export type IdentityResolution =
  | {
      state: 'authenticated';
      identity: ResolvedIdentity;
      /** All credential types presented and valid for this principal. */
      credentials: CredentialType[];
      headers: Record<string, string>;
      extraGuarding: boolean;
    }
  | { state: 'no-credential'; principal: Principal; headers: Record<string, string> }
  | { state: 'invalid'; reason: string; headers: Record<string, string> };

const ANONYMOUS: Principal = { kind: 'anonymous', id: null };

const PRINCIPAL_KINDS: ReadonlySet<string> = new Set(['anonymous', 'visitor', 'user', 'service']);
/** Cap on principal id length accepted from credentials / reported to Guard. */
export const MAX_PRINCIPAL_ID_LENGTH = 256;

function isValidPrincipal(p: unknown): p is Principal {
  if (!p || typeof p !== 'object') return false;
  const { kind, id } = p as Principal;
  if (typeof kind !== 'string' || !PRINCIPAL_KINDS.has(kind)) return false;
  if (kind === 'anonymous') return id === null || id === undefined;
  return typeof id === 'string' && id.length > 0 && id.length <= MAX_PRINCIPAL_ID_LENGTH;
}

/**
 * Identities actually produced by IdentityResolver.resolve(). The
 * SSC->JWT exchange binds to this brand: a caller-fabricated
 * ResolvedIdentity object (e.g. visitor kind with admin roles) is
 * refused, and resolver identities are frozen copies so post-hoc
 * mutation cannot escalate the exchange.
 */
const resolverProducedIdentities = new WeakSet<object>();

function validateCookieName(cookieName: string, what: string): string {
  if (
    typeof cookieName !== 'string' ||
    !cookieName.startsWith('__Host-') ||
    cookieName.length <= '__Host-'.length ||
    /[=;\s\x00-\x1f\x7f]/.test(cookieName)
  ) {
    throw new AuthConfigError(
      `${what} cookieName '${String(cookieName)}' is invalid. Manifesting the intention failed at boot — ` +
      'declare a __Host- prefixed cookie name with no "=", ";", whitespace, or control characters',
    );
  }
  return cookieName;
}

function validatePositiveFinite(value: number, what: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new AuthConfigError(
      `${what} must be a positive finite number, got ${String(value)}. Manifesting the intention failed at boot — ` +
      `declare a valid ${what}; NaN/Infinity/non-positive values fail closed`,
    );
  }
  return value;
}

/** JSON.parse that never throws: corrupt records are data, not exceptions. */
function parseJsonRecord<T>(raw: string): T | null {
  try {
    const v = JSON.parse(raw) as T;
    return v && typeof v === 'object' ? v : null;
  } catch {
    return null;
  }
}

function parseCookies(request: Request): Map<string, string> {
  const out = new Map<string, string>();
  const header = request.headers.get('cookie');
  if (!header) return out;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq > 0) out.set(part.slice(0, eq).trim(), part.slice(eq + 1).trim());
  }
  return out;
}

async function sha256Hex(s: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function hmac(secret: string, data: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign', 'verify'],
  );
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data));
  return b64urlEncode(new Uint8Array(sig));
}

function timingSafeEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const randomToken = () => b64urlEncode(crypto.getRandomValues(new Uint8Array(32)));

/* ------------------------------------------------------------------ */
/* JWT provider                                                        */
/* ------------------------------------------------------------------ */

export function createJwtProvider(opts: { authority: AuthAuthority; audience: string }): IdentityProvider {
  return {
    name: 'jwt',
    credential: 'jwt',
    async resolve(request) {
      const auth = request.headers.get('authorization');
      if (!auth) return { state: 'no-credential' };
      const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
      if (!m) return { state: 'invalid', reason: 'malformed authorization header', action: 'malformed-credential' };
      const token = m[1];
      const parsed = parseJwt(token);
      // Validate kind + cap id length before this unverified claim can
      // reach the Guard: arbitrary kinds / megabyte ids are not
      // principals and must not create Guard cases.
      const claimedCandidate: Principal | undefined =
        parsed && typeof parsed.payload.sub === 'string' && typeof parsed.payload.kind === 'string'
          ? { kind: parsed.payload.kind as PrincipalKind, id: parsed.payload.sub }
          : undefined;
      const claimed = claimedCandidate && isValidPrincipal(claimedCandidate) ? claimedCandidate : undefined;
      if (parsed && parsed.header.alg !== 'EdDSA' && parsed.header.alg !== 'ES256') {
        return { state: 'invalid', reason: `alg ${parsed.header.alg} not allowed`, action: 'alg-confusion', claimedPrincipal: claimed };
      }
      const r = await opts.authority.verify(token, opts.audience);
      if (r.state === 'authenticated') {
        return {
          state: 'authenticated',
          identity: {
            principal: r.principal,
            credential: 'jwt',
            roles: r.claims.roles,
            permissions: r.claims.permissions,
            authTime: r.claims.iat * 1000,
            provider: 'jwt',
          },
        };
      }
      const action: SuspiciousAction =
        r.reason === 'expired' ? 'expired-token'
        : r.reason === 'audience mismatch' ? 'wrong-audience'
        : r.reason.startsWith('malformed') ? 'malformed-credential'
        : r.reason === 'revoked' || r.reason === 'principal revoked' ? 'revoked-token-reuse'
        : r.reason.includes('not authorized for kind') ? 'kind-escalation'
        : 'forged-token';
      return { state: 'invalid', reason: r.reason, action, claimedPrincipal: claimed };
    },
  };
}

/* ------------------------------------------------------------------ */
/* Session provider (Better Auth binding slots in here)                */
/* ------------------------------------------------------------------ */

export interface SessionIdentity {
  principal: Principal;
  roles?: string[];
  permissions?: string[];
  authMethod?: string;
  authTime?: number;
  userVerified?: boolean;
}

export function createSessionProvider(opts: {
  cookieName?: string;
  resolveSession: (token: string, request: Request) => Promise<SessionIdentity | null | 'invalid'>;
}): IdentityProvider {
  const cookieName = validateCookieName(opts.cookieName ?? '__Host-endgo_session', 'session');
  return {
    name: 'session',
    credential: 'session',
    async resolve(request) {
      const token = parseCookies(request).get(cookieName);
      if (!token) return { state: 'no-credential' };
      const s = await opts.resolveSession(token, request);
      if (s === null) return { state: 'invalid', reason: 'unknown session', action: 'malformed-credential' };
      if (s === 'invalid') return { state: 'invalid', reason: 'invalid session', action: 'forged-token' };
      return {
        state: 'authenticated',
        identity: {
          principal: s.principal,
          credential: 'session',
          roles: s.roles ?? [],
          permissions: s.permissions ?? [],
          authMethod: s.authMethod,
          authTime: s.authTime,
          userVerified: s.userVerified,
          provider: 'session',
        },
      };
    },
  };
}

/* ------------------------------------------------------------------ */
/* Visitor SSC provider + claim                                        */
/* ------------------------------------------------------------------ */

export class ClaimError extends Error {
  constructor(message: string) { super(message); this.name = 'ClaimError'; }
}

interface SscRecord { visitorId: string; createdAt: number; expiresAt: number }
interface VisitorRecord {
  visitorId: string;
  createdAt: number;
  expiresAt: number;
  csrfHash: string;
  state: Record<string, unknown>;
}
interface ClaimRecord {
  visitorId: string;
  userId: string;
  status: 'merging' | 'done';
  mergedFamilies: string[];
  at: string;
  /** Kept so CSRF can be verified before claim state is revealed,
   *  even after the visitor record is retired (claim oracle). */
  csrfHash?: string;
}

export interface VisitorSscOptions {
  cache: Cache;
  /** Signing secret; missing/short is a boot error (Call 9). */
  secret: string;
  cookieName?: string;
  ttlSeconds?: number;
  now?: () => number;
  /** Lazy-mint throttle: max visitors minted per window per key (amendment 6). */
  mintLimit?: { max: number; windowSeconds: number };
  /** Cap on serialized visitor state bytes (amendment 6). Default 16384. */
  maxStateBytes?: number;
}

export class VisitorSscProvider implements IdentityProvider {
  readonly name = 'visitor-ssc';
  readonly credential = 'ssc' as const;
  private cache: Cache;
  private secret: string;
  private cookieName: string;
  private ttlSeconds: number;
  private now: () => number;
  private mintLimit?: { max: number; windowSeconds: number };
  private maxStateBytes: number;
  private claimLocks = new Map<string, Promise<unknown>>();

  /** True when a mint throttle is configured (callers must supply mintKey). */
  get hasMintLimit(): boolean { return this.mintLimit !== undefined; }

  constructor(opts: VisitorSscOptions) {
    if (!opts.secret || opts.secret.length < 32) {
      throw new AuthConfigError(
        'SSC secret missing or shorter than 32 chars. Manifesting the intention failed at boot — ' +
        'declare a signing secret from env/vault; there is no generated default outside declared dev mode',
      );
    }
    this.cache = opts.cache;
    this.secret = opts.secret;
    this.cookieName = validateCookieName(opts.cookieName ?? '__Host-endgo_ssc', 'SSC');
    this.ttlSeconds = validatePositiveFinite(opts.ttlSeconds ?? 30 * 24 * 3600, 'SSC ttlSeconds');
    this.now = opts.now ?? (() => Date.now());
    if (opts.mintLimit !== undefined) {
      validatePositiveFinite(opts.mintLimit.max, 'mintLimit.max');
      validatePositiveFinite(opts.mintLimit.windowSeconds, 'mintLimit.windowSeconds');
      if (!Number.isInteger(opts.mintLimit.max)) {
        throw new AuthConfigError('mintLimit.max must be an integer. Manifesting the intention failed at boot — declare a whole-number mint cap');
      }
    }
    this.mintLimit = opts.mintLimit;
    this.maxStateBytes = validatePositiveFinite(opts.maxStateBytes ?? 16384, 'maxStateBytes');
  }

  private assertStateSize(state: Record<string, unknown>): void {
    let serialized: string;
    try {
      serialized = JSON.stringify(state);
    } catch {
      throw new ClaimError('visitor state is not serializable');
    }
    if (new TextEncoder().encode(serialized).length > this.maxStateBytes) {
      throw new ClaimError(`visitor state exceeds ${this.maxStateBytes}-byte cap`);
    }
  }

  private cookieHeader(value: string, maxAge: number): string {
    return `${this.cookieName}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
  }

  private async sign(visitorId: string, secret: string): Promise<string> {
    return hmac(this.secret, `ssc:${visitorId}.${secret}`);
  }

  /**
   * Lazy issuance (amendment 6): call on first stateful need, not on
   * every anonymous request. Optional mint throttle keyed by caller
   * signal (IP/device) — visitor id is never the sole rate-limit key.
   */
  async issueVisitor(
    state: Record<string, unknown> = {},
    mintKey?: string,
  ): Promise<{ visitorId: string; setCookie: string; csrfToken: string }> {
    this.assertStateSize(state);
    if (this.mintLimit) {
      // A configured throttle with no mint key must fail closed, not
      // silently mint unthrottled (Sybil surface, amendment 6).
      if (!mintKey) {
        throw new AuthConfigError(
          'visitor mintLimit is configured but no mintKey was supplied. Manifesting the intention failed — ' +
          'pass a caller signal (IP/device) as mintKey, or remove mintLimit; unthrottled minting is not a fallback',
        );
      }
      const key = `auth:visitor-mint:${await sha256Hex(mintKey)}`;
      const count = await this.cache.increment(key, 1, this.mintLimit.windowSeconds);
      if (count > this.mintLimit.max) throw new ClaimError('visitor minting throttled');
    }
    const visitorId = `vis_${crypto.randomUUID()}`;
    const secret = randomToken();
    const csrfToken = randomToken();
    const nowMs = this.now();
    const rec: VisitorRecord = {
      visitorId, createdAt: nowMs, expiresAt: nowMs + this.ttlSeconds * 1000,
      csrfHash: await sha256Hex(csrfToken), state,
    };
    await this.cache.set(`auth:visitor:${visitorId}`, JSON.stringify(rec), this.ttlSeconds);
    const ssc: SscRecord = { visitorId, createdAt: nowMs, expiresAt: rec.expiresAt };
    await this.cache.set(`auth:ssc:${await sha256Hex(secret)}`, JSON.stringify(ssc), this.ttlSeconds);
    const value = `v1.${visitorId}.${secret}.${await this.sign(visitorId, secret)}`;
    return { visitorId, setCookie: this.cookieHeader(value, this.ttlSeconds), csrfToken };
  }

  private async parseSsc(request: Request): Promise<
    | { ok: true; visitorId: string; secret: string }
    | { ok: false; reason: string; claimedVisitorId?: string }
    | { ok: false; absent: true }
  > {
    const raw = parseCookies(request).get(this.cookieName);
    if (!raw) return { ok: false, absent: true };
    const parts = raw.split('.');
    if (parts.length !== 4 || parts[0] !== 'v1') return { ok: false, reason: 'malformed SSC' };
    const [, visitorId, secret, sig] = parts;
    if (!timingSafeEqual(sig, await this.sign(visitorId, secret))) {
      return { ok: false, reason: 'bad SSC signature', claimedVisitorId: visitorId };
    }
    let stored: string | null;
    try {
      stored = await this.cache.get(`auth:ssc:${await sha256Hex(secret)}`);
    } catch {
      return { ok: false, reason: 'SSC record unreadable', claimedVisitorId: visitorId };
    }
    if (!stored) return { ok: false, reason: 'SSC retired or unknown', claimedVisitorId: visitorId };
    const rec = parseJsonRecord<SscRecord>(stored);
    if (!rec || typeof rec.visitorId !== 'string' || !Number.isFinite(rec.expiresAt)) {
      return { ok: false, reason: 'SSC record corrupt', claimedVisitorId: visitorId };
    }
    if (rec.visitorId !== visitorId) return { ok: false, reason: 'SSC visitor mismatch', claimedVisitorId: visitorId };
    if (this.now() > rec.expiresAt) return { ok: false, reason: 'SSC expired', claimedVisitorId: visitorId };
    return { ok: true, visitorId, secret };
  }

  async resolve(request: Request): Promise<ProviderResolution> {
    const parsed = await this.parseSsc(request);
    if (!parsed.ok && 'absent' in parsed) return { state: 'no-credential' };
    if (!parsed.ok) {
      return {
        state: 'invalid', reason: parsed.reason,
        action: parsed.reason === 'SSC expired' ? 'expired-token' : 'forged-token',
        claimedPrincipal: parsed.claimedVisitorId ? { kind: 'visitor', id: parsed.claimedVisitorId } : undefined,
      };
    }
    // ttl refresh only past half-life (amendment 6): no write per request.
    const headers: Record<string, string> = {};
    let visitorRaw: string | null = null;
    try {
      visitorRaw = await this.cache.get(`auth:visitor:${parsed.visitorId}`);
    } catch {
      return {
        state: 'invalid', reason: 'visitor record unreadable', action: 'forged-token',
        claimedPrincipal: { kind: 'visitor', id: parsed.visitorId },
      };
    }
    if (visitorRaw) {
      const v = parseJsonRecord<VisitorRecord>(visitorRaw);
      if (!v || typeof v.createdAt !== 'number' || !v.state || typeof v.state !== 'object') {
        return {
          state: 'invalid', reason: 'visitor record corrupt', action: 'forged-token',
          claimedPrincipal: { kind: 'visitor', id: parsed.visitorId },
        };
      }
      if (this.now() > v.createdAt + (this.ttlSeconds * 1000) / 2) {
        v.createdAt = this.now();
        v.expiresAt = this.now() + this.ttlSeconds * 1000;
        await this.cache.set(`auth:visitor:${parsed.visitorId}`, JSON.stringify(v), this.ttlSeconds);
        const ssc: SscRecord = { visitorId: parsed.visitorId, createdAt: this.now(), expiresAt: v.expiresAt };
        await this.cache.set(`auth:ssc:${await sha256Hex(parsed.secret)}`, JSON.stringify(ssc), this.ttlSeconds);
        headers['set-cookie'] = this.cookieHeader(
          `v1.${parsed.visitorId}.${parsed.secret}.${await this.sign(parsed.visitorId, parsed.secret)}`,
          this.ttlSeconds,
        );
      }
    }
    return {
      state: 'authenticated',
      identity: {
        principal: { kind: 'visitor', id: parsed.visitorId },
        credential: 'ssc', roles: [], permissions: [], provider: this.name,
      },
      headers,
    };
  }

  /** Server-side retirement: the SSC stops resolving immediately. */
  async retire(request: Request): Promise<{ headers: Record<string, string> }> {
    const raw = parseCookies(request).get(this.cookieName);
    if (raw) {
      const parts = raw.split('.');
      if (parts.length === 4) await this.cache.delete(`auth:ssc:${await sha256Hex(parts[2])}`);
    }
    return { headers: { 'set-cookie': this.cookieHeader('', 0) } };
  }

  async getVisitorState(visitorId: string): Promise<Record<string, unknown>> {
    const raw = await this.cache.get(`auth:visitor:${visitorId}`);
    if (!raw) return {};
    const v = parseJsonRecord<VisitorRecord>(raw);
    if (!v || !v.state || typeof v.state !== 'object') throw new ClaimError('visitor record corrupt');
    return v.state;
  }

  async setVisitorState(visitorId: string, family: string, value: unknown): Promise<void> {
    const raw = await this.cache.get(`auth:visitor:${visitorId}`);
    if (!raw) throw new ClaimError(`unknown visitor '${visitorId}'`);
    const v = parseJsonRecord<VisitorRecord>(raw);
    if (!v || !v.state || typeof v.state !== 'object') throw new ClaimError('visitor record corrupt');
    v.state[family] = value;
    this.assertStateSize(v.state);
    await this.cache.set(`auth:visitor:${visitorId}`, JSON.stringify(v), this.ttlSeconds);
  }

  /**
   * Visitor -> user claim (amendment 5): single-winner, CSRF-proofed,
   * resumable. Exactly one account claims a visitor; merge is per
   * state family; partial failure resumes from the claim record
   * without re-merging done families; the visitor SSC is retired
   * server-side on completion. Same-user replay after done is
   * idempotent; a different account always fails.
   *
   * Single-winner here is an in-process lock + claim record; a
   * multi-instance deployment needs the insert-only claim record on
   * a backing with atomic set-if-absent (declared gap).
   */
  async claim(opts: {
    /** Cookie header value pair or full Cookie header. */
    visitorCookie: string;
    user: Principal;
    csrfToken: string;
    merge?: (family: string, value: unknown, userId: string) => Promise<void>;
  }): Promise<{ status: 'done'; visitorId: string; userId: string; alreadyClaimed: boolean }> {
    if (opts.user.kind !== 'user' || !opts.user.id) throw new ClaimError('claim requires an authenticated user principal');
    const request = new Request('https://internal/claim', {
      headers: { cookie: opts.visitorCookie.includes('=') ? opts.visitorCookie : `${this.cookieName}=${opts.visitorCookie}` },
    });
    const parsed = await this.parseSsc(request);
    // A retired SSC after a completed claim still identifies the
    // visitor for idempotent replay / different-account rejection.
    let visitorId: string;
    if (parsed.ok) visitorId = parsed.visitorId;
    else if (!('absent' in parsed) && parsed.claimedVisitorId && parsed.reason !== 'bad SSC signature') {
      visitorId = parsed.claimedVisitorId;
    } else {
      throw new ClaimError(`claim refused: ${'absent' in parsed ? 'no visitor credential' : parsed.reason}`);
    }

    const run = async () => {
      const claimKey = `auth:claim:${visitorId}`;
      const existingRaw = await this.cache.get(claimKey);
      let record: ClaimRecord | null = existingRaw ? parseJsonRecord<ClaimRecord>(existingRaw) : null;
      if (existingRaw && !record) throw new ClaimError('claim refused');
      const visitorRaw = await this.cache.get(`auth:visitor:${visitorId}`);
      const visitor = visitorRaw ? parseJsonRecord<VisitorRecord>(visitorRaw) : null;
      if (visitorRaw && (!visitor || typeof visitor.csrfHash !== 'string')) {
        throw new ClaimError('claim refused');
      }
      // CSRF first, claim state second: revealing done/different-account
      // before the proof turns claim() into an oracle for anyone
      // holding (or guessing) a visitor id. The hash survives on the
      // claim record after the visitor record is retired.
      const csrfHash = visitor?.csrfHash ?? record?.csrfHash;
      if (!csrfHash || !timingSafeEqual(await sha256Hex(opts.csrfToken ?? ''), csrfHash)) {
        throw new ClaimError('claim refused: CSRF proof missing or invalid');
      }
      if (record && record.userId !== opts.user.id) {
        throw new ClaimError('visitor already claimed by a different account');
      }
      if (record?.status === 'done') {
        return { status: 'done' as const, visitorId, userId: opts.user.id!, alreadyClaimed: true };
      }
      if (!visitor) throw new ClaimError('visitor state gone; claim cannot proceed');
      if (!record) {
        record = {
          visitorId, userId: opts.user.id!, status: 'merging',
          mergedFamilies: [], at: new Date(this.now()).toISOString(),
          csrfHash: visitor.csrfHash,
        };
        await this.cache.set(claimKey, JSON.stringify(record));
      }
      const merge = opts.merge ?? (async (family: string, value: unknown, userId: string) => {
        const key = `auth:user-state:${userId}`;
        const cur = JSON.parse((await this.cache.get(key)) ?? '{}') as Record<string, unknown>;
        cur[family] = value;
        await this.cache.set(key, JSON.stringify(cur));
      });
      for (const [family, value] of Object.entries(visitor.state)) {
        if (record.mergedFamilies.includes(family)) continue;
        await merge(family, value, opts.user.id!);
        record.mergedFamilies.push(family);
        await this.cache.set(claimKey, JSON.stringify(record));
      }
      record.status = 'done';
      await this.cache.set(claimKey, JSON.stringify(record));
      // Retire visitor server-side (SSC + state); claim record stays
      // as the tombstone that makes replay/different-account fail.
      if (parsed.ok) await this.cache.delete(`auth:ssc:${await sha256Hex(parsed.secret)}`);
      await this.cache.delete(`auth:visitor:${visitorId}`);
      return { status: 'done' as const, visitorId, userId: opts.user.id!, alreadyClaimed: false };
    };

    const prior = this.claimLocks.get(visitorId) ?? Promise.resolve();
    const next = prior.then(run, run);
    const tracked = next.catch(() => undefined);
    this.claimLocks.set(visitorId, tracked);
    // Lock cleanup: a settled lock must not accumulate one map entry
    // per visitor forever. Only delete if no newer claim queued.
    void tracked.then(() => {
      if (this.claimLocks.get(visitorId) === tracked) this.claimLocks.delete(visitorId);
    });
    return next;
  }
}

/* ------------------------------------------------------------------ */
/* Resolver: precedence, conflict rejection, Guard wiring              */
/* ------------------------------------------------------------------ */

export interface IdentityResolverOptions {
  providers: IdentityProvider[];
  /** Primary-credential precedence for the same principal. Default jwt > session > ssc. */
  precedence?: CredentialType[];
  guard?: Guard;
}

export class IdentityResolver {
  private providers: IdentityProvider[];
  private precedence: CredentialType[];
  private guard?: Guard;

  constructor(opts: IdentityResolverOptions) {
    if (!opts.providers?.length) {
      throw new AuthConfigError('identity resolver needs at least one provider. Manifesting the intention failed at boot — declare jwt/session/ssc providers');
    }
    this.providers = [...opts.providers];
    this.precedence = opts.precedence ?? ['jwt', 'session', 'ssc'];
    this.guard = opts.guard;
  }

  async resolve(request: Request, ctx: ResolveContext = {}): Promise<IdentityResolution> {
    const results: ProviderResolution[] = [];
    for (const p of this.providers) {
      try {
        const r = await p.resolve(request, ctx);
        // A provider authenticating a malformed principal (unknown
        // kind, oversized id) is invalid, never trusted downstream.
        if (r.state === 'authenticated' && !isValidPrincipal(r.identity.principal)) {
          results.push({ state: 'invalid', reason: `provider '${p.name}' returned a malformed principal`, action: 'malformed-credential' });
        } else {
          results.push(r);
        }
      } catch {
        // Corrupt records / backing failures resolve invalid with a
        // Guard signal; resolution never throws into the handler.
        results.push({ state: 'invalid', reason: `provider '${p.name}' failed to resolve`, action: 'malformed-credential' });
      }
    }

    const authenticated = results.filter(
      (r): r is Extract<ProviderResolution, { state: 'authenticated' }> => r.state === 'authenticated',
    );
    const invalids = results.filter(
      (r): r is Extract<ProviderResolution, { state: 'invalid' }> => r.state === 'invalid',
    );
    const headers: Record<string, string> = {};
    for (const r of authenticated) Object.assign(headers, r.headers ?? {});

    // Guard reporting, authorized honestly: only a valid credential
    // for the same principal in this request makes the actor
    // authenticated as that principal.
    if (this.guard) {
      for (const inv of invalids) {
        // Validate kind + cap id length before Guard report, whoever
        // the provider was: unverified claims must not mint Guard
        // cases for arbitrary kinds or unbounded ids.
        if (!inv.action || !inv.claimedPrincipal || !isValidPrincipal(inv.claimedPrincipal) || !inv.claimedPrincipal.id) continue;
        const authorized = authenticated.some(
          (a) => a.identity.principal.id === inv.claimedPrincipal!.id &&
                 a.identity.principal.kind === inv.claimedPrincipal!.kind,
        );
        await this.guard.reportSuspicious(
          inv.claimedPrincipal, inv.action,
          { reason: inv.reason },
          { authorized, ip: ctx.ip, sensitive: ctx.sensitive },
        );
      }
    }

    // Invalid never downgrades (amendment 2).
    if (invalids.length > 0) {
      return { state: 'invalid', reason: invalids[0].reason, headers };
    }
    if (authenticated.length === 0) {
      return { state: 'no-credential', principal: { ...ANONYMOUS }, headers };
    }
    const principals = new Set(authenticated.map((a) => `${a.identity.principal.kind}:${a.identity.principal.id}`));
    if (principals.size > 1) {
      return {
        state: 'invalid',
        reason: `conflicting credentials name different principals (${[...principals].join(', ')})`,
        headers,
      };
    }
    const sorted = [...authenticated].sort(
      (a, b) => this.precedence.indexOf(a.identity.credential) - this.precedence.indexOf(b.identity.credential),
    );
    // Frozen copy, branded as resolver-produced: downstream mutation
    // cannot escalate roles/permissions before exchange/policy use.
    const identity: ResolvedIdentity = Object.freeze({
      ...sorted[0].identity,
      principal: Object.freeze({ ...sorted[0].identity.principal }),
      roles: Object.freeze([...sorted[0].identity.roles]) as unknown as string[],
      permissions: Object.freeze([...sorted[0].identity.permissions]) as unknown as string[],
    });
    resolverProducedIdentities.add(identity);
    let extraGuarding = false;
    if (this.guard && identity.principal.id) {
      const access = await this.guard.checkAccess(identity.principal);
      extraGuarding = access.extraGuarding;
      if (!access.allowed) {
        return { state: 'invalid', reason: 'principal suspended pending security review', headers };
      }
    }
    return {
      state: 'authenticated',
      identity,
      credentials: authenticated.map((a) => a.identity.credential),
      headers,
      extraGuarding,
    };
  }
}

/* ------------------------------------------------------------------ */
/* accessControl credential policy (Call 5)                            */
/* ------------------------------------------------------------------ */

export interface EndpointCredentialPolicy {
  /** Principal kinds accepted. Omit + auth unset = any authenticated kind. */
  kinds?: PrincipalKind[];
  /** Credential transports accepted; types not true are denied. */
  credentials?: Partial<Record<CredentialType, boolean>>;
  /** auth:true keeps meaning account: kind 'user' (amendment 1). */
  auth?: boolean;
  roles?: string[];
  permissions?: string[];
}

export interface CredentialPolicyConfig {
  routes: Record<string, EndpointCredentialPolicy>;
}

export interface CredentialDecision {
  allowed: boolean;
  status?: 401 | 403;
  code?: 'undeclared_route' | 'unauthenticated' | 'invalid_credential' | 'kind_not_allowed' | 'credential_not_allowed' | 'role_required' | 'permission_required';
  reason?: string;
  policy?: EndpointCredentialPolicy;
}

/**
 * Canonicalize a request path before policy matching: percent-decode
 * (repeatedly, bounded), backslashes to slashes, collapse duplicate
 * slashes, resolve dot-segments (clamped at root), strip trailing
 * slash. Without this, `/api//notes`, `/api/./notes`,
 * `/api/x/../notes`, `/api%2fnotes`, and `/api/notes/` each dodge an
 * exact `/api/notes` rule and fall through to a looser wildcard.
 */
export function canonicalizePath(rawPath: string): string {
  let path = typeof rawPath === 'string' && rawPath.length > 0 ? rawPath : '/';
  // Query/fragment never reach pathname, but direct callers may pass them.
  path = path.split(/[?#]/)[0] || '/';
  for (let i = 0; i < 3; i++) {
    try {
      const decoded = decodeURIComponent(path);
      if (decoded === path) break;
      path = decoded;
    } catch {
      break; // malformed escape: match on the literal, fail closed downstream
    }
  }
  path = path.replace(/\\/g, '/');
  const segments: string[] = [];
  for (const seg of path.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { segments.pop(); continue; }
    segments.push(seg);
  }
  return '/' + segments.join('/');
}

function canonicalizePattern(pattern: string): string {
  const wildcard = pattern.endsWith('/*');
  const base = wildcard ? pattern.slice(0, -2) : pattern;
  const canonical = canonicalizePath(base === '' ? '/' : base);
  return wildcard ? (canonical === '/' ? '/*' : `${canonical}/*`) : canonical;
}

/** Specificity: exact > :param > wildcard; more literal text wins. */
function patternSpecificity(pattern: string): [number, number, number] {
  const segments = pattern.split('/').filter(Boolean);
  const wildcard = segments[segments.length - 1] === '*';
  const params = segments.filter((s) => s.startsWith(':')).length;
  const literalChars = segments.filter((s) => s !== '*' && !s.startsWith(':')).join('').length;
  const cls = wildcard ? 0 : params > 0 ? 1 : 2;
  return [cls, literalChars, segments.length];
}

function patternShape(pattern: string): string {
  return pattern.split('/').map((s) => (s.startsWith(':') ? ':' : s)).join('/');
}

/**
 * Boot validation (Call 9): shadowing/ambiguous declarations fail at
 * startup with guidance instead of silently depending on declaration
 * order. Two patterns that canonicalize to the same route, or share
 * a shape at equal specificity (e.g. `/a/:x` vs `/a/:y`), are errors.
 */
export function validateCredentialPolicy(config: CredentialPolicyConfig): CredentialPolicyConfig {
  if (!config || typeof config !== 'object' || !config.routes || typeof config.routes !== 'object') {
    throw new AuthConfigError('credential policy needs a routes object. Manifesting the intention failed at boot — declare routes with kinds/credentials per endpoint');
  }
  const seen = new Map<string, string>();
  const shapes = new Map<string, string>();
  for (const pattern of Object.keys(config.routes)) {
    if (!pattern.startsWith('/')) {
      throw new AuthConfigError(`credential policy route '${pattern}' must start with '/'. Manifesting the intention failed at boot — declare absolute endpoint paths`);
    }
    if (pattern.includes('*') && !pattern.endsWith('/*')) {
      throw new AuthConfigError(`credential policy route '${pattern}': wildcard is only allowed as a trailing '/*'. Manifesting the intention failed at boot`);
    }
    const canonical = canonicalizePattern(pattern);
    const prior = seen.get(canonical);
    if (prior !== undefined) {
      throw new AuthConfigError(
        `credential policy routes '${prior}' and '${pattern}' both canonicalize to '${canonical}' — one shadows the other. ` +
        'Manifesting the intention failed at boot — declare each endpoint once, in canonical form',
      );
    }
    seen.set(canonical, pattern);
    const shape = patternShape(canonical);
    const priorShape = shapes.get(shape);
    if (priorShape !== undefined) {
      throw new AuthConfigError(
        `credential policy routes '${priorShape}' and '${pattern}' have the same shape '${shape}' at equal specificity — matching would be ambiguous. ` +
        'Manifesting the intention failed at boot — keep one pattern per shape',
      );
    }
    shapes.set(shape, pattern);
  }
  return config;
}

function matchRoute(routes: Record<string, EndpointCredentialPolicy>, rawPath: string): EndpointCredentialPolicy | undefined {
  const path = canonicalizePath(rawPath);
  let best: { policy: EndpointCredentialPolicy; score: [number, number, number] } | undefined;
  for (const [rawPattern, policy] of Object.entries(routes)) {
    const pattern = canonicalizePattern(rawPattern);
    let matches = false;
    if (pattern.endsWith('/*')) {
      const prefix = pattern.slice(0, -1); // keeps trailing '/'
      matches = path.startsWith(prefix) || path === prefix.slice(0, -1);
    } else if (pattern.includes(':')) {
      const pp = pattern.split('/');
      const xp = path.split('/');
      matches = pp.length === xp.length && pp.every((seg, i) => seg.startsWith(':') || seg === xp[i]);
    } else {
      matches = pattern === path;
    }
    if (!matches) continue;
    // Most-specific match wins regardless of declaration order: an
    // exact user-only rule beats a broad visitor wildcard even when
    // the wildcard is declared first.
    const score = patternSpecificity(pattern);
    if (!best || score[0] > best.score[0] ||
        (score[0] === best.score[0] && (score[1] > best.score[1] ||
          (score[1] === best.score[1] && score[2] > best.score[2])))) {
      best = { policy, score };
    }
  }
  return best?.policy;
}

/**
 * Per-endpoint credential policy: kinds + jwt/ssc/session booleans.
 * Undeclared route = deny (Call 5). Visitor never satisfies auth:true.
 */
export function evaluateCredentialPolicy(
  config: CredentialPolicyConfig,
  path: string,
  resolution: IdentityResolution,
): CredentialDecision {
  const policy = matchRoute(config.routes, path);
  if (!policy) {
    return { allowed: false, status: 403, code: 'undeclared_route', reason: `no credential policy declared for '${path}'; undeclared = deny` };
  }
  if (resolution.state === 'invalid') {
    return { allowed: false, status: 401, code: 'invalid_credential', reason: resolution.reason, policy };
  }
  const kinds: PrincipalKind[] = policy.kinds ?? (policy.auth ? ['user'] : ['visitor', 'user', 'service']);
  if (resolution.state === 'no-credential') {
    if (kinds.includes('anonymous') && !policy.auth) return { allowed: true, policy };
    return { allowed: false, status: 401, code: 'unauthenticated', reason: 'no credential presented', policy };
  }
  const { identity } = resolution;
  if (policy.auth && identity.principal.kind !== 'user') {
    return { allowed: false, status: 403, code: 'kind_not_allowed', reason: `auth:true requires an account (kind 'user'); got '${identity.principal.kind}'`, policy };
  }
  if (!kinds.includes(identity.principal.kind)) {
    return { allowed: false, status: 403, code: 'kind_not_allowed', reason: `kind '${identity.principal.kind}' not allowed on '${path}'`, policy };
  }
  if (policy.credentials && policy.credentials[identity.credential] !== true) {
    return { allowed: false, status: 403, code: 'credential_not_allowed', reason: `credential '${identity.credential}' not accepted on '${path}'`, policy };
  }
  for (const role of policy.roles ?? []) {
    if (!identity.roles.includes(role)) {
      return { allowed: false, status: 403, code: 'role_required', reason: `role '${role}' required`, policy };
    }
  }
  for (const perm of policy.permissions ?? []) {
    if (!identity.permissions.includes(perm)) {
      return { allowed: false, status: 403, code: 'permission_required', reason: `permission '${perm}' required`, policy };
    }
  }
  return { allowed: true, policy };
}

/** SSC -> JWT exchange, only where the endpoint policy allows jwt (Call 5). */
export async function exchangeSscForJwt(opts: {
  identity: ResolvedIdentity;
  authority: AuthAuthority;
  audience: string;
  policy: CredentialPolicyConfig;
  path: string;
  ttlSeconds?: number;
}): Promise<{ token: string; jti: string; expiresAt: string }> {
  if (opts.identity.credential !== 'ssc') throw new ClaimError('exchange requires an SSC-authenticated identity');
  // Bind to a resolver-produced identity: a fabricated object with
  // escalated kind/roles/permissions must not mint a JWT.
  if (!resolverProducedIdentities.has(opts.identity)) {
    throw new ClaimError('exchange requires an identity produced by IdentityResolver.resolve(); fabricated identities are refused');
  }
  validateCredentialPolicy(opts.policy);
  const policy = matchRoute(opts.policy.routes, opts.path);
  if (!policy) throw new ClaimError(`no credential policy declared for '${opts.path}'; undeclared = deny`);
  if (policy.credentials && policy.credentials.jwt !== true) {
    throw new ClaimError(`jwt credential not accepted on '${opts.path}'; SSC->JWT exchange refused`);
  }
  if (policy.credentials && policy.credentials.ssc !== true) {
    throw new ClaimError(`ssc credential not accepted on '${opts.path}'; SSC->JWT exchange refused`);
  }
  const kind = opts.identity.principal.kind;
  if (kind === 'anonymous' || !opts.identity.principal.id) throw new ClaimError('cannot exchange anonymous identity');
  // Policy kinds gate the exchange too: a visitor SSC must not mint a
  // JWT for a user-only endpoint merely because jwt:true there.
  const kinds: PrincipalKind[] = policy.kinds ?? (policy.auth ? ['user'] : ['visitor', 'user', 'service']);
  if ((policy.auth && kind !== 'user') || !kinds.includes(kind)) {
    throw new ClaimError(`kind '${kind}' not allowed on '${opts.path}'; SSC->JWT exchange refused`);
  }
  return opts.authority.issue({
    kind: kind as CredentialKind,
    principalId: opts.identity.principal.id,
    audience: opts.audience,
    ttlSeconds: opts.ttlSeconds ?? 900,
    claims: { roles: [...opts.identity.roles], permissions: [...opts.identity.permissions] },
    heldRoles: [...opts.identity.roles],
    heldPermissions: [...opts.identity.permissions],
  });
}

/* ------------------------------------------------------------------ */
/* Middleware                                                          */
/* ------------------------------------------------------------------ */

export interface IdentityMiddlewareOptions {
  resolver: IdentityResolver;
  policy: CredentialPolicyConfig;
  /** Lazily mint a visitor on first stateful need (amendment 6). */
  ensureVisitor?: { provider: VisitorSscProvider; when: (request: Request) => boolean; mintKey?: (request: Request) => string | undefined };
}

/**
 * Framework-agnostic middleware: resolves identity, enforces the
 * endpoint credential policy, merges issuance headers (Set-Cookie)
 * into the response, and swaps a principal-bearing requestor
 * snapshot into ctx.requestor when present. `user` is non-null only
 * for kind 'user' (amendment 1) — a visitor can never pass
 * account-only checks downstream.
 */
export function createIdentityMiddleware(opts: IdentityMiddlewareOptions) {
  // Boot validation: shadowed/ambiguous policy and a mint throttle
  // with no mintKey source fail at startup, not per-request.
  validateCredentialPolicy(opts.policy);
  if (opts.ensureVisitor?.provider.hasMintLimit && !opts.ensureVisitor.mintKey) {
    throw new AuthConfigError(
      'ensureVisitor provider has mintLimit configured but middleware declares no mintKey source. ' +
      'Manifesting the intention failed at boot — supply mintKey(request) (IP/device signal) or remove mintLimit',
    );
  }
  return async (
    ctx: { request: Request & { url: string }; requestor?: Record<string, unknown> },
    next: () => Promise<Response>,
  ): Promise<Response> => {
    let resolution = await opts.resolver.resolve(ctx.request);
    const headers: Record<string, string> = { ...resolution.headers };
    if (resolution.state === 'no-credential' && opts.ensureVisitor?.when(ctx.request)) {
      const v = await opts.ensureVisitor.provider.issueVisitor({}, opts.ensureVisitor.mintKey?.(ctx.request));
      headers['set-cookie'] = v.setCookie;
      resolution = await opts.resolver.resolve(
        new Request(ctx.request.url, { headers: { cookie: v.setCookie.split(';')[0] } }),
      );
      Object.assign(headers, resolution.headers);
    }
    const path = new URL(ctx.request.url).pathname;
    const decision = evaluateCredentialPolicy(opts.policy, path, resolution);
    if (!decision.allowed) {
      return new Response(
        JSON.stringify({ error: decision.code, reason: decision.reason }),
        { status: decision.status ?? 403, headers: { 'content-type': 'application/json', ...headers } },
      );
    }
    if (ctx.requestor && resolution.state === 'authenticated') {
      const { identity } = resolution;
      ctx.requestor = {
        ...ctx.requestor,
        principal: identity.principal,
        user: identity.principal.kind === 'user' ? { id: identity.principal.id } : null,
        roles: identity.roles,
        permissions: identity.permissions,
        authProvider: identity.provider,
        credential: identity.credential,
        authMethod: identity.authMethod ?? null,
        authTime: identity.authTime ?? null,
        userVerified: identity.userVerified ?? null,
      };
    } else if (ctx.requestor) {
      ctx.requestor = { ...ctx.requestor, principal: { ...ANONYMOUS }, user: null };
    }
    const response = await next();
    const merged = new Headers(response.headers);
    for (const [k, v] of Object.entries(headers)) merged.append(k, v);
    return new Response(response.body, { status: response.status, headers: merged });
  };
}

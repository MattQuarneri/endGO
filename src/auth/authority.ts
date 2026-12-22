/**
 * Local AuthAuthority (zero-trust §2, decisions §7.1/3/4):
 * Ed25519 issuance, issuer-kind authorization, issuance policy check,
 * audit records, hybrid revocation (revocation check user/service,
 * ttl-only visitor), kid rotation with key retirement, ES256/EdDSA
 * external verify plane.
 *
 * Fail-closed invariants (wave-1 adversarial review):
 * - No live aliasing: config, JWKS, and audit records are copied in/out;
 *   own tokens verify against the stored CryptoKey, never a returned JWK.
 * - Claim types validated at issue and verify; malformed claims reject,
 *   they never skip revocation.
 * - Verify-side lifetime bound per kind; rotated keys retire after a
 *   declared grace window.
 * - Boot config validated finite/sane or construction throws (Call 9).
 * - Visitor credentials carry no roles/permissions, at issue or verify.
 * - Roles/permissions mint only if the requester holds them
 *   (heldRoles/heldPermissions, both validated string arrays).
 */
import {
  AuditRecord, AuthAuthority, AuthConfigError, AuthorityStore, Claims,
  CredentialKind, IssueRequest, IssuanceError, VerifyResult,
} from './types.js';
import { importJwk, parseJwt, signEdDSA, verifySignature, VerifyAlg } from './jwt.js';

const KINDS: CredentialKind[] = ['visitor', 'user', 'service'];
const MAX_TOKEN_BYTES = 16_384;

function copyRecord(rec: AuditRecord): AuditRecord {
  return {
    ...rec,
    ...(rec.roles ? { roles: [...rec.roles] } : {}),
    ...(rec.permissions ? { permissions: [...rec.permissions] } : {}),
  };
}

export class MemoryAuthorityStore implements AuthorityStore {
  private records: AuditRecord[] = [];
  private revoked = new Set<string>();
  private principalBefore = new Map<string, number>();

  async recordIssuance(rec: AuditRecord): Promise<void> { this.records.push(copyRecord(rec)); }
  async recordRevocation(rec: AuditRecord): Promise<void> {
    this.records.push(copyRecord(rec));
    if (rec.jti) this.revoked.add(rec.jti);
    if (rec.type === 'revoke-principal') {
      // Watermark only moves forward: a rolled-back clock must not
      // resurrect revoked tokens.
      const at = Date.parse(rec.at);
      const prev = this.principalBefore.get(rec.principalId);
      if (prev === undefined || at > prev) this.principalBefore.set(rec.principalId, at);
    }
  }
  async isRevoked(jti: string): Promise<boolean> { return this.revoked.has(jti); }
  async principalRevokedBefore(principalId: string): Promise<number | null> {
    return this.principalBefore.get(principalId) ?? null;
  }
  async auditFor(principalId: string): Promise<AuditRecord[]> {
    return this.records.filter((r) => r.principalId === principalId).map(copyRecord);
  }
}

/** An external issuer trusted for specific kinds + algs (verify plane). */
export interface ExternalIssuer {
  iss: string;
  kinds: CredentialKind[];
  algs: VerifyAlg[];
  /** JWKS keys (public). kid selects; single key may omit kid. */
  keys: Record<string, unknown>[];
}

export interface LocalAuthorityOptions {
  issuer: string;
  /** Kinds this issuer may mint. A visitor issuer cannot mint user. */
  kinds: CredentialKind[];
  store?: AuthorityStore;
  externalIssuers?: ExternalIssuer[];
  /** Injectable clock, epoch ms. */
  now?: () => number;
  /** Bounded clock skew for exp/nbf, seconds. Default 60. */
  clockSkewSeconds?: number;
  /** Max ttl per kind, seconds. Defaults: visitor 3600, user 900, service 900. */
  maxTtlSeconds?: Partial<Record<CredentialKind, number>>;
  /**
   * Seconds a rotated-out key stays verify-valid. Default: longest
   * max-ttl + skew, so live tokens survive rotation but a compromised
   * old key cannot mint/verify indefinitely.
   */
  keyGraceSeconds?: number;
}

interface SigningKey {
  kid: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicJwk: Record<string, unknown>;
  /** Epoch ms after which this key no longer verifies; null = current. */
  verifyUntil: number | null;
}

const DEFAULT_MAX_TTL: Record<CredentialKind, number> = { visitor: 3600, user: 900, service: 900 };

function configError(what: string, remedy: string): AuthConfigError {
  return new AuthConfigError(
    `auth config invalid: ${what}. Manifesting the intention failed at boot — ${remedy}`,
  );
}

function isNonEmptyString(v: unknown): v is string {
  return typeof v === 'string' && v.length > 0;
}

function isStringArray(v: unknown): v is string[] {
  return Array.isArray(v) && v.every((x) => typeof x === 'string');
}

export class LocalAuthAuthority implements AuthAuthority {
  private keys: SigningKey[] = [];
  private store: AuthorityStore;
  private now: () => number;
  private issuer: string;
  private kinds: CredentialKind[];
  private externalIssuers: ExternalIssuer[];
  private clockSkewSeconds: number;
  private maxTtlSeconds: Record<CredentialKind, number>;
  private keyGraceSeconds: number;

  constructor(opts: LocalAuthorityOptions) {
    // Boot validation (Call 9): NaN/Infinity/negative config — e.g. from
    // Number(process.env.X) — must fail closed here, not open at verify.
    if (!opts || typeof opts !== 'object') throw configError('options missing', 'pass { issuer, kinds }');
    if (!isNonEmptyString(opts.issuer)) throw configError('issuer must be a non-empty string', 'set issuer to this authority\'s https identifier');
    if (!Array.isArray(opts.kinds) || opts.kinds.length === 0 || !opts.kinds.every((k) => KINDS.includes(k))) {
      throw configError(`kinds must be a non-empty subset of ${KINDS.join('/')}`, 'declare exactly the kinds this issuer may mint');
    }
    const skew = opts.clockSkewSeconds ?? 60;
    if (!Number.isFinite(skew) || skew < 0 || skew > 3600) {
      throw configError(`clockSkewSeconds=${opts.clockSkewSeconds} is not finite within 0..3600`, 'set a bounded skew in seconds (default 60); check env parsing for NaN');
    }
    const maxTtl: Record<CredentialKind, number> = { ...DEFAULT_MAX_TTL };
    for (const kind of KINDS) {
      const v = opts.maxTtlSeconds?.[kind];
      if (v !== undefined) {
        if (!Number.isFinite(v) || v <= 0) {
          throw configError(`maxTtlSeconds.${kind}=${v} is not a positive finite number`, 'set a positive ttl bound in seconds; check env parsing for NaN');
        }
        maxTtl[kind] = v;
      }
    }
    const grace = opts.keyGraceSeconds ?? (Math.max(...KINDS.map((k) => maxTtl[k])) + skew);
    if (!Number.isFinite(grace) || grace < 0) {
      throw configError(`keyGraceSeconds=${opts.keyGraceSeconds} is not finite and >= 0`, 'set how long rotated keys stay verify-valid, in seconds');
    }
    const externals = opts.externalIssuers ?? [];
    if (!Array.isArray(externals)) throw configError('externalIssuers must be an array', 'pass allowlisted external issuers or omit');
    for (const ext of externals) {
      if (!ext || !isNonEmptyString(ext.iss)
        || !Array.isArray(ext.kinds) || ext.kinds.length === 0 || !ext.kinds.every((k) => KINDS.includes(k))
        || !Array.isArray(ext.algs) || ext.algs.length === 0 || !ext.algs.every((a) => a === 'EdDSA' || a === 'ES256')
        || !Array.isArray(ext.keys) || ext.keys.length === 0) {
        throw configError(`external issuer ${ext?.iss} malformed`, 'each external issuer needs iss, non-empty kinds/algs allowlists, and at least one key');
      }
    }
    if (opts.now !== undefined && typeof opts.now !== 'function') {
      throw configError('now must be a function returning epoch ms', 'omit now for the system clock');
    }

    // Copy config in: later mutation of the caller's objects (e.g.
    // pushing 'user' into opts.kinds) must not widen this authority.
    this.issuer = opts.issuer;
    this.kinds = [...opts.kinds];
    this.externalIssuers = externals.map((e) => ({
      iss: e.iss,
      kinds: [...e.kinds],
      algs: [...e.algs],
      keys: e.keys.map((k) => structuredClone(k)),
    }));
    this.clockSkewSeconds = skew;
    this.maxTtlSeconds = maxTtl;
    this.keyGraceSeconds = grace;
    this.store = opts.store ?? new MemoryAuthorityStore();
    this.now = opts.now ?? (() => Date.now());
  }

  /** Generate the initial signing key. Call once before issue/verify. */
  async init(): Promise<this> {
    if (this.keys.length === 0) await this.rotate();
    return this;
  }

  /**
   * Kid rotation: new signing key; previous keys stay verify-only for
   * the grace window, then retire (dropped from JWKS, rejected at
   * verify). Returns the new kid.
   */
  async rotate(): Promise<string> {
    const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const kid = crypto.randomUUID();
    const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as unknown as Record<string, unknown>;
    const retireAt = this.now() + this.keyGraceSeconds * 1000;
    for (const k of this.keys) if (k.verifyUntil === null) k.verifyUntil = retireAt;
    this.keys.unshift({
      kid,
      privateKey: pair.privateKey,
      publicKey: pair.publicKey,
      publicJwk: { ...jwk, kid, alg: 'EdDSA', use: 'sig' },
      verifyUntil: null,
    });
    this.pruneRetiredKeys();
    return kid;
  }

  private pruneRetiredKeys(): void {
    const nowMs = this.now();
    this.keys = this.keys.filter((k) => k.verifyUntil === null || nowMs <= k.verifyUntil);
  }

  async issue(req: IssueRequest): Promise<{ token: string; jti: string; expiresAt: string }> {
    if (this.keys.length === 0) throw new IssuanceError('authority not initialized: call init() (signing key missing — manifesting the intention failed at boot)');
    if (!KINDS.includes(req.kind)) throw new IssuanceError(`unknown kind '${req.kind}'`);
    if (!isNonEmptyString(req.principalId)) throw new IssuanceError('principalId must be a non-empty string');
    if (!isNonEmptyString(req.audience)) throw new IssuanceError('audience must be a non-empty string');
    if (!Number.isFinite(req.ttlSeconds)) throw new IssuanceError(`ttl ${req.ttlSeconds}s is not finite`);
    if (!this.kinds.includes(req.kind)) {
      throw new IssuanceError(`issuer ${this.issuer} is not authorized to mint kind '${req.kind}' (authorized: ${this.kinds.join(', ')})`);
    }
    const roles = req.claims?.roles ?? [];
    const permissions = req.claims?.permissions ?? [];
    if (!isStringArray(roles) || !isStringArray(permissions)) {
      throw new IssuanceError('roles/permissions must be arrays of strings');
    }
    if (req.claims?.sid !== undefined && !isNonEmptyString(req.claims.sid)) {
      throw new IssuanceError('sid must be a non-empty string when present');
    }
    // Kind/role binding: a visitor credential is pre-account state, it
    // grants nothing. Roles/permissions require user/service kind.
    if (req.kind === 'visitor' && (roles.length > 0 || permissions.length > 0)) {
      throw new IssuanceError('visitor credentials cannot carry roles/permissions; mint user/service kind for grants');
    }
    // Held-grant check (zero-trust §2): mint only roles/permissions the
    // requester itself holds. held* must be string arrays when present —
    // a bare string would Set-iterate into characters and could
    // accidentally "hold" single-char grants; fail closed instead.
    if (req.heldRoles !== undefined && !isStringArray(req.heldRoles)) {
      throw new IssuanceError('heldRoles must be an array of strings');
    }
    if (req.heldPermissions !== undefined && !isStringArray(req.heldPermissions)) {
      throw new IssuanceError('heldPermissions must be an array of strings');
    }
    const held = new Set(req.heldRoles ?? []);
    const unheld = roles.filter((r) => !held.has(r));
    if (unheld.length > 0) {
      throw new IssuanceError(`issuance refused: requester does not hold role(s) ${unheld.join(', ')}`);
    }
    const heldPerms = new Set(req.heldPermissions ?? []);
    const unheldPerms = permissions.filter((p) => !heldPerms.has(p));
    if (unheldPerms.length > 0) {
      throw new IssuanceError(`issuance refused: requester does not hold permission(s) ${unheldPerms.join(', ')}`);
    }
    const maxTtl = this.maxTtlSeconds[req.kind];
    if (req.ttlSeconds <= 0 || req.ttlSeconds > maxTtl) {
      throw new IssuanceError(`ttl ${req.ttlSeconds}s outside policy for kind '${req.kind}' (max ${maxTtl}s)`);
    }
    const nowSec = Math.floor(this.now() / 1000);
    const jti = crypto.randomUUID();
    // Allowlisted claims only: caller-supplied extra claims (principal,
    // admin:true, ...) are stripped, never preserved verbatim.
    const claims: Claims = {
      iss: this.issuer,
      sub: req.principalId,
      aud: req.audience,
      kind: req.kind,
      roles: [...roles],
      permissions: [...permissions],
      iat: nowSec,
      nbf: nowSec,
      exp: nowSec + req.ttlSeconds,
      jti,
      typ: `endgo-${req.kind}`,
      ...(req.claims?.sid ? { sid: req.claims.sid } : {}),
    };
    const key = this.keys[0];
    const token = await signEdDSA({ alg: 'EdDSA', kid: key.kid, typ: 'JWT' }, claims as unknown as Record<string, unknown>, key.privateKey);
    const expiresAt = new Date(claims.exp * 1000).toISOString();
    await this.store.recordIssuance({
      type: 'issuance', jti, principalId: req.principalId, kind: req.kind,
      issuer: this.issuer, at: new Date(this.now()).toISOString(), expiresAt,
      roles: [...roles], permissions: [...permissions], audience: req.audience,
    });
    return { token, jti, expiresAt };
  }

  async verify(token: string, audience: string): Promise<VerifyResult> {
    const invalid = (reason: string): VerifyResult => ({ state: 'invalid', reason });
    if (typeof token !== 'string' || token.length === 0 || token.length > MAX_TOKEN_BYTES) {
      return invalid('malformed token');
    }
    if (!isNonEmptyString(audience)) return invalid('audience required');
    const parsed = parseJwt(token);
    if (!parsed) return invalid('malformed token');
    const { header, payload } = parsed;
    if ('crit' in header) return invalid('crit header not supported');

    // Claim-type validation before any trust decision: malformed claims
    // reject outright — they must never skip revocation or lifetime.
    const { iss, sub, aud, kind, iat, nbf, exp, jti, typ, sid } = payload;
    if (!isNonEmptyString(iss)) return invalid('malformed iss');
    if (!isNonEmptyString(sub)) return invalid('malformed sub');
    if (!isNonEmptyString(jti)) return invalid('malformed jti');
    if (!isNonEmptyString(aud)) return invalid('malformed aud');
    if (typeof kind !== 'string' || !KINDS.includes(kind as CredentialKind)) return invalid('malformed kind');
    const credKind = kind as CredentialKind;
    if (!Number.isFinite(iat) || !Number.isFinite(nbf) || !Number.isFinite(exp)) {
      return invalid('malformed iat/nbf/exp');
    }
    const roles = payload.roles ?? [];
    const permissions = payload.permissions ?? [];
    if (!isStringArray(roles) || !isStringArray(permissions)) return invalid('malformed roles/permissions');
    if (sid !== undefined && !isNonEmptyString(sid)) return invalid('malformed sid');
    // Kind/role binding at verify too: visitor tokens grant nothing,
    // whoever minted them.
    if (credKind === 'visitor' && (roles.length > 0 || permissions.length > 0)) {
      return invalid('visitor credential carries roles/permissions');
    }

    // Resolve issuer plane: own tokens issuer/kid-pinned; external per allowlist.
    let verifyKey: CryptoKey | null = null;
    let alg: VerifyAlg | null = null;
    if (iss === this.issuer) {
      if (header.alg !== 'EdDSA') return invalid(`alg ${header.alg} not allowed for own issuer`);
      if (!this.kinds.includes(credKind)) return invalid(`issuer not authorized for kind '${credKind}'`);
      this.pruneRetiredKeys();
      const key = this.keys.find((k) => k.kid === header.kid);
      if (!key) return invalid('unknown or retired kid');
      // Verify against the stored CryptoKey, never a JWK that has been
      // handed out (JWKS aliasing forgery).
      verifyKey = key.publicKey;
      alg = 'EdDSA';
    } else {
      const ext = this.externalIssuers.find((e) => e.iss === iss);
      if (!ext) return invalid(`untrusted issuer ${iss}`);
      if (!ext.algs.includes(header.alg as VerifyAlg)) return invalid(`alg ${header.alg} not allowlisted for issuer ${iss}`);
      if (!ext.kinds.includes(credKind)) return invalid(`issuer ${iss} not authorized for kind '${credKind}'`);
      const jwk = ext.keys.find((k) => k.kid === header.kid) ?? (ext.keys.length === 1 ? ext.keys[0] : undefined);
      if (!jwk) return invalid('unknown kid');
      const imported = await importJwk(structuredClone(jwk));
      if (!imported || imported.alg !== header.alg) return invalid('key/alg mismatch');
      verifyKey = imported.key;
      alg = imported.alg;
    }
    if (!(await verifySignature(alg, verifyKey, parsed.signingInput, parsed.signature))) {
      return invalid('bad signature');
    }

    const skew = this.clockSkewSeconds;
    const nowSec = Math.floor(this.now() / 1000);
    if (aud !== audience) return invalid('audience mismatch');
    if (typ !== `endgo-${credKind}`) return invalid('typ mismatch');
    if (nowSec > (exp as number) + skew) return invalid('expired');
    if (nowSec + skew < (nbf as number)) return invalid('not yet valid');
    if ((iat as number) > nowSec + skew) return invalid('issued in the future');
    // Verify-side lifetime bound: issuance policy is not the only gate —
    // an external (or compromised-key) token may not outlive the kind's
    // max ttl, however far out its exp sits.
    if ((exp as number) - (iat as number) > this.maxTtlSeconds[credKind] + skew) {
      return invalid(`lifetime exceeds max ttl for kind '${credKind}'`);
    }
    if ((exp as number) <= (iat as number)) return invalid('exp not after iat');

    // Hybrid revocation (Call 3): user/service checked, visitor ttl-only.
    // sub/jti/iat are validated above, so these checks cannot be skipped
    // by malformed claim types.
    if (credKind !== 'visitor') {
      if (await this.store.isRevoked(jti)) return invalid('revoked');
      const before = await this.store.principalRevokedBefore(sub);
      if (before !== null && (iat as number) * 1000 <= before) {
        return invalid('principal revoked');
      }
    }

    // Allowlisted claims out: extra payload fields never reach callers.
    const claims: Claims = {
      iss, sub, aud, kind: credKind,
      roles: [...roles], permissions: [...permissions],
      iat: iat as number, nbf: nbf as number, exp: exp as number,
      jti, typ: typ as string,
      ...(sid ? { sid } : {}),
    };
    return { state: 'authenticated', principal: { kind: credKind, id: sub }, claims };
  }

  async revoke(jti: string, reason: string, principalId = ''): Promise<void> {
    await this.store.recordRevocation({
      type: 'revocation', jti, principalId, issuer: this.issuer,
      at: new Date(this.now()).toISOString(), reason,
    });
  }

  async revokePrincipal(principalId: string, reason: string): Promise<void> {
    await this.store.recordRevocation({
      type: 'revoke-principal', principalId, issuer: this.issuer,
      at: new Date(this.now()).toISOString(), reason,
    });
  }

  async jwks(): Promise<{ keys: Record<string, unknown>[] }> {
    this.pruneRetiredKeys();
    // Deep copies: mutating returned keys must not affect verification.
    return { keys: this.keys.map((k) => structuredClone(k.publicJwk)) };
  }
}

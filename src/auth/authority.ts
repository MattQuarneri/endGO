/**
 * Local AuthAuthority (zero-trust §2, decisions §7.1/3/4):
 * Ed25519 issuance, issuer-kind authorization, issuance policy check,
 * audit records, hybrid revocation (revocation check user/service,
 * ttl-only visitor), kid rotation, ES256/EdDSA external verify plane.
 */
import {
  AuditRecord, AuthAuthority, AuthorityStore, Claims, CredentialKind,
  IssueRequest, IssuanceError, VerifyResult,
} from './types.js';
import { importJwk, parseJwt, signEdDSA, verifySignature, VerifyAlg } from './jwt.js';

export class MemoryAuthorityStore implements AuthorityStore {
  private records: AuditRecord[] = [];
  private revoked = new Set<string>();
  private principalBefore = new Map<string, number>();

  async recordIssuance(rec: AuditRecord): Promise<void> { this.records.push(rec); }
  async recordRevocation(rec: AuditRecord): Promise<void> {
    this.records.push(rec);
    if (rec.jti) this.revoked.add(rec.jti);
    if (rec.type === 'revoke-principal') this.principalBefore.set(rec.principalId, Date.parse(rec.at));
  }
  async isRevoked(jti: string): Promise<boolean> { return this.revoked.has(jti); }
  async principalRevokedBefore(principalId: string): Promise<number | null> {
    return this.principalBefore.get(principalId) ?? null;
  }
  async auditFor(principalId: string): Promise<AuditRecord[]> {
    return this.records.filter((r) => r.principalId === principalId);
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
}

interface SigningKey { kid: string; privateKey: CryptoKey; publicJwk: Record<string, unknown> }

const DEFAULT_MAX_TTL: Record<CredentialKind, number> = { visitor: 3600, user: 900, service: 900 };

export class LocalAuthAuthority implements AuthAuthority {
  private keys: SigningKey[] = [];
  private store: AuthorityStore;
  private now: () => number;

  constructor(private opts: LocalAuthorityOptions) {
    this.store = opts.store ?? new MemoryAuthorityStore();
    this.now = opts.now ?? (() => Date.now());
  }

  /** Generate the initial signing key. Call once before issue/verify. */
  async init(): Promise<this> {
    if (this.keys.length === 0) await this.rotate();
    return this;
  }

  /** Kid rotation: new signing key; previous keys stay verify-only in JWKS. */
  async rotate(): Promise<string> {
    const pair = await crypto.subtle.generateKey('Ed25519', true, ['sign', 'verify']);
    const kid = crypto.randomUUID();
    const jwk = (await crypto.subtle.exportKey('jwk', pair.publicKey)) as unknown as Record<string, unknown>;
    this.keys.unshift({ kid, privateKey: pair.privateKey, publicJwk: { ...jwk, kid, alg: 'EdDSA', use: 'sig' } });
    return kid;
  }

  async issue(req: IssueRequest): Promise<{ token: string; jti: string; expiresAt: string }> {
    if (this.keys.length === 0) throw new IssuanceError('authority not initialized: call init() (signing key missing — manifesting the intention failed at boot)');
    if (!this.opts.kinds.includes(req.kind)) {
      throw new IssuanceError(`issuer ${this.opts.issuer} is not authorized to mint kind '${req.kind}' (authorized: ${this.opts.kinds.join(', ')})`);
    }
    const roles = req.claims?.roles ?? [];
    const held = new Set(req.heldRoles ?? []);
    const unheld = roles.filter((r) => !held.has(r));
    if (unheld.length > 0) {
      throw new IssuanceError(`issuance refused: requester does not hold role(s) ${unheld.join(', ')}`);
    }
    const maxTtl = this.opts.maxTtlSeconds?.[req.kind] ?? DEFAULT_MAX_TTL[req.kind];
    if (req.ttlSeconds <= 0 || req.ttlSeconds > maxTtl) {
      throw new IssuanceError(`ttl ${req.ttlSeconds}s outside policy for kind '${req.kind}' (max ${maxTtl}s)`);
    }
    const nowSec = Math.floor(this.now() / 1000);
    const jti = crypto.randomUUID();
    const claims: Claims = {
      ...req.claims,
      iss: this.opts.issuer,
      sub: req.principalId,
      aud: req.audience,
      kind: req.kind,
      roles,
      permissions: req.claims?.permissions ?? [],
      iat: nowSec,
      nbf: nowSec,
      exp: nowSec + req.ttlSeconds,
      jti,
      typ: `endgo-${req.kind}`,
    };
    if (req.claims?.sid) claims.sid = req.claims.sid;
    const key = this.keys[0];
    const token = await signEdDSA({ alg: 'EdDSA', kid: key.kid, typ: 'JWT' }, claims as unknown as Record<string, unknown>, key.privateKey);
    const expiresAt = new Date(claims.exp * 1000).toISOString();
    await this.store.recordIssuance({
      type: 'issuance', jti, principalId: req.principalId, kind: req.kind,
      issuer: this.opts.issuer, at: new Date(this.now()).toISOString(), expiresAt,
    });
    return { token, jti, expiresAt };
  }

  async verify(token: string, audience: string): Promise<VerifyResult> {
    const parsed = parseJwt(token);
    if (!parsed) return { state: 'invalid', reason: 'malformed token' };
    const { header, payload } = parsed;
    const iss = payload.iss as string;
    const kind = payload.kind as CredentialKind;

    // Resolve issuer plane: own tokens issuer/kid-pinned; external per allowlist.
    let verifyKey: CryptoKey | null = null;
    let alg: VerifyAlg | null = null;
    if (iss === this.opts.issuer) {
      if (header.alg !== 'EdDSA') return { state: 'invalid', reason: `alg ${header.alg} not allowed for own issuer` };
      if (!this.opts.kinds.includes(kind)) return { state: 'invalid', reason: `issuer not authorized for kind '${kind}'` };
      const key = this.keys.find((k) => k.kid === header.kid);
      if (!key) return { state: 'invalid', reason: 'unknown kid' };
      const imported = await importJwk(key.publicJwk);
      verifyKey = imported?.key ?? null;
      alg = 'EdDSA';
    } else {
      const ext = (this.opts.externalIssuers ?? []).find((e) => e.iss === iss);
      if (!ext) return { state: 'invalid', reason: `untrusted issuer ${iss}` };
      if (!ext.algs.includes(header.alg as VerifyAlg)) return { state: 'invalid', reason: `alg ${header.alg} not allowlisted for issuer ${iss}` };
      if (!ext.kinds.includes(kind)) return { state: 'invalid', reason: `issuer ${iss} not authorized for kind '${kind}'` };
      const jwk = ext.keys.find((k) => k.kid === header.kid) ?? (ext.keys.length === 1 ? ext.keys[0] : undefined);
      if (!jwk) return { state: 'invalid', reason: 'unknown kid' };
      const imported = await importJwk(jwk);
      if (!imported || imported.alg !== header.alg) return { state: 'invalid', reason: 'key/alg mismatch' };
      verifyKey = imported.key;
      alg = imported.alg;
    }
    if (!verifyKey || !alg) return { state: 'invalid', reason: 'no verification key' };
    if (!(await verifySignature(alg, verifyKey, parsed.signingInput, parsed.signature))) {
      return { state: 'invalid', reason: 'bad signature' };
    }

    const skew = this.opts.clockSkewSeconds ?? 60;
    const nowSec = Math.floor(this.now() / 1000);
    if (payload.aud !== audience) return { state: 'invalid', reason: 'audience mismatch' };
    if (payload.typ !== `endgo-${kind}`) return { state: 'invalid', reason: 'typ mismatch' };
    if (typeof payload.exp !== 'number' || nowSec > payload.exp + skew) return { state: 'invalid', reason: 'expired' };
    if (typeof payload.nbf === 'number' && nowSec + skew < payload.nbf) return { state: 'invalid', reason: 'not yet valid' };
    if (!payload.sub || !payload.jti) return { state: 'invalid', reason: 'missing sub/jti' };

    // Hybrid revocation (Call 3): user/service checked, visitor ttl-only.
    if (kind !== 'visitor') {
      if (await this.store.isRevoked(payload.jti as string)) return { state: 'invalid', reason: 'revoked' };
      const before = await this.store.principalRevokedBefore(payload.sub as string);
      if (before !== null && typeof payload.iat === 'number' && payload.iat * 1000 <= before) {
        return { state: 'invalid', reason: 'principal revoked' };
      }
    }

    const claims = payload as unknown as Claims;
    claims.roles = Array.isArray(payload.roles) ? (payload.roles as string[]) : [];
    claims.permissions = Array.isArray(payload.permissions) ? (payload.permissions as string[]) : [];
    return { state: 'authenticated', principal: { kind, id: payload.sub as string }, claims };
  }

  async revoke(jti: string, reason: string, principalId = ''): Promise<void> {
    await this.store.recordRevocation({
      type: 'revocation', jti, principalId, issuer: this.opts.issuer,
      at: new Date(this.now()).toISOString(), reason,
    });
  }

  async revokePrincipal(principalId: string, reason: string): Promise<void> {
    await this.store.recordRevocation({
      type: 'revoke-principal', principalId, issuer: this.opts.issuer,
      at: new Date(this.now()).toISOString(), reason,
    });
  }

  async jwks(): Promise<{ keys: Record<string, unknown>[] }> {
    return { keys: this.keys.map((k) => k.publicJwk) };
  }
}

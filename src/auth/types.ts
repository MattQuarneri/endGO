/**
 * Identity vocabulary (docs/identity.design.md, docs/zero-trust.design.md §7).
 * Principal kinds are core endGO vocabulary; auth systems are bindings.
 */

export type PrincipalKind = 'anonymous' | 'visitor' | 'user' | 'service';

/** Kinds a credential can be minted for (anonymous is absence of credential). */
export type CredentialKind = Exclude<PrincipalKind, 'anonymous'>;

export interface Principal {
  kind: PrincipalKind;
  id: string | null;
}

export interface Claims {
  iss: string;
  sub: string;
  aud: string;
  kind: CredentialKind;
  roles: string[];
  permissions: string[];
  iat: number;
  nbf: number;
  exp: number;
  jti: string;
  /** Token type distinguishing visitor/user/service tokens. */
  typ: string;
  sid?: string;
  [key: string]: unknown;
}

export interface IssueRequest {
  kind: CredentialKind;
  principalId: string;
  audience: string;
  ttlSeconds: number;
  claims?: { roles?: string[]; permissions?: string[]; sid?: string; [key: string]: unknown };
  /**
   * Roles the requesting actor itself holds. Issuance is policy-checked:
   * issue() refuses to mint roles the requester does not hold
   * (zero-trust §2). Omit only when minting no roles.
   */
  heldRoles?: string[];
  /**
   * Permissions the requesting actor itself holds. Issuance is
   * policy-checked: issue() refuses to mint permissions the requester
   * does not hold (zero-trust §2). Omit only when minting no permissions.
   */
  heldPermissions?: string[];
  proof?: unknown;
}

export type VerifyResult =
  | { state: 'authenticated'; principal: Principal; claims: Claims }
  | { state: 'invalid'; reason: string };

/** Auditable issuance/revocation record (zero-trust §2: audit is state). */
export interface AuditRecord {
  type: 'issuance' | 'revocation' | 'revoke-principal';
  jti?: string;
  principalId: string;
  kind?: CredentialKind;
  issuer: string;
  at: string; // ISO timestamp
  reason?: string;
  expiresAt?: string;
  /** The grant, recorded at issuance so audit shows what was given. */
  roles?: string[];
  permissions?: string[];
  audience?: string;
}

/**
 * State the authority needs (CloudC owns this in deployment:
 * auth:issuance:<jti>, auth:revocation:<jti> subjects). The in-memory
 * implementation is for tests/dev; production binds CloudC subjects.
 */
export interface AuthorityStore {
  recordIssuance(rec: AuditRecord): Promise<void>;
  recordRevocation(rec: AuditRecord): Promise<void>;
  isRevoked(jti: string): Promise<boolean>;
  /** Epoch ms before which all tokens for the principal are revoked, if any. */
  principalRevokedBefore(principalId: string): Promise<number | null>;
  /** Audit query: records searchable by principal. */
  auditFor(principalId: string): Promise<AuditRecord[]>;
}

export interface AuthAuthority {
  issue(req: IssueRequest): Promise<{ token: string; jti: string; expiresAt: string }>;
  verify(token: string, audience: string): Promise<VerifyResult>;
  revoke(jti: string, reason: string, principalId?: string): Promise<void>;
  revokePrincipal(principalId: string, reason: string): Promise<void>;
  jwks(): Promise<{ keys: Record<string, unknown>[] }>;
}

export class IssuanceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'IssuanceError';
  }
}

/** Boot-time config validation failure: fail closed, with guidance (Call 9). */
export class AuthConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AuthConfigError';
  }
}

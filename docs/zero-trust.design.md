# Zero-Trust Posture

Status: design draft, 2026-12-20. No code yet.
Decision owner: Matthew (open calls in §6).

Separate doc on purpose: "zero trust" is a buzzword until each principle
is tied to a named mechanism. This doc is that mapping for endGO — what
already implements it, what is specified, what is missing.

One line: **never trust ambient context — every request carries its own
proof, and every layer re-checks.**

## 1. Principles -> mechanisms

| Principle | Mechanism | State |
|---|---|---|
| Identity per request, no ambient trust | Identity layer resolves a principal (visitor/user/service) on every request (`docs/identity.design.md`) | Specified |
| Invalid proof is rejection, never downgrade | Tri-state resolution: authenticated / no-credential / invalid | Specified |
| Claims only as good as their issuer | Issuer-bound JWT trust: each issuer authorized for specific principal kinds; a visitor issuer cannot mint `kind: 'user'` | Specified |
| Authorization re-checked, not inherited | `accessControl` default-deny; MCP discovery + call enforcement share one evaluator, re-checked per `tools/call`; SDEP scope checks per verb | Built |
| Fail closed at boot | Capability manifest reconciliation (declared/probed/configured); env enables/links/narrows, never widens | Built |
| Change needs proof and review | SDEP Ed25519-signed deployments; CloudC Init as inspectable plan before `Apply` | Built |
| Least privilege by kind | Visitor privileges capped; claim single-winner + CSRF; sign-out retires to fresh visitor | Specified |
| No operator in the trust path | Auth state in the deployment's own CloudC subjects, not a hosted identity vendor | Specified |
| Secrets never ambient | Env/vault only; missing secret is boot error outside declared dev mode | Specified |

## 2. Credential issuance: the AuthAuthority abstraction

Verification is half the system. The other half — who may mint which
credential, under what policy, with what revocation — needs a named
abstraction: **AuthAuthority**.

Yes, it belongs alongside CloudC, with a precise division of labor:

- **AuthAuthority owns policy and cryptography**: issuance rules per
  principal kind, signing keys, token formats, rotation, revocation
  decisions.
- **CloudC owns state**: issuance log, revocation list, visitor records,
  claim records — as subjects with policies (`persistent`, `searchable`
  by `jti`/principal, ttl where expiry is intrinsic). Same multi-cloud
  story as auth state: SQLite locally, D1/KV on Cloudflare, declared in
  the manifest, fail-closed if unavailable.

```ts
interface AuthAuthority {
  /** Mint a credential for a principal, if policy allows this issuer
      to mint this kind. Every issuance is logged. */
  issue(req: {
    kind: 'visitor' | 'user' | 'service';
    principalId: string;
    audience: string;
    ttlSeconds: number;
    claims?: Record<string, unknown>;   // roles/permissions, policy-checked
    proof?: unknown;                    // session, claim record, service key
  }): Promise<{ token: string; jti: string; expiresAt: string }>;

  /** Verify signature, issuer-kind authorization, audience, expiry,
      and revocation. Tri-state result, never silent downgrade. */
  verify(token: string, audience: string): Promise<
    | { state: 'authenticated'; principal: Principal; claims: Claims }
    | { state: 'invalid'; reason: string }
  >;

  revoke(jti: string, reason: string): Promise<void>;
  revokePrincipal(principalId: string, reason: string): Promise<void>;

  /** Public keys for verifiers (JWKS), with kid rotation. */
  jwks(): Promise<unknown>;
}
```

Implementations, same interface:

1. **Local authority** — Ed25519 signing (WebCrypto, zero-dependency),
   keys from env/vault, state in CloudC. Mints visitor and service
   tokens; user tokens only against a proven session.
2. **Better Auth authority** — delegates user issuance to Better Auth
   (session + JWT plugin), adapted into the claims mapping; visitor and
   service kinds still local. Better Auth remains a provider, not the
   authority of record for kinds it does not own.
3. **External authority** — OIDC issuer verification only (`issue`
   refuses); for deployments trusting an outside IdP for users while
   keeping visitor/service local.

Rules that make it zero-trust rather than token-shaped:

- **Issuance is policy-checked, not caller-trusted.** `issue()` checks
  issuer-kind authorization and claim grants itself; a handler cannot
  mint roles it does not hold.
- **Every issuance and revocation is an auditable CloudC record**
  (`auth:issuance:<jti>`, `auth:revocation:<jti>`), searchable by
  principal. Audit is state, not log scraping.
- **Short ttl + refresh over long-lived tokens.** Revocation list is
  the backstop, expiry is the mechanism.
- **Key rotation is routine**: `kid` in every token, JWKS publishes
  current + previous, rotation never invalidates live tokens abruptly.
- **Service credentials are issued, not configured.** Service-to-service
  calls present short-lived service JWTs minted against a service key;
  no shared static secrets between instances.

## 3. What zero-trust still needs (gaps)

1. **Service identity issuance** — §2 specifies it; nothing built.
2. **Device/session posture in policy** — `Requestor.device` exists;
   no policy consumes it (new device -> step-up auth, etc.).
3. **Continuous verification** — session revocation exists via Better
   Auth; risk-based re-authentication does not.
4. **Audit trail joining** principal + authorization decision + CloudC
   plan/deployment, queryable as one record.
5. **Network posture** — mTLS where the transport supports it
   (manifest-declared), as defense in depth under token proof, never
   instead of it.

## 4. Relationship to other docs

- `docs/identity.design.md` — principal kinds, transports, provider
  interface, claim. AuthAuthority is the issuance half of that layer.
- `docs/cloudc-auth.design.md` — Better Auth state on CloudC;
  AuthAuthority state follows the same subject/policy pattern.
- Capability manifest — authority requirements (signing key present,
  revocation store persistent+searchable) declared and reconciled at
  boot, fail closed.

## 5. Build order

1. `AuthAuthority` interface + local Ed25519 implementation, CloudC
   issuance/revocation subjects, JWKS endpoint.
2. Visitor provider on the authority (issue/refresh/retire).
3. Service tokens + service-to-service verification in middleware.
4. Better Auth authority adapter (user kind delegation).
5. Audit query surface (principal -> issuances, revocations, decisions).

## 6. Open calls (Matthew)

1. Local authority signing: Ed25519 only, or also ES256 for JWT
   ecosystem compatibility?
2. Revocation check on every verify (state lookup) vs short-ttl-only
   with revocation for emergencies?
3. Does AuthAuthority live in core (`src/auth/`) as identity
   vocabulary, or optional export like the Better Auth binding?
4. Visitor token format: JWT (uniform) or opaque signed cookie
   (smaller, server-state lookup)?

## 7. Decisions (2026-12-20/21, Matthew)

Walked in downstream-impact order; these are decided, not open:

1. **AuthAuthority in core** (`src/auth/` identity vocabulary).
2. **Better Auth binding = optional export, structural types** — root
   stays dependency-free; peer is runtime-only; Better Auth adapter
   conformance tests carry drift risk.
3. **Hybrid revocation** — short ttl + revocation check for
   user/service (briefly cached, window declared), ttl-only visitor.
4. **Ed25519 issuance + verify, ES256 verify** — mint narrow, verify
   by plane (own tokens issuer/kid-pinned; WebAuthn credentials broad
   COSE -8/-7/-257; external issuers per-issuer allowlist).
   WebAuthn-native posture; taskimatic `srv/auth` is ceremony/state
   precedent, verification rebuilt to these rules.
5. **Both JWT and SSC** (Secret Signed Cookie), per-endpoint via
   accessControl policy declaring accepted kinds + credential types;
   undeclared = deny.
6. **Cloudland/SQLite first, Cloudflare parity second.**
7. **Passkey-first via Better Auth plugin + email/password fallback**;
   organization next; protocol-native WebAuthn named future option.
   Passkey userVerification: required (UV true by construction).
8. **Session policy via CloudC platform model** —
   `persistent: true, fast: true` intent compiled per platform:
   in-memory Cache object (VisitorsCache precedent) with pluggable
   persistence backing (append-log file / SQLite / S3 snapshot / KV /
   Durable Object) and write policy (through/back/behind).
   `storeSessionInDatabase` semantics preserved, cookieCache off,
   UV/auth_time/authMethod in Requestor.
9. **Manifest declares intent; boot delivers or errors with guidance.**
   The capability manifest declares auth methods, RP ID, credential
   transports, and required capabilities; boot reconciliation must
   deliver the declared intent or fail closed with guidance naming
   what went wrong "manifesting the intention" — which requirement,
   on which platform capability, and what would satisfy it. META
   CAPABILITIES reports the auth binding and methods.

# Identity Layer — Visitor / User / Service, JWT

Status: design draft, 2026-12-20. No code yet.
Decision owner: Matthew.

Separate from `cloudc-auth.design.md` on purpose: identity is core endGO
vocabulary (like `Requestor`), auth systems are bindings. Better Auth is
one provider behind this layer; other auth systems plug in the same way.

Better Auth is one provider behind a general identity layer, so every
auth flow — account or not — resolves into the same `Requestor`.

### Principal kinds

- **Visitor** — no account, but a stable identity: a server-issued
  visitor id (`auth:visitor:<id>` CloudC subject, ttl-refreshed) so
  carts, drafts, rate limits, and preferences attach to someone.
  Recognized but unregistered, not anonymous.
- **User** — has an account. Better Auth today; any provider tomorrow.
- **Service/agent** — API keys, MCP actors, SDEP scopes.

All three resolve into one `Requestor` snapshot with a `kind`
discriminator. Handlers and `accessControl` reason about kind + roles +
permissions, never about which provider authenticated.

### Credential transports

JWT is a transport, not an identity system:

- **Session cookie** — browser, Better Auth native.
- **JWT bearer** — mobile, agents, cross-service. One claims mapping:
  `sub` -> principal id, `kind`, `roles`, `permissions`,
  `iss` -> `authProvider`, `exp`. Visitor JWTs are short-lived and
  refreshable; user JWTs are minted from a session (Better Auth JWT
  plugin) or by endGO itself. Verification is one `bearerAuth` verify
  callback; issuance policy (who may mint which kind) is the security
  decision.
- **API key / opaque token** — services.

### Provider interface

```ts
interface IdentityProvider {
  resolve(request: Request): Promise<AuthIdentity | null>;
  mount?(app: endGO): void; // provider routes, e.g. Better Auth /api/auth/*
}
```

Better Auth is one provider (session cookie + JWT plugin). A built-in
visitor provider issues/recognizes visitor tokens over CloudC state.
OIDC, passkey-only, or wallet providers slot in without handler changes.

### Visitor -> user upgrade (claim)

The flow every app re-invents badly, specified once: visitor state
accumulates under `visitor:<id>`; on sign-up/sign-in an explicit,
idempotent **claim** step merges visitor state into the user and
retires the visitor token. Sign-out returns to a *fresh* visitor, never
the old one, so shared-device leakage cannot resurrect account-linked
state.

## Amendments from identity review (2026-12-20)

Checked against live branch `8c56aa69` and main code (`src/types.ts`,
`src/builtins/auth.ts`, `src/builtins/accessControl.ts`,
`src/requestor.ts`). The sketch above needs these to be buildable
without fail-open edges:

1. **Principal is a new field; `user` stays user-only.** Neither
   `Requestor` nor `AuthIdentity` has `kind` or a principal id today,
   and `requireAuth` plus accessControl `auth: true` /
   default-deny all test `requestor.user !== null`. So a visitor
   must never be placed in `user` (it would pass account-only
   checks), and with `user: null` the visitor id would be
   unreachable. Add
   `principal: { kind: 'anonymous' | 'visitor' | 'user' | 'service', id: string | null }`
   to both types (anonymous is the fourth state
   `createInitialRequestor` already produces); `user` is non-null
   only for `kind: 'user'`. accessControl gains a `kinds`
   constraint; `auth: true` keeps meaning account (`kind: 'user'`)
   unless a rule names kinds explicitly.
2. **Resolution is tri-state, never silent downgrade.**
   `resolve()` returning `null` cannot distinguish no credential
   from an invalid/expired/forged one. Return
   `authenticated | no-credential | invalid`; `invalid` never falls
   through to the visitor provider. Credential precedence when
   several are present (session cookie + bearer) is explicit
   config, and two credentials naming different principals reject
   rather than one silently winning.
3. **Providers need an issuance surface.** `resolve(request)` alone
   cannot set/rotate/clear the visitor cookie, refresh a visitor
   JWT, or retire a token on claim/sign-out. The interface needs
   issue/refresh/retire hooks returning headers for the middleware
   to merge. Visitor cookies are signed (never a raw guessable id),
   `__Host-` prefixed, HttpOnly/Secure/SameSite; server state is
   keyed by a hash of the visitor token, not the token itself.
4. **JWT trust is bound to issuer, not claims.** Validate `iss`
   against an allowlist where each issuer is authorized for
   specific kinds (a visitor issuer can never mint `kind: 'user'`,
   whatever the token claims), plus `aud`, an `alg` allowlist,
   `kid`/JWKS rotation, `exp`/`nbf` with bounded clock skew, and a
   `typ` distinguishing visitor/user/service tokens. `roles` /
   `permissions` claims are trusted only from issuers authorized
   to grant them. User JWTs carry `jti`/`sid` so sign-out and
   session revocation can actually revoke; Better Auth's JWT
   plugin payload is adapted into this mapping, not assumed to
   already match it.
5. **Claim is a single-winner, resumable transaction.** It
   requires the authenticated user session and the visitor
   credential in the same request, with CSRF protection (a planted
   or stolen visitor token must not merge into whoever signs in
   next). Exactly one account can claim a visitor: that needs the
   insert-only claim record of the insert-only gap (§6 of cloudc-auth.design.md), not check-then-write.
   Merge is per state family with a declared conflict policy;
   partial failure resumes from the claim record rather than
   half-merging. Retiring the visitor means server-side revocation
   (refresh tokens included), not just clearing a cookie.
6. **Visitor minting is an abuse surface.** Unauthenticated
   minting is unbounded (Sybil visitors reset any visitor-keyed
   rate limit and grow `auth:visitor:*` state). Issue visitors
   lazily on first stateful need, throttle minting, cap visitor
   state, refresh ttl only past half-life (no write per request),
   and never use visitor id as the sole rate-limit key — pair it
   with IP/device signals.

## Decisions

See `docs/zero-trust.design.md` §7. Identity-specific: AuthAuthority
in core; hybrid revocation; Ed25519 issuance, ES256 verify; both JWT
and SSC per-endpoint via accessControl; WebAuthn-native, passkey-first.
Reference implementation precedent: taskimatic `srv/auth/`
(strategies, IIdentityService visitor->user linking, VisitorsCache) —
ceremony/state shape ported, verification rebuilt to these rules.

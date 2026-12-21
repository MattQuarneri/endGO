# Test Plan — Auth, Identity, Zero-Trust

Status: design draft, 2026-12-21. Decisions in
`docs/zero-trust.design.md` §7 are the spec under test.

## Principles

- **endGO testing endGO.** Cases live in the test-suite registry
  (`examples/test-suite/`); page, agent CLI, and `bun test` run the
  same cases through the same run API.
- **Manifest as oracle.** A case whose required capability the manifest
  does not declare skips with a reason naming the missing capability —
  never silently passes, never fails for the wrong reason.
- **Spec-to-test traceability.** Every specified behavior maps to a
  case id below. "Matches the docs" is checkable, not asserted.
- **Negative cases are the zero-trust proof.** If the security cases
  are not in the registry, the posture is a claim, not a demonstration.
- **Parity is the multi-cloud proof.** Same registry, cloudland and
  Cloudflare: identical results or skip-with-reason.
- **Passkey cases name their driver.** CDP virtual authenticator for
  page/agent runs, crafted attestation vectors for server runs; a
  ceremony case that skips everywhere proves nothing.
- **Injectable clock + per-case reset.** CaseContext carries a clock
  (ttl, staleness, step-up, challenge expiry) and state reset, so
  cases never sleep, flake, or leak into parity runs.
- **Auth capabilities in the manifest type first.** Auth cases can
  skip-with-reason only once Call 9's manifest surface exists; build
  order respects that.

## 1. Conformance suites

| Case id | Spec | Asserts |
|---|---|---|
| `conf-betterauth-adapter` | cloudc-auth §4 | Better Auth's own adapter test utilities pass against `cloudCAdapter` on cloudland/SQLite |
| `conf-authority-local` | zero-trust §2 | Local Ed25519 authority: issue/verify/revoke/revokePrincipal/jwks, kid rotation without invalidating live tokens |
| `conf-authority-betterauth` | zero-trust §2 | Better Auth authority delegation: user kind only, claims mapping adapted, visitor/service refused |
| `conf-authority-external` | zero-trust §2 | External OIDC authority: verify-only, `issue` refuses, per-issuer alg/kind allowlist |
| `conf-identity-provider` | identity | Tri-state resolution, issuance hooks, claim, for each provider (visitor, Better Auth, external) |
| `conf-packaging-structural` | Call 2 | Root builds/types with better-auth absent; shipped `.d.ts` names no Better Auth types; pinned-version drift fails conformance |
| `conf-cache-backings` | cloudc-auth §12 | Cache object against each backing (none, append-log, SQLite, S3 snapshot, KV): ttl, atomic getAndDelete/increment, restart recovery per declared durability |

## 2. Flow cases

| Case id | Spec | Asserts |
|---|---|---|
| `flow-visitor-claim` | identity | Visitor minted lazily → state accumulates → sign-up → claim merges state → visitor retired → sign-out → fresh visitor, old state unreachable |
| `flow-passkey-signup` | cloudc-auth, Call 7 | Passkey registration (UV required) → session → protected notes 200; anonymous 401 |
| `flow-password-fallback` | Call 7 | Email/password sign-in works; authMethod/authTime stamped; UV false |
| `flow-service-token` | zero-trust §2 | Service JWT issued against service key → service-to-service call accepted; visitor/user credential on service route rejected |
| `flow-ssc-jwt-exchange` | Call 5 | SSC cookie exchanged for JWT where policy allows; per-endpoint credential rules enforced both ways |
| `flow-session-db-authoritative` | Call 8 | Cache wiped/restarted → session still resolves from Database (`storeSessionInDatabase` semantics) |
| `flow-step-up` | Call 8 | Sensitive route requires UV within N minutes; stale auth_time triggers step-up, fresh passkey assertion satisfies |

## 3. Negative / security cases

| Case id | Spec | Asserts |
|---|---|---|
| `sec-forged-jwt` | identity | Forged/expired JWT rejected as invalid, never downgraded to visitor |
| `sec-issuer-kind` | zero-trust §2 | Visitor issuer cannot mint `kind: 'user'`; token claiming user kind from visitor issuer rejected |
| `sec-alg-confusion` | Call 4 | HS256/none/wrong-alg tokens rejected; own tokens verified issuer/kid-pinned only |
| `sec-revoked-token` | Call 3 | Revoked user/service token rejected within declared staleness window; visitor retirement immediate via SSC |
| `sec-claim-replay` | identity | Second claim on same visitor fails; claim without CSRF proof fails; claim by different account after first claim fails |
| `sec-credential-revoke` | Call 8 | Revoking a passkey credential kills sessions minted from it |
| `sec-clone-detection` | identity | Assertion with non-increasing signCount rejected and credential flagged |
| `sec-origin-rpid` | Call 9 | Boot fails closed on RP ID / origin mismatch, error names requirement and remedy |
| `sec-boot-fail-closed` | Call 9 | Missing secret, unmet persistent+searchable capability, unavailable backing: boot errors with guidance manifesting the intention |
| `sec-search-no-secrets` | cloudc-auth §11.1 | Search index contains no password hashes, session tokens, or verification values |
| `sec-visitor-sybil` | identity | Visitor minting throttled; visitor id alone never sole rate-limit key; visitor state capped |
| `sec-webauthn-ceremony` | Call 7 | Origin mismatch, challenge replay/expired/unbound, userHandle mismatch, non-UV assertion (if UV required) all rejected |
| `sec-session-fields-forgery` | Call 8 | Client cannot write authMethod/authTime/userVerified; authTime immune to refresh; credential link populated or fallback engaged |
| `sec-credential-precedence` | Call 5 | Two credentials, different principals → reject; visitor never satisfies `auth: true`; undeclared route denied |
| `sec-claim-concurrent` | identity | Parallel claims: exactly one winner; partial failure resumes, never half-merges |
| `sec-issuance-policy-audit` | zero-trust §2 | `issue()` refuses unheld roles; issuance/revocation records searchable by principal; ES256 accepted only from allowlisted issuer |
| `conf-cache-write-policy` | Call 8 | Through/back/behind durability windows as declared; torn append-log tail recovered; second instance coherent within window |
| `sec-cookiecache-revocation` | Call 8 | cookieCache off by default; if enabled, manifest declares maxAge as revocation staleness window |

## 4. Parity cases

| Case id | Spec | Asserts |
|---|---|---|
| `parity-registry-cloudflare` | Call 6 | Full registry on Cloudflare provider: same pass set as cloudland, skips name missing capabilities |
| `parity-cache-backings` | cloudc-auth §12 | Session/visitor behavior identical across SQLite, append-log, KV backings within declared durability |
| `parity-meta-honesty` | Call 9 | META CAPABILITIES auth methods/transports/RP ID match served reality; env widening attempt fails boot |
| `parity-manifest-oracle` | capability manifest | Removing a declared capability converts passes to skip-with-reason, never to silent pass |

## 5. Build order

1. Conformance harness shapes (authority, provider, cache) with local
   implementations — failing cases first, TDD.
2. Flow cases against demo binding (fifth binding: auth).
3. Negative cases alongside each mechanism as it lands; a mechanism
   without its negative case is not done.
4. Parity run on Cloudflare; publish pass/skip matrix in README.

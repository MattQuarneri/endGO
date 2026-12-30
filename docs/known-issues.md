# endGO known issues

Step 5 of the TDD procedure: known issues (with defaults and
non-working/underspecified work) and next steps bridging documented
intention ([policy.design.md](./policy.design.md),
[deployment.design.md](./deployment.design.md), step 1) and code
(step 4). Pending truths are specified by failing tests in
`pending-tests/policy.pending.ts` and
`pending-tests/deployment.pending.ts` (`npm run test:pending` runs
both); this file is the prose index of that gap. Updated 2026-12-30.

## Pending truths (tests checked in, currently failing)

16 pending tests, 0 passing — by design. Policy truths 1–11 name
their desired truth in policy.design.md §2; deployment truths
12–16 in deployment.design.md §2/§7:

1. accessControl HTTP defaults allow when `defaultPolicy` omitted; MCP
   defaults deny. Desired: deny both / require explicit. (§2.7)
2. CORS by omission allows `*`. Desired: no allow-origin by omission. (§2.7)
3. Credentialed CORS by omission reflects arbitrary origin. Desired: no
   reflection without explicit origin. (§2.7)
4. Unknown connection option keys silently ignored (`maxMesageBytes`
   defaults to 65536). Desired: boot error naming the key. (§2.4)
5. Paddle `environment` typo (config-file value) selects live API.
   Desired: boot error. (§2.8)
6. Paddle `environment` omitted defaults live. Desired: explicit
   required. (§2.8)
7. Purchase amount verification has zero, unconfigurable tolerance; a
   coupon/discount grants nothing. Desired: `amountToleranceMinor`
   policy field. Purchases only; subscriptions not amount-checked. (§2.9)
8. No `definePolicy` root, no `DEFAULT_*_POLICY` exports. (§2.1–2.2)
9. `definePolicy` unknown-key rejection (follows 8). (§2.4)
10. `timeoutMs: NaN` not rejected at definition; coerces to ~1ms at
    runtime, breaking every request. Desired: boot validation finite
    > 0 or absent. (`timeoutMs <= 0` currently means no timeout.) (§2.10)
11. `timeoutMs: Infinity` likewise unrejected. (§2.10)
12. Deployment example (`examples/deployment/`) is in-memory only:
    restart loses packages, practice reports, ledger, and LIVE.
    Desired: persistent deployment store binding.
    (deployment.design §7)
13. Uploaded packages are unsigned: hash verification proves bytes
    match the manifest, not that the manifest is trusted; uploaded
    code is trusted code execution gated only by the bearer token.
    Desired: signed upload verification before code loads. (§5, §7)
14. SDEP core does not enforce the practice gate: a caller with
    direct plane access can PROMOTE without practice. The gate is
    the example manager's convention, not the protocol's. (§3, §7)
15. Polyglot/wasm packages do not execute: `RUNTIME wasm` is a
    label SDEP checks against the advertised list; only JS handlers
    run. (§7)
16. PREVIOUS (the big hook's target) is a single in-memory slot:
    lost on restart, toggles on rollback, remembers only
    `routes[0]` of a split. Desired: durable PREVIOUS. (§7)

## Known issues without pending tests yet

From the 2026-12-28 policy audit (~88 configurable / 62 hardcoded to
externalize / 46 invariants / 15 doc-code disagreements); pending tests
are added as each wave starts, docs → tests → code:

- **Ceilings/floors missing:** webhook replay `toleranceSec` unbounded,
  auth TTLs/`keyGraceSeconds`/SSC ttl unbounded, Guard threshold can
  effectively disable suspension, negative refund window/claim TTL
  unchecked. Config must narrow within code ceilings, never widen.
- **Docs promise knobs that don't exist:** trialing-grants policy,
  `pastDueGraceMs`, partial-refund threshold (boolean only), refund
  14-day/per-SKU/subscription-current-period (code: 30-day global, full
  amount, purchases only), `cancelSubscription({atPeriodEnd})`
  (hardcoded next period), owner-configured retention (hardcoded 90-day
  clamp + last-1000, no purge, audit unbounded). The commerce design
  doc's "every policy knob is explicit configuration" is not yet true.
- **Hardcoded tail:** intent TTL 30 min, rolling-window spend semantics,
  disputed-buyer blocking, approval `== threshold` semantics, USD
  fallback, no global quantity cap, refund reservation never expires on
  provider error, consent category set + legacy personalization←tracking
  fallback, offer scoring weights, claim token size, beta capabilities
  satisfy requirements without opt-in, META CAPABILITIES exposes binding
  values (doc says names only), Lambda/Workers `maxRequestMs: null`,
  UDP queue cap literal, WS `maxFrameBytes` unbounded by default, cache
  unbounded + miss-only increment default, Guard signal weights/decay,
  resolver precedence unvalidated.
- **Platform gaps (honest, unchanged):** Bun/Deno UDP beta (live
  loopback unverified), Node/Fastly WebSockets none, Cloudflare inbound
  TCP beta unimplemented (fail-closed), Fastly CLI build/deploy
  unverified, no `fastly-compute` capability profile, HTTP/3
  ingress-only, gRPC translated-only, trusted client address not
  surfaced.
- **Commerce gaps:** Stripe seam-only, Shopify physical parked, durable
  store bindings not shipped (in-memory reference; cross-instance
  atomicity needs store compare-and-swap), no live Paddle sandbox
  end-to-end run, MCP projection / unified-event emission / Guard
  dispute wiring designed not built.

## Shipped defaults awaiting ratification

Built defaults, **not** Matthew's decisions until he ratifies the shipped
value (they become policy fields; see policy.design.md §5): past-due
immediate revoke, agent mandate + approval-above-threshold, refund
window, connection open/close 10s and idle 300s timeouts and caps,
`requireRegisteredMandate` permissive default, amount tolerance zero.
Deployment example (`DEFAULT_DEPLOYMENT_POLICY`, deployment.design
§7): practice `minRequests 6`, `maxErrorRate 0`, `maxP95Ms 1000`,
`requiredChecks [health, list-notes, create-note]`,
`maxPracticeAgeMs 15m`, `retention.keepVersions 5`,
`autoRollback {enabled, windowRequests 20, maxErrorRate 0.5}`.

## Next steps (sequence)

1. **Validation wave:** make pending tests 1–6 and 10–11 pass —
   unknown-key rejection, ceilings/floors, NaN/negative checks, explicit
   Paddle environment, restrictive omission defaults. Graduate each test
   into `tests/` as it passes.
2. **Policy objects:** `definePolicy` root + per-subsystem
   `DEFAULT_*_POLICY` + snapshot tests against design docs, zero
   behavior change when absent; provenance / `META POLICY`. Pending
   tests 8–9 graduate here.
3. **Docs-promised knobs:** commerce first (trialing, graceMs, refund
   per-SKU/window, cancel timing, retention/purge), each docs → pending
   test → code.
4. **Money-path semantics:** amount tolerance (pending test 7),
   spend-window counting, refund reservation expiry.
5. **Privacy/retention + hardcoded tail:** consent categories, offer
   weights, Guard weights/decay, cache bounds.
6. **Deployment durability:** persistent store binding (pending
   tests 12, 16), signed uploads (13), then the protocol question —
   practice gate in SDEP core (14) or manager convention — and
   polyglot execution (15) last.

Each wave: adversarial review before merge, full gate
(`check:all`, default suite, build, package smoke), compare-verified.

# endGO policy — configuration over codification

Status: **intention / design (pending)** — 2026-12-30. This document is step 1
of the TDD procedure Matthew directed: documented intentions/desires for
functional truths. Step 2 is the specified tests that determine which of
these truths are true today and which are pending/aspirational
(`pending-tests/policy.pending.ts`, run with `npm run test:pending` — they
**must fail** against the current code, and that failure is the point).
Step 3 is the design that bridges desire and reality (this document, §3–§6).
Step 4 is code that makes the pending tests pass. Step 5 is
[known-issues.md](./known-issues.md): known issues, shipped defaults, and
next steps bridging intention (1) and code (4).

Nothing in this document claims a capability exists unless marked
**implemented**. Everything else is **pending/aspirational** until its
pending test passes and moves into the default suite.

## 1. Intention (the desire)

Matthew's principle (2026-12-28): **configuration over codification** —
choices belong in a policy object / configuration file, not coded into
control logic. A question that is really a default should be resolvable
through policy configuration, not put to a human as a decision. The shipped
default value remains a human call; the existence of the knob does not.

The 2026-12-28 audit found endGO already halfway there: ~88 choices already
configurable, 62 hardcoded that should externalize, 46 invariants that must
stay unconfigurable, 15 doc/code disagreements. The gaps are one level up
(no app/deployment policy object; fields scattered across option objects,
none validated as a whole) and one level down (missing ceilings/floors and
unknown-key rejection, so a config typo can widen security or silently do
nothing).

## 2. Functional truths desired

Each truth is labelled **true today** (implemented, guarded by the default
suite) or **pending** (specified by a failing test in
`pending-tests/policy.pending.ts`).

1. **One policy root.** `definePolicy({...})` composes one typed,
   serializable policy object per subsystem (`CommercePolicy`,
   `EandEPolicy`, `ConnectionPolicy`, `AuthPolicy`, …). Injected seams
   (stores, resolvers, fetch) stay in options — policy is pure data.
   **Pending:** `definePolicy` does not exist.
2. **Defaults are one diff-able object.** Each subsystem exports
   `DEFAULT_*_POLICY`, snapshot-tested against its design doc, so choices
   by omission are visible in one place and a doc promising a knob fails
   its test until the knob exists. **Pending:** no `DEFAULT_*_POLICY`
   exports exist.
3. **Absent policy = zero behavior change.** Precedence is
   endpoint/instance > policy > shell default; shipped defaults are the
   current behavior. **Pending** (no policy layer to be absent from).
4. **Unknown keys are boot errors.** File/env loading parses into the same
   typed object; unknown keys, NaN, and wrong types fail at boot, never
   silently default. Precedent **implemented** in capabilities
   (`ENDGO_CAPABILITY_*`/`ENDGO_BIND_*` typo-as-boot-error); **pending**
   for connection endpoint options and everywhere else.
5. **Never-widens, generalized.** Code holds invariant ceilings/floors;
   policy narrows within them; env narrows policy. Configuration can
   tighten, never loosen past a code ceiling. **Implemented** for
   capability env; **pending** for auth lifetimes, webhook replay
   tolerance, Guard threshold, and other security-relevant numbers.
6. **Provenance is readable back.** Resolved policy is frozen and echoed
   into the manifest as `META POLICY` with per-value provenance
   (default / file / env-narrowed), alongside `META CAPABILITIES`.
   Secrets are by reference only, never values in policy. **Pending.**
7. **Omission never opens a door.** Where a security-relevant choice is
   omitted, the default is the restrictive one, consistently across
   surfaces: access control defaults deny for HTTP as it already does for
   MCP; CORS does not default to `*`, and credentialed CORS never
   reflects an arbitrary origin by omission. **Pending** — today HTTP
   access control defaults allow and CORS defaults `*` with credentialed
   reflection.
8. **Environment selection is explicit and validated.** A provider
   environment value arriving from a config file/env that is not exactly
   a known environment is a boot error, never silently live. **Pending**
   — today anything not exactly `'sandbox'` selects Paddle live. (In
   typed TypeScript a typo does not compile; the risk arrives with
   config-file loading, so validation lands with or before it.)
9. **Money-path tolerance is policy.** Purchase amount verification
   carries an explicit `amountToleranceMinor` policy field (shipped
   default is a human call), so a coupon/discount/tax-exclusive price is
   a configured outcome, not a silent grant-nothing. **Pending** — today
   tolerance is zero and unconfigurable (purchases only; subscriptions
   are not amount-checked).
10. **Numeric options are boot-validated.** A non-finite or non-positive
    timeout (e.g. env-parsed `timeoutMs: NaN`) is rejected at definition
    time. **Pending** — today NaN reaches `setTimeout` and coerces to
    ~1ms, breaking every request (breakage, not fail-open;
    `timeoutMs <= 0` means no timeout).

## 3. Design bridging desire and reality ("cognified")

- **Shape.** `definePolicy` takes `{ commerce?, eande?, connections?,
  auth?, capabilities?, … }`, validates strictly (unknown keys at any
  level are boot errors), applies ceilings/floors, freezes, and returns
  the resolved policy plus provenance. Subsystems accept their slice;
  per-endpoint/per-instance options still override policy, and shell
  defaults fill what neither sets.
- **Loading.** A config file or env is parsed into the same typed object
  through the same validator — there is no second, weaker path for
  untyped input. Env may only narrow a policy value, never widen it.
- **Validation first.** The first code wave is validation over existing
  fields (unknown-key rejection, ceilings/floors, NaN/negative checks,
  explicit provider environment, restrictive omission defaults) — small,
  no new surface — then the policy objects themselves, then the
  docs-promised knobs. Sequence and inventory:
  [known-issues.md](./known-issues.md).
- **Pending tests graduate.** When a pending truth becomes true, its test
  moves from `pending-tests/` into `tests/` in the same commit as the
  code. A pending test that starts passing without graduating is a
  defect in the process, not a success.

## 4. Invariants that stay unconfigurable

Configuration narrows; it never switches off a security invariant. These
remain code, not policy (46 catalogued in the audit; the load-bearing
ones): signature verification always on; webhooks-only grants; catalog
boot fail-closed; identity-conflict quarantine; period-bounded
subscription grants; server-side consent gate and PII-stripping floor; no
agent self-approval; hashed single-use claim tokens; parked providers
refuse rather than fake; env-never-widens; finite caps with no unbounded
mode; manifest honesty; authorize-before-register; salted session ids;
Guard victim-lockout rule, no auto-clear, benign-signal classification;
algorithm/issuer binding; invalid credentials never downgrade;
undeclared routes deny.

## 5. Shipped defaults are policy fields, not decisions

Past-due handling (revoke vs grace), agent approval threshold, refund
window, connection timeouts/caps, amount tolerance, beta opt-in, META
binding exposure, and similar values are **built defaults awaiting
ratification** where they exist today, and proposed policy fields where
they do not. None is recorded as Matthew's decision until he ratifies the
shipped value. What remains genuinely his: the shipped default values,
invariant boundaries, and choices configuration cannot carry.

## 6. How to read the pending suite

`npm run test:pending` runs `pending-tests/policy.pending.ts`. Every test
there asserts a desired truth from §2 and **fails against current code
for the stated reason**. The default suite (`npm test`) does not discover
the pending file, so the merge stays productive while the gap between
desire and reality is checked in, named, and measurable: the pending
failure count is the distance between step 1 and step 4.

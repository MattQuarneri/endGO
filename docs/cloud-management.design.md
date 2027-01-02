# Cloud Management design — local-first dashboard on endGO + cloudC

Status: implemented locally 2027-01-01 on branch `agent/cloud-management`
(module `endgo/cloud-management`, example `examples/cloud-dashboard/`),
fake-fetch/demo tested only. **No live provider call has been made.**
Live Cloudflare, GCP, and AWS are pending truths 31–33 (§2). Commissioned
by Matthew 2027-01-01: a web deployment/management dashboard running from
a local endGO instance on Bun, connecting to cloud providers (Cloudflare
first; GCP/AWS as pending truths) via API keys, built on cloudC so it
becomes a useful "Cloud Management" endGO module unto itself.

Process: Truth-Driven Development (Matthew's name, 2027-01-01) —
(1) this intention, (2) pending truths as failing tests, (3) cognified
design (§3–§6), (4) code, (5) known issues + shipped defaults (§8,
`known-issues.md`). Every default below is a **shipped default awaiting
ratification**, labelled as such; none is recorded as Matthew's decision.
Configuration over codification: choices live in a policy object (§5);
security invariants (§4) are unconfigurable and configuration only
narrows within them.

## 1. Intention

A person runs one Bun process on their own computer:

```sh
ENDGO_CLOUD_DASHBOARD_TOKEN=<choose-a-long-random-value> \
CLOUDFLARE_API_TOKEN=<provider-token> \
CLOUDFLARE_ACCOUNT_ID=<account-id> \
bun examples/cloud-dashboard/server.ts
# -> http://127.0.0.1:3210/   (loopback by default)
```

and gets a dashboard that can see and operate their cloud services
without handing provider credentials to a hosted control plane. The
credentials never leave the machine except as the `Authorization` header
on requests to the provider's own API. The dashboard is a shell; the
reusable part is the module: `endgo/cloud-management` is a provider seam
plus a policy-gated, ledgered manager that any endGO app (or agent tool)
can mount.

Vocabulary aligns with the SDEP deployment ceremony where that is
honest (deployment.design.md, examples/deployment-cloudflare/):

| Ceremony | Cloud Management | Cloudflare mapping |
| --- | --- | --- |
| stage | `stage` (upload version, no traffic) | `POST .../workers/scripts/{name}/versions` (multipart) |
| practice | `practice` (rehearsal gate for a version) | version exists + deployable check (see §6 limit) |
| promote | `promote` (version takes 100% traffic) | `POST .../workers/scripts/{name}/deployments` `{strategy:"percentage", versions:[{version_id, percentage:100}]}` |
| big hook | `big-hook` (restore previous deployment) | new deployment carrying the previous deployment's version split |
| status | `status` / `list-services` / `list-versions` | token verify; `GET .../workers/scripts`; `GET .../versions`; `GET .../deployments` |

Where the mapping is not honest it is not forced: Cloudflare has no
STAGE/LIVE environments here — a version is inert until a deployment
points traffic at it, which is exactly the stage/promote split, and
"practice" against a preview URL is **not** claimed (§6).

## 2. Functional truths: true vs pending

True now (default-suite tests, fake fetch / demo provider):

- Provider seam with Cloudflare implementation over a structural fetch
  seam; request shapes pinned by tests (method, URL, auth header,
  multipart metadata, deployment body).
- Policy gates enforced in the manager (not only the dashboard):
  read-only refuses every mutation, allowed-actions list, confirm-
  before-deploy with single-use bound confirmation, practice gate
  before promote, unknown provider/action/service/version fail closed
  with coded errors.
- Secrets: provider token comes from env (or explicit constructor
  config in code), is held only in the provider closure, is sent only
  to `https://api.cloudflare.com`, and does not appear in manager
  results, dashboard responses, error messages, or the audit ledger
  (tested with a canary token, including a provider that echoes it).
- Hash-chained audit ledger of management actions (attempts and
  refusals included), verifiable, secrets redacted.
- Dashboard: loopback bind by default, non-loopback refused without an
  explicit opt-in, local API token gate fails closed, single-file HTML
  with no external assets, explicit confirm step in the UI, audit view.
- Demo provider: in-memory, clearly labelled demo in every surface
  (status payload, UI banner, ledger detail), demonstrable with no keys.

Pending truths (failing tests checked in, `npm run test:pending`;
next numbers after 30):

- **31. Live Cloudflare verification.** Real account + scoped API token:
  list scripts/versions/deployments, upload a version, practice,
  promote @100%, big-hook back, against the live API. Endpoint shapes
  were checked against Cloudflare's published API docs 2027-01-01
  (stable Workers Scripts/Versions/Deployments API; the newer beta
  Workers/Versions resource API is not used), but no live call has run,
  so response-field mapping is unverified-live.
- **32. GCP provider.** A `gcp` provider behind the same seam (Cloud Run
  services/revisions is the natural first mapping: stage = deploy
  revision with no traffic, promote = traffic shift, big hook = shift
  back), credentials from env, fake-fetch tested, then live.
- **33. AWS provider.** An `aws` provider behind the same seam (Lambda
  versions/aliases or ECS services — mapping is an open call, §9),
  credentials from env, fake-fetch tested, then live.

## 3. Cognified design: module shape

`src/cloud-management/index.ts`, exported as `endgo/cloud-management`
(package.json `exports`). Zero dependencies; Web Crypto for hashing;
structural fetch seam (same pattern as `endgo/commerce/paddle`).

- **Provider seam** (`CloudProvider`): `id`, `label`, `demo` flag,
  `health()`, `listServices()`, `listVersions(service)`,
  `uploadVersion(service, upload)`, `practice(service, versionId)`,
  `deployVersion(service, versionId, opts)` (promote),
  `rollback(service, opts)` (big hook; explicit version or previous
  deployment), `listDeployments(service)`. Results are plain,
  field-picked records — providers must not pass through raw provider
  payloads (bindings can carry secret values; raw passthrough is a
  leakage path, §7).
- **Cloudflare provider** (`createCloudflareProvider`,
  `cloudflareProviderFromEnv`): stable Scripts API under
  `https://api.cloudflare.com/client/v4/accounts/{account_id}/workers/…`.
  The base URL is an invariant, not configuration: any other origin is
  refused at construction, so a config typo cannot redirect the token
  (SSRF/credential-exfiltration guard). Account id and script name are
  validated against Cloudflare's documented patterns before they reach
  a URL; every path segment is `encodeURIComponent`-ed regardless.
- **Demo provider** (`createDemoProvider`): in-memory services,
  versions, deployments; `demo: true` on the provider and in every
  result record.
- **Manager** (`createCloudManager`): owns policy, confirmations,
  idempotency, practice records, the provider-state cache, and the
  audit ledger. Every verb — dashboard, agent tool, or direct call —
  goes through the manager; there is no second path to a provider
  mutation that skips policy (the gate lives in the manager, and the
  dashboard holds no provider reference).
- **Dashboard** (`examples/cloud-dashboard/`): an endGO app on Bun
  (`serveBun`-shaped fetch handler; server binds loopback) serving one
  HTML file inline plus a JSON API that wraps manager calls. It is an
  example, not part of the shipped module surface.

### cloudC usage (only where genuinely fitting)

- **`Dag` (structures)** models the ceremony as a workflow graph:
  `stage → practice → promote`, with `big-hook` as the escape edge.
  The manager builds the DAG per (provider, service, version) and
  consults `ready()`/step states for the promote gate, so "promote
  before practice" is a graph state, not a scattered boolean. Replay
  is idempotent by construction (Dag step states are terminal-safe).
- **`LruTable` (structures)** caches provider state reads
  (services/versions/deployments/status) with a policy TTL, bounded
  capacity, invalidated on any mutation for that service. This is a
  read cache only; it never caches credentials or mutation results.
- **`Scheduler` (structures)** orders confirmation expiry: each
  outstanding confirmation is scheduled at its expiry and swept in
  due order. Health polling / scheduled deploys remain a future fit.
- cloudC's intent compiler (`src/cloudC.ts`) is not wrapped: managing
  providers is an adapter-side concern in cloudC's own terms ("No
  credentials … or provider calls belong here. Adapters own those.").
  Cloud Management is the adapter-side module; the LEGO structures are
  the shared substrate.

## 4. Credential model (invariants, unconfigurable)

1. Provider credentials come from **environment variables only** in the
   dashboard (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`); the
   module constructor accepts them as explicit config for embedding,
   and `cloudflareProviderFromEnv(env)` is the env path. Missing or
   malformed credentials fail closed at construction, naming the
   variable, never echoing a value.
2. Credentials are held only in the provider closure. They are never
   stored in dashboard state, manager state, the ledger, logs, or any
   response; never sent anywhere but the provider API origin (pinned,
   §3); never accepted from an HTTP request body (the dashboard API
   has no field for them and rejects unknown fields).
3. Redaction is defence in depth: the manager scrubs configured secret
   values plus `Bearer …`-shaped strings from every detail/error string
   it emits, and provider errors carry status + provider error
   code/message (scrubbed, truncated), never the raw response body.
4. The local dashboard token (`ENDGO_CLOUD_DASHBOARD_TOKEN`) is a
   separate, operator-chosen secret gating the local API. Unset ⇒ the
   server refuses to start; the API never runs unauthenticated. It is
   compared in constant work and never embedded in the served HTML.
5. Demo mode is explicit (`ENDGO_CLOUD_DEMO=1`), labelled everywhere,
   and refuses to start if real provider credentials are also present
   (ambiguity between demo and real is itself a hazard). No provider
   configured ⇒ dashboard serves an unconfigured, read-only status;
   every action fails closed.

## 5. Policy (configuration over codification)

`DEFAULT_CLOUD_MANAGEMENT_POLICY` — shipped defaults awaiting
ratification, not decisions:

| Field | Shipped default | Meaning |
| --- | --- | --- |
| `readOnly` | `false` | refuse every mutation (stage/practice/promote/big-hook) |
| `allowedActions` | all seven actions | allow-list; anything else refused |
| `confirmBeforeDeploy` | `true` | stage/promote/big-hook need a single-use confirmation bound to the exact action+params |
| `confirmTtlMs` | `300_000` (5m) | confirmation lifetime |
| `requirePractice` | `true` | promote needs a passing, fresh practice for that version |
| `maxPracticeAgeMs` | `900_000` (15m) | practice freshness window |
| `cacheTtlSeconds` | `15` | provider-state LRU TTL (0 disables) |
| `cacheCapacity` | `128` | LRU bound |
| `ledgerCapacity` | `1000` | retained ledger entries (chain anchor kept) |
| `maxUploadBytes` | `10 MiB` | stage code cap (code ceiling 64 MiB) |

Unknown policy keys, NaN/negative/wrong-typed values, and unknown action
names are construction errors naming the key (fail closed; a typo must
not silently widen or disable a gate). Policy can narrow (read-only,
shorter TTLs, fewer actions); it cannot widen past §4 invariants —
there is no policy field that disables redaction, unpins the provider
origin, or lets a confirmation be reused.

Confirmation flow: `requestConfirmation(action, params)` returns
`{confirmId, summary, expiresAt}`; `execute(..., {confirmId})`
consumes it exactly once. The confirmation is bound to a hash of the
canonical action+provider+service+version (+ upload digest for stage),
so confirming one deploy cannot authorize another, and replaying a
consumed or expired confirmation is refused and ledgered. Client
`actionId` idempotency: same id + same params returns the recorded
result without re-executing; same id + different params is refused.

## 6. Honest limits of this slice

- **Practice on Cloudflare** verifies the version exists and is in the
  deployable list; it does not fetch a preview URL or run rehearsal
  requests (the stable API surface used here does not hand back a
  preview URL in the shapes checked). Preview-URL practice is future
  work, named here rather than implied. The demo provider simulates
  rehearsal checks so the UI flow is demonstrable.
- **Stage uploads one module** (plus optional compatibility
  date/flags). Multi-module bundles and bindings management are not in
  this slice; bindings are not accepted through the dashboard at all
  (they can carry secret values). The module-level upload accepts
  `bindings` passthrough for embedders, never ledgered.
- **Ledger and practice/confirmation state are in-memory** (restart
  loses them), same honest limit as the deployment example
  (pending truths 12/16 family). The ledger is exportable
  (`manager.ledger()`) and hash-chained so an exported copy is
  tamper-evident.
- **Rollback** creates a new deployment with the previous deployment's
  version split (or a named version at 100%). Whether Cloudflare's
  own rollback semantics differ (e.g. Durable Object code-update
  strategy) is part of truth 31's live check.

## 7. Adversarial surface (probed before ready)

Credential leakage (canary token through every surface, provider echo,
error paths, ledger, HTML), SSRF via provider URL config (origin pin),
path injection via service/version ids, confirmation bypass/replay/
cross-action reuse, action replay via `actionId`, read-only bypass via
alternate verbs (every mutation verb checked), demo/real confusion,
loopback binding and remote-bind opt-in, dashboard token absence/
wrong-token/unknown-field bodies, oversized bodies, malformed provider
responses. Findings and regression tests are in
`tests/cloud-management-adversarial.test.ts`; HIGH/MEDIUM findings are
fixed in this slice, the rest recorded in §8.

## 8. Known issues + next steps

Recorded in `known-issues.md` (pending truths 31–33, shipped defaults,
in-memory ledger, practice limit). Next steps in order: live Cloudflare
verification (31) when Matthew supplies a scoped token + account;
preview-URL practice; multi-module stage; persistent ledger binding;
GCP (32) and AWS (33) providers behind the seam.

## 9. Open calls for Matthew

- Shipped defaults in §5 (confirm TTL, practice window, cache TTL,
  ledger capacity) — ratify or adjust as policy values.
- AWS mapping for truth 33: Lambda versions/aliases vs ECS services.
- Whether the dashboard should grow scheduled health polling
  (the `Scheduler` fit) or stay purely operator-driven.
- Token scope guidance: read-only dashboard + `Workers Scripts Read`
  token vs full deploy token — currently operator's choice via env.

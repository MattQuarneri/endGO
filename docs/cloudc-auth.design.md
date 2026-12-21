# CloudC Auth — Better Auth on the CloudC Abstraction

Status: design draft, 2026-12-20. No code yet.
Decision owner: Matthew (open calls in §9).

## 1. Goal

Integrate [Better Auth](https://github.com/better-auth/better-auth) into
endGO such that its stateful services — user/session/account/verification
records, secondary storage (rate limiting, session cache) — are implemented
on the **CloudC abstraction** (`src/cloudC.ts`), not on a provider SDK.

The point is demonstrative as well as practical: auth written once against
intent, deployed unchanged on every platform where the capability manifest
says the required capabilities exist, and failing closed at boot where they
do not. Locally that is the LandCloud provider (Bun SQLite); on Cloudflare
it is `createCloudflareProvider` (D1/KV); AWS/GCP/Azure arrive as new CloudC
providers with zero auth-code changes.

Non-goals: replacing Better Auth's own logic (password hashing, OAuth flows,
plugins stay Better Auth's); making `better-auth` a core dependency (endGO
stays zero-dependency — see §7); a general ORM.

## 2. Why this fits

Three existing seams line up:

1. **Handler mount.** endGO's tripartite handler signature is
   `({ request, requestor, server }) => Response`, with `request.raw` the
   unadulterated web-standard `Request`. Better Auth exposes
   `auth.handler(request) => Response`. Mounting is one line:
   `app.end('/api/auth/*', ({ request }) => auth.handler(request.raw))`,
   and the returned `Response` (multiple `Set-Cookie`, redirects, status)
   passes through untouched.
2. **Session → requestor.** `MiddlewareContext.requestor` is deliberately
   mutable so trusted middleware can swap in a new immutable snapshot.
   A `betterAuthSession()` middleware maps `auth.api.getSession({ headers })`
   onto `Requestor { user, session, roles, authProvider: 'better-auth' }`,
   so `accessControl`, `requireRole`, MCP per-caller filtering, and SDEP
   scope checks see real users.
3. **Database adapter.** Better Auth never touches storage directly; it
   calls a database adapter (`create / findOne / findMany / update /
   updateMany / delete / deleteMany / count`) built with
   `createAdapterFactory`. We implement that adapter over CloudC subjects:
   `cloudCAdapter(cloud)`.

## 3. Schema as Init contracts

The auth schema is declared as CloudC intent, not DDL. Each Better Auth
model is a subject family; `Init.Write` contracts carry shape + policy,
`Plan` renders the reconciliation for review, `Apply` executes it. That is
the migration story: inspectable before it touches anything, idempotent on
re-apply, identical source on every provider.

```ts
const cloud = new CloudC({ provider }); // LandCloud locally, Cloudflare in prod

await cloud.Apply(await cloud.Init.Write('auth:user', {
  shape: {
    id: { type: 'string', key: true },
    email: { type: 'string', searchable: true },
    name: 'string',
    emailVerified: 'boolean',
    image: { type: 'string', optional: true },
    createdAt: 'datetime',
    updatedAt: 'datetime',
  },
  persistent: true,
  searchable: ['email'],
}));

await cloud.Apply(await cloud.Init.Write('auth:session', {
  shape: {
    id: { type: 'string', key: true },
    token: { type: 'string', searchable: true },
    userId: { type: 'string', searchable: true },
    expiresAt: 'datetime',
    ipAddress: { type: 'string', optional: true },
    userAgent: { type: 'string', optional: true },
  },
  persistent: true,
  fast: true,          // session lookup is the hot path
  searchable: ['token', 'userId'],
}));

await cloud.Apply(await cloud.Init.Write('auth:account', {
  shape: { /* providerId, accountId, userId searchable, password?, tokens? */ },
  persistent: true,
  searchable: ['userId', 'providerId'],
}));

await cloud.Apply(await cloud.Init.Write('auth:verification', {
  shape: { /* identifier searchable, value, expiresAt */ },
  persistent: true,
  ttl: 3600,           // verification rows self-expire where supported
  searchable: ['identifier'],
}));
```

Plugin models (organization, member, invitation, twoFactor, passkey, …)
follow the same pattern: one Init contract per model, declared by the
binding when the plugin is enabled. Enabling a plugin becomes an Init diff,
reviewable as a plan.

## 4. Adapter mapping

`cloudCAdapter(cloud)` implements the Better Auth adapter surface:

| Better Auth | CloudC |
|---|---|
| `create({ model, data })` | `cloud.Write('auth:<model>:<id>', data, policyFor(model))` |
| `findOne` by `id` | `cloud.Read('auth:<model>:<id>')` |
| `findOne`/`findMany` by searchable field | index search → hydrate hits → evaluate remaining where clauses |
| `findMany` unfiltered | index scan of the family, `limit`/`offset`/`sortBy` applied post-hydration |
| `update` / `updateMany` | read → merge → `Write` (same ref, same policy) |
| `delete` / `deleteMany` | `cloud.Delete(ref)` per matched record |
| `count` | index count where the provider supports it, else hydrated length |

Where-clause operators (`eq`, `ne`, `lt/lte/gt/gte`, `in`, `not_in`,
`contains`, `starts_with`, `ends_with`) evaluate against hydrated records —
the same shape Better Auth's own memory adapter uses. In practice Better
Auth's hot queries are `eq` on `id`, `email`, `token`, `identifier`, all
searchable per §3, so hydration sets stay tiny.

Known gaps, declared honestly in adapter config:

- **Transactions.** CloudC has no transaction verb. The adapter declares
  transaction support off; Better Auth falls back to sequential writes.
  A `coordinated: true` policy on the session family is the candidate
  strengthening if a provider offers coordination (Durable Objects).
- **Joins.** `findMany` join requests resolve post-hydration by ref lookup.
- **Uniqueness.** Email uniqueness is enforced by read-before-write in the
  adapter plus provider-level unique index where the Init plan creates one;
  the plan diff shows which guarantee a given target actually provides.

## 5. Secondary storage

Better Auth's secondary storage (rate limiting, optional session cache)
maps to ephemeral CloudC refs:

```ts
secondaryStorage: {
  get:    (key)        => cloud.Read(`auth:cache:${key}`, { fast: true }),
  set:    (key, value, ttl) => cloud.Write(`auth:cache:${key}`, value, { fast: true, ttl }),
  delete: (key)        => cloud.Delete(`auth:cache:${key}`),
}
```

On Cloudflare that lands in KV; locally in SQLite. Same code.

## 6. Capability manifest integration

Auth declares its requirements; boot reconciliation fails closed:

- Required capabilities: `database` (persistent), `index` (searchable
  fields), `cache` (secondary storage, optional-but-declared).
- The manifest records the binding (`auth: 'better-auth/cloudc'`) so SDEP
  `META CAPABILITIES` reports it alongside transports.
- Environment config enables/links/narrows, never widens — same rule as
  transports: `BETTER_AUTH_SECRET`, base URL, and trusted origins come from
  env; a missing secret is a boot error, not a generated default, outside
  an explicitly declared dev mode.
- If the provider cannot satisfy `persistent + searchable`, boot fails
  with the unmet requirement named, rather than silently degrading session
  storage to ephemeral.

## 7. Packaging

endGO is zero-dependency; `better-auth` must not become a core dependency.

- The binding lives outside core: demo-first in
  `examples/test-suite/demo/auth.ts` (fifth binding), promotable to an
  optional export (`endgo/auth-better` or similar) with `better-auth` as a
  peer dependency. (§9, call 1.)
- The adapter itself imports only CloudC types from endGO and
  `createAdapterFactory` from Better Auth; nothing in `src/` imports it.

## 8. Demo and test case

Fifth binding in the educational demo, same notes domain:

- `POST /api/auth/sign-up/email` → session cookie set.
- `GET /api/notes` anonymous → 401; with cookie → 200, and the handler
  sees `requestor.user` populated by the session middleware.
- The page shows the CloudC Init plan for the auth schema — the
  multi-cloud story made visible: same plan, LandCloud here, D1/KV on
  Cloudflare.
- Registry case `demo-auth-cloudc` guards sign-up → cookie → protected
  route → sign-out → 401.

## 9. Open calls (Matthew)

1. **Home:** demo-only first, or straight to an optional `src/` export?
2. **First provider:** LandCloud (Bun SQLite) for the demo, Cloudflare
   provider as the production proof — or reverse the order?
3. **Plugins in scope for v1:** email/password only, or also organization
   (roles → requestor) and passkey?
4. **Session policy:** `fast + persistent` (write-through cache) as
   sketched, or persistent-only with secondary-storage session cache?
5. **Manifest surface:** report auth binding in META CAPABILITIES now, or
   wait until the binding graduates from the demo?

## 10. Build order

1. `cloudCAdapter(cloud)` + Init contracts for the four core models.
2. `betterAuthSession()` middleware (session → requestor).
3. Demo binding + `demo-auth-cloudc` registry case on LandCloud.
4. Capability declaration + boot fail-closed check.
5. Cloudflare provider run of the same demo (the multi-cloud proof).

## 11. Identity layer

Specified separately in `docs/identity.design.md` (visitor/user/service
principals, JWT as transport, provider interface, claim upgrade), since
other auth systems may be used. Better Auth is one provider behind it.

## 11.1 Corrections from feasibility check (2026-12-20)

Checked against main `33486fd6` and Better Auth 1.7 adapter docs; these
correct §§3-5 above:

1. **Search is narrower than sketched.** No Search verb; search is
   `Read(subject, { query: { where, text, limit } })`, equality-only
   AND `where`, limit 1-100, no offset, no sort option (fixed
   updated_at DESC), no count. Better Auth requires count, sortBy,
   offset, and ne/in/range operators. Adapter must either hydrate-and-
   evaluate beyond eq/AND/100 (documented limit) or CloudC grows query
   extensions (count/offset/sort/in/ne) — §9 call.
2. **Secondary storage on land.** The land provider advertises
   database+index only, so `{ fast: true, ttl }` fails capability
   validation locally. Better Auth 1.7 secondary storage also requires
   atomic `getAndDelete` and `increment`, which CloudC lacks. Options:
   database-backed secondary storage on land, or CloudC atomic
   primitives.
3. **Searchable secrets trap.** `searchable: true` without a shape
   indexes every scalar, duplicating password hashes and session tokens
   into the search index in plaintext. Shapes must be generated from
   Better Auth's runtime schema (core + plugins + additionalFields),
   only lookup fields searchable, everything else optional. Strict
   shape validation also means plugin schema evolution needs a
   migration path beyond Init.Delete + re-Init.
4. **Already exists:** `examples/better-auth/` on main mounts
   `auth.handler(request.raw)` + getSession middleware over
   `node:sqlite` — mount/session proof done; the CloudC adapter is the
   only new piece. Pin an exact better-auth version (adapter interface
   moved in 1.4/1.5/1.7).
5. **Prerequisite:** land import is broken on main (`cloudland.ts` vs
   `landcloud` export/imports — the pre-existing suite fail/error). A
   rename either direction precedes any land demo.
6. **No uniqueness/insert-only.** Write always upserts; check-then-write
   races without coordination, and `coordinated: true` is
   Cloudflare-only, breaking land parity if relied on.

## 12. Provider mappings: Database -> SQLite, Cache -> memory + S3 hooks

Two mappings answer the §11.1 search and secondary-storage gaps without
new CloudC verbs:

### Database -> SQLite (search, count, sort, operators)

The land provider already maps CloudC database+index onto SQLite (Bun
SQLite locally, D1 on Cloudflare — same schema/codec). SQLite gives the
adapter everything Better Auth requires, if the adapter may query the
subject table directly for the shapes CloudC search cannot express:

- `count`, `sortBy`, `offset`, `ne`/`in`/range operators, OR connectors:
  SQL over the indexed fields, hydration from the same rows.
- Uniqueness: unique indexes created by the Init plan (email, token,
  providerId+accountId) — insert-only semantics from the store, closing
  the check-then-write race on SQLite/D1 targets.
- Transactions: SQLite transactions where the target offers them
  (Bun SQLite yes; D1 batch), declared per-provider in the manifest.

Design rule: this is a *provider capability*, not an adapter hack. The
manifest declares `database.query: 'sql'` vs `'equality'`; the adapter
uses SQL shapes only where declared, hydrate-and-evaluate elsewhere, and
boot fails closed if a required shape is unavailable. Same intent,
honest per-target capability — the capability-manifest pattern applied
to storage.

### Cache -> in-memory object with S3 persistence hooks

Cache capability maps to an in-memory store (Map with ttl) in-process,
with optional persistence hooks to an S3-compatible bucket:

- `get`/`set`/`delete` served from memory; ttl enforced on read and by
  sweep.
- Atomic `getAndDelete` and `increment` are trivially correct
  in-process (single-threaded critical section) — exactly what Better
  Auth 1.7 secondary storage requires.
- Persistence hooks: `onWrite`/`onSnapshot` flush dirty entries (or a
  periodic snapshot) to S3; `onBoot` hydrates from the last snapshot.
  Hooks are options, not defaults: cache stays ephemeral unless the
  deployment declares persistence, and the manifest records which.
- Honest limits, declared in the manifest: in-memory cache is
  per-instance (multi-instance deployments need KV/Redis-class cache or
  accept per-instance rate limiting); S3 snapshot restore is
  last-snapshot, not transactional — fine for rate-limit counters and
  session cache, not for authoritative state. Authoritative state stays
  in Database.

## 13. Decisions

See `docs/zero-trust.design.md` §7 for the nine decided calls
(2026-12-20/21). Binding-specific: optional export with structural
types (root dependency-free); cloudland/SQLite first, Cloudflare
parity second; passkey-first via plugin + email/password fallback,
UV required; session `persistent + fast` via platform model with
composable Cache object + persistence backing; manifest declares
intent, boot delivers or errors with guidance.

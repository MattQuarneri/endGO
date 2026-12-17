# Adding `accessControl.json` to endGO

A design guide for bringing a lightweight, declarative `accessControl.json` access-control middleware into **endGO** — inspired by Bunny's `SecurityManager`, but trimmed down to fit endGO's zero-dependency, edge-portable, tripartite-context architecture.

> **Status (2026-12-17): built.** The core evaluator and middleware landed 2026-12-08 (`src/builtins/accessControl.ts`: `validateAccessControlPolicy`, `evaluateAccessControl`, `evaluateMcpAccess`, `accessControl()`; exported from `endgo/middleware`; tests in `tests/access-control.test.ts`) — Phases 1–2 of §9 are done, and the "proposed" schema in §3 is the implemented one. Since then the Unified Event Model became canonical, and the same evaluator now also gates the unified surfaces, through each shell's `authorize` hook:
>
> - **Unified dispatch:** `UnifiedDispatcher` runs an operation's `authorize(actor, event)` gate after envelope-router resolution and before the `ACTOR_EVT_SRV` handler; a denied operation's handler never runs. Hosts wire that gate to `evaluateAccessControl` / `evaluateMcpAccess` as appropriate.
> - **WebSocket handshake:** `endgo/ws`'s `StreamMultiplexer.attach` takes an `authorize` gate for `conn.open` (rejection closes the socket with 4403 before any message is accepted), and the Bun/Cloudflare upgrade seams run origin/actor checks before committing the upgrade. Per-message operations go through the same dispatcher gate as above.
> - **MCP seam:** `endgo/mcp` uses `evaluateMcpAccess` for both per-caller catalog filtering and per-call enforcement (`mcpAccessAllowed` / `filterMcpCatalogForCaller` / `invokeMcpOperation`). An operation declared `expose: false` is **hidden = uncallable**: unlisted, and indistinguishable from unknown when called. Note `endgo/mcp` is currently a catalog seam only — there is no MCP wire server (`createMcpHandler` in §7's example does not exist yet); the entry-point/naming/schema decisions are meta-MCP D1–D9, still open.
>
> **SDEP dispatch auth is separate.** The `endgo/sdep` control plane does not use this evaluator: it has its own bearer hook (`createSdep({ authorize })`, or the `authToken` shared-secret shortcut, or explicit `allowUnauthenticated` for local dev), with `sdep:read/write/live/admin` scope checks when the resolved actor carries scopes. No verifier configured means `UNAUTHORIZED`, never silently open.

---

## 1. Why Add `accessControl.json` to endGO?

endGO already provides composable auth middleware in `src/builtins/auth.ts` (`bearerAuth`, `requireAuth`, `requireRole`, `requirePermission`). Those work well for code-first APIs, but when an application grows—or when endGO serves as a local/edge gateway with many routes and static assets—scattering `app.mid('/path', requireRole(...))` calls across files makes it hard to audit who can reach what.

A single declarative `accessControl.json` gives you:

- **One auditable policy file** describing public routes, restricted endpoints, and who is allowed to access them.
- **Separation of policy from routing code** so operators can tighten or relax access without editing route handlers.
- **Runtime portability** across Cloudflare Workers, Fastly Compute, Deno, Bun, and Node.js with zero external dependencies.

---

## 2. What to Keep from Bunny (and What to Leave Out)

Bunny's `accessControl.json` evolved as a monolithic server config. For endGO, we keep the access-control core and leave static-server concerns out.

| Bunny (`accessControl.json` + `SecurityManager`) | endGO Equivalent | Rationale |
| --- | --- | --- |
| `always` (public filenames/prefixes) | `public` (route patterns) | Reuses endGO's `matchMiddlewarePattern` (`*`, `/prefix/*`, `/exact/:param`). |
| `restricted` (`endpoint`, `role`, `IP`, `UID`, `domain`, `localhost`) | `rules` (`endpoint`, `methods`, `roles`, `permissions`, `users`, `domains`, `ips`, `localhost`) | Adds HTTP method scoping and `permissions` (already on `requestor`), simplifies `domainuser` + `domain` into just `domains`. |
| `noRestrictions` (`"localhost"` / IPs) | `bypass` (opt-in, trusted peer IP only) | Explicit and never trusts spoofable forwarding headers by default. |
| `noCache`, `aliases`, arbitrary `directories` keys | **Excluded** | Static-asset serving and cache headers belong in dedicated static/cache middleware, not access control. |
| `fs.readFileSync('accessControl.json')` inside `SecurityManager` | **Decoupled** | Core middleware accepts a parsed policy object (or provider function) so it runs on Workers/Fastly without `node:fs` or `node:os`. |

---

## 3. Proposed `accessControl.json` Schema

Keep the JSON flat, readable, and self-documenting. The same constraint fields (`auth`, `roles`, `permissions`, `users`, `domains`, `ips`, `localhost`, `denyReason`) apply uniformly to HTTP endpoints, named reusable policies, and MCP operations:

```json
{
  "defaultPolicy": "allow",
  "public": [
    "/health",
    "/auth/*",
    "/public/*"
  ],
  "bypass": [],
  "policies": {
    "approvedTransfer": {
      "roles": ["admin", "finance"],
      "domains": ["mentic.com", "quarneri.org"]
    }
  },
  "rules": [
    {
      "endpoint": "/admin/*",
      "roles": ["admin", "controller"]
    },
    {
      "endpoint": "/bb.html",
      "roles": ["admin", "controller"],
      "denyReason": "You need to be an administrator"
    },
    {
      "endpoint": "/api/billing/*",
      "methods": ["POST", "PUT", "DELETE"],
      "permissions": ["billing:write"]
    },
    {
      "endpoint": "/internal/*",
      "domains": ["mentic.com", "quarneri.org"],
      "users": ["c2963de8-89b1-4639-a808-567f7a3dcd1a"],
      "localhost": true
    },
    {
      "endpoint": "/ops/metrics",
      "ips": ["10.0.0.5", "127.0.0.1"]
    }
  ],
  "mcp": {
    "defaultPolicy": "deny",
    "public": ["tool:health_check"],
    "rules": [
      {
        "target": "tool:admin_*",
        "roles": ["admin", "controller"],
        "denyReason": "Administrator role required"
      },
      {
        "target": "tool:send_transaction_dataset",
        "policy": "approvedTransfer"
      },
      {
        "target": "resource:internal://*",
        "domains": ["mentic.com"],
        "users": ["c2963de8-89b1-4639-a808-567f7a3dcd1a"]
      },
      {
        "target": "prompt:*",
        "auth": true
      }
    ]
  }
}
```

### Field Reference

- **`defaultPolicy`** (`"allow" | "deny"`, default: `"allow"`):
  What happens when an HTTP request does not match `public` or any entry in `rules`. Use `"allow"` for incremental adoption on existing APIs, or `"deny"` for closed-by-default gateways.
- **`public`** (`string[]`, optional):
  HTTP path patterns that always pass through without authentication or rule checks.
- **`bypass`** (`string[]`, optional):
  Trusted peer IPs (or `"localhost"`) that skip all checks. Only evaluated when a trusted `resolvePeerIp` callback is configured.
- **`policies`** (`Record<string, AccessConstraint>`, optional):
  Named, reusable role/domain/user/permission policies. Both HTTP rules and MCP declarations (such as `x-endgo.mcp.policy` in [dynamic.mcp.md](./dynamic.mcp.md)) can reference a named policy by ID.
- **`rules`** (`AccessRule[]`, optional):
  HTTP endpoint restriction rules. Each rule supports:
  - `endpoint` (`string`, required): Path pattern matched with endGO's `matchMiddlewarePattern` (e.g. `"/admin/*"`, `"/api/users/:id"`, `"/bb.html"`).
  - `methods` (`string[]`, optional): HTTP verbs (`"GET"`, `"POST"`, etc.). Omit to apply to all methods.
  - `policy` (`string`, optional): Name of a policy in `policies` to merge with (or enforce alongside) inline constraints.
  - `auth` (`boolean`, optional): Explicitly require an authenticated `requestor.user`. Defaults to `true` whenever `roles`, `permissions`, `users`, or `domains` is non-empty.
  - `roles` (`string[]`, optional): Requestor must have **at least one** of these roles (`requestor.roles`).
  - `permissions` (`string[]`, optional): Requestor must have **all** of these permissions (`requestor.permissions`).
  - `users` (`string[]`, optional): Explicit allowlist of user IDs (OR escape hatch—an allowlisted user passes even if they lack a role/domain).
  - `domains` (`string[]`, optional): Allowed email domains (e.g. `"mentic.com"` matches `alice@mentic.com` and `alice@sub.mentic.com`).
  - `ips` (`string[]`, optional): Allowed client IPs.
  - `localhost` (`boolean`, optional): If `true`, requests from a verified local peer bypass this rule.
  - `denyReason` (`string`, optional): Custom human-readable reason surfaced to `onDeny` (e.g., for redirect banners on `/auth.html`).
- **`mcp`** (`McpAccessSection`, optional):
  MCP-specific defaults (`defaultPolicy`, recommended `"deny"`), `public` MCP targets, and `rules` targeting MCP tools, resources, and prompts with the same constraint fields (see [Section 7](#7-unifying-access-control-with-the-dynamic-mcp-framework)).

---

## 4. Evaluation Flow

The middleware runs **after** identity middleware (such as `bearerAuth` or Better Auth session hydration) so `context.requestor` is already populated, and **before** endpoint handlers.

```mermaid
flowchart TD
    A["Incoming Request"] --> B["Normalize & safely decode pathname"]
    B --> C{"Trusted peer IP in bypass?"}
    C -- Yes --> ALLOW["Call next()"]
    C -- No --> D{"Matches any public pattern?"}
    D -- Yes --> ALLOW
    D -- No --> E["Find all matching rules (endpoint + method)"]
    E --> F{"Any rules matched?"}
    F -- No --> G{"defaultPolicy == 'deny'?"}
    G -- No --> ALLOW
    G -- Yes --> H{"requestor.user present?"}
    H -- Yes --> ALLOW
    H -- No --> DENY401["Deny (401 unauthenticated)"]
    F -- Yes --> I["Evaluate each matched rule"]
    I --> J{"All matched rules satisfied?"}
    J -- Yes --> ALLOW
    J -- No --> K{"Missing user vs. failed constraint?"}
    K -- "No user" --> DENY401
    K -- "Has user" --> DENY403["Deny (403 forbidden + reason)"]
```

### Key Evaluation Semantics

1. **All matching rules are enforced.** If both `/api/*` and `/api/admin/*` match a request, both must pass. A broader rule can never accidentally shadow a stricter one.
2. **Within a single rule:**
   - If `localhost: true` and the verified peer IP is local, the rule passes.
   - If `users` includes the requestor's user ID, the identity checks (`roles`, `permissions`, `domains`) are satisfied (IP checks still apply if `ips` is set).
   - Otherwise, every configured constraint on the rule must pass (`auth`, `roles` any-of, `permissions` all-of, `domains` any-of, `ips` any-of).
3. **Structured deny decision:** Instead of hardcoding HTTP responses or redirects, the evaluator returns a typed `AccessDecision` so APIs can return JSON `401`/`403` while browser gateways can `302` redirect to `/auth.html`.

---

## 5. TypeScript Design (Zero-Dependency Core)

Add a single new builtin module at `src/builtins/accessControl.ts` and re-export it from `src/builtins/index.ts` (available via `import { accessControl } from 'endgo/middleware'`).

### Core Types

```ts
import type { endGOMiddleware, MiddlewareContext } from '../types.js';

export type DefaultAccessPolicy = 'allow' | 'deny';

export interface AccessConstraint {
  policy?: string;
  auth?: boolean;
  roles?: readonly string[];
  permissions?: readonly string[];
  users?: readonly string[];
  domains?: readonly string[];
  ips?: readonly string[];
  localhost?: boolean;
  denyReason?: string;
}

export interface AccessRule extends AccessConstraint {
  endpoint: string;
  methods?: readonly string[];
}

export type McpOperationKind = 'tool' | 'resource' | 'prompt';

export interface McpAccessRule extends AccessConstraint {
  /**
   * Pattern matching `<kind>:<nameOrUri>` or `*`, e.g.:
   * - `"tool:send_transaction_dataset"`
   * - `"tool:admin_*"`
   * - `"resource:internal://*"`
   * - `"prompt:*"`
   */
  target: string;
}

export interface McpAccessSection {
  defaultPolicy?: DefaultAccessPolicy;
  public?: readonly string[];
  rules?: readonly McpAccessRule[];
}

export interface AccessControlPolicy {
  defaultPolicy?: DefaultAccessPolicy;
  public?: readonly string[];
  bypass?: readonly string[];
  policies?: Readonly<Record<string, AccessConstraint>>;
  rules?: readonly AccessRule[];
  mcp?: McpAccessSection;
}

export interface McpOperationTarget {
  kind: McpOperationKind;
  /** Tool/prompt name or concrete resource URI. */
  name: string;
  /** Optional named policy declared on the endpoint (`mcp.policy`). */
  policy?: string;
  /** Bound HTTP route metadata so HTTP `rules` are inherited automatically. */
  httpBinding?: {
    path: string;
    method?: string;
  };
}

export type AccessDenyCode =
  | 'unauthenticated'
  | 'role_required'
  | 'permission_required'
  | 'domain_not_allowed'
  | 'email_required'
  | 'user_not_allowed'
  | 'ip_not_allowed'
  | 'default_deny';

export interface AccessDecision {
  allowed: boolean;
  status?: 401 | 403;
  code?: AccessDenyCode;
  reason?: string;
  rule?: AccessRule | McpAccessRule;
}

export interface AccessControlOptions {
  /** Extract a stable user ID from `context.requestor.user` (defaults to `user.id ?? user.uid`). */
  getUserId?: (user: unknown) => string | undefined;
  /** Extract an email address from `context.requestor.user` (defaults to `user.email`). */
  getUserEmail?: (user: unknown) => string | undefined;
  /**
   * Trusted peer IP resolver for `ips`, `localhost`, and `bypass`.
   * Defaults to `context.request.resolved.ip` for `ips`, and `undefined` for `bypass`/`localhost`
   * unless explicitly provided so spoofed headers cannot bypass access control.
   */
  resolvePeerIp?: (context: MiddlewareContext) => string | undefined;
  /** Custom handler for denied requests (e.g., redirect to `/auth.html` or custom JSON error). */
  onDeny?: (
    decision: AccessDecision,
    context: MiddlewareContext
  ) => Response | Promise<Response>;
}
```

### Middleware Factory Signature

Accept either a static `AccessControlPolicy` or a getter `() => AccessControlPolicy | Promise<AccessControlPolicy>` so hot-reloading (on Bun/Node) or KV-backed policies (on Cloudflare Workers) work with the exact same middleware:

```ts
export type PolicySource =
  | AccessControlPolicy
  | ((context: MiddlewareContext) => AccessControlPolicy | Promise<AccessControlPolicy>);

export function accessControl(
  source: PolicySource,
  options?: AccessControlOptions
): endGOMiddleware;
```

### Default Deny Response

When `options.onDeny` is omitted, `accessControl()` responds via `context.server.reply(...)` — consistent with `requireAuth`, `requireRole`, and `requirePermission`:

```ts
return context.server.reply(decision.status ?? 403, {
  error: decision.status === 401 ? 'Unauthorized' : 'Forbidden',
  code: decision.code,
  reason: decision.reason,
});
```

---

## 6. Usage Examples

### A. Edge / Cloudflare Workers (Static JSON Import)

Works with zero filesystem dependencies:

```ts
import { endGO } from 'endgo';
import { bearerAuth, accessControl } from 'endgo/middleware';
import policy from './accessControl.json' with { type: 'json' };

const app = new endGO();

// 1. Hydrate requestor identity first (optional on public routes)
app.mid('*', async (ctx, next) => {
  const authHeader = ctx.request.resolved.headers.get('authorization');
  if (!authHeader) return next();
  return bearerAuth({ verify: verifyToken })(ctx, next);
});

// 2. Enforce accessControl.json globally
app.mid('*', accessControl(policy));

app.end('/health', ({ server }) => server.reply(200, { ok: true }));
app.end('/admin/stats', ({ server }) => server.reply(200, { uptime: 123 }));

export default app;
```

### B. Browser Gateway Mode (Redirect to `/auth.html`, Bunny-Style)

For HTML pages (like `/bb.html`), supply `onDeny` to redirect browser clients while still returning JSON to API clients:

```ts
app.mid('*', accessControl(policy, {
  onDeny(decision, { request, server }) {
    const acceptsJson = request.resolved.accepts.some((t) => t.includes('json'));
    if (acceptsJson) {
      return server.reply(decision.status ?? 403, {
        error: decision.code,
        reason: decision.reason,
      });
    }

    const redirectUrl = new URL('/auth.html', request.resolved.url);
    redirectUrl.searchParams.set('dest', request.resolved.url.pathname);
    redirectUrl.searchParams.set('reason', decision.reason ?? decision.code ?? 'Restricted');
    redirectUrl.searchParams.set('redirect', 'true');

    return new Response(null, {
      status: 302,
      headers: { Location: redirectUrl.toString() },
    });
  },
}));
```

### C. Bun / Node.js File Loading & Hot Reload

Keep filesystem access out of `src/builtins/accessControl.ts`. A small runtime helper in your Bun/Node entry point (or `src/adapters/bun.ts` / `platforms/landcloud`) can load and optionally reload `accessControl.json`:

```ts
import { readFileSync } from 'node:fs';
import type { AccessControlPolicy } from 'endgo/middleware';

export function loadAccessControlFile(filePath = './accessControl.json'): AccessControlPolicy {
  const raw = readFileSync(filePath, 'utf8');
  return validateAccessControlPolicy(JSON.parse(raw));
}

// Hot-reloadable policy holder:
let currentPolicy = loadAccessControlFile('./accessControl.json');
app.mid('*', accessControl(() => currentPolicy));

// Later (e.g. from an admin reload endpoint or SIGHUP):
currentPolicy = loadAccessControlFile('./accessControl.json');
```

---

## 7. Unifying Access Control with the Dynamic MCP Framework

In [dynamic.mcp.md](./dynamic.mcp.md), endpoints declare optional MCP metadata (inline via `defineEndpoint()` or via `x-endgo.mcp` in OpenAPI) and all MCP calls enter through a single `/mcp` Streamable HTTP endpoint (or `stdio`). Because every tool, resource, and prompt shares `/mcp`, URL-path middleware alone is too coarse—we need the **same** role, domain, user, permission, and IP rules from `accessControl.json` to govern both HTTP and MCP at the operation boundary.

### Why One Evaluator for Both HTTP and MCP?

1. **No policy drift or accidental bypasses.** If `/api/billing/*` requires `roles: ["admin"]` or `domains: ["mentic.com"]` in `accessControl.json`, exposing an action under `/api/billing/*` as an MCP tool should inherit that restriction automatically.
2. **Named policies connect directly to `dynamic.mcp.md`.** An endpoint declaration like `policy: approvedTransfer` resolves straight into `accessControl.json`'s `policies.approvedTransfer` (and can also compose with application-owned business policies like pairing/approval checks).
3. **One `Requestor` model.** Because `endgo/mcp` runs inside the endGO pipeline, `context.requestor` (`user`, `roles`, `permissions`, `tenant`) is already hydrated by the same auth middleware (`bearerAuth`, Better Auth, or Bunny compatibility auth).

### Unified MCP Evaluation Order

Export a pure `evaluateMcpAccess(policy, target, subject)` function alongside `evaluateAccessControl()` in `src/builtins/accessControl.ts`. For any MCP operation (`tool`, `resource`, or `prompt`), it checks—in order—and **all matching constraints must pass** (intersection / fail-closed):

1. **Transport gate (`/mcp`)**: Normal HTTP `accessControl()` middleware runs on `POST /mcp` first. Keep `/mcp` in `public` (or `auth: true` if unauthenticated discovery is disallowed) so per-operation rules decide what each caller can see and invoke.
2. **Trusted `bypass`**: If a verified peer IP matches `bypass`, allow.
3. **MCP `public` allowlist**: If `mcp.public` matches `<kind>:<name>` (e.g. `"tool:health_check"`), allow without auth.
4. **Inherited HTTP rules**: If the MCP operation is bound to an HTTP endpoint (`target.httpBinding`), evaluate every HTTP `rule` in `policy.rules` that matches that `path` and `method`. An MCP exposure can **never** weaken its underlying HTTP endpoint's access control.
5. **Named `policy`**: If `target.policy` (from `defineEndpoint()` / `x-endgo.mcp.policy`) exists in `policy.policies`, evaluate its `AccessConstraint`.
6. **MCP target rules**: Evaluate every rule in `policy.mcp.rules` whose `target` matches `<kind>:<name>` (supporting exact matches and `*` wildcards such as `"tool:admin_*"` or `"resource:internal://*"`).
7. **MCP default policy**: If no HTTP rule, named policy, or MCP rule matched, apply `mcp.defaultPolicy ?? policy.defaultPolicy ?? 'deny'`.

### Discovery Filtering vs. Execution Enforcement

This matches the two-stage requirement in [dynamic.mcp.md](./dynamic.mcp.md):

| MCP Method | How `evaluateMcpAccess()` Is Used | Protocol Behavior |
| --- | --- | --- |
| `tools/list`, `resources/list`, `resources/templates/list`, `prompts/list` | Filter the immutable catalog snapshot per request; omit any entry where `decision.allowed === false`. | Set `cacheScope: "private"` on authorization-filtered discovery responses so one user's catalog is never cached for another. |
| `tools/call`, `resources/read`, `prompts/get` | Re-evaluate `evaluateMcpAccess()` immediately before argument validation/execution (guards against direct calls, stale caches, or live policy reloads). | Return `401` (HTTP) / JSON-RPC unauthorized error when `decision.status === 401`; return JSON-RPC forbidden error (or "unknown tool" when `hideUnauthorized: true` to avoid leaking restricted tool names) when `decision.status === 403`. |
| Policy hot-reload / `silence()` | Swap the `PolicySource` snapshot. | Emit `notifications/tools/list_changed` (and resource/prompt equivalents) to active `subscriptions/listen` subscribers whose visible catalog changed. |

### Example: Wiring `accessControl` into `endgo/mcp`

```ts
import { endGO, defineEndpoint } from 'endgo';
import { accessControl, evaluateMcpAccess } from 'endgo/middleware';
import { createMcpHandler } from 'endgo/mcp';
import policy from './accessControl.json' with { type: 'json' };

const app = new endGO();

// 1. Hydrate context.requestor (bearerAuth, Better Auth, etc.)
app.mid('*', sessionMiddleware);

// 2. Enforce HTTP rules on all routes
app.mid('*', accessControl(policy));

// 3. Register an endpoint with MCP metadata referencing a named policy
app.register(defineEndpoint({
  id: 'webconnect.sendDataset',
  path: '/api/webconnect/send',
  mcp: {
    kind: 'tool',
    name: 'send_transaction_dataset',
    description: 'Send selected transactions to a confirmed browser.',
    policy: 'approvedTransfer', // resolves against accessControl.json -> policies.approvedTransfer
    inputSchema: sendTransactionsSchema,
  },
  actions: {
    POST: async ({ request, requestor, server }) => {
      // shared operation logic
      return server.reply(200, { delivered: true });
    },
  },
}));

// 4. Mount /mcp using the exact same policy source
app.end('/mcp', createMcpHandler(app, {
  authorize: (target, ctx) => evaluateMcpAccess(policy, target, ctx),
}));
```

### Client-Side Code Delivery & Code-First Orchestration

When MCP functional modules live in `/mcp/*.js`, `accessControl.json` also acts as the single authority deciding **where code is allowed to run**:

- **Client-runnable modules**: Explicitly allow `GET /mcp/code/<file>.js` in `public` or an HTTP `rule`. Clients—and sandboxed **Code-First Orchestration** agents importing `/mcp/sdk.js`—can load and execute that module directly with zero network round-trip.
- **Server-only modules**: Block `GET /mcp/code/<file>.js` with `denyAll: true` (and default-deny `/mcp/code/*`). The generated `/mcp/sdk.js` facade still exposes the tool to authorized callers as a native `async` function, but routes it through `POST /mcp` (`tools/call`) so source code, secrets, and LLM API keys never leave the server.
- **Boot-time import-graph check**: Validate that no client-allowed `/mcp/*.js` file imports a server-only file (otherwise browser/sandbox imports would fail with `403`).
- **Trust boundary**: Client-side execution is strictly a latency/UX optimization, never a security boundary. Any tool touching secrets, private data, `server.services.llm`, or authoritative writes must remain `server-only`.

### Composition Rules (`ctx.mcp.call`, Gateways, and Loops)

- **Internal consolidation (`ctx.mcp.call`)**: Server-side composite tools call sub-tools via `ctx.mcp.call(name, args)` rather than raw JS imports so `evaluateMcpAccess()` still runs against the original caller (`mode: 'asCaller'`). Any `mode: 'elevated'` sub-call must be explicitly policy-gated. Sub-tools can set `discoverable: false` to stay hidden from `tools/list` while remaining callable by composite tools.
- **Gateway upstreams**: Aggregated downstream MCP servers mounted under a namespace (`github__create_issue`) are governed by standard wildcard rules (`"target": "tool:github__*"`), and upstream tools default to `server-only` code delivery.
- **Code-First loop & budget protection**: Because Code-First Orchestration scripts execute loops and JSON-RPC batches, pair `accessControl.json` with per-caller rate/concurrency limits (especially on `server-only` reasoning tools that invoke `server.services.llm`), and return structured retryable error metadata (`retryable`, `retryAfterMs`) for clean `try/catch` handling.

### Stdio Transport Compatibility

When running `endgo/mcp` over `stdio`, there is no HTTP `Request` or network peer IP. The `stdio` adapter builds a frozen `Requestor` from the local operator's configured identity/token and passes it into the same `evaluateMcpAccess()` callback (with `resolvePeerIp: () => '127.0.0.1'` if local operator trust is enabled).

---

## 8. Security Guardrails

1. **Path normalization & decoding:**
   Decode percent-encoded segments (`safeDecodeURIComponent`), collapse duplicate slashes, and normalize via `normalizePath()` before matching `public` or `rules`. Otherwise `/%62b.html` or `//admin/stats` could slip past a rule. Match case-insensitively only if explicitly opted in (or normalize consistently with the router).
2. **Fail-closed validation at load time:**
   Export `validateAccessControlPolicy(input)` to check that `public`, `bypass`, and `rules` have the expected shapes and that every rule has a non-empty `endpoint`. Throw on invalid JSON/schema at startup instead of silently falling open.
3. **Never trust spoofable headers for `bypass` or `localhost`:**
   `request.resolved.ip` reads `cf-connecting-ip`, `x-forwarded-for`, and `x-real-ip`. That is fine for logging, but `bypass` and `localhost` must only trust a verified peer IP passed via `resolvePeerIp` (e.g., `server.requestIP(req)` on Bun or `socket.remoteAddress` on Node). If `resolvePeerIp` is not provided, `bypass` and `localhost` evaluate to `false`.
4. **Middleware ordering:**
   Document clearly that identity-hydrating middleware (`bearerAuth`, cookie/session middleware, Better Auth) must be registered **before** `accessControl()`, otherwise `requestor.user` will still be `null` when rules run.
5. **Immutable `requestor`:**
   `accessControl()` only reads `context.requestor` (`user`, `roles`, `permissions`); it never mutates `requestor`.

---

## 9. Implementation Plan

| Phase | Scope | Files |
| --- | --- | --- |
| **1. Core Middleware & Evaluator** | Implement `AccessControlPolicy`, `AccessConstraint`, `McpAccessRule`, `validateAccessControlPolicy()`, `evaluateAccessControl()`, `evaluateMcpAccess()`, and `accessControl()` middleware reusing `matchMiddlewarePattern`. | `src/builtins/accessControl.ts`, `src/builtins/index.ts` |
| **2. Unit Tests** | Cover `public` allowlist, `defaultPolicy` (`allow` vs `deny`), named `policies`, `methods`, `roles`, `permissions`, `users`, `domains` (exact + subdomain), `ips`, `localhost`/`bypass` with trusted vs. untrusted IP, percent-encoded paths, overlapping HTTP + MCP rules, and custom `onDeny` redirects. | `tests/access-control.test.ts` |
| **3. MCP Catalog & Dispatch Hook** | Wire `evaluateMcpAccess()` into `endgo/mcp` discovery filtering (`*/list` with `cacheScope: "private"`), call/read enforcement (`tools/call`, `resources/read`, `prompts/get`), and policy-reload `list_changed` notifications per [dynamic.mcp.md](./dynamic.mcp.md). | `src/mcp/` (`endgo/mcp`) |
| **4. Optional File Loader** | Add a tiny Bun/Node file loader helper (outside core builtins) for local/LandCloud deployments with hot-reload support. | `src/adapters/bun.ts` (or `platforms/landcloud/`) |
| **5. Bunny Compatibility (Optional)** | If migrating Bunny's existing `accessControl.json` directly into the local gateway, add a small `fromBunnyAccessControl(raw)` translator that maps `always -> public`, `restricted -> rules`, `role -> roles`, `UID -> users`, `IP -> ips`, `domain -> domains`, `noRestrictions -> bypass`. | `platforms/landcloud/` |

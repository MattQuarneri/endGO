This protocol—call the control-plane prefix `/_end/` for now—maps SQL DDL semantics onto standard HTTP methods so you can push, mutate, and drop stateless `endGO` handlers on a live domain without restarting the server.

### 1. The DDL Verb Mapping

Every operation targets a logical route key (e.g., `/_end/v1/routes/{routeId}`) under a protected control-plane namespace:

| HTTP Method | SQL DDL Equivalent | Behavior |
| --- | --- | --- |
| **`PUT`** | `CREATE OR REPLACE` | Registers a new handler or atomically swaps an existing one (returns `201` or `200`). |
| **`PATCH`** | `ALTER` | Updates route metadata (path pattern, allowed HTTP methods, auth policy, rate limits) without re-uploading code. |
| **`DELETE`** | `DROP` | Unmounts the route from the live router and evicts the handler from memory (returns `204`). |
| **`GET`** | `DESCRIBE` | Returns the active route manifest, content hash, version, and metrics (never leaks raw secrets). |
| **`HEAD`** | `EXISTS` | Lightweight check returning `200` with `ETag` (content hash) or `404`. |

### 2. Wire Format & Headers (`PUT`)

Using `application/javascript` (or `application/wasm`) as the raw body keeps the upload zero-overhead and streamable, while headers carry the routing and integrity metadata:

```http
PUT /_end/v1/routes/invoice-create HTTP/1.1
Host: api.yourdomain.com
Authorization: Bearer <scoped-control-token>
Content-Type: application/javascript; charset=utf-8
X-End-Method: POST
X-End-Path: /v1/invoices/:id
X-End-Auth: required
X-End-Digest: sha256=<base64-hash-of-body>
X-End-Signature: ed25519=<signature-of-digest-and-headers>
If-Match: "<previous-etag>"

```

* **`X-End-Digest` & `X-End-Signature`:** Guarantees the handler code wasn't tampered with in transit and lets you enforce cryptographic signing (BYOK) before the runtime evaluates a single byte.
* **`If-Match`:** Provides optimistic concurrency control so two deployments don't silently overwrite each other.
* **`X-End-Auth`:** Declares whether the runtime must hydrate and verify the `requestor` (`User`) context before invoking the handler (`public`, `optional`, or `required`).

### 3. The Stateless Handler Contract

The uploaded ES module exports a single default pure function. The runtime owns the lifecycle—parsing the incoming HTTP request lazily, hydrating the immutable `requestor`, and injecting scoped `server` bindings—so the handler stays completely stateless:

```ts
export default async function (
  request: EndRequest,      // Lazy Payload (body, params, query, headers)
  requestor: EndRequestor,  // Immutable User (id, roles, claims, ip)
  server: EndServer         // Scoped Server context (db, kv, env, logger)
): Promise<Response> {
  const body = await request.json();
  // Pure business logic using injected server bindings
  return Response.json({ ok: true, actor: requestor.id, id: request.params.id });
}

```

### 4. Sandboxing & Atomic Hot-Swap

Because the control plane accepts executable code over HTTP, the runtime must isolate evaluation from the host process:

1. **Static Verification:** Reject modules that import unauthorized host builtins (`fs`, `child_process`, `Bun.spawn`) unless explicitly granted in the route's capability policy.
2. **Isolation Boundary:**
* **Cloudflare Workers:** Dispatch via Workers for Platforms (dynamic dispatch namespaces) where each uploaded module runs in its own V8 isolate.
* **Bun / Self-Hosted:** Compile the module inside a restricted `Worker` thread or WASM sandbox with a strict CPU/memory timeout, passing only serializable `request`/`requestor` snapshots and proxied `server` RPC stubs.


3. **Atomic Swap:** Once the new handler compiles and passes a dry-run signature check, atomically replace the node in your `TrieRouter` (or `IRouter` table) and return the new `ETag` and `X-End-Version` header. In-flight requests finish on the old reference; new requests hit the new one immediately.


M@: Design a JSON manifest and multipart upload format for pushing multiple related endpoints atomically (like a transactional DDL migration) in this protocol.


Using `multipart/form-data` for transactional migrations lets the runtime parse the entire bundle natively with the Web Standard `request.formData()`—zero extra parsing dependencies—while a single cryptographic signature on the manifest locks down every handler in the batch.

### 1. The Migration Manifest (`manifest.json`)

The manifest acts like a SQL migration script wrapped in a `BEGIN ... COMMIT` block. Because it embeds the `sha256` hash of every uploaded module, signing the manifest bytes alone cryptographically signs the entire bundle (a lightweight Merkle root).

```json
{
  "schema": "endgo.migration/v1",
  "migrationId": "mig_20261211_billing_v2",
  "parentHash": "sha256:9f86d081884c7d659a2feaa0c55ad015...",
  "operations": [
    {
      "op": "upsert",
      "id": "invoice-create",
      "method": "POST",
      "path": "/v1/invoices",
      "auth": "required",
      "part": "mod_invoice_create",
      "sha256": "e3b0c44298fc1c149afbf4c8996fb924...",
      "capabilities": ["db:write", "queue:send"]
    },
    {
      "op": "upsert",
      "id": "invoice-get",
      "method": "GET",
      "path": "/v1/invoices/:id",
      "auth": "required",
      "part": "mod_invoice_get",
      "sha256": "8d969eef6ecad3c29a3a629280e686cf...",
      "capabilities": ["db:read"]
    },
    {
      "op": "patch",
      "id": "billing-webhook",
      "auth": "public"
    },
    {
      "op": "drop",
      "id": "legacy-charge-v0"
    }
  ]
}

```

* **`parentHash`:** Optimistic concurrency lock against the live router's current state hash. If another migration landed first, the server rejects the request with `409 Conflict`.
* **`migrationId`:** Idempotency key. Re-submitting the same `migrationId` with the same hash returns `200 OK` without re-applying.
* **`part`:** Maps each `upsert` operation to its corresponding file field in the multipart body.

### 2. Multipart Wire Format

The client posts to `POST /_end/v1/migrations`. The `manifest` part comes first, followed by each referenced JS or WASM module:

```http
POST /_end/v1/migrations HTTP/1.1
Host: api.yourdomain.com
Authorization: Bearer <scoped-control-token>
X-End-Signature: ed25519=<signature-of-raw-manifest-part>
Content-Type: multipart/form-data; boundary=----EndGoBoundary7MA4YWxk

------EndGoBoundary7MA4YWxk
Content-Disposition: form-data; name="manifest"; filename="manifest.json"
Content-Type: application/json

{ "schema": "endgo.migration/v1", "migrationId": "...", ... }
------EndGoBoundary7MA4YWxk
Content-Disposition: form-data; name="mod_invoice_create"; filename="invoice-create.js"
Content-Type: application/javascript; charset=utf-8

export default async function (request, requestor, server) {
  const payload = await request.json();
  return Response.json({ created: true, by: requestor.id }, { status: 201 });
}
------EndGoBoundary7MA4YWxk
Content-Disposition: form-data; name="mod_invoice_get"; filename="invoice-get.js"
Content-Type: application/javascript; charset=utf-8

export default async function (request, requestor, server) {
  return Response.json({ id: request.params.id, actor: requestor.id });
}
------EndGoBoundary7MA4YWxk--

```

### 3. Atomic Commit Lifecycle (Shadow-Router Swap)

To guarantee all-or-nothing execution with zero dropped traffic, the control plane applies the migration to a shadow copy of the router before touching live traffic:

1. **Verify & Lock:** Read the `manifest` part, verify `X-End-Signature` against the raw manifest bytes, and check `parentHash === activeStateHash`.
2. **Validate Parts:** Confirm every `upsert` references a present form field whose computed `sha256` matches `op.sha256`. Reject orphan parts.
3. **Compile & Sandbox:** Dry-compile all `upsert` modules, check capability constraints, and verify each exports a default function.
4. **Build Shadow Router:** Clone the active `IRouter` table (or rebuild the `TrieRouter` from the merged route table), apply all `upsert`, `patch`, and `drop` operations, and check for route collisions (e.g., conflicting `:param` paths).
5. **Rollback or Swap:**
* If **any** step fails, discard the shadow router and return `422 Unprocessable Entity` with an array of per-operation errors. Live traffic is untouched.
* If **all** steps succeed, atomically swap the live router reference, persist the new route snapshot + `stateHash`, and return `200 OK`.



### 4. Commit Response

```json
{
  "ok": true,
  "migrationId": "mig_20261211_billing_v2",
  "previousHash": "sha256:9f86d081884c7d659a2feaa0c55ad015...",
  "stateHash": "sha256:4b227777d4dd1fc61c6f884f48641d02...",
  "applied": { "upsert": 2, "patch": 1, "drop": 1 },
  "committedAt": "2026-12-11T13:18:00Z"
}

```

Because each commit produces a deterministic `stateHash` chained to `parentHash`, rolling back is just a `POST /_end/v1/migrations/rollback` pointing to a previous `stateHash`.


# Dynamic MCP in endGO

Status: proposed. Protocol target: [MCP 2026-07-28](https://modelcontextprotocol.io/specification/2026-07-28).

> **Status / unified-model note — 2026-12-17.** Matthew has made the SDEP Unified Event Model canonical/ultimate, and the SDEP control plane is implemented on main at `905eaa9c`. Operations are `ACTOR_EVT_SRV` event handlers — `(actor, event, ctx) → Effect[]` — and a `tools/call` is a unified event invoked via `ctx.invoke`/the dispatcher, through the same policy as HTTP/WS/RPC. `defineEndpoint` now carries `mcp`/`input`/`output`/`signature`/`streamPolicy` (plus `eventHandler`/`streamHandler`) metadata on the frozen module, and the catalog seam exists in `endgo/mcp` (descriptor/provider/transform, hidden-means-uncallable, event binding; implemented locally, uncommitted). The wire server described below is still gated on meta-MCP decisions D1–D9, which remain parked — this note does not decide them.

When an application registers an endpoint with an MCP declaration, endGO should publish the operation in its MCP catalog and accept calls through a single `/mcp` endpoint. Adding the declaration, schemas, and handler binding at the endpoint should be sufficient. The same model should accept an OpenAPI-derived contract for generated endpoints.

## Extend endpoint registration

`defineEndpoint()` already compiles eager, lazy, versioned, and fallback handlers. It returns an endpoint module with an ID, path, middleware, and payload. `app.register()` and `group.register()` register those modules, while the router's introspection lists paths. Preserve optional MCP metadata in every branch of `defineEndpoint()` and have both registration methods use a common internal registration path that knows the effective group prefix. The MCP catalog should use this metadata, since a route path alone cannot describe a callable operation. [Endpoint modules](../src/endpoint.ts) · [Application registration](../src/endGO.ts)

- Allow one MCP declaration per exposed operation. A module with several HTTP actions binds each declaration to its action explicitly. Derive the default tool name from a stable operation ID and allow an explicit name. Reject name collisions before changing the registry or routes.
- Register eligible operations only where the application declares MCP exposure. Plain `app.end()`, mounted apps, and endpoint modules with no MCP declaration continue to use their existing HTTP registration paths.
- Normalize inline declarations and contract files into the same descriptors. For generated apps, derive the operation ID and suitable schema fragments from the checked OpenAPI contract and accept MCP-specific metadata through `x-endgo.mcp` or an overlay. Resolve HTTP parameter serialization and response mappings explicitly. Reuse the operation seam proposed in the [data-first code generation plan](./data-first-codegen.plan.md).
- Resolve handler, presenter, and policy IDs against application-owned registries. Validate descriptors, references, and name conflicts at registration. Resolve schema references within trusted contracts, bound validation work, and require a JSON Schema 2020-12 validator through an adapter or injection. The existing Standard Schema middleware remains a useful runtime validation interface, and discovery needs a serializable schema alongside it. [Validation middleware](../src/builtins/validate.ts) · [MCP tool schemas](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)
- Add an optional MCP entry point, tentatively `endgo/mcp`, with a Web Standard HTTP binding. Keep platform-specific stdio and transport dependencies outside the router core.

Illustrative endpoint metadata for a generated WebConnect endpoint:

```yaml
operationId: sendTransactionDataset
x-endgo:
  mcp:
    kind: tool
    name: send_transaction_dataset
    description: Send selected transactions to a confirmed browser.
    inputSchema: schemas/send-transactions.json
    outputSchema: schemas/delivery-receipt.json
    handler: webconnect.sendDataset
    policy: approvedTransfer
    annotations:
      readOnlyHint: false
```

The field names are proposed endGO conventions. The adapter resolves the schema paths and publishes their JSON Schema definitions in the MCP catalog.

## Share operation execution

Use the same typed operation for generated HTTP and MCP bindings. Each binding parses its own wire format and passes the operation validated input, the authenticated endGO requestor and tenant, services, and an abort signal. Put the authorization and business rules required by both entry points at the operation boundary. Apply any MCP-specific exposure rule there as well. When `accessControl.json` is enabled, use its shared `evaluateMcpAccess()` evaluator so role, domain, user, permission, and IP rules are enforced uniformly across HTTP and MCP: an MCP operation automatically inherits any HTTP `rules` matching its bound route, resolves its declared `policy` ID against `accessControl.json`'s `policies` map (alongside any app-owned business policy), and applies any matching `mcp.rules` (intersection / fail-closed). See [Adding accessControl.json to endGO](./Adding%20accessControl.json%20to%20endGO.md#7-unifying-access-control-with-the-dynamic-mcp-framework). For opt-in legacy handlers that still depend on endGO route middleware, use an explicit HTTP adapter through normal endGO dispatch with a fixed method, path template, and input mapping. Directly invoking the compiled route payload would skip path-scoped middleware, and re-entering HTTP dispatch requires preserving the trusted principal and accounting for middleware that runs at both boundaries. [Dispatch pipeline](../src/endGO.ts)

On `tools/call`, find the declaration in the caller's authorized catalog, validate arguments, enforce operation policy, invoke the binding, then validate and present the result. In unified-model terms that invocation is dispatching a unified event to the operation's `ACTOR_EVT_SRV` handler via `ctx.invoke`/the dispatcher — the MCP binding converts wire format to event and effects back to a tool result; it is not a second execution path. Return machine-readable JSON as `structuredContent` and use `content` blocks for a human-readable summary, text fallback, or other declared media. Derive both from the same sanitized result. Map malformed RPCs and unknown tools to the appropriate protocol errors and report operation failures in tool results with `isError` where appropriate. [Tool results and errors](https://modelcontextprotocol.io/specification/2026-07-28/server/tools)

## Publish the catalog and its changes

| Declaration | MCP projection | Runtime behavior |
| --- | --- | --- |
| Tool | `tools/list`, `tools/call` | Execute an authorized operation with typed arguments. |
| Resource or URI template | `resources/list`, `resources/templates/list`, `resources/read` | Resolve an authorized URI and return content with its declared media type. |
| Prompt | `prompts/list`, `prompts/get` | Render declared arguments into messages. A prompt can describe a workflow, while operations enforce its steps. |

Build an immutable, deterministically ordered catalog snapshot. Keep discovery independent of lazy handler loading and use the same public contract for canary versions. A breaking schema change should get a separately named operation or a coordinated catalog update. Filter discovery by per-request authorization, and enforce authorization again on calls and reads. Pairing and other workflow state belong to the application. They do not change the public catalog after an individual call. [Tools](https://modelcontextprotocol.io/specification/2026-07-28/server/tools) · [Resources](https://modelcontextprotocol.io/specification/2026-07-28/server/resources) · [Prompts](https://modelcontextprotocol.io/specification/2026-07-28/server/prompts)

Support pagination and the required `ttlMs` and `cacheScope` fields on cacheable results. Use private caching for authorization-dependent results and set freshness by sensitivity and update rate. When a successful registration, removal, policy reload (`accessControl.json`), or explicit contract reload changes what a subscriber can see, emit `notifications/tools/list_changed` or its resource or prompt equivalent through `subscriptions/listen`. This is a JSON-RPC notification method, not an HTTP route. Advertise change notifications only where the binding can deliver them. Start with registration at boot and deploy-time catalog refresh. Add atomic reload and cross-instance notifications when an application needs live changes. Route removal via `silence()` must retire catalog entries for that route. [Revision changelog](https://modelcontextprotocol.io/specification/2026-07-28/changelog)

## Implement the pinned wire protocol

- Implement `server/discover`, per-request protocol version and client capabilities in `_meta`, and `resultType` on results. The modern protocol has no initialization handshake or MCP session ID. Keep the MCP protocol version independent of the endpoint contract version and the application's session handles.
- Mount Streamable HTTP at `/mcp`. Accept POST messages, validate the revision's required headers and their agreement with the body, and return JSON or request-scoped SSE as specified. Use a long-lived `subscriptions/listen` response for change notifications and request-scoped streams for progress where supported. Propagate cancellation and clean up streams and application work on disconnect.
- Model bidirectional interaction through messages in the directions the revision defines. For user input, return `resultType: "input_required"` with `inputRequests`, then process a retry of the original method with a fresh JSON-RPC ID and `inputResponses`. Bind any `requestState` to the authorized caller, operation, and expiry. The July revision replaces independent server-initiated JSON-RPC requests with this multi-round-trip flow.
- Add stdio as a thin binding over the same core. Test the actual ChatGPT and tunnel clients before choosing a compatibility profile. If a target client requires the `2025-11-25` handshake or result format, implement that profile as a wire adapter over the same catalog and dispatch. Implement and advertise only the capabilities verified for each profile. [Versioning](https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning) · [Streamable HTTP](https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/streamable-http) · [OpenAI connection testing](https://developers.openai.com/plugins/deploy/connect-chatgpt)

## Support composition patterns and Code-First Orchestration

endGO's MCP framework should support all four MCP composition layers while optimizing for **Code-First Orchestration**—where an agent runs inside a sandboxed code execution environment with MCP tools exposed as native JS/TS functions, chaining, looping, filtering, and handling errors locally before returning a concise summary to its context window.

### Code-First Orchestration (native module facade)

- **Per-caller typed SDK facade (`/mcp/sdk.js` and `/mcp/sdk.d.ts`).** Generate an authorization-filtered JS/ESM module and `.d.ts` type declarations directly from each authorized tool's `inputSchema` and `outputSchema`. The agent's sandbox imports every authorized tool as a native async function (`import * as mcp from '/mcp/sdk.js'`):
  - For tools whose `/mcp/*.js` file is permitted for client-side delivery in `accessControl.json`, the generated facade executes the local module directly (zero network hop).
  - For server-only tools (where `/mcp/code/*` is denied by `accessControl.json`), the facade transparently emits an `async` JSON-RPC proxy to `POST /mcp` (`tools/call`) carrying the caller's credentials.
- **Batching and loop-safe dispatch.** Support JSON-RPC batch arrays on `POST /mcp` so code-first scripts executing loops or `Promise.all()` batches avoid per-call HTTP overhead. Pair with per-caller rate/concurrency limits in `accessControl.json` (or companion middleware) so runaway loops cannot exhaust server or upstream quotas.
- **Structured, catchable errors and clean `structuredContent`.** Always return machine-readable `structuredContent` matching `outputSchema` so scripts can parse, filter, and aggregate payloads locally without brittle text scraping. Include structured error metadata (`code`, `message`, `retryable`, `retryAfterMs`) so `try/catch` blocks inside scripts can reliably handle transient failures vs. permanent authorization or validation errors.
- **Confirmation boundary.** Expose `annotations` (`readOnlyHint`, `destructiveHint`, `idempotentHint`, `openWorldHint`) and an optional `requiresConfirmation` hint in both `tools/list` and `/mcp/sdk.d.ts` so orchestrators know which actions are safe to batch inside code versus which require direct calls or explicit user confirmation (`resultType: "input_required"`).

### The four composition layers

1. **Client-side orchestration (LLM chaining & Code-First).** Require `outputSchema` and tool annotations on declared tools, propagate `correlationId` and `idempotencyKey` through `_meta`, and validate the import graph of client-allowed `/mcp/*.js` files at boot so a client-runnable module can never import a server-only file.
2. **Server-side tool consolidation (deterministic workflows).** Provide `ctx.mcp.call(name, args, { mode?: 'asCaller' | 'elevated' })` inside server-side tool handlers instead of bypassing the framework via raw JS imports. Default to `asCaller` (re-evaluating `evaluateMcpAccess()` against the caller's `requestor`, validating arguments, and propagating `AbortSignal`), require explicit policy opt-in for `elevated` sub-calls, allow internal-only building blocks (`discoverable: false`), and expose `ctx.progress()` over Streamable HTTP SSE for multi-step workflows.
3. **Gateway / aggregator pattern (upstream proxy).** Add `mountMcpUpstream(namespace, url, opts)` to merge downstream MCP catalogs into endGO's immutable snapshot under deterministic prefixes (e.g., `github__create_issue`) governed by `accessControl.json` wildcards (`"tool:github__*"`). Require an explicit per-upstream credential mode (gateway service credential vs. scoped/OBO token exchange—never blind header/cookie forwarding), per-upstream timeouts and graceful degradation in `tools/list`, `list_changed` fan-out, and `server-only` default for upstream code delivery.
4. **Server-driven reasoning (direct LLM calls & workflow prompts).** Inject LLM providers through endGO's IoC `server.services` (keeping `endgo/mcp` zero-dependency and matching the July 2026 deprecation of `sampling/createMessage`). Mark tools that call `server.services.llm` as `server-only` in `accessControl.json`, enforce per-caller rate/budget limits, filter embedded resource URIs and referenced tools during `prompts/get` via `evaluateMcpAccess()`, and bind `input_required` continuations to `requestor.user.id` and a short TTL.

## Use WebConnect as the first integration

Register `join_receiver`, `confirm_pairing`, and `send_transaction_dataset` against the existing WebRTC sender. The join result carries a short-lived opaque handle owned by the authenticated caller. Confirm the comparison code through the existing peer handshake, then require explicit user approval for the transfer, bound to the receiver and the intended dataset. Use elicitation where the client supports it, or a separate user-facing approval step. The send operation verifies session ownership, current peer confirmation, and transfer approval on every call. It validates the receiving peer's accepted schema and returns a delivery receipt.

Use application-level idempotency for send retries. A JSON-RPC ID only correlates one RPC, and a disconnect can occur after delivery but before receipt. Track the transfer outcome or deduplicate the transfer ID on the receiver before repeating a send. Keep the payload in memory and clear it on completion, cancellation, or expiry. Keep payloads out of catalog entries, continuation tokens, logs, and receipts. Clear browser display state on expiry or disconnect and remove the demo receiver's dataset save and restore before using real transactions. Start with synthetic records.

## Implementation milestones

1. **Registration, tools, and Code-First SDK.** Add the optional endpoint descriptor (`inputSchema`, `outputSchema`, `annotations`) and catalog, then ship `server/discover`, `tools/list`, `tools/call` (including JSON-RPC batching and structured retryable errors), and the per-caller `/mcp/sdk.js` + `/mcp/sdk.d.ts` facade through Streamable HTTP. Prove that adding a declared endpoint exposes it over HTTP and MCP without editing a separate tool list. Cover root and grouped registration, lazy loading, collisions, import-graph checks for client-allowed `/mcp/*.js` files, and unified `accessControl.json` enforcement.
2. **Contracts, consolidation, and discovery.** Feed one OpenAPI-derived operation through the same registry, add `ctx.mcp.call()` (`asCaller`/`elevated`, `discoverable: false`), then add resources, URI templates, authorization-aware prompts, pagination, and cache metadata. Verify private discovery, resource access, and that schema changes remain consistent with the callable surface.
3. **Gateway aggregation, streams, and multi-step calls.** Add `mountMcpUpstream()` with deterministic namespacing and per-upstream credential boundaries, stdio, `ctx.progress()`, catalog notifications, and the supported elicitation flow. Test notification scoping, upstream degradation, refresh after disconnect, restart and expiry, and replay of a continuation or transfer. Verify the modern wire format against the pinned spec and test any legacy profile independently.
4. **WebConnect demo.** Use ChatGPT or the target MCP client (and a Code-First sandbox script) to pair and deliver a synthetic dataset to the browser. Test mismatched confirmation, missing approval, expired or cross-tenant handles, malformed payloads, and retry after an interrupted receipt. Check that the data is absent from persistent browser storage and server logs.

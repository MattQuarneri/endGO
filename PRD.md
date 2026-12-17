# Product Requirements Document: endGO

## 1. Executive Summary

**endGO** is a zero-dependency, Inversion-of-Control (IoC) driven web framework designed to maximize modular composability. Unlike traditional frameworks that tightly couple HTTP verbs to the core application instance (e.g., `app.get()` in Hono), endGO adopts an endpoint-centric philosophy where paths are registered as discrete entities, and handlers remain purely functional. By splitting the execution context into three distinct pillars; the Request, the Requestor, and the Server, endGO guarantees strict isolation of side effects, high testability, and seamless alignment with modern, standards-based web runtimes and microservice issolation patterns.

> **Canonical model (2026-12-17):** the SDEP **Unified Event Model** is endGO's ultimate core. Every transport (HTTP, WebSockets, typed RPC, MCP, SDEP-deployed services) is a shell feeding the same envelope router, policy gate, and handler contract. The tripartite context described in this document is the `REQ_CTX_RES` execution binding — the HTTP binding — of that core, not a competing model. `ACTOR_EVT_SRV` is the default signature for new multi-transport operations. See §4.1.

## 2. Core Architecture & Philosophy

* **Endpoint-Centric Registration:** Endpoints are linked off the object context rather than as methods of the core app, enabling true microservice separation and modular file structures in endGO.
* **Lazy Evaluation:** Payload parsing (JSON, Forms, Multipart) is deferred until explicitly requested by the handler, eliminating unnecessary processing overhead.
* **Native Web Standards:** Relies heavily on native browser APIs (e.g., `Request`, `Response`, `URL`) over monolithic framework abstractions.
* **Tripartite Handler Context (HTTP binding):** Under the `REQ_CTX_RES` binding, every endpoint receives exactly three objects representing the *What* (`request`), the *Who* (`requestor`), and the *Where/How* (`server`).
* **Unified Event Model (canonical core):** Five handler signatures bind onto one core — `REQ_RES`, `REQ_CTX_RES`, and `ACTOR_PAY_SRV` are unary adapters, `ACTOR_EVT_SRV` (`(actor, event, ctx) => Effect[]`) is the stateless event default, and `ACTOR_STREAM_BIDI` is the stream-pinned opt-in. Event handlers return declarative effects (`reply` / `emit` / `setSession` / `close`) executed atomically by the transport shell, against an enriched server context (`conn`, `session`, `cache`, `sideChannel`, `kv`, `secrets`, `invoke`, `telemetry`).

## 3. System Interfaces & Instantiation in endGO

### Core Initialization

endGO relies on generic dependency injection for its routing and environment engines.

```typescript
const app = new endGO<{ Environment, Router, Resolver }>();

```

* **`Environment`**: (Optional) Key-value object supporting string or structured object values.
* **`Router`**: (Optional) Injection point for `RegExRouter` or `TrieRouter`.
* **`Resolver`**: (Optional) Injection for custom URL path string resolution logic.

### Endpoint Registration

Endpoints are registered using the `.end()` method. To maintain endpoint-first modularity without sacrificing HTTP method specificity, `.end()` accepts either a catch-all handler or a verb-mapped object.

```typescript
// Single handler (Catch-all)
app.end('/api/tasks', taskHandler);

// Verb-mapped handlers
app.end('/api/tasks', {
  GET: getTasks,
  POST: createTask
});

```

## 4. The Tripartite Context Model (`REQ_CTX_RES` binding)

The handler signature `handler({ request, requestor, server })` is the `REQ_CTX_RES` execution binding: the entry point for HTTP endpoint logic, and an adapter onto the Unified Event Model core (§4.1). It is not the sole entry point — `ACTOR_EVT_SRV` event handlers are the canonical default for new multi-transport operations, and legacy tripartite handlers keep working unchanged through this binding.

### I. The Request Object (The "What")

Wraps the incoming payload. The `resolved` property operates as a Proxy or lazy-evaluator, only invoking parsers when accessed.

| Property | Type | Description |
| --- | --- | --- |
| `request.raw` | `Request` | The raw, native Web API Request object. |
| `request.resolved.url` | `URL` | Native Web API URL object for zero-overhead parsing of path/search. |
| `request.resolved.method` | `string` | The HTTP method (GET, POST, etc.). |
| `request.resolved.protocol` | `string` | The protocol used (e.g., 'http', 'https'). |
| `request.resolved.ip` | `string` | The IP address of the client making the request. |
| `request.resolved.headers` | `Headers` | Parsed incoming HTTP headers. |
| `request.resolved.accepts` | `string[]` | Extracted `Accept` header values for content negotiation. |
| `request.resolved.cookies` | `Record<string, string>` | Parsed cookies from the request. |
| `request.resolved.fresh` | `boolean` | Indicates if the request is fresh based on caching headers. |
| `request.resolved.params` | `Record<string, string>` | URL parameters extracted by the active Router. |
| `request.resolved.query` | `Record<string, string>` | Query parameters parsed from the URL. |
| `request.resolved.body.literal` | `string | null` | The raw text content of a consumed request body. |
| `request.resolved.body.json` | `string | null` | The JSON-parsable string content of the body. |
| `request.resolved.body.object` | `unknown | null` | The parsed instance of `body.json`. |
| `request.resolved.body.form` | `FormData | null` | Parsed standard form data. |
| `request.resolved.body.files` | `File[] | null` | Extracted file streams/buffers from multipart uploads. |
| `request.resolved.body.stream` | `ReadableStream` | For handling large binary inputs without memory buffering. |

### II. The Requestor Object (The "Who")

Maintains the identity, authorization, and localization context of the client invoking the endpoint.

| Property | Type | Description |
| --- | --- | --- |
| `requestor.user` | `object | null` | The authenticated user entity. |
| `requestor.tenant` | `string | null` | The workspace, organization, or tenant ID for the request. |
| `requestor.session` | `object | null` | The active session state associated with the request. |
| `requestor.device` | `object` | Details/fingerprint of the machine/browser making the request. |
| `requestor.roles` | `string[]` | Roles associated with the authenticated user. |
| `requestor.permissions` | `string[]` | Granular permissions granted to the user or token. |
| `requestor.token` | `string | null` | The raw or decoded JWT/auth token. |
| `requestor.authProvider` | `string` | Mechanism of authentication (e.g., 'local', 'oauth', 'api-key'). |
| `requestor.locale` | `string` | The client's language/region preference (e.g., 'en-US'). |
| `requestor.timezone` | `string` | The client's time zone (e.g., 'America/Los_Angeles'). |

### III. The Server Object (The "Where / How")

Acts as the dependency injection container, lifecycle manager, and utility belt for the handler.

| Property | Type | Description |
| --- | --- | --- |
| `server.config` | `object` | Server configuration data. |
| `server.env` | `object` | Environment variables accessible to the server. |
| `server.modules` | `object` | Lazy-loaded modules or external components. |
| `server.services` | `object` | Registered background services or singletons (e.g., DB connections). |
| `server.cache` | `object` | In-memory key-value store interface for rate-limiting or deduping. |
| `server.logger` | `object` | Centralized logging utility. |
| `server.router` | `object` | The internal router instance handling path resolution. |
| `server.endpoints` | `object` | Registry of all currently active endpoints. |
| `server.middleware` | `Function[]` | Pipeline of registered middleware functions. |
| `server.end` | `Function` | Method to register new endpoints dynamically. |
| `server.use` | `Function` | Method to register middleware to the global or routed pipeline. |
| `server.silence` | `Function` | `(endpoint) => void` - Stops listening to a specific endpoint dynamically. |
| `server.listen` | `Function` | `(port, callback) => void` - Binds the server to a network interface. |
| `server.events` | `EventEmitter` | Exposes lifecycle hooks (e.g., `server.on('shutdown', cleanup)`). |
| `server.reply` | `Function` | Standardized response builder injecting CORS and formatting payloads. |

### 4.1 The Unified Event Model (canonical core)

The five SDEP handler signatures are execution bindings onto one functional core; transport shells (HTTP/1.1, WebSockets, typed RPC, MCP, SDEP dispatch) normalize wire traffic into unified events, resolve them through the envelope router (fine-grained route → lifecycle hook → parent wildcard, per the Thin Envelope Rule), run the policy gate, invoke the handler, and execute its effects atomically.

| Signature | Shape | Role |
| --- | --- | --- |
| `REQ_RES` | `(Request) => Response` | Unary adapter |
| `REQ_CTX_RES` | `({ request, requestor, server }) => Response` | Legacy tripartite HTTP binding (§4) |
| `ACTOR_PAY_SRV` | `(actor, payload, server) => …` | Unary adapter |
| `ACTOR_EVT_SRV` | `(actor, event, ctx) => Effect \| Effect[] \| void` | **Default** for new multi-transport operations |
| `ACTOR_STREAM_BIDI` | `(actor, inputStream, ctx) => outputStream` | Stream-pinned opt-in; allocation declared via `streamPolicy` |

* **Event:** `EndGOEvent` carries `id`, `kind` (`http.request` / `conn.open` / `msg.received` / `conn.close`), `transport`, envelope `shape` (`vendor:endgo-v1`, `std:http-v1`, `std:json-rpc`, `std:cloudevents`), the shape-extracted `routeKey`, `params`, `query`, `headers`, the complete reassembled `payload`, decoded `input`, and an abort `signal`. Wire frames never leak into handlers.
* **Effects:** handlers return declarative intents instead of mutating sockets — `reply(payload)` (first reply fulfills a unary response), `emit(target, payload)` (connection / session / topic), `setSession(patch)`, `close(code, reason)` (applied after any preceding reply). Constructors are exported from the package root; the shell validates the whole batch before applying any of it.
* **Enriched context:** the `server` pillar plus eight capabilities — `conn`, `session`, `cache` (TTL + tag invalidation), `sideChannel`, `kv`, `secrets`, `invoke` (internal unified-event RPC preserving actor, trace, deadline, and policy), and `telemetry`. Physical sockets, affinity tables, and store URIs stay opaque inside the runtime.
* **Declaration:** `defineEndpoint()` carries `signature`, `eventHandler` / `streamHandler`, `streamPolicy`, `mcp`, and Standard Schema `input` / `output` shared by the HTTP, RPC, and MCP bindings. Event/stream-only endpoints default to `ACTOR_EVT_SRV` / `ACTOR_STREAM_BIDI` and adapt to HTTP dispatch; legacy `actions` / `load` / `versions` default to `REQ_CTX_RES`.
* **Subpaths:** `endgo/ws` (WebSocket multiplexer + `StreamPolicy` + frame codec; Bun/Cloudflare upgrade seams), `endgo/rpc` (typed client/server over HTTP, WS frames, or internal invoke), and `endgo/sdep` (deployment control plane + data-plane dispatch) are implemented. `endgo/mcp` is a catalog seam only — descriptor projection, provider/transform interfaces, hidden-means-uncallable enforcement, and the event binding — with no wire server until meta-MCP decisions D1–D9 are settled.

## 5. Middleware and Pipeline Processing

Middleware in endGO should intercept the tripartite context before it reaches the final handler. Because endGO utilizes a `request.resolved` proxy, middleware can read headers or routing parameters without triggering heavy body-parsing prematurely. Authentication middleware will populate the `requestor` object, while logging middleware utilizes `server.logger`.

## 6. Response Protocol

Handlers are designed to remain compatible with standard Web APIs. A handler can resolve a request in two ways:

1. **Native Web API:** `return new Response(data, { status: 200 })`
2. **Server Helper:** `return server.reply(200, data)` to apply global response formatting, automatically serialize JSON, and inject standard framework headers.
3. **Unified effects:** an `ACTOR_EVT_SRV` handler returns `reply(data)` (optionally alongside `emit` / `setSession` / `close` effects); the shell turns the first reply into the unary HTTP/RPC response or the correlated WebSocket reply frame.
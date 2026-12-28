# endGO connection adapters — connection- and platform-agnostic shells

Status: design contract for the connection batch commissioned
2026-12-28. Parts marked **current** describe code in this checkout;
parts marked **target** are the contract the same batch implements
(TCP/UDP shells, the `endgo/connections` subpath, manifest names for
the new transports). Where current and target differ, both are stated
— never read a target cell as a shipped claim. Companions:
[capability-manifest.design.md](./capability-manifest.design.md)
(declare/reconcile), [portability-types.design.md](./portability-types.design.md)
(structural seams), and the canonical
[Unified Event Model](./SDEP_Unified_Event_model_implemented_by_endGO.md).

Naming: the project is **endGO** in prose and headings; the npm
package specifier is lowercase **`endgo`** (`endgo`, `endgo/ws`,
`endgo/connections`, …) because npm package names are lowercase.
Module resolution is case-sensitive: an import naming the package
with the project casing does not resolve.
The class stays `endgo`; env vars stay `ENDGO_*`.

## 1. Principle: every connection type is a shell

endGO is connection-agnostic and platform-agnostic in the same way,
for the same reason: the operation is the product, the connection is
a shell. HTTP/1.1, HTTP/2, HTTP/3, WebSockets, TCP, and UDP — with
gRPC as an HTTP/2 binding, not a seventh transport — each get a thin
imperative shell whose only jobs are to accept bytes from one
platform, normalize them into the Unified Event Model, and execute
the declarative effects the handler returns:

```
platform host seam            shell                     unified core
(Bun/Node/Deno/      accept / upgrade ─┐
 Cloudflare/Fastly)   normalize ────────┤  EndGOEvent ──► envelope router
                      actor snapshot ───┤                 policy gate
                      effects exec ◄────┘  Effect[] ◄──  ACTOR_EVT_SRV handler
                      close/backpressure                  (or ACTOR_STREAM_BIDI)
```

Nothing platform-shaped crosses into the core: no sockets, no
`IncomingMessage`, no fetch event, no handler-info object. Nothing
connection-shaped leaks into handlers either: wire frames, chunks,
and datagram boundaries are reassembled by the shell into complete
logical messages (`EndGOEvent.payload`) before dispatch. A handler
written for `ACTOR_EVT_SRV` does not know, and must not need to know,
whether its event arrived over HTTP/1.1, a WebSocket frame, a TCP
message, or a UDP datagram — only the event's declared `transport`,
`shape`, and `routeKey` differ.

The platform side is symmetric: Bun, Node, Deno, Cloudflare, and
Fastly are **adapter targets**, reached through endGO-owned
structural seams (`src/platform/seams.ts`, `*Like` interfaces,
runtime shape validation, captured references, fail-closed errors —
see portability-types.design.md). The generic core compiles with
`types: []`; a shell that needs a host module names it only through
its own subpath entry point, never through the root `endgo` entry.

## 2. The shell contract

Every connection shell — existing HTTP/WebSocket shells and the
target TCP/UDP shells alike — honors the same contract:

1. **Accept / upgrade.** The shell owns the platform entry shape
   (Workers `export default app`, Fastly fetch event, `serveDeno`,
   `serveBun`, `serveNode`, WebSocket upgrade, TCP listen, UDP bind)
   and shape-validates the host global/module before trusting it. A
   misshapen or absent host fails closed at startup with guidance
   naming the right adapter — it never silently receives no traffic,
   and a second registration on the same host is refused where
   double-dispatch is possible (as `serveFastly` already does).
2. **Normalize to `EndGOEvent`.** Each complete logical message
   becomes one event: `id`, `kind` (`http.request`, `conn.open`,
   `msg.received`, `conn.close`), `transport`, envelope `shape`
   (`vendor:endgo-v1`, `std:http-v1`, `std:json-rpc`,
   `std:cloudevents`), shape-extracted `routeKey`, `params`, `query`,
   `headers`, the complete reassembled `payload`, lazily decoded
   `input`, and an abort `signal` tied to the connection/request
   lifetime. Current `TransportKind` is
   `'http1' | 'ws' | 'grpc' | 'http3' | 'stdio' | 'internal'`; the
   target adds `'http2'`, `'tcp'`, and `'udp'` so the wire truth is
   in the envelope instead of implied by the binding. Until that
   lands, the HTTP binding labels its events `http1` regardless of
   the negotiated HTTP version — an honest-labeling gap, recorded
   here rather than papered over.
3. **Actor/requestor snapshot.** Identity is resolved by the shell
   (credentials presented on the request, upgrade, or connection
   handshake) into the frozen requestor snapshot the handler
   receives. It is never ambient, never mutated in place, and a
   connection with no credentials is a visitor — visitor state
   cannot carry roles/permissions. Undeclared credential policy
   means deny (JWT/SSC selection per endpoint, as today).
4. **Route and policy before handler.** The envelope router resolves
   `routeKey`; the policy gate (accessControl, stream policy,
   capability requirements) runs before the handler. Hidden means
   uncallable: an operation the actor may not reach is not
   dispatchable, on any transport.
5. **Effects execution, atomically.** Handlers return effects
   (`reply()`, `emit()`, `setSession()`, `close()`); the shell
   validates all of them, then applies them in order. The first
   `reply` fulfills a unary response (HTTP response, RPC reply, TCP
   message, UDP datagram back to the sender); `emit` fans out to a
   connection/session/topic target; `close` applies after preceding
   delivery. Handlers never mutate sockets.
6. **Close and backpressure.** Connection-oriented shells surface
   `conn.open`/`conn.close`, honor half-close where the platform
   exposes it (TCP), and apply the endpoint's `StreamPolicy`
   (`maxInFlight`, multiplex-vs-dedicated allocation, drain timeout)
   instead of buffering unboundedly: a slow consumer pauses reads
   (TCP), queues within the declared bound (WebSocket multiplexer),
   or the shell sheds load explicitly. UDP has no connection and no
   backpressure signal: one datagram is one event, replies are
   best-effort, and overload drops are counted in telemetry, never
   silently retried into an amplification loop.
7. **Size caps, fail closed.** Every shell enforces a finite cap —
   declared on the endpoint or a shell default, never unbounded
   buffering: HTTP body limits, WebSocket `maxFrameBytes` (current:
   oversize frames get a `FRAME_TOO_LARGE` error frame), target TCP
   `maxMessageBytes` per framed message, target UDP
   `maxDatagramBytes` per datagram. Oversize input is rejected
   (error frame/response, connection close, or datagram drop +
   telemetry) — never truncated into a plausible-looking message.
8. **Trusted client address — honest status.** There is **no core
   trusted-client-address surface yet**. Deno handler-info
   `remoteAddr` and Fastly `client.address` are deliberately not
   forwarded as `workerEnv` and not surfaced to handlers;
   `request.resolved.ip` is forwarding-header-derived
   (`cf-connecting-ip`, `x-real-ip`, …) and is only as trustworthy
   as the ingress in front of the app. Target shells must not
   invent an address field: a host-provided peer address may enter
   the event/actor only through a declared seam whose provenance
   (host-observed vs header-claimed) is recorded, and only when the
   deployment declares which ingress is trusted. Until that design
   lands, treat every client-address claim as untrusted input.
9. **Errors and telemetry.** Shell failures (bad frame, oversize,
   policy deny, handler throw) produce a transport-appropriate
   error or close with a stable code, and a telemetry record naming
   transport, routeKey, and outcome — never secret values, never a
   stack trace to the peer.

Shape validation is not honesty, here as everywhere in endGO: a
correctly-shaped lying host (a `listen` that never listens) passes
the seam check. The contract states what checking cannot prove
instead of claiming more.

## 3. Connection types

### HTTP/1.1
The reference binding. Current on all five platforms: native serve
on Bun (`serveBun`/`app.listen`), Node (`serveNode` over
`node:http`), and Deno (`serveDeno`/`denoFetchHandler`); ingress-
terminated on Cloudflare Workers (`export default app`) and Fastly
Compute (`serveFastly` fetch-event adapter). The tripartite
`REQ_CTX_RES` handler and the `ACTOR_EVT_SRV` HTTP adaptation are
both bindings of this shell.

### HTTP/2
Streams, header compression, and trailers are platform/runtime
features, not endGO protocol code. Current state per platform is in
the matrix (§5): the runtime or ingress speaks HTTP/2 and hands the
shell a web-standard `Request`; endGO's job is the honest manifest
claim (feature-level: HTTP/2 present ≠ trailers present ≠ native
gRPC expressible — the Bun lesson in the capability design).
Target: Node gains an optional `node:http2` seam so a Node
deployment can terminate HTTP/2 (and therefore native gRPC) in
process; other platforms stay runtime/ingress-terminated. The
envelope gains the `http2` transport label (§2.2).

### HTTP/3
**Ingress-only, never a native claim.** No target platform's endGO
shell implements QUIC. Where HTTP/3 exists (Cloudflare ingress;
Bun's experimental line, declared `beta` in the manifest and to be
verified per version), the platform terminates it and the shell
sees the same `Request` as HTTP/1.1/2. Node and Deno have no
built-in HTTP/3 server in this design; claiming `http3: 'native'`
anywhere is a manifest bug. A requirement of `http3` reconciles
only against `ingress`/`beta` support, with the provenance recorded.

### WebSockets
Current: the portable shell is `endgo/ws` — `StreamMultiplexer`
(multiplexed `{ id, routeKey, shape, payload }` frames, envelope
routing, policy gate, atomic effects, dedicated `ACTOR_STREAM_BIDI`
streams), `StreamPolicy` evaluation, and an injectable frame codec.
Upgrade seams exist for **Bun** (`src/adapters/ws-bun.ts`) and
**Cloudflare Workers** (`src/adapters/ws-cloudflare.ts`,
`WebSocketPair`) only. Target: a Deno upgrade seam
(`Deno.upgradeWebSocket`, HTTP/1.1 upgrade only) handing sockets to
the same multiplexer. Node (upgrade event, bring-your-own framing)
and Fastly have **no WebSocket shell** — gaps, stated as gaps; a
`websocket` requirement on those targets fails reconciliation
rather than degrading silently. WebSockets over HTTP/2 are not
claimed anywhere.

### TCP (target)
A byte stream is not a message stream, so the TCP shell is defined
by its framing: `defineConnectionEndpoint` declares the framing
(length-prefixed vendor envelope by default; line-delimited where
declared), `maxMessageBytes`, and the routeKey extraction, and the
shell reassembles complete messages into `msg.received` events
between `conn.open` and `conn.close`. Partial frames at close are
discarded with telemetry, never dispatched. Target implementation:
Node real, over a `node:net` structural seam confined to the
connections entry point; Bun and Deno over structural listen seams,
shape-validated and fail-closed where the host shape is absent.
Cloudflare inbound TCP is a public-beta Spectrum → Worker
`connect()` path: **beta, not implemented** in endGO, and the shell
fails closed there rather than pretending. Fastly: **none** —
fail closed.

### UDP (target)
One datagram, one event (`msg.received`; no `conn.open` — there is
no connection to open). Session affinity, if declared, keys on the
remote endpoint the host reports, with the trusted-address caveat
of §2.8 applying in full: a source address on UDP is a claim, not
an identity, so credential policy still decides what the actor may
do. `maxDatagramBytes` caps input; replies go only to the datagram's
sender and are never larger than the declared reply policy allows
(amplification discipline). Target implementation: Node real, over
a `node:dgram` structural seam; Bun and Deno over structural
datagram seams, fail-closed where absent. Cloudflare and Fastly:
**none** — fail closed.

### gRPC — an HTTP/2 binding
gRPC rides the HTTP/2 shell; it is not a separate connection type.
Three binding modes, declared per endpoint and reconciled against
the manifest: `native` (real HTTP/2 + trailers — Node via the
target `node:http2` seam and container targets), `grpc-web`, and
`connect` (transcoded onto unified events where trailers or native
HTTP/2 are unavailable: Workers, Bun, Deno). Cloudflare native gRPC
is the beta Spectrum→Container path, not a Worker capability.
Capability step (c) — the binding-mode implementation — is still
ahead; the manifest already records modes and streaming shape so
requirements fail at boot, not at first call.

## 4. The `endgo/connections` subpath contract (target)

TCP/UDP shells live behind an explicit subpath export, never
imported by the root entry (the `endgo/ws` pattern), so importing
endGO on Workers/Fastly never pulls in a socket module:

```ts
import {
  defineConnectionEndpoint, serveTcp, serveUdp,
} from 'endgo/connections';

const echo = defineConnectionEndpoint({
  id: 'echo',
  transport: 'tcp',              // or 'udp'
  framing: 'length-prefixed',    // TCP only; UDP is datagram-framed
  maxMessageBytes: 64 * 1024,    // finite cap, fail closed (§2.7)
  eventHandler: (actor, event, ctx) => reply(event.payload),
});

const tcp = await serveTcp(echo, { port: 9000, hostname: '0.0.0.0' });
const udp = await serveUdp(echoUdp, { port: 9001 });
// handles expose the bound address and an async close() that drains
// per StreamPolicy before releasing the socket.
await tcp.close();
```

Contract points the implementation must honor:

- **Platform-neutral names.** `defineConnectionEndpoint`,
  `serveTcp`, `serveUdp` — no platform suffixes. The platform is
  chosen by the seam, not by the function name.
- **Explicit host/seam options.** `serveTcp`/`serveUdp` take
  `{ port, hostname?, host? }` where `host` is an optional
  structural seam (listen/bind + socket/datagram shapes) supplied
  by the composition root — for tests, for Bun/Deno, or for a
  platform endGO does not know. Without `host`, the shell resolves
  the current runtime's seam (Node: `node:net`/`node:dgram`) and
  **fails closed with guidance** where no seam exists (Cloudflare,
  Fastly, unrecognized runtime) instead of guessing.
- **Declaration before listen.** The endpoint declaration carries
  transport, framing, caps, credential/access policy, stream
  policy, and capability requirements; `serveTcp`/`serveUdp`
  reconcile those requirements against the capability manifest
  (§6) before binding, so an unsatisfiable declaration is a boot
  error, not a half-open socket.
- **Same handler contract.** `eventHandler` is `ACTOR_EVT_SRV`;
  effects mean what they mean everywhere (§2.5). A dedicated-stream
  endpoint may declare `ACTOR_STREAM_BIDI` under `StreamPolicy`
  for native backpressure.
- **Lifecycle handle.** The returned handle reports the bound
  address/port and `close()` drains in-flight events within the
  declared drain timeout, then releases the socket. Double-binding
  the same endpoint/handle is refused.

## 5. Platform matrix — current → target

Legend: **native** = the runtime/app speaks it; **ingress** =
terminated by the platform before endGO code; **beta** = platform
beta, not a stable claim; **none** = not available, fail closed.
"Shell" means an endGO adapter exists in this checkout; a platform
capability without an endGO shell is not an endGO feature.

| Connection | Bun | Node | Deno | Cloudflare | Fastly |
|---|---|---|---|---|---|
| HTTP/1.1 | native, shell (`serveBun`) → same | native, shell (`serveNode`) → same | native, shell (`serveDeno`) → same | ingress, shell (`export default app`) → same | ingress, shell (`serveFastly`); CLI build/deploy **unverified** → same until verified live |
| HTTP/2 | native runtime (1.4 line; no trailers, no WS over h2) → same, `http2` event label | none in shell today (`serveNode` is HTTP/1.1) → **target:** optional `node:http2` seam | native runtime via `Deno.serve` (Fetch surface, no trailers) → same | ingress → same | ingress-terminated; no manifest profile, unverified → profile is an open call |
| HTTP/3 | beta/experimental runtime, declared `beta` → ingress/beta only, never native | none → none (ingress in front only) | none in `Deno.serve` → none | ingress → same | ingress where service configured; unverified, no profile → same |
| WebSockets | shell (`ws-bun` upgrade → multiplexer) → same | **gap:** no shell (upgrade event, bring framing) → target shell | **gap:** no shell → **target:** upgrade seam → multiplexer | shell (`ws-cloudflare`, `WebSocketPair`, hibernation) → same | **gap:** no shell → none claimed |
| TCP | none → **target:** structural listen seam | none → **target:** real shell, `node:net` seam | none → **target:** structural listen seam | beta platform path (Spectrum → `connect()`), **not implemented**, fail closed → beta until implemented and verified | none, fail closed → none |
| UDP | none → **target:** structural datagram seam | none → **target:** real shell, `node:dgram` seam | none → **target:** structural datagram seam | none, fail closed → none | none, fail closed → none |
| gRPC (HTTP/2 binding) | translated (`grpc-web`/`connect`); no native (no trailers) → same | manifest-declared native; shell target via `node:http2` → native + translated | translated; native not expressible via `Deno.serve` → same | beta (Spectrum→Container) + translated modes → same | no profile, no claim → open call |

Reading the matrix: no platform is uniformly native, and the holes
are all different — which is exactly why support is declared and
reconciled (§6) instead of reflected and hoped for.

## 6. Capability-manifest integration

Connection support is manifest data, not runtime branching.
Current (`src/capabilities.ts`, exported from the root and
`endgo/capabilities`): `Support = 'native' | 'ingress' |
'translated' | 'beta' | 'none'`, per-field provenance
(`probed`/`declared`/`configured`), declared profiles for
`cloudflare-workers`, `bun`, `node`, `deno` (plus container/cloud
targets), `probeRuntime()` overlaying probed facts and **failing
closed on an unrecognized runtime**, `EndpointRequirements`
(`require`, gRPC mode, `maxRequestMs`), and
`reconcileCapabilities()` returning the enabled set, per-endpoint
gRPC modes, and a human-readable `decisions` list. There is **no
`fastly-compute` profile**: Fastly must declare its adapter
explicitly or boot fails, and adding the profile is an open call,
not a default.

Target additions for this batch, same rules:

- `tcp` and `udp` join the transport/capability names
  (`KNOWN_TRANSPORTS`, `CapabilityName`) with the §5 support values
  per profile — Node `native` once the seam ships, Bun/Deno as
  their structural seams prove out, Cloudflare TCP `beta` (declared
  platform fact, shell not implemented), Cloudflare UDP and Fastly
  TCP/UDP `none`.
- Endpoints declare intent (`require: ['tcp']`); boot reconciles
  intent against the manifest and **fails closed** with guidance
  naming what manifesting the intention failed on.
- Operator env (`ENDGO_TRANSPORTS` allowlist,
  `ENDGO_CAPABILITY_<NAME>=on|off`, `ENDGO_BIND_<SLOT>=<name>`)
  enables, links, and narrows — **never widens**.
  `ENDGO_CAPABILITY_TCP=on` on a target whose manifest says `none`
  is a boot error, not a runtime surprise; an unknown/typo'd name
  (`ENDGO_CAPABILITY_TPC`) is a boot error, not a silently ignored
  line. Env is read once at the composition root; core logic never
  branches on it.
- The reconciled deployment surfaces through SDEP
  `META CAPABILITIES` by binding **name only**, never secret values.

## 7. cloudC adapter abstractions

Connections are how events arrive; cloudC is how stateful services
are declared. The two adapter families share one discipline —
declare intent, reconcile against declared provider capabilities,
fail closed — and neither leaks platform shapes into the core.

Current, grounded in `src/cloudC.ts` (exported as `endgo/cloudC`):

- **`CloudC` / `CloudMode`** — the intent compiler. Runtime verbs
  `Write` / `Read` / `Delete` / `Think` / `Process` / `Object`
  execute; the same verbs under `cloud.Init.*` return inspectable
  plans instead of mutating. `Plan()` compiles without mutating,
  `Apply(plan)` reconciles explicitly (including seed upserts),
  `Resume(envelope)` continues queued/workflow jobs. Policy intent
  (`persistent`, `fast`, `fresh`, `stale`, `realtime`, `async`,
  `ttl`, `searchable`, `semantic`, …) normalizes to typed
  `Requirements`; shape reflects values at runtime and is declared
  at Init — reflection never infers search/AI intent.
- **`CloudPlan` / `Step`** — intent + shape + capabilities compile
  to a versioned IR (`CloudIR`) and an inspectable plan: ordered
  steps, each naming a capability, an action, and its data
  dependencies (`dependsOn`, `inputFrom`, cache-miss branch). Plans
  are data: reviewable, diffable, never silently recompiled at
  Apply time.
- **Capability catalog** — `CAPABILITIES` is `cache`, `database`,
  `storage`, `index`, `mind`, `processor`, `queue`, `workflow`,
  `object`. A provider declares a `CapabilityCatalog`:
  per-capability `CapabilityDescriptor` (actions it can actually
  execute, `persistent`, `strong`, `ttl`/`minimumTTL`, `global`,
  `cheap`, `provisionable`). `validateCapabilities(plan, catalog)`
  rejects plans the catalog cannot honor — missing capability,
  unsupported action, persistence/consistency/lifetime/placement
  the provider cannot guarantee. No silent fallback, no quietly
  weakened intent.
- **`CloudAdapter` / `CloudProvider`** — the provider seam.
  `CloudAdapter` is the contract (`capabilities()`, `validate()`,
  `execute()`, optional `inspect`/`diff`/`reconcile` for Init,
  `enqueue`/`startWorkflow`/`invokeObject` for deferred and
  coordinated work; credentials and provider configuration are
  encapsulated inside the adapter, never in the core).
  `CloudProvider` is the abstract conductor implementing the common
  reasoning — plan validation against the catalog, shape checks,
  service-port dispatch — with provider-specific execution ports
  (`CloudProviderServices`: database/storage/cache/index/mind/
  processor/queue/workflow/object) supplied by subclasses.
- **Providers in this checkout** — Cloudflare
  (`src/adapters/cloudflare.ts`: `CloudflareProvider` over
  structural `*Like` bindings — D1, KV, R2, Vectorize, Workers AI,
  Queue, Workflow, RPC-typed Durable Objects — catalog entries
  present only for bindings actually installed) and cloudland
  (`src/adapters/cloudland.ts`: `createCloudlandProvider`, the
  local/SQLite-first provider reusing the D1 provider's schema and
  codec on Bun, honestly declaring `global: false` in its catalog).
  Database→D1 on Cloudflare, SQLite on cloudland: same intent,
  different declared catalog, parity is a test, not a rewrite.
- **Fail-closed boot** — constructing `CloudC` with conflicting
  providers throws; Init planning without adapter `inspect`/`diff`
  throws; a plan requiring a capability the catalog lacks throws
  before any step executes. As with connections: declare intent,
  reconcile at boot/plan time, error with guidance — never degrade
  silently at first use.

## 8. Honest limits

- **Fastly CLI build/deploy is unverified** end-to-end from this
  repo; `serveFastly` dispatch is simulation-tested only. There is
  **no `fastly-compute` capability profile**, so `probeRuntime`
  fail-closes on Fastly.
- **Trusted client address is not surfaced** (§2.8) on any platform.
- **HTTP/3 is ingress-only** (§3); no native QUIC shell exists or
  is claimed.
- **Cloudflare inbound TCP is beta and not implemented** in endGO;
  the TCP shell fails closed there. Cloudflare/Fastly UDP: none.
- **WebSocket shells exist for Bun and Cloudflare only** today;
  Deno is a target seam, Node and Fastly are gaps.
- **gRPC binding-mode implementation (capability step (c)) is
  still ahead**; modes are manifest-declared and reconciled, not
  yet served end-to-end by an endGO shell.
- Shape validation proves shape, not honesty (§2). A correctly
  shaped lying host passes; live verification per platform remains
  the proof that matters.

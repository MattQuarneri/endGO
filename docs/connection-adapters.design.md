# endGO connection adapters — connection- and platform-agnostic shells

Status: implemented contract for the connection batch commissioned
2026-12-28, hardened by the adversarial-review fix wave of the same
day (close-drain ordering, lying-host cleanup, authorize-gated
fan-out, side-channel batch atomicity, salted UDP sessions,
open/idle timeouts, bounded buffers — each with regression tests). The TCP/UDP shells, the `endgo/connections` subpath,
manifest names for the new transports, the Node HTTP/2 opt-in, and
the Deno WebSocket upgrade seam are in this checkout; remaining gaps
are marked **gap**/**beta**/**unverified** where they occur and are
collected in §8 — never read a gap cell as a shipped claim.
Companions:
[capability-manifest.design.md](./capability-manifest.design.md)
(declare/reconcile), [portability-types.design.md](./portability-types.design.md)
(structural seams), and the canonical
[Unified Event Model](./SDEP_Unified_Event_model_implemented_by_endGO.md).

Naming: the project is **endGO** in prose and headings; the npm
package specifier is lowercase **`endgo`** (`endgo`, `endgo/ws`,
`endgo/connections`, …) because npm package names are lowercase.
Module resolution is case-sensitive: an import naming the package
with the project casing does not resolve.
The class stays `endGO`; env vars stay `ENDGO_*`.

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

Every connection shell — HTTP, WebSocket, TCP, and UDP alike —
honors the same contract:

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
   lifetime. `TransportKind` is
   `'http1' | 'http2' | 'ws' | 'grpc' | 'http3' | 'tcp' | 'udp' |
   'stdio' | 'internal'`, so the wire truth is in the envelope
   instead of implied by the binding. One labeling gap remains:
   where the runtime/ingress terminates HTTP/2 and hands the shell a
   web-standard `Request` (Bun, Deno, Cloudflare, Fastly), no version
   is exposed, so those events are labeled `http1`; only the Node
   HTTP/2 shell, which terminates HTTP/2 itself, labels `http2`
   (shell-asserted, never from a client-claimable header).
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
   delivery. Handlers never mutate sockets. The TCP/UDP shells plan
   the whole batch before applying any of it (payload encoding, size
   caps, framability, direct emit targets preflighted): at most one
   `reply`, `close` must be last and is TCP-only, and an invalid
   batch applies nothing. `ctx.sideChannel.send/publish` is part of
   the batch, not a side door around it: calls queue in order,
   validate with the batch, and apply ahead of the returned effects;
   a handler throw or invalid batch discards them too. (A TCP stream
   handler has no batch, so its side-channel delivery is immediate
   but still validated, preflighted, recipient-bounded, and refused
   after close; `ctx.invoke` is a nested dispatch committing on its
   own validation.) Emits are budgeted per event
   (`maxEmitsPerEvent` default 64, `maxEmitBytesPerEvent` default
   16 × `maxReplyBytes`, side-channel and effects counted together)
   — the UDP amplification bound. One budget counter is shared
   across the whole `ctx.invoke` tree rooted at the outer event,
   so nested invokes cannot mint a fresh budget. Apply-time
   failures after partial
   delivery are counted (`applyFailures`, `apply-failed` telemetry
   with a stable code), never hidden. Emit targets and `setSession`
   patches are snapshotted at plan time.
6. **Close and backpressure.** Connection-oriented shells surface
   `conn.open`/`conn.close`, honor half-close where the platform
   exposes it (TCP), and apply the endpoint's `StreamPolicy`
   (`maxInFlight`, multiplex-vs-dedicated allocation, drain timeout)
   instead of buffering unboundedly: a slow consumer pauses reads
   (TCP), queues within the declared bound (WebSocket multiplexer),
   or the shell sheds load explicitly. UDP has no connection and no
   backpressure signal: one datagram is one event, replies are
   best-effort, and overload drops are counted in telemetry, never
   silently retried into an amplification loop. TCP handshake and
   idle time are bounded too: `openTimeoutMs` (default 10 s for
   actor + authorize + `conn.open`) destroys stuck handshakes, and
   `idleTimeoutMs` (default 300 s without a complete inbound
   message; partial-frame trickle does not extend it) closes
   gracefully — 0 disables either only as an explicit declaration.
   Handle `close()` starts listener close without awaiting it
   (Node's `server.close()` waits on live connections), drains
   within budget, destroys what is stuck, then awaits the host
   close bounded by the same budget, so a lying host close that
   never resolves cannot hang shutdown; effects returning after
   `close()` resolves are discarded and counted, and cancellation
   is re-checked before every effect during apply, so a blocked
   send spanning `close()` cannot let the remaining batch land
   late. A shape-refused host listener/socket is likewise closed
   bounded by the drain budget — its never-resolving `close()`
   cannot hang the refusal. A `conn.close` handler's reply is
   written during finalize, before the socket ends; an
   undeliverable one is counted, and the handler itself is bounded
   by `closeTimeoutMs` (default 10 s, matching the open gate; 0
   disables only explicitly): on expiry finalize proceeds, the
   slot is freed, and the handler's late effects are discarded
   and counted. Node HTTP request bodies
   are pull-based (pause until pulled, pause when the web stream
   queue is full, destroy on cancel and after an early response
   with an unread body).
7. **Size caps, fail closed.** Every shell enforces a finite cap —
   declared on the endpoint or a shell default, never unbounded
   buffering: HTTP body limits, WebSocket `maxFrameBytes` (oversize
   frames get a `FRAME_TOO_LARGE` error frame), TCP
   `maxMessageBytes` per framed message, UDP `maxDatagramBytes` per
   datagram, plus finite inbound-buffer, outbound-queue, connection,
   queue, session, per-event emit, attach-gate/pending-decode
   (WebSocket shells: 64 messages / 1 MiB default, reserved at
   message-event time including behind a slow Blob read, close
   1009 past the bound), and
   open/idle-time bounds on the connection shells. Oversize
   input is rejected (error frame/response, connection close, or
   datagram drop + telemetry) — never truncated into a
   plausible-looking message. TCP/UDP shell errors reflect no error
   payload to the peer (amplification and leakage discipline).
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
   lands, treat every client-address claim as untrusted input. The
   TCP/UDP shells follow this: a UDP sender address is only a reply
   destination and an optional hashed session-affinity key, never
   identity or env.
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
The reference binding. On all five platforms: native serve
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
Node terminates HTTP/2 in process behind the explicit
`serveNode(app, { http2: true })` opt-in (compat API over a
structural seam, cleartext h2c with prior knowledge; TLS/ALPN stays
with the ingress, HTTP/1.1 is not accepted on that port, and the
default remains HTTP/1.1); other platforms stay
runtime/ingress-terminated. Events from the Node shell carry the
`http2` transport label (§2.2). Trailers and native gRPC binding
modes are capability step (c), not claimed by the option.

### HTTP/3
**Ingress-only, never a native claim.** No platform's endGO
shell implements QUIC. Where HTTP/3 exists (Cloudflare ingress;
Bun's experimental line, declared `beta` in the manifest and to be
verified per version), the platform terminates it and the shell
sees the same `Request` as HTTP/1.1/2. Node and Deno have no
built-in HTTP/3 server in this design; claiming `http3: 'native'`
anywhere is a manifest bug. A requirement of `http3` reconciles
only against `ingress`/`beta` support, with the provenance recorded.

### WebSockets
The portable shell is `endgo/ws` — `StreamMultiplexer`
(multiplexed `{ id, routeKey, shape, payload }` frames, envelope
routing, policy gate, atomic effects, dedicated `ACTOR_STREAM_BIDI`
streams), `StreamPolicy` evaluation, and an injectable frame codec.
Upgrade seams exist for **Bun** (`endgo/adapters/ws-bun`),
**Cloudflare Workers** (`endgo/adapters/ws-cloudflare`,
`WebSocketPair`), and **Deno** (`endgo/adapters/ws-deno`,
`Deno.upgradeWebSocket`, HTTP/1.1 upgrade only, inbound buffered
within a finite count/byte bound during the attach gate,
construction-time fail-closed without the seam), all handing
sockets to the same multiplexer. Binary frames are bytes, never
coerced: the Deno shell sets `binaryType: 'arraybuffer'` (in the
seam) and a Blob delivered anyway is read via `arrayBuffer()` in
arrival order; unknown data types close 1003. The portable
`adaptWebSocket` (Bun/Cloudflare) follows the same rule. Both
reserve against the pending count/byte cap at message-event time,
before queueing behind a slow Blob decode, so a flood behind one
slow read closes 1009 promptly instead of accumulating in the
decode chain (`maxAttachBufferedMessages`/`maxAttachBufferedBytes`
on Deno, `maxPendingMessages`/`maxPendingBytes` on
`adaptWebSocket` and the Bun/Cloudflare options). The
multiplexer's per-connection dispatch queue is likewise bounded
(`maxQueuedMessages`/`maxQueuedBytes`, same defaults, close 1009
past the bound) so a flood behind a slow handler cannot retain
frames unboundedly. Node (upgrade
event, bring-your-own framing) and Fastly have **no WebSocket
shell** — gaps, stated as gaps; the Node profile claims
`websocket: none`, so a `websocket` requirement there fails
reconciliation rather than degrading silently. WebSockets over
HTTP/2 are not claimed anywhere.

### TCP
A byte stream is not a message stream, so the TCP shell is defined
by its framing: `defineConnectionEndpoint` declares the framing
(length-prefixed vendor envelope by default; line-delimited where
declared), `maxMessageBytes`, and the routeKey extraction, and the
shell reassembles complete messages into `msg.received` events
between `conn.open` and `conn.close`, dispatched sequentially per
connection so replies are in arrival order. Partial frames at close
are discarded with telemetry, never dispatched. Implementation:
Node over a net structural seam, Bun over `Bun.listen` (partial
writes flushed on drain; data/close for a socket that never opened
is a phantom and never dispatches), Deno over `Deno.listen` (read
loop with pause/resume backpressure) — all shape-validated,
fail-closed where the host shape is absent, and confined to the
connections entry point. Default bind family is platform truth,
not a uniform claim: with no `hostname`, Bun binds `0.0.0.0`
(IPv4 all-interfaces; pass `'::'` for IPv6), Node/Deno take their
host defaults, and the bound hostname is reported on the handle
and validated against any requested hostname (§4).
Cloudflare inbound TCP is a public-beta Spectrum → Worker
`connect()` path: **not implemented** in endGO, manifest `none`
(a beta claim would satisfy a requirement the shell fails closed
on), and the shell fails closed there rather than pretending.
Fastly: **none** — fail closed.

### UDP
One datagram, one event (`msg.received`; no `conn.open` — there is
no connection to open). Session affinity, if declared, keys on the
remote endpoint the host reports, with the trusted-address caveat
of §2.8 applying in full: a source address on UDP is a claim, not
an identity, so credential policy still decides what the actor may
do. The session id is an HMAC of the sender address under a
per-serve random salt (WebCrypto required; no weak-hash fallback,
ids change across restarts) and is kept out of telemetry. A sender
session is registered only after `authorize` passes for one of its
datagrams: a denied sender receives no topic emits and evicts
nobody. Authorization is not sticky: a later denied datagram
deregisters the session immediately (session state cleared)
until a subsequent authorized datagram re-registers it. There
is no time-based session expiry; a session otherwise lives
until LRU eviction (`maxSessions`) or shell close. Datagrams a
host delivers during bind are copied on hold, so host buffer
reuse cannot rewrite payload or sender before validation.
Topic emit with no authorized subscribers (including
`sessionAffinity: 'none'`) counts undelivered. Default bind family:
Node with no/IPv4 hostname binds `udp4` only (pass an IPv6 hostname
for `udp6`); other hosts take their defaults, reported on the
handle. `maxDatagramBytes` caps input; replies go only to the datagram's
sender and are never larger than the declared reply policy allows
(amplification discipline). Datagrams dispatch sequentially per
socket; a bounded queue drops explicitly with telemetry under
overload. Implementation: Node over a dgram structural seam
(manifest `native`); Bun over `Bun.udpSocket` and Deno over
`Deno.listenDatagram` (unstable API, `--unstable-net`, failing
closed with guidance when absent), both manifest `beta` — datagram
send/receive loopback was not verified in the 2026-12-28 sandbox
(UDP send blocked with EPERM), so neither is claimed native until
verified live. Cloudflare and Fastly: **none** — fail closed.

### gRPC — an HTTP/2 binding
gRPC rides the HTTP/2 shell; it is not a separate connection type.
Three binding modes, declared per endpoint and reconciled against
the manifest: `native` (real HTTP/2 + trailers), `grpc-web`, and
`connect` (transcoded onto unified events where trailers or native
HTTP/2 are unavailable: Workers, Bun, Deno, and Node — the Node
HTTP/2 shell does not surface trailers and step (c) is ahead, so
Node's manifest is translated-only with `trailers: false` until
the binding lands; a native requirement there fails at boot).
The container profiles (ECS/ALB, Cloud Run, Azure Container Apps)
are likewise translated-only with `trailers: false`: their ingress
can carry native gRPC, but no endGO shell serves the native
binding yet, so a native requirement fails at boot there too.
Cloudflare native gRPC
is the beta Spectrum→Container path, not a Worker capability.
Capability step (c) — the binding-mode implementation — is still
ahead; the manifest already records modes and streaming shape so
requirements fail at boot, not at first call.

## 4. The `endgo/connections` subpath contract

TCP/UDP shells live behind an explicit subpath export, never
imported by the root entry (the `endgo/ws` pattern), so importing
endGO on Workers/Fastly never pulls in a socket module; socket
modules are dynamically imported only after Node is detected:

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

const tcp = await serveTcp(echo, { port: 9000, hostname: '127.0.0.1' });
const udp = await serveUdp(echoUdp, { port: 9001 });
// handles expose the bound address/port, decisions, stats(), and an
// idempotent async close() that drains before releasing the socket.
await tcp.close();
```

Contract as implemented:

- **Platform-neutral names.** `defineConnectionEndpoint`,
  `serveTcp`, `serveUdp` — no platform suffixes. The platform is
  chosen by the seam, not by the function name. Platform host
  factories (`nodeTcpHost`, `nodeUdpHost`, `bunTcpHost`,
  `bunUdpHost`, `denoTcpHost`, `denoUdpHost`) are exported for
  composition roots that supply a host explicitly.
- **Declaration before listen.** `defineConnectionEndpoint`
  validates and freezes the declaration (unknown/wrong-transport
  options are declaration errors, never ignored; exactly one of
  `eventHandler` / TCP-only `streamHandler`; `actor` xor
  `actorFor`; caps finite and positive). `routeKey` defaults to
  `/<id>`; TCP caps are `maxMessageBytes`, UDP caps are
  `maxDatagramBytes` (≤ 65507), `maxReplyBytes` defaults to the
  inbound cap. Defaults (`CONNECTION_DEFAULTS`): 64 KiB message,
  8 KiB datagram, 1 MiB inbound buffer / outbound queue, 1024
  connections / sender sessions, 5 s drain, 10 s open gate, 300 s
  idle, 10 s close-handler budget, 64 emits / 16 × `maxReplyBytes`
  emit bytes per event (shared across the `ctx.invoke` tree).
- **Explicit host/seam options.** `serveTcp`/`serveUdp` take
  `{ port, hostname?, host?, server?, env?, stores?, manifest?,
  operator?, onTelemetry?, drainTimeoutMs? }`. `host` is an optional
  neutral structural seam (listen/bind + socket/datagram shapes)
  supplied by the composition root — for tests or a platform endGO
  does not know. Without `host`, the shell resolves the current
  runtime (Bun → Deno → Node, because Bun/Deno expose Node-compat
  `process`) and **fails closed with guidance** where no seam
  exists (Cloudflare, Fastly, unrecognized runtime) instead of
  guessing. `hostname` omitted means the host default (family and
  scope per §3/§5 — Bun TCP `0.0.0.0`, Node UDP `udp4`); pass
  `127.0.0.1` for loopback-only.
- **Reconcile before bind.** Requirements (`[transport, ...require]`)
  reconcile against the supplied `manifest`, or the probed runtime
  manifest when no host/manifest is given, before any bind — an
  unsatisfiable declaration is a boot error, not a half-open
  socket. An explicit host with `operator` env or extra
  requirements but no manifest is refused: operator intent is never
  silently ignored. Beta satisfaction and the explicit-host
  assertion itself are recorded on `handle.decisions` — an explicit
  host is operator-asserted and proven by binding, and a supplied
  manifest still has to reconcile (a Cloudflare manifest refuses
  TCP before bind even with a host). Connections/datagrams a host
  delivers during listen/bind are gated — registered and buffered
  within caps (TCP) or held within queue caps (UDP) — and never
  dispatched until the bound address validates; on refusal they
  are destroyed/dropped counted and the listener/socket is closed
  (bounded by the drain budget, as is closing a shape-refused raw
  listener/socket), so a lying host leaks no live dispatching
  socket. Held UDP datagrams are copied on hold.
- **Actor and authorize.** `actor` (fixed) or `actorFor(info)` per
  connection/datagram resolves the frozen snapshot; info carries
  transport/endpoint/connection ids only, never a peer address.
  No credentials means the visitor snapshot, which cannot carry
  roles/permissions. `authorize(actor, event)` runs before the
  handler (TCP `conn.open` and every message; UDP every datagram);
  false/throw denies (TCP close, UDP drop, handler never runs).
  Undeclared `authorize` means public to the visitor actor —
  declare it. Emit fan-out reaches only authorized connections /
  sender sessions (pending-authorize and denied peers are not
  subscribers). Actor snapshots deep-clone and deep-freeze nested
  plain data (`user`/`tenant`/`session`/`device`); class-instance
  values pass by reference, owner-owned and unfrozen, because
  copying would break private fields — snapshot-isolated state
  belongs in plain data. Host/peer info is never forwarded as env:
  the shell context env is the explicit operator `env` only,
  deep-frozen and re-copied per dispatched event when plain (a
  fixed `actor` likewise re-snapshots per connection/datagram, so
  `Date`/`Uint8Array` values freezing cannot seal are
  per-connection copies), by reference when a class instance.
  A UDP sender session deregisters on a later denial (no
  time-based expiry; LRU/`maxSessions` and shell close bound it).
- **Same handler contract, strict effects.** `eventHandler` is
  `ACTOR_EVT_SRV`; the whole effect batch is planned before any of
  it applies (§2.5): payload encoding (`Uint8Array` raw, string
  UTF-8, other JSON values JSON-encoded), size caps, framability
  (a line-delimited payload may not contain a newline), direct
  emit targets preflighted. At most one `reply`; `close` last and
  TCP-only; reply `status`/`headers` are invalid on TCP/UDP. An
  invalid batch applies nothing. `ctx.sideChannel` queues into the
  same batch (§2.5). Topic emit fans out to authorized subscribers
  only (nobody subscribed counts undelivered); a slow TCP
  subscriber is shed with telemetry while
  others still receive. `ctx.invoke` reaches only the same
  endpoint's routeKey, depth-capped, with authorize re-run, and
  shares the outer event's emit budget. Cancellation is re-checked
  before each effect during apply.
- **Ordering.** TCP messages dispatch sequentially per connection
  (replies in arrival order even when an earlier handler is
  slower); UDP datagrams dispatch sequentially per socket.
  `StreamPolicy.maxInFlight` is an upper bound the shell may
  undershoot for ordering; for UDP it also bounds the queue.
- **Lifecycle handle.** `address`/`port`/`hostname` (a lying host
  reporting port 0, a different port than requested, or a bind
  scope other than the requested hostname — asked loopback, bound
  all-interfaces — is refused and its listener/socket closed;
  equivalence is exact match, IPv4-mapped IPv6, wildcard-for-
  wildcard, or loopback for `localhost`),
  `decisions`, `stats()` counters, `connectionCount()`, and an
  idempotent `close()` that stops accepting, drains in-flight work
  within the drain budget, then destroys stuck connections.
  Serving the same endpoint twice concurrently is refused;
  re-serving after close works.
- **Telemetry.** `onTelemetry` records name transport, endpoint,
  routeKey, outcome, and optional stable code/connection/bytes
  (the `listening` record carries `port`, not bytes; codes are
  shell constants, never error class names) — never payloads,
  secrets, peer addresses, UDP session ids, or stack traces.
  Oversize, truncated, queue-full, denied, partial-at-close,
  emit-undelivered (including topic-to-nobody), apply-failed,
  effects-discarded, and open/idle-timeout outcomes are counted in
  `stats()` (`applyFailures`, `timeouts` included), never silent.

Adjustments from the original target text, made during
implementation and recorded here: `routeKey` gained the `/<id>`
default; the UDP cap is named `maxDatagramBytes` (the example's
generic `maxMessageBytes` is TCP-only and rejected on UDP rather
than reinterpreted); effect batches are stricter than "first reply
wins" (multiple replies / effects after `close` are invalid, so
nothing is silently dropped); the handle gained `decisions`,
`stats()`, and `connectionCount()` so beta satisfaction and drops
are observable.

## 5. Platform matrix — current state

Legend: **native** = the runtime/app speaks it; **ingress** =
terminated by the platform before endGO code; **beta** = platform
beta or unverified shell path, not a stable claim; **none** = not
available, fail closed. "Shell" means an endGO adapter exists in
this checkout; a platform capability without an endGO shell is not
an endGO feature.

| Connection | Bun | Node | Deno | Cloudflare | Fastly |
|---|---|---|---|---|---|
| HTTP/1.1 | native, shell (`serveBun`) | native, shell (`serveNode`) | native, shell (`serveDeno`) | ingress, shell (`export default app`) | ingress, shell (`serveFastly`); CLI build/deploy **unverified** |
| HTTP/2 | native runtime (1.4 line; no trailers, no WS over h2); events labeled `http1` (§2.2) | native, shell opt-in `serveNode(app, { http2: true })` h2c; events labeled `http2` | native runtime via `Deno.serve` (Fetch surface, no trailers); events labeled `http1` | ingress | ingress-terminated; no manifest profile, unverified |
| HTTP/3 | beta/experimental runtime, declared `beta`; ingress/beta only, never native | none (ingress in front only) | none in `Deno.serve` | ingress | ingress where service configured; unverified, no profile |
| WebSockets | shell (`endgo/adapters/ws-bun` upgrade → multiplexer) | **gap:** no shell (upgrade event, bring framing); manifest `none` | shell (`endgo/adapters/ws-deno` upgrade → multiplexer) | shell (`endgo/adapters/ws-cloudflare`, `WebSocketPair`, hibernation) | **gap:** no shell, none claimed |
| TCP | native, shell (`Bun.listen` seam); default bind `0.0.0.0` IPv4 | native, shell (net seam) | native, shell (`Deno.listen` seam) | beta platform path (Spectrum → `connect()`), **not implemented**, manifest `none`, fail closed | none, fail closed |
| UDP | beta, shell (`Bun.udpSocket` seam); loopback send/receive **unverified** in sandbox | native, shell (dgram seam); default family `udp4` | beta, shell (`Deno.listenDatagram`, unstable API); loopback **unverified** in sandbox | none, fail closed | none, fail closed |
| gRPC (HTTP/2 binding) | translated (`grpc-web`/`connect`); no native (no trailers) | translated only until step (c): HTTP/2 shell present, trailers not surfaced, manifest `trailers: false`, no native claim | translated; native not expressible via `Deno.serve` | beta (Spectrum→Container) + translated modes | no profile, no claim |

Reading the matrix: no platform is uniformly native, and the holes
are all different — which is exactly why support is declared and
reconciled (§6) instead of reflected and hoped for.

## 6. Capability-manifest integration

Connection support is manifest data, not runtime branching
(`src/capabilities.ts`, exported from the root and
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

As implemented for this batch, same rules:

- `tcp` and `udp` are transport/capability names
  (`KNOWN_TRANSPORTS`, `CapabilityName`, manifest
  `transports.tcp`/`transports.udp`) with the §5 support values per
  profile — Node `native`/`native`, Bun `native`/`beta`, Deno
  `native`/`beta`, Cloudflare TCP `none` (beta platform path, shell
  not implemented — a beta claim would pass a requirement the shell
  fails closed on), Cloudflare UDP `none`, container/cloud
  profiles `none`/`none` (conservative: no verified raw-socket
  shell claim), Node `websocket: none` (no shell). HTTP/3 is never
  `native` on any profile — pinned by test.
- `probeRuntime` downgrades honestly: Bun without `Bun.listen` /
  `Bun.udpSocket`, Deno without `Deno.listen` /
  `Deno.listenDatagram`, claim `none` for that transport with
  probed provenance.
- Endpoints declare intent (`require: ['tcp']`); boot reconciles
  intent against the manifest and **fails closed** with guidance
  naming what manifesting the intention failed on. Unknown
  requirement names are boot errors too.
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
  fail-closes on Fastly. Adding the profile is an open call.
- **Trusted client address is not surfaced** (§2.8) on any platform.
- **HTTP/3 is ingress-only** (§3); no native QUIC shell exists or
  is claimed, and no profile claims `http3: 'native'`.
- **Runtime/ingress HTTP/2 events are labeled `http1`** where the
  fetch surface exposes no version (§2.2); only the Node HTTP/2
  shell labels `http2`. The Node option is cleartext h2c only —
  TLS/ALPN termination and trailers are not claimed.
- **Cloudflare inbound TCP is a beta platform path, not
  implemented** in endGO; manifest `none`, the TCP shell fails
  closed there. Cloudflare/Fastly UDP: none. Fastly TCP: none.
- **Node and container gRPC are translated-only in the manifest**
  (`trailers: false`, no `native` mode) until capability step (c)
  lands and Matthew's binding-mode calls are made; ECS/ALB, Cloud
  Run, and Azure ingress could carry native gRPC to a shell that
  does not exist yet, so their profiles claim no native mode and a
  native requirement fails at boot.
- **WebSocket shells exist for Bun, Cloudflare, and Deno**; Node
  and Fastly are gaps (Node manifest `websocket: none`).
- **Bun and Deno UDP are `beta`**: shells exist over structural
  seams and are fake-host tested, but datagram send/receive
  loopback was not verified live in the 2026-12-28 sandbox (UDP
  send blocked with EPERM for every runtime; the package smoke
  skips UDP with that reason stated rather than passing silently).
  Deno UDP additionally needs the unstable `--unstable-net` API.
  Node UDP is `native` by seam + adapter tests; its real loopback
  round-trip in the smoke is subject to the same sandbox limit.
- **gRPC binding-mode implementation (capability step (c)) is
  still ahead**; modes are manifest-declared and reconciled, not
  yet served end-to-end by an endGO shell.
- Shape validation proves shape, not honesty (§2). A correctly
  shaped lying host passes the seam check — though misshapen
  hosts/connections/senders/chunks and bound port/hostname lies
  are refused with the listener/socket closed and held
  connections/datagrams destroyed undispatched — and live
  verification per platform remains the proof that matters.

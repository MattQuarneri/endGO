# endGO Capability Manifest — deployability design

Status: design doc, no code yet. Written 2026-12-17.

Question this answers: endGO should be deployable across local and cloud platforms —
Cloudflare, AWS, GCP, Azure, CloudWorkers, Bun, Node, Deno — supporting HTTP/1.1,
HTTP/2, HTTP/3, WebSocket, and gRPC endpoints. Can it reliably reflect against its
environment, or should environment variables enable and link capabilities?

**Answer: reflect to discover, declare to decide, reconcile at boot, fail closed.**
Reflection alone is unreliable across these platforms, and env vars alone become a
configuration swamp. The design is a three-layer capability system on top of what
endGO already has: the unified event core, the CloudC capability catalog, and the
adapter seams.

## 1. Core stays transport-blind

Everything already converges on the unified event dispatcher. HTTP/1.1, HTTP/2, and
HTTP/3 are almost never things endGO code implements — they are terminated by
platform ingress or by the runtime's server. What endGO needs is not protocol
implementations but an honest, typed account of what the current target can do, so
endpoints can declare requirements and boot can verify them.

## 2. The adapter matrix (verified 2026-12-17 against vendor docs)

Legend: ● native/GA · ◐ partial, beta, or mode-restricted · ○ not available ·
"ingress" = terminated by platform before your code; "app" = your process speaks it.

| Target | HTTP/1.1 | HTTP/2 | HTTP/3 | WebSocket | gRPC | Execution model / notes |
|---|---|---|---|---|---|---|
| Cloudflare Workers | ● ingress | ● ingress | ● ingress | ● `WebSocketPair`, DO hibernation | ◐ public beta: Spectrum TCP → Worker `connect()` → DO → Container (bidi); Worker itself doesn't parse gRPC | Request-scoped isolates; state via KV/D1/R2/DO bindings |
| AWS Lambda + API Gateway | ● ingress | ◐ client→gateway; enforced down to 1.1 to function | ◐ via CloudFront in front | ● WebSocket APIs (separate API type) | ○ Lambda cannot terminate gRPC; ALB/Lattice gRPC target groups exclude Lambda targets | Request-scoped, frozen between events; response streaming ≠ trailers/full-duplex |
| AWS ECS/Fargate + ALB | ● | ● end-to-end | ◐ via CloudFront | ● through ALB | ● ALB gRPC target groups (instance/IP), gRPC health checks, per-method routing | Long-lived containers; the AWS home for native gRPC |
| GCP Cloud Run | ● | ● end-to-end (opt-in `--use-http2`, h2c to container) | ◐ via global external ALB (global/classic modes) | ● no extra config; subject to request timeout | ● all four call types; streaming needs HTTP/2 enabled | Container, scale-to-zero; request timeout default 5 min, max 60 |
| Azure Container Apps | ● ingress | ● ingress (`transport: http2/auto`) | ○ no HTTP/3 at Container Apps ingress; Front Door HTTP/3 unconfirmed/absent in current docs | ● | ● HTTP ingress supports gRPC | Container; **request timeout 240 s** at ingress — a manifest limit, not a detail |
| Bun (local/container) | ● app | ◐ app, 1.4.1+, no trailers/WS over h2 | ◐ experimental in 1.4 line, verify per version | ● HTTP/1.1 upgrade | ○ native until trailers land; grpc-web/connect mode only | Long-lived process |
| Node (local/container) | ● app | ● app via `node:http2` (trailers, full-duplex) | ○ no built-in HTTP/3 server | ◐ via `upgrade` event (bring your own framing/`ws`) | ● via http2 server | Long-lived process; the reference local gRPC target |
| Deno (local/container) | ● app | ● app, incl. h2c prior knowledge | ○ not in `Deno.serve` | ● `Deno.upgradeWebSocket`, **HTTP/1.1 only** | ◐ h2 present but Fetch API exposes no trailers — native gRPC server not expressible through `Deno.serve` alone | Long-lived process |

Sources: Cloudflare inbound-TCP changelog 2026-11-19
(https://developers.cloudflare.com/changelog/post/2026-11-19-inbound-tcp), Workers
protocols (https://developers.cloudflare.com/workers/reference/protocols), Containers
bidirectional gRPC example
(https://developers.cloudflare.com/containers/examples/bidirectional-grpc) · AWS ALB
gRPC (https://aws.amazon.com/blogs/aws/new-application-load-balancer-support-for-end-to-end-http-2-and-grpc/)
· CloudFront HTTP/3 (https://aws.amazon.com/blogs/aws/new-http-3-support-for-amazon-cloudfront/)
· Cloud Run gRPC (https://cloud.google.com/run/docs/triggering/grpc) · GCP LB protocols
(https://docs.cloud.google.com/load-balancing/docs/features) · Azure Container Apps
ingress (https://learn.microsoft.com/et-ee/azure/container-apps/ingress-overview) ·
Deno (https://docs.deno.com/runtime/fundamentals/http_server/) · Bun 1.4.1
(https://bun.sh/blog/bun-v1.4.1).

Manifest claims are shell-servable, not platform-possible: the
container rows above (ECS/ALB, Cloud Run, Azure) describe ingress
that can carry native gRPC, but no endGO shell serves the native
binding mode yet (step (c) below), so those profiles claim
`translated` (`grpc-web`/`connect`) with `trailers: false` and a
native requirement fails at boot — the same honesty rule as Node
(translated-only until step (c)) and Cloudflare TCP (`none`, shell
not implemented). The matrix stays as the platform record; the
manifest is the claim.

Reading of the matrix: **no target is uniformly ●, and the holes are all different.**
That is the argument for the manifest — the differences are exactly the kind reflection
can't see (ingress behavior, timeouts, beta status, target-type exclusions) mixed with
the kind it can (runtime primitives). Both kinds must land in one typed structure.

Two findings worth calling out, because they shape the design:

- **Cloudflare gRPC is a beta path, not a Worker capability.** Since 2026-11-19,
  inbound TCP to Workers and bidirectional gRPC in Containers are in public beta:
  Spectrum routes a TCP connection to a Worker's `connect(socket)` handler, the Worker
  pipes raw bytes through a Durable Object to a Container, and the Container terminates
  TLS/HTTP/2/gRPC. The Worker never parses gRPC. Constraints belong in the manifest as
  declared facts: public beta (not GA), Worker-origin Spectrum apps on Pro/Business
  zones (one app, one TCP port without Spectrum Enterprise), Enterprise needs Spectrum
  Enterprise. (An August private-beta announcement also described gRPC↔gRPC-web
  conversion at the edge for unary + server-streaming in Workers; the November
  public-beta docs describe only the Spectrum→Container path, so treat edge conversion
  as unconfirmed until the protocols page lists it.)
- **Bun HTTP/2 exists, but gRPC still doesn't ride it.** Bun 1.4.1 `Bun.serve` speaks
  HTTP/2 on the same port as HTTP/1.1 (ALPN over TLS, preface detection cleartext), but
  WebSockets and response trailers are not yet supported over HTTP/2 — and trailers are
  exactly what gRPC status needs. So Bun's manifest says `http2: yes`,
  `trailers: no`, `grpc.native: no (yet)`, `websocket: http1.1-only`. Reflection that
  only checks "is HTTP/2 present" would lie; **the manifest must be feature-level, not
  protocol-level.**

## 3. CapabilityManifest

```ts
type Support = "native" | "ingress" | "translated" | "beta" | "none";

interface CapabilityManifest {
  adapter: string;              // "cloudflare-workers", "aws-ecs-alb", "bun", ...
  adapterVersion: string;       // declared facts are versioned with the adapter
  probedAt: string;             // ISO boot time
  transports: {
    http1: Support; http2: Support; http3: Support;
    websocket: { support: Support; over: ("http1" | "http2")[]; hibernation: boolean };
    grpc: { support: Support; modes: ("native" | "grpc-web" | "connect")[];
            streaming: { client: boolean; server: boolean; bidi: boolean } };
  };
  features: {                   // feature-level, not protocol-level (the Bun lesson)
    trailers: boolean; requestBodyStreaming: boolean;
    responseStreaming: boolean; fullDuplex: boolean; earlyHints: boolean;
  };
  execution: {
    model: "request-scoped" | "long-lived";
    maxRequestMs: number | null;      // Azure 240_000, Cloud Run ≤ 3_600_000, ...
    backgroundAfterResponse: boolean; // waitUntil-style
    scaleToZero: boolean;
  };
  bindings: Record<string, string>;   // logical name -> platform binding actually linked
  provenance: Record<string, "probed" | "declared" | "configured">;
}
```

Every field carries provenance:

- `probed` — feature test at boot (`typeof WebSocketPair`, `Bun.serve` options,
  `node:http2` import, `Deno.upgradeWebSocket`). Reflection's proper job.
- `declared` — platform knowledge reflection cannot reach (API Gateway trailer
  behavior, Azure's 240 s, Spectrum beta/plan limits), versioned with the adapter so a
  stale fact is findable, and carrying a `verifiedAt` date so it goes stale loudly.
- `configured` — operator env/config.

## 4. Reconciliation (boot, fail closed)

```
endpoint requirements (defineEndpoint metadata)
  × adapter manifest (probed + declared)
  × operator config (ENDGO_TRANSPORTS, ENDGO_KV=..., ENDGO_CAPABILITY_GRPC=off)
  → enabled bindings, or a precise boot failure naming the missing capability,
    the endpoint that needs it, and which layer said no.
```

Rules:

- Env vars **enable, link, and override**; they never assert a capability into
  existence. `ENDGO_CAPABILITY_GRPC=on` on Lambda is a boot error, not a runtime 501.
- Overrides can only narrow (`off`, pin a mode), never widen past the manifest.
- Degradation is explicit per endpoint: `grpc: { require: "native" }` fails on
  Workers; `grpc: { prefer: "native", fallback: "grpc-web" }` boots and records the
  mode chosen.
- The reconciled result is what SDEP `META CAPABILITIES` surfaces — deployment tooling
  and the runtime read the same truth, including provenance and beta flags.

## 5. Build order

a. `CapabilityManifest` type + probes for Bun/Node/Deno/Workers + boot reconciliation +
   `META CAPABILITIES` surfacing. Testable locally.
b. Adapter matrix as data: AWS (Lambda vs ECS/ALB as *separate* adapters — the matrix
   shows they are different targets), GCP Cloud Run, Azure Container Apps, Cloudflare
   (Workers, and Workers+Container as its beta sibling).
c. gRPC binding, three modes: native (Node, ECS/ALB, Cloud Run, Azure, CF Container —
   platform-possible, **not yet claimed** by any profile until the binding lands),
   grpc-web/connect transcoding onto unified events (Workers, Bun, Deno, Lambda-unary,
   and today every container/Node profile), honest `none`.
d. Live verification harness per platform where credentials allow; `declared` facts
   carry `verifiedAt` and go stale loudly.

## 6. Open questions

- Where does the manifest live in the package graph — core, or an `endgo/capabilities`
  entry point adapters register into?
- How do CloudWorkers map onto the matrix — own adapter row, or a Workers-compatible
  declared profile?
- Does `META CAPABILITIES` expose the full manifest or a redacted summary (bindings
  names may leak deployment topology)?
- Probe caching: boot-time only, or re-probe on SDEP deploy/promote?

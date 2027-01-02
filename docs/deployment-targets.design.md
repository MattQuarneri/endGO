# Deployment targets design — FaaS and container as materialization kinds

Status: implemented locally 2027-01-02 on branch
`agent/deployment-targets`, stacked on `agent/cloud-management`
(Cloud Management module + dashboard; that branch's destination is
still Matthew's call, and this slice does not change it). Synthetic-
event and fake-double tested only. **No live Lambda, container, or
registry call has been made, and no container image has been built**
(no Docker in the build environment). Live verification is pending
truths 34–36 (§2). Commissioned by Matthew 2027-01-02.

Process: Truth-Driven Development (Matthew's name, 2027-01-01) —
(1) this intention, (2) pending truths as failing tests, (3) cognified
design (§3–§6), (4) code, (5) known issues + shipped defaults (§8,
`known-issues.md`). Every default below is a **shipped default
awaiting ratification**, labelled as such; none is recorded as
Matthew's decision. Configuration over codification: choices live in
policy/options objects; security invariants are unconfigurable and
configuration only narrows within them.

## 1. Intention

Matthew's question (2027-01-02): concretely determine FaaS-vs-container
launching per provider and then abstract, or define the cloudC
abstraction with provider adapters? The agreed answer is both, in
Truth-Driven order:

1. **Functional intent first, in cloudC/endGO calls.** A service is
   declared once: its endpoints and middleware (the app), what each
   endpoint requires (capabilities), what state it needs, which
   ceremony steps it requires, which environment variable *names* it
   reads, and the largest payload it must carry. That declaration is
   the intention; it names no provider.
2. **Grounded in concrete provider materializations.** FaaS and
   container are two materialization *kinds* in the platform model
   (plus local process, the third kind endGO already serves).
   A deployment target is a concrete place an intention can land —
   Cloudflare Workers, a Lambda function behind a Function URL, the
   same function behind API Gateway, an ECS service behind an ALB,
   Cloud Run, Azure Container Apps, a Bun/Node/Deno process — each
   with declared facts (§4) that reflection cannot reach.
3. **Adapters compile intent → provider.** The Lambda adapter
   (`endgo/adapters/lambda`) compiles the app's web `fetch` handler
   into Lambda's event/result shapes; the container example compiles
   the same app into an OCI image whose entry is the existing Bun
   adapter; Cloud Management providers compile ceremony verbs into
   provider APIs (Cloudflare built; GCP/AWS/Azure pending truths
   32/33/36).
4. **Where a provider cannot honor a truth, it is a pending truth or
   a manifest fail-closed — never a silent downgrade.** Intent ×
   target is reconciled before anything deploys (§5); every unmet
   requirement is named with guidance for manifesting the intention
   (Call 9's rule: which requirement failed, and the remedy), e.g.
   "endpoint /chat requires websocket, which aws-lambda-function-url
   does not provide — choose a container or Workers target, or drop
   the requirement."

Matthew's framing of the model (2027-01-02): **KIND** is *Keeps
Intentions Notionally Declared* and **TYPE** is *Text Yielding
Procedural Execution*. The power of cloudC was to abstract cloud
services into functional kinds that could be implemented against
different provider types, and the deployment-target layer keeps that
split explicit:

- A **KIND** keeps the intention notionally declared. The functional
  kinds here are the materialization kinds — `function`,
  `container`, `local-process` — together with the intention itself
  (endpoints, state, ceremony, env names, payload): what is wanted,
  declared once, naming no provider.
- A **TYPE** is the text that yields procedural execution against a
  specific provider: the Workers script bundle, the Lambda handler
  behind a Function URL or API Gateway, the ECS task definition, the
  Cloud Run revision, the Container Apps revision, the Bun process —
  plus the adapter code that compiles the intention into that
  provider's shapes. A deployment target (§3) is a TYPE: a concrete
  provider realization of a KIND, carrying the declared facts the
  intention is reconciled against.
- The compatibility check (§5) is where KIND meets TYPE: the
  declared intention is proven against the type's facts before any
  procedural text executes, and a type that cannot honor the kind's
  intention fails closed with guidance instead of silently
  downgrading it. New provider types implement existing kinds; they
  do not redefine the intention.

The same app, three materializations:

```ts
import { endGO } from 'endgo';
const app = new endGO();
app.end('/health', ({ server }) => server.reply(200, { status: 'ok' }));

// function kind, Workers:  export default app;
// function kind, Lambda:   export const handler = lambdaHandler(app);
// container / local kind:  serveBun(app, { port: Number(process.env.PORT ?? 8080) });
```

## 2. Functional truths: true vs pending

True now (default-suite tests, synthetic events / fake doubles):

- Deployment-target descriptors for ten concrete targets across the
  three materialization kinds, each with declared facts (entry shape,
  packaging, payload/ingress limits, ceremony support, state
  offerings, cold-start honesty, pending-truth pointers).
- Intent → target compatibility check that fails closed and collects
  *all* unmet requirements with guidance: endpoint capabilities via
  the existing capability manifest reconciliation, state needs,
  required ceremony steps, payload ceiling, scale-to-zero, env-name
  shape (names only, never values), unknown intent/descriptor keys,
  unknown targets, and targets with no capability profile (Fastly).
- Lambda adapter translating API Gateway HTTP API / Function URL
  (payload format 2.0) and REST API (format 1.0) events ↔ web
  `Request`/`Response` for an endGO app handler: binary/base64 both
  ways, multi-value headers and `Set-Cookie`, cookies, query strings,
  strict event validation (malformed events never reach the app).
- Container packaging example (`examples/container/`): Bun-based
  Dockerfile (non-root, health endpoint), entry server on the
  existing Bun adapter, `.dockerignore`, registry push commands for
  ECR / Artifact Registry / Azure Container Registry as documented,
  unverified-live commands. The entry server itself is run and
  curled locally under Bun; the image build is not verified.
- `ContainerTarget` descriptor validation (image reference, port,
  env names only, health path) with credential-in-image-reference
  and env-value rejection. No registry API client exists.

Pending truths (failing tests checked in, `npm run test:pending`;
next numbers after 33; GCP/AWS provider adapters are already truths
32/33 and are not duplicated here):

- **34. Live Lambda deploy.** Real AWS account: deploy an endGO app
  behind a Function URL and an API Gateway HTTP API, verify the
  synthetic-event shapes against live events (headers, cookies,
  binary, base64), the 30s API Gateway ingress ceiling vs the 15min
  function ceiling, and cold-start behavior. Adapter is synthetic-
  event tested only.
- **35. Live container deploy.** Build `examples/container/` with a
  real Docker, push to a registry, deploy to **GCP Cloud Run** (the
  first named container target — a shipped-default choice, §8;
  ECS and Azure Container Apps follow), verify `$PORT` contract,
  health/startup probe, scale-from-zero cold start, and WebSocket
  behavior against the live service. No image has been built yet.
- **36. Azure provider.** An `azure` provider behind the Cloud
  Management seam (Container Apps revisions: stage = new revision
  with no traffic, promote = traffic shift, big hook = shift back),
  credentials from env, fake-fetch tested, then live. (GCP is truth
  32, AWS is truth 33; Azure had no number until now.)

## 3. Cognified design: module shape

- **Targets** (`src/cloud-management/targets.ts`, exported from
  `endgo/cloud-management`): deployment targets extend the Cloud
  Management provider seam — a target is where a provider's ceremony
  lands — so they live beside it rather than in a new subpath. The
  Lambda *runtime* adapter is a runtime adapter and lives with the
  others (`src/adapters/lambda.ts`, `endgo/adapters/lambda`).
- **Intent** (`DeploymentIntent`): `service`, `endpoints`
  (`EndpointRequirements[]`, the capability manifest's existing
  shape), `state` (state offerings needed), `ceremony` (required
  steps), `envNames` (names only), `maxPayloadBytes`,
  `requireScaleToZero`. Middleware travels with the app bundle/image
  and declares its needs through the endpoints it wraps; there is no
  separate middleware field, because a field nothing consumes would
  be an inert clause.
- **Target** (`DeploymentTarget`): `id`, `label`, `provider`,
  `kind` (`function` | `container` | `local-process`),
  `capabilityProfile` (a `declaredManifest` profile name, or `null`
  when no profile exists yet — Fastly; compatibility then fails
  closed naming the missing profile), `entry`, `packaging`,
  `coldStart` (honest prose, surfaced in check notes), `ceremony`
  per step (`built` | `provider-supports-unbuilt` | `none`), `state`
  offerings, `limits` (`maxPayloadBytes`, `httpIngressMaxRequestMs`,
  notes), `pendingTruths`, `factsDeclaredAt`.
  Limits the capability manifest already owns (request duration,
  WebSocket, streaming) are *not* duplicated in the descriptor; the
  check reads them from the manifest. `httpIngressMaxRequestMs` is
  the one addition: an ingress ceiling tighter than the execution
  ceiling (API Gateway's 30s in front of Lambda's 15min) is exactly
  the silent-downgrade shape this layer exists to catch, so the two
  Lambda ingresses are two targets sharing one adapter and profile.
- **Check** (`checkDeploymentCompatibility` /
  `assertDeploymentCompatibility`): validates intent and target
  shapes strictly (unknown keys fail — a typo'd `ceremomy` must not
  silently drop a requirement), reconciles each endpoint against the
  target's manifest (operator config can still only narrow), then
  checks state, ceremony, payload, ingress duration, and
  scale-to-zero. Returns every failure as
  `{requirement, detail, guidance}`; the assert form throws a coded
  `DeploymentTargetError` carrying all of them. A caller-supplied
  descriptor is labelled `caller-asserted` in the result and still
  cannot widen past its capability profile.
- **Container descriptor** (`ContainerTarget` +
  `validateContainerTarget`): `targetId` (must name a builtin
  container target), `image` (registry/repository with tag or
  `@sha256:` digest; embedded credentials refused; mutable `:latest`
  warned), `port`, `envNames` (names only — a `NAME=value` entry is
  refused, so a secret value cannot ride the descriptor), and
  `healthPath`. This is a descriptor, not a client: pushing and
  deploying stay documented commands until truths 32/33/35/36.

## 4. Per-target concrete facts (declared, unverified-live)

Declared facts below are platform knowledge reflection cannot reach,
recorded 2027-01-02 (`factsDeclaredAt`) and **not live-verified**;
where a limit is plan-dependent or unverified, the descriptor says
so (`null` = no single declared cap, operator verifies) rather than
inventing a number. The capability profiles in `src/capabilities.ts`
carry their own `declaredVerifiedAt` (2026-12-17); the Lambda profile
was corrected in this slice to claim only what the adapter serves
(no WebSocket, no response streaming, 15min execution ceiling).

| Target | Kind | Entry shape | Packaging | Duration | Payload | WebSocket | Cold start (honest) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Cloudflare Workers | function | `export default app` | script bundle (versions) | no single wall cap declared; CPU-time is plan-bound | plan-dependent, none declared | native, hibernation | isolate start; usually small, never zero-guaranteed |
| Fastly Compute | function | `serveFastly(app)` fetch event | Wasm package (service versions) | not declared — no capability profile yet | not declared | none via this adapter | isolate start; unverified here |
| Lambda + Function URL | function | `export const handler = lambdaHandler(app)` | zip or container image* | function ceiling 15min | 6 MiB sync invoke | none (separate WS API, different event) | real init cold start; provisioned concurrency is an operator choice |
| Lambda + API Gateway HTTP API | function | same handler | same | ingress ceiling 30s in front of 15min function | 6 MiB (Lambda binds below API Gateway's 10 MiB) | none | same as above |
| ECS + ALB | container | process listening on task port | OCI image in ECR, task definition revisions | no request cap declared; ALB idle timeout applies | none declared | native via ALB (idle-timeout bound) | no scale-to-zero in this profile; task start is minutes-scale when scaling |
| GCP Cloud Run | container | process listening on `$PORT` (default 8080) | OCI image in Artifact Registry, revisions | 60min request ceiling (manifest) | 32 MiB declared | native, bounded by request timeout | scale-from-zero: image pull + boot on first request |
| Azure Container Apps | container | process listening on target port | OCI image in ACR, revisions | 240s ingress ceiling (manifest) | not declared, operator verifies | ingress | scale-from-zero cold start |
| Bun / Node / Deno | local-process | `serveBun` / `serveNode` / `serveDeno` | files on a machine you operate | operator's process, no cap | operator's | Bun/Deno native; Node none (no shell yet) | none — process already running |

\* A Lambda container image is still the *function* kind: the entry
is Lambda's runtime interface, not a listening process. Kind is about
the execution contract, not the artifact format.

Ceremony honesty per target: Workers stage/practice/promote/big-hook
are `built` (Cloud Management, practice = existence/deployability
check, truth 31 for live). Lambda (versions/aliases), ECS (task
revisions/service deployments), Cloud Run (revisions/traffic),
Container Apps (revisions/traffic), and Fastly (service versions)
all *support* the ceremony natively but no endGO provider adapter
drives them yet — `provider-supports-unbuilt`, and an intent that
requires a ceremony step fails closed naming the pending truth
(32/33/35/36) instead of pretending. Local process is `none`:
restart is the deploy, there is no stage.

State honesty: Workers offers durable KV/SQL/object storage bindings
(KV/D1/R2). Lambda and containers offer an ephemeral filesystem
(`/tmp`, container layer) and nothing durable built in — durable
state is an external service the app binds explicitly, which the
intent must not claim the target provides. Local process offers the
local filesystem. Fastly offers nothing through this adapter yet.

## 5. How the manifest reconciles intent vs target

Boot-time reconciliation already exists (`reconcileCapabilities`:
reflect/declare, operator narrows, fail closed). The target check is
the same reconciliation moved *before* deploy, against the declared
profile of the place the intention would land:

- Endpoint capability requirements (WebSocket, streaming, gRPC mode,
  trailers, background-after-response, request duration) reconcile
  against the target's manifest exactly as at boot — the check adds
  no second capability logic to drift from the first.
- The ingress duration ceiling and payload ceiling are checked
  against the descriptor, because the manifest does not own them.
- State and ceremony requirements check against descriptor offerings
  with the same fail-closed shape.
- Operator config (`ENDGO_*`) still only narrows; passing operator
  config to the check cannot widen a target, and its shape is
  validated (unknown fields fail, so a typo cannot silently drop a
  narrowing). Intent, descriptor, and container-descriptor fields
  are snapshotted once — the facts validated are the facts checked.
  A caller-asserted descriptor cannot reuse a builtin target id with
  different facts, and provider/capability-profile incoherence is
  refused.
- Every failure carries guidance naming a remedy: a different kind
  that honors the requirement, the pending truth that would build
  it, or dropping the requirement from the intention. Guidance never
  suggests weakening a security invariant.

## 6. Lambda adapter honest limits

- **Buffered, not streaming.** Request and response bodies are fully
  buffered (shipped-default cap 6 MiB each, the platform sync-invoke
  ceiling; configurable downward/upward as an option, but the
  platform ceiling still binds live). The response cap is enforced
  as stream chunks arrive (the stream is cancelled past the cap),
  so a streaming body cannot be buffered unbounded first. Lambda response streaming
  (`streamifyResponse`, Function URLs) is not implemented; the
  manifest claims `responseStreaming: false` for `aws-lambda`, so a
  streaming endpoint fails the target check instead of silently
  buffering. Same for request-body streaming and WebSockets.
- **Binary** is base64 both ways: request `isBase64Encoded` is
  decoded (strict base64 validation), response bodies that are not
  valid UTF-8 — or whose content type is declared binary — are
  base64-encoded with `isBase64Encoded: true`. For REST API (v1)
  ingress, binary response handling also depends on the API's binary
  media types configuration; that is operator configuration the
  adapter cannot see, named here rather than implied.
- **Multi-value headers:** v1 `multiValueHeaders` are honored on the
  way in (cookies joined with `; `, never comma-joined) and
  `Set-Cookie` is emitted via `multiValueHeaders` (v1) / the
  `cookies` array (v2). Other repeated response headers are combined
  by the web `Headers` model before the adapter sees them; that
  combining is a stated limit, not a silent one.
- **Header smuggling:** header names/values with control characters
  or CRLF, duplicate conflicting `Content-Length`, a `Content-Length`
  that disagrees with the decoded body, and hop-by-hop headers
  (`transfer-encoding`, `trailer`, `te`, `proxy-*`, any `upgrade`)
  are refused before the app runs; the `Connection` token list is
  honored (named headers removed). Header count/size are capped
  (512 pairs / 64 KiB, shipped defaults). Unknown HTTP methods are
  verified against the constructed `Request` — a runtime that
  silently normalizes an unknown method to GET is refused, never
  downgraded — and `CONNECT`/`TRACE` are refused outright.
  `x-forwarded-*` is not trusted for URL construction; scheme is
  `https` unless the operator overrides it in options; an event with
  neither host header nor domain name fails closed rather than
  inventing a host. Encoded path segments (`%2F`, `%5C`) are
  preserved verbatim and routing matches the encoded pathname; apps
  must not `decodeURIComponent` the pathname blindly. For REST API
  ingress the adapter uses `event.path` as-is; stage-prefix mapping
  is API configuration.
- **`waitUntil`** promises are awaited before the result returns:
  Lambda freezes the environment after the response, so
  background-after-response is not claimed (manifest agrees) and the
  work completes inside the invocation instead of being dropped.
- The raw event (authorizer claims, request context) is **not**
  forwarded into `env`; only operator-supplied `options.env` is.
  Surfacing verified authorizer claims is future work, named here.
- App errors return a generic 502 with no message leakage (shipped
  default; `onError: 'throw'` opts into Lambda error semantics).
  Malformed events throw a coded `LambdaAdapterError` and never
  reach the app.

## 7. Container example honest limits

`examples/container/` is packaging, not a provider: Dockerfile
(Bun base image, non-root user, `HEALTHCHECK` against `/health`),
entry server (`serveBun` on `$PORT`, `/health` endpoint), README
with build/run and per-registry push/deploy commands labelled
unverified-live, `.dockerignore` excluding secrets/state. No secret
value appears in the image definition, the README, or the descriptor
type — env is names-only everywhere, values are injected by the
platform at run time. The base image tag is pinned to a Bun minor
line as a shipped default; digest pinning is the operator's call
before production. Image build/run is unverified in this
environment (no Docker); the entry server is verified directly
under Bun, and truth 35 carries the image + live deploy.

## 8. Known issues + shipped defaults

Recorded in `known-issues.md` (pending truths 34–36). Shipped
defaults awaiting ratification, not Matthew's decisions:

- Lambda adapter: 6 MiB request/response buffer caps, generic-502
  on app error, `https` scheme assumption, binary content-type list.
- Cloud Run named first for the live container truth (35) — ECS or
  Container Apps first is equally buildable; the order is a default.
- Container example: Bun base image tag, port 8080 default,
  `/health` path, non-root user name.
- Ceremony is required only when the intent declares it; an intent
  silent on ceremony checks capabilities/state/payload only.
- Descriptor payload/ingress numbers are declared facts (§4), to be
  corrected by live evidence from truths 34–35, not ratified values.

## 9. Open calls for Matthew

- AWS mapping for truth 33 (unchanged from cloud-management §9, now
  sharper): Lambda versions/aliases vs ECS services — this slice
  builds the Lambda *runtime* adapter and the container *packaging*,
  so either mapping has its materialization ready; the provider
  adapter order is still his call.
- Container target order for truth 35: Cloud Run first (shipped
  default) vs ECS/Container Apps.
- Whether Lambda response streaming and/or the API Gateway
  WebSocket API become pending truths of their own, or stay
  manifest-`none` fail-closed.
- Destination of `agent/cloud-management` and of this stacked
  branch — neither is pushed or merged by this slice.

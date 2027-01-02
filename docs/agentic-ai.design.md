# Agentic AI design — endGO as a home AI gateway

Status: implemented locally 2027-01-02 on branch `agent/agentic-ai`
(module `endgo/agentic-ai`, example `examples/ai-gateway/`),
fake-fetch/demo tested only. **No live AI provider, local model, or MCP
server call has been made.** Live local model, live cloud provider, live
MCP proxy, and stdio MCP are pending truths 37–40 (§2). Commissioned by
Matthew 2027-01-02: endGO as a home AI gateway — proxy APIs to run local
AI and forward to cloud AI, APIs facilitating agentic workflows, proxy
APIs and MCPs when necessary; standard shapes vendors standardized on
(MCP; OpenAI Chat Completions including streaming, as the S3 API became
a standard); AI services defined cloudC-style, contexts + templates as
setup/config in the abstract KIND, target implementations to different
TYPE providers; packaged like Cloud Management / SDEP management as an
"Agentic AI" endGO package of endpoint functions that may generate/source
static resources (FILEs).

Vocabulary (Matthew, 2027-01-02): **KIND = "Keeps Intentions Notionally
Declared"** (declared intent), **TYPE = "Text Yielding Procedural
Execution"** (provider-specific procedural execution), **FILE =
"Formally Identified Logical Entities"** (static resources endpoint
functions generate/source).

Process: Truth-Driven Development (Matthew's name, 2027-01-01) —
(1) this intention, (2) pending truths as failing tests, (3) cognified
design (§3–§7), (4) code, (5) known issues + shipped defaults (§9,
`known-issues.md`). Every default below is a **shipped default awaiting
ratification**, labelled as such; none is recorded as Matthew's decision.
Configuration over codification: choices live in a policy object (§6);
security invariants (§5) are unconfigurable and configuration only
narrows within them. endGO in prose; `endgo` only as the npm specifier.

## 1. Intention

A person runs one Bun process on their own computer:

```sh
ENDGO_AI_GATEWAY_TOKEN=<redacted>
ENDGO_AI_LOCAL=1 ENDGO_AI_LOCAL_MODEL=llama3.1 \
OPENAI_API_KEY=<redacted> ENDGO_AI_CLOUD_MODEL=<model> \
bun examples/ai-gateway/server.ts
# -> http://127.0.0.1:3211/   (loopback by default, shipped default port)
```

and every tool on the machine (editor, scripts, agents) talks to one
OpenAI-compatible endpoint — `POST /v1/chat/completions` (streaming and
non-streaming), `GET /v1/models`, `POST /v1/embeddings` — while the
gateway decides, by declared policy, whether a request runs on a local
model (Ollama or any OpenAI-compatible local endpoint) or forwards to a
cloud provider. On top of the proxy sit the agentic-workflow APIs:
named contexts + templates (setup/config declared once), event-triggered
agent runs (trigger → template render → completion → bounded tool/MCP
proxy loop), and FILE resources (formally identified static resources
the endpoints generate or source: rendered prompts, agent outputs,
context documents). Provider keys never leave the machine except as the
auth header on requests to that provider's own pinned origin.

The reusable part is the module: `endgo/agentic-ai` is a KIND layer
(declared intentions) plus TYPE providers (procedural execution) plus a
policy-gated, ledgered gateway that any endGO app can mount, packaged
the way `endgo/cloud-management` is.

### The MCP boundary (D1–D9 are not decided here)

`src/mcp/index.ts` is a catalog seam only: meta-MCP wire decisions
D1–D9 (docs/meta-mcp.implementation.plan.md §4) are Matthew's parked
calls, and this package does not decide any of them. The MCP support
here is the opposite direction: an **MCP client proxy** — the gateway
connects *out* to MCP servers the operator configured, lists their
tools (allowlist-filtered), and calls allowlisted tools on behalf of an
agent run. Proxying to external MCP servers as a client raises none of
D1–D9 (entry-point shape, SDK facade, catalog naming, validator choice,
CLI home, fixture vendoring, legacy protocol scope, deployed-route
visibility): no endGO operation is exposed over an MCP wire, no catalog
is published, and `endgo/mcp` is untouched. If D1–D9 are later decided,
an MCP *server* surface would be a separate slice behind that gate.

## 2. Functional truths: true vs pending

True now (default-suite tests, fake fetch / demo provider):

- KIND model (§3): `ChatCompletion`, `Embedding`, `AgentRun`
  (event-triggered prompt), `Context` + `Template` config, `Tool` /
  MCP proxy, `FileResource` — declared intentions, provider-neutral.
- TYPE providers (§4): OpenAI-compatible cloud provider, local provider
  (same wire shape, loopback-pinned base URL), Anthropic-style messages
  translation, deterministic labelled demo provider — all over a
  structural fetch seam, request/response shapes pinned by tests,
  streaming SSE parsed and re-framed, abort propagated.
- Router (§6): model alias → provider + model mapping as configuration;
  local-first shipped default; fallback only when policy says so, never
  a silent provider switch on error; unknown alias/provider fail closed.
- Context/template registry (§7): named, versioned templates with
  declared variables, single-pass rendering (values never re-expanded),
  contexts bundling system prompt + FILE resources.
- FILE resources (§7): formal IDs, SHA-256 content hash, media type,
  immutable versioned registration (same ID + different content
  refused), in-memory store seam.
- Agent runs (§7): event trigger → render → completion → optional
  tool/MCP proxy loop bounded by policy (steps, tool-result size,
  total tokens when usage is reported).
- MCP client proxy (§4): JSON-RPC 2.0 to a configured MCP server URL
  (streamable-HTTP shape: `initialize`, `tools/list`, `tools/call`),
  exact-name tool allowlist enforced before any call leaves the
  process, JSON and SSE response bodies both parsed.
- Secrets (§5): per-provider keys from env, held only in provider
  closures, sent only to the pinned origin, absent from results,
  errors, logs, and the ledger (canary-tested, including a provider
  that echoes the key back).
- Hash-chained usage ledger (§6): alias, provider, model, outcome,
  provider-reported token usage, latency, demo flag; **no prompt
  content by default** (privacy shipped default, §6).
- Example gateway: loopback bind by default, non-loopback refused
  without explicit opt-in, local token gate fails closed on every
  route variant, demo mode labelled and refuses alongside real keys
  (the Cloud Management dashboard pattern).

Pending truths (failing tests checked in, `npm run test:pending`;
next numbers after 36):

- **37. Live local model.** A real local endpoint (Ollama or other
  OpenAI-compatible server on loopback): chat completion, streaming,
  embeddings, `/v1/models` aliasing, agent run — against the live
  server. Wire shapes follow the OpenAI-compatible convention as
  documented by vendors; no live local call has run, so field mapping
  (usage reporting, SSE framing quirks) is unverified-live.
- **38. Live cloud provider.** A real cloud key (OpenAI-compatible
  and/or Anthropic-style): completion + streaming + usage/cost fields
  against the live API, including error-shape mapping for 401/429/5xx.
  No live cloud call has run.
- **39. Live MCP server proxy.** A real MCP server over streamable
  HTTP: `initialize` handshake + session header, `tools/list`,
  allowlisted `tools/call`, SSE-framed responses, agent loop driving
  a real tool. Fake-fetch tested only.
- **40. Stdio MCP servers.** Proxying to MCP servers that speak
  JSON-RPC over a child process's stdio (the other standard MCP
  transport). Needs a process-spawning seam endGO core deliberately
  does not have (generic core, `types: []`); where that seam lives
  (example-only vs a Bun adapter) is an open call (§10).

## 3. Cognified design: the KIND layer

KIND = Keeps Intentions Notionally Declared. The KIND layer declares
what is wanted, in provider-neutral shapes modelled on the shapes
vendors standardized on (OpenAI Chat Completions is the de-facto
standard, as the S3 API became one; MCP for tools):

- **`ChatCompletion`**: `model` (an alias, §6), `messages`
  (`system | user | assistant | tool` roles; string content or text
  parts), sampling fields (`temperature`, `topP`, `maxTokens`, `stop`,
  `seed`, penalties), `tools` (function definitions), `toolChoice`,
  `stream`. Result: assistant message (content and/or tool calls),
  finish reason, provider-reported usage when the provider reports it
  (never estimated and presented as fact), provider/model actually
  used, demo flag. Streaming result: normalized chunks (content delta,
  tool-call deltas, finish, usage when reported).
- **`Embedding`**: `model` alias, `input` (string or string array).
  Result: vectors + usage when reported. Included because local
  embedding models are a core home-gateway use; providers that cannot
  embed fail closed with a coded error.
- **`AgentRun`**: an event-triggered prompt — `templateId` (or inline
  context + template), `variables`, an optional `event` descriptor
  (type + payload fields the template may reference), optional MCP
  tool servers to expose. Result: final assistant text, step trace
  (completion/tool steps with names and outcomes), usage totals when
  reported, optional output FILE.
- **`Context` / `Template`** (setup/config, §7): a context is a named,
  versioned bundle (system prompt, FILE resource IDs, default
  variables); a template is a named, versioned prompt with declared
  variables and a model alias. Declared once, rendered per run.
- **`Tool` / MCP proxy**: a tool is a function definition the model may
  call; the MCP proxy (§4) is how external tools are sourced. Tool
  execution is never implicit: only allowlisted MCP tools execute, and
  only inside an agent run's bounded loop.
- **`FileResource`** (FILE, §7): a formally identified logical entity —
  `endgo-file:<name>@v<version>`, content hash, media type, byte size,
  source (`generated` by an endpoint function or `sourced` from
  operator-supplied content), immutable once registered.

The capability manifest (`src/capabilities.ts`) is not extended: it
declares runtime transport capabilities an app needs; the Agentic AI
package is an adapter-side module like Cloud Management, needing only
outbound fetch, which the structural seam injects. No manifest claim is
made or implied about any runtime serving AI traffic.

Structures (cloudC LEGO) where genuinely fitting: `Dag` models an
agent run's step graph (`render → complete → tool → complete …`), so
step ordering/terminal states are graph states, not scattered booleans;
`LruTable` caches MCP `tools/list` results with a policy TTL (bounded,
never caches credentials or tool results). `Scheduler` has no honest
fit in this slice (no timed work) and is not forced.

## 4. TYPE providers: procedural execution

TYPE = Text Yielding Procedural Execution. Each provider implements
the KIND seam (`AiProvider`: `id`, `label`, `demo`, `locality`
(`local | cloud | demo`), `chat`, `chatStream`, `embed`) against one
vendor wire shape. Providers return field-picked records only — raw
provider payloads never pass through (they can echo request content and
headers; passthrough is a leakage path, §5).

- **OpenAI-compatible provider** (`createOpenAiCompatibleProvider`):
  `POST {base}/chat/completions`, `POST {base}/embeddings` over the
  structural fetch seam. Streaming: SSE `data:` frames parsed
  incrementally (pull-based async iterator; one chunk in flight, so
  backpressure is the consumer's pace), `[DONE]` terminates, abort
  signal propagated to fetch and reader cancellation on consumer exit.
  Base URL is pinned at construction (§5): https only, no userinfo,
  query, or fragment; private/loopback/link-local IP literals and
  `localhost` refused (that is the local provider's job); redirects
  are never followed with the key attached (3xx is an error).
- **Local provider** (`createLocalProvider`): the same OpenAI-compatible
  wire shape (Ollama and peers serve it), but the base URL is pinned to
  loopback by default — `127.0.0.0/8`, `::1`, `localhost`, http or
  https. A LAN address (model on another home machine) requires the
  explicit `allowPrivateNetwork` opt-in at construction (a named LAN
  host is allowed only under that opt-in; hostnames are not resolved,
  §5.3); public IP literals are always refused for the local
  provider, so "local" cannot be silently repointed at the internet. An optional local API
  key (some local servers want one) follows the same closure rules.
- **Anthropic-style provider** (`createAnthropicProvider`): translates
  KIND chat to the Messages shape (`POST {base}/messages`,
  `x-api-key` + `anthropic-version` headers, system prompt lifted out
  of messages, tool use / tool result blocks) and back, including
  streaming event translation (`content_block_delta` etc. → normalized
  chunks). Embeddings: Anthropic-style APIs offer none here — coded
  refusal, not a fake. Base URL pinned like the cloud provider.
- **Demo provider** (`createDemoAiProvider`): deterministic, labelled
  `demo: true` on the provider and every result; echoes/templates the
  last user message, streams it in fixed chunks, embeds by a
  deterministic hash projection. Demonstrable with no keys and no
  model; never confusable with a real provider (§5.5).
- **MCP client proxy** (`createMcpProxy`): JSON-RPC 2.0 over HTTP to a
  configured server URL (streamable-HTTP MCP): lazy `initialize`
  handshake capturing the session header, `notifications/initialized`,
  `tools/list` (allowlist-filtered, LRU-cached), `tools/call`
  (allowlist checked before the request is built). JSON and
  `text/event-stream` response bodies both parsed; response size
  capped; redirects refused; URL pinned at construction (https, or
  http only to loopback; private LAN only with explicit opt-in).
  Stdio transport is pending truth 40.

## 5. Credential and safety invariants (unconfigurable)

1. Provider keys come from **environment variables only** in the
   example gateway (per-provider: `OPENAI_API_KEY`,
   `ANTHROPIC_API_KEY`, optional `ENDGO_AI_LOCAL_API_KEY`,
   `ENDGO_AI_MCP_TOKEN`); module constructors accept keys as explicit
   config for embedding, and `*FromEnv` helpers are the env path.
   Missing/malformed keys fail closed at construction, naming the
   variable, never echoing a value. Keys are never accepted from an
   HTTP request body (the gateway API has no field for them and
   rejects unknown fields).
2. A key is held only in its provider closure and sent only to that
   provider's pinned origin, on fixed paths (`/chat/completions`,
   `/embeddings`, `/messages`). Model names and aliases travel in the
   request body, never in the URL, so a hostile alias cannot steer
   the request (SSRF guard). Redirects are refused rather than
   followed, so a 3xx cannot carry the key to another origin.
3. Base-URL pinning is an invariant, not policy: cloud providers
   require https and refuse private/loopback/link-local/metadata IP
   literals and `localhost`; the local provider requires loopback
   (LAN only via explicit construction opt-in) and refuses public
   addresses; the MCP proxy requires https or loopback http (LAN via
   opt-in). Userinfo, query strings, and fragments in base URLs are
   refused. Hostnames are not resolved by the gateway, so DNS
   rebinding of an operator-configured hostname is out of scope and
   recorded as a known issue (§9) — the operator names the host.
4. Redaction is defence in depth: the gateway scrubs configured secret
   values plus `Bearer …`-shaped and `key=value`-shaped strings from
   every detail/error string it emits; provider errors carry status +
   provider error code/message (scrubbed, truncated), never the raw
   response body. Prompt content is not written to the ledger by
   default (§6) and never to logs (the module does not log).
5. Demo mode is explicit (`ENDGO_AI_DEMO=1`), labelled everywhere, and
   refuses to start if real provider keys or endpoints are also
   present (demo/real ambiguity is itself a hazard — the dashboard
   pattern). No provider configured ⇒ the gateway serves status only;
   completions fail closed.
6. The local gateway token (`ENDGO_AI_GATEWAY_TOKEN`) is a separate
   operator-chosen secret gating every API route. Unset ⇒ the server
   refuses to start; the API never runs unauthenticated. Compared in
   constant work, never embedded in any served page. Only `GET /` and
   `GET /health` (mode + ok, no configuration detail) are public.
7. Tool execution is allowlist-only: an MCP tool call executes only if
   its exact name is in the operator-configured allowlist for that
   server, rechecked at call time inside the agent loop (discovery
   filtering alone is never the enforcement). Wildcards are refused at
   construction — shipped default, §10. There is no policy field that
   widens this.

## 6. Routing and policy (configuration over codification)

Model aliases are configuration: `routes: [{ alias, primary:
{provider, model}, fallbacks: [{provider, model}] }]`. A request names
an alias; the gateway resolves it or fails closed (`UNKNOWN_MODEL`) —
there is no passthrough of unmapped model names to any provider, and
no provider is ever chosen by request content. **Local-first is the
shipped default shape** (the example wires alias `default` to the
local provider first when both are configured); it is a labelled
shipped default awaiting ratification, not a decision, and the route
table is where Matthew's preference would be recorded.

Fallback is policy, never silent: `fallbackMode: 'never'` (shipped
default) surfaces the primary's error; `'on-unavailable'` retries the
declared fallbacks only on network failure, timeout, or provider 5xx
(never on 4xx — a bad request or bad key must not quietly become a
cloud bill); `'on-error'` retries on any provider error. Every attempt
is ledgered with its outcome, and the result names the provider/model
that actually served. Streaming fallback is possible only before the
first chunk is emitted; once bytes flow, an error surfaces as an error
— a mid-stream provider switch would fabricate a single completion
from two models.

`DEFAULT_AGENTIC_AI_POLICY` — shipped defaults awaiting ratification:

| Field | Shipped default | Meaning |
| --- | --- | --- |
| `fallbackMode` | `'never'` | `never` / `on-unavailable` / `on-error` |
| `maxMessages` | `256` | messages per completion |
| `maxPromptBytes` | `1 MiB` | serialized messages cap (ceiling 16 MiB) |
| `maxOutputTokensCap` | `32768` | ceiling on requested `maxTokens` |
| `requestTimeoutMs` | `120000` | per provider attempt (streaming: first byte) |
| `maxStreamBytes` | `16 MiB` | streamed response cap |
| `maxAgentSteps` | `4` | completion steps per agent run (ceiling 16) |
| `maxToolResultBytes` | `64 KiB` | per tool result fed back (truncation labelled) |
| `maxAgentTotalTokens` | `0` (unbounded) | stop agent loop past reported usage |
| `ledgerCapacity` | `1000` | retained ledger entries (chain anchor kept) |
| `recordPromptContent` | `false` | privacy default: ledger holds no prompt text |
| `mcpToolsCacheTtlSeconds` | `60` | `tools/list` LRU TTL (0 disables) |
| `maxFileBytes` | `4 MiB` | FILE resource cap (ceiling 64 MiB) |
| `maxTemplateBytes` | `256 KiB` | template/context body cap |

Unknown policy keys, NaN/negative/wrong-typed values, and unknown enum
values are construction errors naming the key (fail closed; a typo must
not silently widen a gate). Policy narrows within code ceilings; it
cannot widen past §5 invariants — no field unpins an origin, disables
redaction, or allowlists a tool.

**Usage ledger**: hash-chained entries (seq, time, kind
`chat|embedding|agent|mcp-tool`, alias, provider, model, outcome
`ok|refused|error|fallback`, provider-reported `usage`
(prompt/completion/total tokens) when reported, latency, demo flag,
redacted detail). Attempts and refusals are ledgered, not only
successes. With `recordPromptContent: false` (shipped default) entries
carry message count and prompt byte size only. Turning it on is an
explicit operator choice; content is then redacted and truncated, and
the choice is visible in the policy summary. Cost in currency is not
computed: prices are provider/plan facts the gateway does not know;
tokens are the honest unit, and a price table is an open call (§10).

## 7. Contexts, templates, FILEs, agent runs

- **Template**: `{id, version, model (alias), system?, user, variables:
  [{name, required?, default?}], contextId?}`. Rendering substitutes
  `{{name}}` in a **single pass**: substituted values are never
  re-scanned, so a variable value containing `{{other}}` is data, not
  a template (injection guard). Undeclared variables in the body fail
  at registration; missing required variables and undeclared provided
  variables fail at render (fail closed, naming the variable).
- **Context**: `{id, version, system?, fileIds, defaults}` — setup
  declared once. Rendering a template with a context prepends the
  context system prompt and the referenced FILE contents (as a system
  message naming each FILE ID + hash, so provenance is in-band), and
  context defaults fill variables the caller did not provide.
- **FILE resource**: registration takes `{name, version, mediaType,
  content, source}` and derives the formal ID
  `endgo-file:<name>@v<version>` plus SHA-256 `contentHash` and byte
  size. Immutable: re-registering the same ID with identical content
  is idempotent; different content is refused (`FILE_CONFLICT`) — a
  new version is a new FILE. The store is a seam (`FileStore`);
  the shipped implementation is in-memory (persistence is §9).
  Endpoint functions generate FILEs (rendered prompt, agent output
  with `saveOutputAsFile`) and source FILEs (operator-registered
  context documents); both are the same record shape.
- **Agent run**: `runAgent({templateId | template, variables, event?,
  mcpServers?, saveOutputAsFile?})`. Steps: render (Dag `render`) →
  completion with allowlisted tools exposed as function definitions
  namespaced `<server>__<tool>` → on tool calls, execute each through
  the MCP proxy (allowlist rechecked; unknown/non-allowlisted tool
  names from the model are refused and fed back as a tool error, never
  executed) → append tool results (size-capped, truncation labelled)
  → repeat until a final answer or `maxAgentSteps`. The trace records
  step kinds, tool names, outcomes — not prompt content. Event
  triggers are data (`{type, ...fields}`) exposed to the template as
  `event.*` variables only when declared; the gateway itself does not
  subscribe to anything in this slice (a trigger transport — webhook,
  schedule, file watch — mounts on top; §10).

## 8. Example gateway (`examples/ai-gateway/`)

A local Bun endGO app, the dashboard pattern: loopback bind default
(port 3211, shipped default), token gate fail-closed, demo labelled +
refuses alongside real keys, unconfigured serves status only.

- `POST /v1/chat/completions` — OpenAI-compatible; `stream: true`
  returns SSE chunks + `[DONE]`; errors in the OpenAI error shape
  (`{error: {message, type, code}}`) with gateway codes preserved.
- `GET /v1/models` — the alias table as an OpenAI model list.
- `POST /v1/embeddings` — OpenAI-compatible embeddings.
- `POST /agent/trigger` — event-triggered agent run.
- `GET|POST /templates`, `GET|POST /contexts`, `GET|POST /files`,
  `GET /files/content?id=…` — registry + FILE endpoints.
- `GET /status`, `GET /ledger` — mode/providers/policy summary and the
  hash-chained usage ledger. `GET /` + `GET /health` public-minimal.

Env wiring (credentials env-only): `ENDGO_AI_GATEWAY_TOKEN` (required),
`ENDGO_AI_DEMO=1`, local (`ENDGO_AI_LOCAL=1`, `ENDGO_AI_LOCAL_MODEL`,
`ENDGO_AI_LOCAL_BASE_URL` default `http://127.0.0.1:11434/v1`,
`ENDGO_AI_LOCAL_API_KEY` optional, `ENDGO_AI_LOCAL_ALLOW_LAN=1`),
cloud (`OPENAI_API_KEY`, `ENDGO_AI_CLOUD_MODEL`,
`ENDGO_AI_CLOUD_BASE_URL` default `https://api.openai.com/v1`),
Anthropic (`ANTHROPIC_API_KEY`, `ENDGO_AI_ANTHROPIC_MODEL`),
MCP (`ENDGO_AI_MCP_URL`, `ENDGO_AI_MCP_TOOLS` comma-separated exact
names, `ENDGO_AI_MCP_TOKEN` optional), `ENDGO_AI_FALLBACK`
(`never|on-unavailable|on-error`), host/port/remote opt-in mirroring
the dashboard. Aliases wired: `default` (local-first), `local`,
`cloud`, `claude`, `demo` as configured. A key without its model (or
vice versa) fails closed at startup naming the missing variable —
no silent model default is invented.

## 9. Honest limits of this slice

- No live call of any kind (truths 37–40). Provider wire shapes follow
  vendor-documented conventions; field-level quirks (usage in
  streaming, error bodies, Ollama's OpenAI-compat subset) are
  unverified-live.
- Hostnames in operator-configured base URLs are not resolved or
  pinned by IP; DNS rebinding against a configured hostname is out of
  scope (§5.3). IP-literal and `localhost` guards are enforced.
- State is in-memory: ledger, templates, contexts, FILEs, MCP session
  and tools cache die with the process. A persistent store binding is
  future work, as with Cloud Management.
- No cost-in-currency accounting (tokens only, §6); no rate limiting
  or per-caller quotas (single operator token); no multi-user auth —
  this is a home gateway, and widening it is Matthew's call.
- Chat content parts: text only. Image/audio parts fail closed rather
  than passing through unexamined. `response_format` structured
  outputs, logprobs, and other vendor extensions are refused as
  unknown fields until deliberately added.
- Anthropic translation covers text + tool use; thinking blocks,
  citations, and prompt caching are not translated.
- The gateway token gate has no Host-header/DNS-rebinding check beyond
  loopback bind + bearer token (same posture as the dashboard; the
  token is never embedded in a page, and cross-origin callers cannot
  set the auth header without a preflight this server never approves).
- Agent runs are synchronous request/response; no background run
  queue, no trigger subscriptions (§7), no run persistence.

## 10. Open calls (Matthew's)

- Shipped defaults awaiting ratification: local-first alias shape,
  `fallbackMode: 'never'`, privacy default `recordPromptContent:
  false`, policy table (§6), gateway port 3211, token minimum length.
- MCP allowlist wildcards refused — exact names only, or is a
  deliberate `*` (with labelling) wanted?
- Stdio MCP seam placement (truth 40): example-only Bun spawn vs an
  adapter subpath; core stays process-free either way.
- Price table for cost-in-currency ledgering: operator-supplied
  per-model prices as policy config, or tokens-only permanently?
- Trigger transports for agent runs (webhook endpoint, Scheduler-driven
  cron prompts, file-watch) and whether runs become durable/queued.
- Persistent store binding for ledger/templates/FILEs (shared question
  with Cloud Management / deployment).
- Whether `recordPromptContent: true` should exist at all, or the
  privacy default should be an invariant.

# endGO Agentic AI gateway (example)

A home AI gateway on endGO: one OpenAI-compatible endpoint on your own
machine that runs local AI and forwards to cloud AI by declared policy,
plus agentic-workflow APIs (contexts + templates, event-triggered agent
runs, FILE resources, MCP tool proxy). Design:
[docs/agentic-ai.design.md](../../docs/agentic-ai.design.md). Module:
`endgo/agentic-ai` (`src/agentic-ai/`).

Loopback by default, local token gate fails closed, demo mode labelled
and refuses alongside real keys — the Cloud Management dashboard
pattern. Provider keys come from environment variables only and are
sent only to that provider's pinned origin.

## Run it

Demo (no keys, no model, deterministic labelled demo provider):

```sh
ENDGO_AI_GATEWAY_TOKEN=choose-a-long-random-token \
ENDGO_AI_DEMO=1 \
bun examples/ai-gateway/server.ts
# -> http://127.0.0.1:3211/  (DEMO MODE)
```

Local model — Ollama (or any OpenAI-compatible local endpoint; the
base URL defaults to `http://127.0.0.1:11434/v1`):

```sh
ENDGO_AI_GATEWAY_TOKEN=choose-a-long-random-token \
ENDGO_AI_LOCAL=1 \
ENDGO_AI_LOCAL_MODEL=llama3.1 \
bun examples/ai-gateway/server.ts
```

Cloud (OpenAI-compatible; `ENDGO_AI_CLOUD_BASE_URL` may name another
https OpenAI-compatible API):

```sh
ENDGO_AI_GATEWAY_TOKEN=choose-a-long-random-token \
OPENAI_API_KEY=sk-... \
ENDGO_AI_CLOUD_MODEL=<model-name> \
bun examples/ai-gateway/server.ts
```

Anthropic-style:

```sh
ENDGO_AI_GATEWAY_TOKEN=choose-a-long-random-token \
ANTHROPIC_API_KEY=sk-ant-... \
ENDGO_AI_ANTHROPIC_MODEL=<model-name> \
bun examples/ai-gateway/server.ts
```

Local + cloud together: alias `default` is local-first (shipped
default shape); `ENDGO_AI_FALLBACK=on-unavailable` lets a local outage
fall back to the declared cloud target — every attempt is ledgered,
and with the shipped default `never` an error surfaces instead of
silently switching providers. Aliases: `default`, `local`, `cloud`,
`claude`, `demo` as configured. Unknown aliases fail closed; unmapped
model names are never passed through.

MCP tool proxy (exact-name allowlist required):

```sh
ENDGO_AI_MCP_URL=https://mcp.example.com/mcp \
ENDGO_AI_MCP_TOOLS=search,fetch_page \
ENDGO_AI_MCP_TOKEN=... \
bun examples/ai-gateway/server.ts
```

Headless scripted story (demo only, no network):

```sh
bun examples/ai-gateway/smoke.ts
```

## Use it

```sh
TOKEN=choose-a-long-random-token
BASE=http://127.0.0.1:3211

# Models (alias table)
curl -s $BASE/v1/models -H "Authorization: Bearer $TOKEN"

# Chat completion (OpenAI-compatible)
curl -s $BASE/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"model":"default","messages":[{"role":"user","content":"hello"}]}'

# Streaming (SSE)
curl -sN $BASE/v1/chat/completions \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"model":"default","stream":true,"messages":[{"role":"user","content":"hello"}]}'

# Embeddings
curl -s $BASE/v1/embeddings \
  -H "Authorization: Bearer $TOKEN" -H 'content-type: application/json' \
  -d '{"model":"local","input":["hello","gateway"]}'
```

Any OpenAI-compatible client works: point its base URL at
`http://127.0.0.1:3211/v1` and its API key at your gateway token;
model names are the aliases above.

### Templates, contexts, FILEs, agent runs

```sh
# Register a FILE (formally identified logical entity)
curl -s $BASE/files -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"house-rules","version":1,"mediaType":"text/plain",
       "content":"Be brief. Cite sources.","source":"sourced"}'
# -> endgo-file:house-rules@v1 with a SHA-256 contentHash; immutable

# Register a context (setup/config declared once)
curl -s $BASE/contexts -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"id":"home","version":1,"system":"You are the home assistant.",
       "fileIds":["endgo-file:house-rules@v1"],"defaults":{"tone":"warm"}}'

# Register a template
curl -s $BASE/templates -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"id":"summarize","version":1,"model":"default","contextId":"home",
       "user":"Summarize in a {{tone}} tone: {{text}}",
       "variables":[{"name":"tone"},{"name":"text","required":true}]}'

# Event-triggered agent run (render -> completion -> bounded tool loop)
curl -s $BASE/agent/trigger -H "Authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -d '{"templateId":"summarize","variables":{"text":"..."},
       "event":{"type":"manual"},
       "saveOutputAsFile":{"name":"summary","version":1}}'

# Status + usage ledger (no prompt content by default)
curl -s $BASE/status -H "Authorization: Bearer $TOKEN"
curl -s $BASE/ledger -H "Authorization: Bearer $TOKEN"
```

In demo mode a `demo-echo` template is pre-registered, so
`/agent/trigger` works with zero setup.

## Environment

| Variable | Meaning |
| --- | --- |
| `ENDGO_AI_GATEWAY_TOKEN` | required local bearer token (min 8 chars) |
| `ENDGO_AI_GATEWAY_HOST` / `_PORT` | bind host/port (default `127.0.0.1:3211`) |
| `ENDGO_AI_GATEWAY_ALLOW_REMOTE=1` | explicit non-loopback bind opt-in |
| `ENDGO_AI_DEMO=1` | labelled demo provider; refuses alongside real config |
| `ENDGO_AI_LOCAL=1`, `ENDGO_AI_LOCAL_MODEL` | local provider + model |
| `ENDGO_AI_LOCAL_BASE_URL` | default `http://127.0.0.1:11434/v1`; loopback-pinned |
| `ENDGO_AI_LOCAL_ALLOW_LAN=1` | allow a LAN model server |
| `ENDGO_AI_LOCAL_API_KEY` | optional local-server key |
| `OPENAI_API_KEY`, `ENDGO_AI_CLOUD_MODEL` | cloud provider + model |
| `ENDGO_AI_CLOUD_BASE_URL` | default `https://api.openai.com/v1`; https-pinned |
| `ANTHROPIC_API_KEY`, `ENDGO_AI_ANTHROPIC_MODEL` | Anthropic-style provider |
| `ENDGO_AI_FALLBACK` | `never` (default) / `on-unavailable` / `on-error` |
| `ENDGO_AI_MCP_URL`, `ENDGO_AI_MCP_TOOLS` | MCP server + comma-separated exact tool allowlist |
| `ENDGO_AI_MCP_TOKEN`, `ENDGO_AI_MCP_ALLOW_LAN=1` | MCP auth / LAN opt-in |

State (ledger, templates, contexts, FILEs) is in-memory in this
slice. No live provider call is claimed: live local/cloud/MCP
verification is pending truths 37–40 in the design doc.

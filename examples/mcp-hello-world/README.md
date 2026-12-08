# MCP Hello World MVP (Unified `accessControl.json` + Client/Server Code Execution)

An end-to-end runnable MVP showing how endGO exposes functional JavaScript modules in [`./mcp/`](./mcp/) as MCP tools while using a single [`accessControl.json`](./accessControl.json) to control:

1. **Who can discover and invoke each MCP tool** (by role, email domain, or explicit user ID).
2. **Whether a tool's source file in `/mcp` can be sent to clients for client-side execution** (`GET /mcp/code/:file`) or must remain strictly server-side.

## Files

- [`accessControl.json`](./accessControl.json) — Single policy controlling both HTTP code delivery (`/mcp/code/*`) and MCP tool discovery/execution (`mcp.public`, `mcp.rules`, `policies.adminOnly`).
- [`mcp/hello.js`](./mcp/hello.js) — Public MCP tool; `accessControl.json` allows `GET /mcp/code/hello.js` so clients can dynamically `import()` and run it locally, or call it server-side via `POST /mcp`.
- [`mcp/serverSecret.js`](./mcp/serverSecret.js) — Server-only admin MCP tool living in the same `/mcp` directory; `accessControl.json` denies `GET /mcp/code/serverSecret.js` for all callers while allowing admins (`admin` on `mentic.com`) or `usr_vip` to invoke it server-side.
- [`app.ts`](./app.ts) — endGO app wiring `accessControl`, `evaluateAccessControl`, `evaluateMcpAccess`, `/mcp/code/:file`, and `POST /mcp`.
- [`client.ts`](./client.ts) — Self-contained end-to-end CLI demo exercising Guest, Regular User, Admin, and VIP personas.
- [`server.ts`](./server.ts) + [`client.html`](./client.html) — Interactive browser demo on `http://127.0.0.1:3000`.

## Run the End-to-End Demo

```bash
bun examples/mcp-hello-world/client.ts
```

## Run the Interactive Browser Server

```bash
bun examples/mcp-hello-world/server.ts
# Open http://127.0.0.1:3000
```

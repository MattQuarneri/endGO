import { createMcpHelloWorldApp } from './app.js';

const port = Number(process.env.ENDGO_PORT ?? '3000');
const app = await createMcpHelloWorldApp();

const server = Bun.serve({
  hostname: '127.0.0.1',
  port,
  fetch: app.fetch,
});

console.log(`endGO MCP Hello World MVP listening at ${server.url}`);
console.log(`- Browser demo: ${server.url}`);
console.log(`- MCP endpoint: ${server.url}mcp`);
console.log(`- Client-allowed code: ${server.url}mcp/code/hello.js`);
console.log(`- Server-only code (403): ${server.url}mcp/code/serverSecret.js`);

import { createMcpHelloWorldApp } from './app.js';

const app = await createMcpHelloWorldApp();
const server = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  fetch: app.fetch,
});

const baseUrl = server.url.toString().replace(/\/$/, '');

async function rpc(method: string, params: Record<string, unknown> = {}, token?: string) {
  const res = await fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  return { status: res.status, body: await res.json() as any };
}

try {
  console.log(`Started endGO MCP Hello World MVP on ${baseUrl}\n`);

  // 1. Guest lists tools -> only sees `hello`, advertised as client-or-server with codeUrl
  const guestList = await rpc('tools/list');
  console.log('1) Guest tools/list:', JSON.stringify(guestList.body.result.tools));

  // 2. Guest downloads /mcp/code/hello.js and executes it CLIENT-SIDE
  const codeRes = await fetch(`${baseUrl}/mcp/code/hello.js`);
  const source = await codeRes.text();
  const dataUrl = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
  const clientMod = await import(dataUrl);
  console.log('2) Client-side execution of /mcp/code/hello.js:', clientMod.run({ name: 'Client' }));

  // 3. Guest invokes `hello` SERVER-SIDE via POST /mcp
  const serverHello = await rpc('tools/call', { name: 'hello', arguments: { name: 'Server' } });
  console.log('3) Server-side tools/call hello:', serverHello.body.result.structuredContent);

  // 4. Guest tries to invoke `server_secret` -> 401 Unauthorized
  const guestSecret = await rpc('tools/call', { name: 'server_secret' });
  console.log('4) Guest tools/call server_secret ->', guestSecret.status, guestSecret.body.error.message);

  // 5. Regular user tries to invoke `server_secret` -> 403 Forbidden
  const userSecret = await rpc('tools/call', { name: 'server_secret' }, 'user-token');
  console.log('5) Regular user tools/call server_secret ->', userSecret.status, userSecret.body.error.message);

  // 6. Admin lists tools -> sees BOTH `hello` (client-or-server) and `server_secret` (server-only)
  const adminList = await rpc('tools/list', {}, 'admin-token');
  console.log('6) Admin tools/list:', adminList.body.result.tools.map((t: any) => ({ name: t.name, _meta: t._meta })));

  // 7. Admin tries to download /mcp/code/serverSecret.js -> STILL 403 (kept strictly server-side!)
  const secretCodeRes = await fetch(`${baseUrl}/mcp/code/serverSecret.js`, {
    headers: { Authorization: 'Bearer admin-token' },
  });
  console.log('7) Admin GET /mcp/code/serverSecret.js ->', secretCodeRes.status, await secretCodeRes.json());

  // 8. Admin invokes `server_secret` SERVER-SIDE -> 200 OK
  const adminSecret = await rpc('tools/call', { name: 'server_secret', arguments: { topic: 'health' } }, 'admin-token');
  console.log('8) Admin tools/call server_secret ->', adminSecret.status, adminSecret.body.result.structuredContent);

  // 9. Allowlisted VIP user (usr_vip) invokes `server_secret` SERVER-SIDE -> 200 OK
  const vipSecret = await rpc('tools/call', { name: 'server_secret', arguments: { topic: 'vip-check' } }, 'vip-token');
  console.log('9) VIP user tools/call server_secret ->', vipSecret.status, vipSecret.body.result.structuredContent);
} finally {
  await server.stop();
}

/**
 * MCP demo: a Streamable-HTTP-style JSON-RPC endpoint at /mcp.
 *
 * Built on the endgo/mcp seam (inlineMcpProvider + buildMcpCatalog +
 * invokeMcpOperation): tools are declared operations, discovery is
 * filtered per caller, and every tools/call executes as a unified
 * event through the shared dispatcher. The wire layer here is the
 * demo's; D1-D9 (the production wire decisions) remain Matthew's.
 */
import type { endGO } from '../../../src/index.js';
import { createInitialRequestor, reply, UnifiedDispatcher, type ServerContext } from '../../../src/index.js';
import {
  inlineMcpProvider,
  buildMcpCatalog,
  filterMcpCatalogForCaller,
  invokeMcpOperation,
} from '../../../src/mcp/index.js';
import { listNotes, createNote } from './domain.js';

const operations = [
  { id: 'notes.list', path: '/notes/list', mcp: { name: 'list_notes', description: 'List all demo notes' } },
  { id: 'notes.create', path: '/notes/create', mcp: { name: 'create_note', description: 'Create a demo note' } },
  { id: 'internal.secret', path: '/internal/secret', mcp: { name: 'secret_tool', expose: false } },
];

export async function mountMcpDemo(app: endGO): Promise<void> {
  const catalog = buildMcpCatalog(await inlineMcpProvider(operations).list());

  // Minimal server context for the dispatcher; handlers are pure domain calls.
  const dispatcher = new UnifiedDispatcher({
    reply: (status: number, payload?: unknown) =>
      new Response(JSON.stringify(payload ?? null), { status }),
  } as ServerContext<any, any>);
  dispatcher.register('/notes/list', { handler: () => reply({ notes: listNotes() }) });
  dispatcher.register('/notes/create', {
    handler: (_actor, event) => reply({ note: createNote(event.input as { title: string; body?: string }) }),
  });
  dispatcher.register('/internal/secret', { handler: () => reply({ secret: true }) });

  app.end('/mcp', {
    POST: async ({ request, server }) => {
      const rpc = await request.resolved.body?.json<{
        jsonrpc?: string; id?: string | number | null;
        method?: string; params?: Record<string, unknown>;
      }>().catch(() => undefined);
      if (!rpc) {
        return server.reply(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
        return server.reply(400, { jsonrpc: '2.0', id: rpc?.id ?? null, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' } });
      }
      const actor = createInitialRequestor(new Request(request.resolved.url));
      const ok = (result: unknown) => server.reply(200, { jsonrpc: '2.0', id: rpc.id ?? null, result });

      // Notifications carry no id and get no response body: a real MCP
      // client sends notifications/initialized right after initialize.
      if (rpc.method.startsWith('notifications/')) return new Response(null, { status: 202 });

      switch (rpc.method) {
        case 'ping':
          return ok({});
        case 'initialize':
          return ok({
            protocolVersion: '2025-03-26',
            serverInfo: { name: 'endgo-demo', version: '0.1.0' },
            capabilities: { tools: {} },
          });
        case 'tools/list':
          return ok({
            tools: filterMcpCatalogForCaller(catalog, undefined, actor).map((d) => ({
              name: d.name,
              description: d.description ?? '',
              inputSchema: d.name === 'create_note'
                ? { type: 'object', properties: { title: { type: 'string' }, body: { type: 'string' } }, required: ['title'] }
                : { type: 'object', properties: {} },
            })),
          });
        case 'tools/call': {
          const name = String(rpc.params?.name ?? '');
          try {
            const result = await invokeMcpOperation({
              dispatcher, catalog, actor, name,
              input: rpc.params?.arguments ?? {},
            });
            return ok({ content: [{ type: 'text', text: JSON.stringify(result) }] });
          } catch (err) {
            return server.reply(200, {
              jsonrpc: '2.0', id: rpc.id ?? null,
              error: { code: -32602, message: err instanceof Error ? err.message : String(err) },
            });
          }
        }
        default:
          return server.reply(200, {
            jsonrpc: '2.0', id: rpc.id ?? null,
            error: { code: -32601, message: `method not found: ${rpc.method}` },
          });
      }
    },
  });
}

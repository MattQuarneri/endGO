import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { endGO } from '../../src/index.js';
import {
  accessControl,
  evaluateAccessControl,
  evaluateMcpAccess,
  validateAccessControlPolicy,
  type AccessControlPolicy,
  type McpOperationTarget,
} from '../../src/builtins/index.js';

export interface DemoUser {
  id: string;
  email: string;
  name: string;
}

interface McpModuleEntry {
  file: string;
  filePath: string;
  meta: {
    kind: 'tool';
    name: string;
    description: string;
    policy?: string;
    inputSchema: Record<string, unknown>;
  };
  run: (args: Record<string, unknown>, ctx: Record<string, unknown>) => unknown | Promise<unknown>;
}

const DEMO_TOKENS: Record<string, { user: DemoUser; roles: string[] }> = {
  'user-token': {
    user: { id: 'usr_bob', email: 'bob@example.com', name: 'Bob (User)' },
    roles: ['user'],
  },
  'vip-token': {
    user: { id: 'usr_vip', email: 'vip@external.org', name: 'Vera (VIP User)' },
    roles: ['user'],
  },
  'admin-token': {
    user: { id: 'usr_alice', email: 'alice@mentic.com', name: 'Alice (Admin)' },
    roles: ['admin', 'user'],
  },
};

const EXAMPLE_DIR = fileURLToPath(new URL('.', import.meta.url));
const MCP_DIR = join(EXAMPLE_DIR, 'mcp');

async function loadMcpModules(): Promise<Map<string, McpModuleEntry>> {
  const catalog = new Map<string, McpModuleEntry>();
  const files = readdirSync(MCP_DIR)
    .filter((f) => f.endsWith('.js'))
    .sort();

  for (const file of files) {
    const filePath = join(MCP_DIR, file);
    const mod = await import(pathToFileURL(filePath).href);
    if (!mod?.meta?.name || typeof mod.run !== 'function') {
      continue;
    }
    catalog.set(mod.meta.name, {
      file,
      filePath,
      meta: mod.meta,
      run: mod.run,
    });
  }

  return catalog;
}

export async function createMcpHelloWorldApp(policyOverride?: AccessControlPolicy) {
  const policy = validateAccessControlPolicy(
    policyOverride ?? JSON.parse(readFileSync(join(EXAMPLE_DIR, 'accessControl.json'), 'utf8'))
  );
  const catalog = await loadMcpModules();
  const catalogByFile = new Map<string, McpModuleEntry>(
    [...catalog.values()].map((entry) => [entry.file, entry])
  );

  const app = new endGO<Record<string, unknown>, Record<string, unknown>, DemoUser>();

  // 1. Optional demo Bearer token hydration -> populates immutable context.requestor
  app.mid('*', async (context, next) => {
    const raw = context.request.resolved.headers.get('authorization');
    const token = raw?.startsWith('Bearer ') ? raw.slice(7).trim() : '';
    const identity = token ? DEMO_TOKENS[token] : undefined;

    if (identity) {
      context.requestor = Object.freeze({
        ...context.requestor,
        user: identity.user,
        token,
        roles: Object.freeze([...identity.roles]),
        authProvider: 'demo-bearer',
      });
    }

    return next();
  });

  // 2. Declarative accessControl.json middleware for all HTTP routes (including /mcp/code/*)
  app.mid('*', accessControl(policy));

  // 3. Health & interactive browser client
  app.end('/health', ({ server }) => server.reply(200, { status: 'ok', tools: catalog.size }));

  app.end('/', () => {
    const html = readFileSync(join(EXAMPLE_DIR, 'client.html'), 'utf8');
    return new Response(html, {
      status: 200,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  });

  // 4. Serve /mcp/*.js code files ONLY when accessControl.json allows GET /mcp/code/:file
  app.end('/mcp/code/:file', ({ request, server }) => {
    const file = request.resolved.params.file;
    const entry = catalogByFile.get(file);
    if (!entry) {
      return server.reply(404, { error: 'MCP code file not found' });
    }
    const source = readFileSync(entry.filePath, 'utf8');
    return new Response(source, {
      status: 200,
      headers: {
        'Content-Type': 'text/javascript; charset=utf-8',
        'Cache-Control': 'no-store',
      },
    });
  });

  // 5. Single /mcp Streamable HTTP JSON-RPC endpoint
  app.end('/mcp', {
    POST: async ({ request, requestor, server }) => {
      const rpc = await request.resolved.body?.json<{
        jsonrpc?: string;
        id?: string | number | null;
        method?: string;
        params?: Record<string, unknown>;
      }>();

      if (!rpc || rpc.jsonrpc !== '2.0' || typeof rpc.method !== 'string') {
        return server.reply(400, {
          jsonrpc: '2.0',
          id: rpc?.id ?? null,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
        });
      }

      const subject = { requestor, ip: request.resolved.ip };

      if (rpc.method === 'server/discover') {
        return server.reply(200, {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          result: {
            name: 'endgo-mcp-hello-world',
            version: '0.1.0',
            capabilities: { tools: {} },
          },
        });
      }

      if (rpc.method === 'tools/list') {
        const tools = [];
        for (const entry of catalog.values()) {
          const target: McpOperationTarget = {
            kind: 'tool',
            name: entry.meta.name,
            policy: entry.meta.policy,
          };
          const execDecision = evaluateMcpAccess(policy, target, subject);
          if (!execDecision.allowed) {
            continue;
          }

          // Ask accessControl whether this caller may also download the code file for client-side execution
          const codePath = `/mcp/code/${entry.file}`;
          const codeDecision = evaluateAccessControl(policy, codePath, 'GET', subject);

          tools.push({
            name: entry.meta.name,
            description: entry.meta.description,
            inputSchema: entry.meta.inputSchema,
            _meta: codeDecision.allowed
              ? { execution: 'client-or-server', codeUrl: codePath }
              : { execution: 'server-only' },
          });
        }

        return server.reply(200, {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          result: {
            tools,
            cacheScope: 'private',
          },
        });
      }

      if (rpc.method === 'tools/call') {
        const name = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
        const args = (rpc.params?.arguments ?? {}) as Record<string, unknown>;
        const entry = catalog.get(name);

        if (!entry) {
          return server.reply(200, {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            error: { code: -32602, message: `Unknown tool: ${name}` },
          });
        }

        const decision = evaluateMcpAccess(
          policy,
          { kind: 'tool', name: entry.meta.name, policy: entry.meta.policy },
          subject
        );

        if (!decision.allowed) {
          const httpStatus = decision.status ?? 403;
          return server.reply(httpStatus, {
            jsonrpc: '2.0',
            id: rpc.id ?? null,
            error: {
              code: httpStatus === 401 ? -32001 : -32003,
              message: decision.reason ?? 'Forbidden',
              data: { code: decision.code },
            },
          });
        }

        const output = await entry.run(args, { requestor, server });
        return server.reply(200, {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          result: {
            structuredContent: output,
            content: [{ type: 'text', text: JSON.stringify(output, null, 2) }],
          },
        });
      }

      return server.reply(200, {
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        error: { code: -32601, message: `Method not found: ${rpc.method}` },
      });
    },
  });

  return app;
}

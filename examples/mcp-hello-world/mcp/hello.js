// Pure JS/ESM MCP tool — allowed by accessControl.json to be sent to clients
// for client-side execution OR executed server-side via POST /mcp.

export const meta = {
  kind: 'tool',
  name: 'hello',
  description: 'Return a friendly Hello World greeting. Safe to run client-side or server-side.',
  inputSchema: {
    type: 'object',
    properties: {
      name: { type: 'string', description: 'Name to greet' },
    },
    required: ['name'],
  },
};

export function run(args = {}) {
  const name = typeof args.name === 'string' && args.name.trim() ? args.name.trim() : 'World';
  const runtime = typeof window !== 'undefined' ? 'browser-client' : 'js-runtime';
  return {
    greeting: `Hello, ${name}!`,
    runtime,
    timestamp: new Date().toISOString(),
  };
}

// Server-only MCP tool — lives in /mcp for easy discovery,
// but accessControl.json blocks GET /mcp/code/serverSecret.js so this file
// is never sent to clients and can only be invoked server-side by admins.

export const meta = {
  kind: 'tool',
  name: 'server_secret',
  description: 'Server-side only admin tool that computes a privileged server report.',
  policy: 'adminOnly',
  inputSchema: {
    type: 'object',
    properties: {
      topic: { type: 'string', description: 'Topic to include in the admin report' },
    },
  },
};

export function run(args = {}, ctx = {}) {
  const topic = typeof args.topic === 'string' && args.topic.trim() ? args.topic.trim() : 'status';
  const caller = ctx.requestor?.user?.email ?? ctx.requestor?.user?.id ?? 'unknown';
  return {
    topic,
    executedOn: 'server',
    caller,
    secretFingerprint: 'srv-only-9f86d081',
    timestamp: new Date().toISOString(),
  };
}

import { describe, expect, test } from 'bun:test';
import { endGO } from '../src/index.js';
import {
  accessControl,
  evaluateAccessControl,
  evaluateMcpAccess,
  validateAccessControlPolicy,
  type AccessControlPolicy,
} from '../src/builtins/index.js';
import { createMcpHelloWorldApp } from '../examples/mcp-hello-world/app.js';

function makeRequestor(overrides: {
  user?: Record<string, unknown> | null;
  roles?: string[];
  permissions?: string[];
} = {}) {
  return Object.freeze({
    user: overrides.user ?? null,
    tenant: null,
    session: null,
    token: null,
    roles: Object.freeze(overrides.roles ?? []),
    permissions: Object.freeze(overrides.permissions ?? []),
    device: Object.freeze({}),
    locale: 'en',
    timezone: 'UTC',
    authProvider: null,
  });
}

describe('accessControl builtin', () => {
  test('validates policy fail-closed', () => {
    expect(() => validateAccessControlPolicy(null)).toThrow();
    expect(() => validateAccessControlPolicy({ defaultPolicy: 'invalid' })).toThrow();
    expect(() => validateAccessControlPolicy({ rules: [{}] })).toThrow();
    expect(() => validateAccessControlPolicy({ mcp: { rules: [{}] } })).toThrow();

    const valid = validateAccessControlPolicy({
      defaultPolicy: 'deny',
      public: ['/health'],
      rules: [{ endpoint: '/admin/*', roles: ['admin'] }],
      mcp: { defaultPolicy: 'deny', rules: [{ target: 'tool:*', auth: true }] },
    });
    expect(valid.defaultPolicy).toBe('deny');
  });

  test('enforces public, roles, domains, users, percent-decoding, and denyAll', () => {
    const policy: AccessControlPolicy = {
      defaultPolicy: 'allow',
      public: ['/health'],
      rules: [
        { endpoint: '/bb.html', roles: ['admin', 'controller'], denyReason: 'You need to be an administrator' },
        { endpoint: '/internal/*', domains: ['mentic.com'], users: ['usr_vip'] },
        { endpoint: '/mcp/code/serverSecret.js', denyAll: true },
      ],
    };

    expect(evaluateAccessControl(policy, '/health', 'GET', { requestor: makeRequestor() }).allowed).toBe(true);

    // Percent-encoded /bb.html cannot bypass restriction
    const encodedDeny = evaluateAccessControl(policy, '/%62b.html', 'GET', { requestor: makeRequestor() });
    expect(encodedDeny.allowed).toBe(false);
    expect(encodedDeny.status).toBe(401);
    expect(encodedDeny.reason).toBe('You need to be an administrator');

    // Non-admin user gets 403
    const userDeny = evaluateAccessControl(policy, '/bb.html', 'GET', {
      requestor: makeRequestor({ user: { id: 'u1' }, roles: ['user'] }),
    });
    expect(userDeny.allowed).toBe(false);
    expect(userDeny.status).toBe(403);

    // Admin user allowed
    expect(
      evaluateAccessControl(policy, '/bb.html', 'GET', {
        requestor: makeRequestor({ user: { id: 'a1' }, roles: ['admin'] }),
      }).allowed
    ).toBe(true);

    // Domain rule allows matching domain & subdomain, or allowlisted user
    expect(
      evaluateAccessControl(policy, '/internal/doc', 'GET', {
        requestor: makeRequestor({ user: { id: 'u2', email: 'dev@sub.mentic.com' } }),
      }).allowed
    ).toBe(true);
    expect(
      evaluateAccessControl(policy, '/internal/doc', 'GET', {
        requestor: makeRequestor({ user: { id: 'usr_vip', email: 'vip@other.org' } }),
      }).allowed
    ).toBe(true);
    expect(
      evaluateAccessControl(policy, '/internal/doc', 'GET', {
        requestor: makeRequestor({ user: { id: 'u3', email: 'bob@example.com' } }),
      }).allowed
    ).toBe(false);

    // denyAll blocks even admins
    expect(
      evaluateAccessControl(policy, '/mcp/code/serverSecret.js', 'GET', {
        requestor: makeRequestor({ user: { id: 'a1' }, roles: ['admin'] }),
      }).allowed
    ).toBe(false);
  });

  test('evaluateMcpAccess inherits HTTP rules and enforces named policies and mcp.rules', () => {
    const policy: AccessControlPolicy = {
      defaultPolicy: 'deny',
      policies: {
        financeTeam: { domains: ['mentic.com'], roles: ['finance', 'admin'] },
      },
      rules: [
        { endpoint: '/api/billing/*', permissions: ['billing:write'] },
      ],
      mcp: {
        defaultPolicy: 'deny',
        public: ['tool:ping'],
        rules: [
          { target: 'tool:billing_*', policy: 'financeTeam' },
        ],
      },
    };

    // Public MCP tool
    expect(
      evaluateMcpAccess(policy, { kind: 'tool', name: 'ping' }, { requestor: makeRequestor() }).allowed
    ).toBe(true);

    // Fails inherited HTTP permission check even if financeTeam policy passes
    const missingPerm = evaluateMcpAccess(
      policy,
      {
        kind: 'tool',
        name: 'billing_refund',
        httpBinding: { path: '/api/billing/refund', method: 'POST' },
      },
      {
        requestor: makeRequestor({
          user: { id: 'f1', email: 'fin@mentic.com' },
          roles: ['finance'],
          permissions: [],
        }),
      }
    );
    expect(missingPerm.allowed).toBe(false);
    expect(missingPerm.code).toBe('permission_required');

    // Passes when both inherited HTTP permission and MCP policy are satisfied
    const fullAccess = evaluateMcpAccess(
      policy,
      {
        kind: 'tool',
        name: 'billing_refund',
        httpBinding: { path: '/api/billing/refund', method: 'POST' },
      },
      {
        requestor: makeRequestor({
          user: { id: 'f1', email: 'fin@mentic.com' },
          roles: ['finance'],
          permissions: ['billing:write'],
        }),
      }
    );
    expect(fullAccess.allowed).toBe(true);
  });

  test('accessControl middleware integrates with endGO pipeline', async () => {
    const app = new endGO();
    app.mid('*', accessControl({
      defaultPolicy: 'allow',
      rules: [{ endpoint: '/secret', roles: ['admin'], denyReason: 'Admins only' }],
    }));
    app.end('/secret', ({ server }) => server.reply(200, { ok: true }));

    const res = await app.fetch(new Request('http://localhost/secret'));
    expect(res.status).toBe(401);
    const body = await res.json() as any;
    expect(body.reason).toBe('Admins only');
  });
});

describe('MCP Hello World MVP end-to-end', () => {
  test('controls client-side code delivery and server-side MCP execution via accessControl.json', async () => {
    const app = await createMcpHelloWorldApp();

    const rpc = async (method: string, params: Record<string, unknown> = {}, token?: string) => {
      const res = await app.fetch(new Request('http://localhost/mcp', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      }));
      return { status: res.status, body: await res.json() as any };
    };

    // Guest sees only `hello` and it is marked client-or-server with codeUrl
    const guestList = await rpc('tools/list');
    expect(guestList.status).toBe(200);
    expect(guestList.body.result.tools).toHaveLength(1);
    expect(guestList.body.result.tools[0].name).toBe('hello');
    expect(guestList.body.result.tools[0]._meta.codeUrl).toBe('/mcp/code/hello.js');

    // Guest can fetch /mcp/code/hello.js for client-side execution
    const helloCodeRes = await app.fetch(new Request('http://localhost/mcp/code/hello.js'));
    expect(helloCodeRes.status).toBe(200);
    expect(await helloCodeRes.text()).toContain('export function run');

    // Nobody (not even admin) can fetch /mcp/code/serverSecret.js
    const secretCodeRes = await app.fetch(new Request('http://localhost/mcp/code/serverSecret.js', {
      headers: { Authorization: 'Bearer admin-token' },
    }));
    expect(secretCodeRes.status).toBe(403);

    // Guest gets 401 on server_secret; regular user gets 403; admin and VIP get 200
    expect((await rpc('tools/call', { name: 'server_secret' })).status).toBe(401);
    expect((await rpc('tools/call', { name: 'server_secret' }, 'user-token')).status).toBe(403);

    const adminCall = await rpc('tools/call', { name: 'server_secret', arguments: { topic: 'audit' } }, 'admin-token');
    expect(adminCall.status).toBe(200);
    expect(adminCall.body.result.structuredContent.executedOn).toBe('server');
    expect(adminCall.body.result.structuredContent.caller).toBe('alice@mentic.com');

    const vipCall = await rpc('tools/call', { name: 'server_secret', arguments: { topic: 'vip' } }, 'vip-token');
    expect(vipCall.status).toBe(200);
    expect(vipCall.body.result.structuredContent.caller).toBe('vip@external.org');
  });
});

import { describe, expect, test } from 'bun:test';
import {
  createInitialRequestor,
  reply,
  UnifiedDispatcher,
  type Requestor,
  type ServerContext,
} from '../src/index.js';
import {
  applyMcpTransforms,
  buildMcpCatalog,
  filterMcpCatalogForCaller,
  inlineMcpProvider,
  invokeMcpOperation,
  toMcpDescriptor,
} from '../src/mcp/index.js';

const silentLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
};

function fakeServer(): ServerContext<any, any> {
  return {
    env: {},
    config: {},
    logger: silentLogger,
    router: {} as any,
    modules: {},
    services: {},
    cache: new Map(),
    endpoints: [],
    middleware: [],
    end: () => {},
    mid: () => {},
    silence: () => false,
    listen: () => undefined,
    on: () => {},
    emit: async () => {},
    reply: (status: number, payload?: unknown) =>
      new Response(JSON.stringify(payload ?? null), { status }),
  } as ServerContext<any, any>;
}

function actorWithRoles(roles: string[]): Requestor {
  const base = createInitialRequestor(new Request('https://example.com/'));
  return { ...base, user: { id: 'u1' }, roles };
}

const operations = [
  { id: 'reports.get', path: '/reports/get', mcp: { name: 'get_report' } },
  {
    id: 'reports.delete',
    path: '/reports/delete',
    mcp: { name: 'delete_report', policy: 'adminOnly' },
  },
  {
    id: 'internal.secret',
    path: '/internal/secret',
    mcp: { name: 'secret_tool', expose: false },
  },
  { id: 'plain.http', path: '/plain' },
];

const policy = {
  defaultPolicy: 'deny' as const,
  policies: { adminOnly: { roles: ['admin'] } },
  mcp: { public: ['tool:get_report'] },
};

describe('MCP catalog seam (D1–D9 still parked)', () => {
  test('descriptor projection: only declared operations, expose carried', () => {
    expect(toMcpDescriptor(operations[3])).toBeUndefined();
    expect(toMcpDescriptor(operations[0])?.name).toBe('get_report');
    expect(toMcpDescriptor(operations[2])?.expose).toBe(false);
  });

  test('provider + transforms + catalog collision fails closed', async () => {
    const provider = inlineMcpProvider(operations);
    const listed = await provider.list();
    expect(listed).toHaveLength(3);
    const renamed = applyMcpTransforms(listed, [
      (d) => (d.name === 'get_report' ? { ...d, name: 'fetch_report' } : d),
      (d) => (d.name === 'secret_tool' ? null : d),
    ]);
    expect(renamed.map((d) => d.name).sort()).toEqual([
      'delete_report',
      'fetch_report',
    ]);
    expect(() =>
      buildMcpCatalog([...listed, { ...listed[0] }])
    ).toThrow('collision');
    const catalog = buildMcpCatalog(listed);
    expect(Object.isFrozen(catalog)).toBe(true);
  });

  test('discovery filtering + hidden-means-uncallable + policy recheck', async () => {
    const catalog = buildMcpCatalog(await inlineMcpProvider(operations).list());
    const member = actorWithRoles(['member']);
    const admin = actorWithRoles(['admin']);
    expect(
      filterMcpCatalogForCaller(catalog, policy, member).map((d) => d.name)
    ).toEqual(['get_report']);
    expect(
      filterMcpCatalogForCaller(catalog, policy, admin).map((d) => d.name)
    ).toEqual(['delete_report', 'get_report']);

    const dispatcher = new UnifiedDispatcher(fakeServer());
    dispatcher.register('/reports/get', {
      handler: (_a, event) => reply({ id: (event.input as any).id }),
    });
    dispatcher.register('/internal/secret', {
      handler: () => reply({ secret: true }),
    });
    await expect(
      invokeMcpOperation({
        dispatcher,
        catalog,
        policy,
        actor: member,
        name: 'get_report',
        input: { id: 'r1' },
      })
    ).resolves.toEqual({ id: 'r1' });
    // Hidden is indistinguishable from unknown, even for admins.
    await expect(
      invokeMcpOperation({
        dispatcher,
        catalog,
        policy,
        actor: admin,
        name: 'secret_tool',
      })
    ).rejects.toThrow('Unknown MCP operation');
    await expect(
      invokeMcpOperation({
        dispatcher,
        catalog,
        policy,
        actor: member,
        name: 'delete_report',
      })
    ).rejects.toThrow('Unknown MCP operation');
  });
});

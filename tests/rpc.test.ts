import { describe, expect, test } from 'bun:test';
import {
  createInitialRequestor,
  reply,
  UnifiedDispatcher,
  type ServerContext,
} from '../src/index.js';
import type { StandardSchemaV1 } from '../src/builtins/validate.js';
import {
  createRpcClient,
  createRpcHandler,
  internalRpcTransport,
  registerRpcRoutes,
  RpcError,
  wsRpcTransport,
  type RpcManifest,
} from '../src/rpc/index.js';
import { StreamMultiplexer, type WsSocket } from '../src/ws/index.js';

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

const actor = createInitialRequestor(new Request('https://example.com/'));

function schema<T>(
  check: (v: unknown) => v is T,
  message: string
): StandardSchemaV1<unknown, T> {
  return {
    '~standard': {
      version: 1,
      vendor: 'test',
      validate: (value) =>
        check(value) ? { value } : { issues: [{ message }] },
    },
  };
}

const routes = {
  '/reports/get': {
    path: '/reports/get',
    input: schema<{ id: string }>(
      (v): v is { id: string } =>
        !!v && typeof v === 'object' && typeof (v as any).id === 'string',
      'id required'
    ),
    output: schema<{ id: string; title: string }>(
      (v): v is { id: string; title: string } =>
        !!v && typeof (v as any).title === 'string',
      'title required'
    ),
    handler: async (_actor: any, event: any) =>
      reply({ id: event.input.id, title: `Report ${event.input.id}` }),
  },
} satisfies RpcManifest;

describe('typed RPC', () => {
  test('HTTP transport + handler: typed call, validation, unknown route', async () => {
    const handler = createRpcHandler(fakeServer(), {
      routes,
      actorFor: () => actor,
    });
    const client = createRpcClient<typeof routes>({
      url: 'https://example.com/rpc',
      transport: 'http',
      fetch: (async (url: any, init: any) =>
        handler(new Request(url, init))) as typeof fetch,
    });
    await expect(client['/reports/get']({ id: 'r1' })).resolves.toEqual({
      id: 'r1',
      title: 'Report r1',
    });
    await expect(
      client['/reports/get']({} as any)
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    const unknown = createRpcClient<any>({
      url: 'https://example.com/rpc',
      fetch: (async (url: any, init: any) =>
        handler(new Request(url, init))) as typeof fetch,
    });
    await expect(unknown['/nope']({})).rejects.toMatchObject({
      code: 'VERSION_NOT_FOUND',
    });
  });

  test('internal transport over dispatcher', async () => {
    const dispatcher = registerRpcRoutes(new UnifiedDispatcher(fakeServer()), routes);
    const client = createRpcClient<typeof routes>({
      transport: internalRpcTransport({ dispatcher, actor }),
    });
    await expect(client['/reports/get']({ id: 'r2' })).resolves.toEqual({
      id: 'r2',
      title: 'Report r2',
    });
  });

  test('WS multiplexed transport: correlation, timeout, structured errors', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    registerRpcRoutes(mux.dispatcher, routes);
    // Loopback socket pair: client socket <-> multiplexer attachment.
    const clientListeners: ((data: string) => void)[] = [];
    let serverMessage: ((data: string | Uint8Array) => void) | undefined;
    const serverSocket: WsSocket = {
      send: (data) => {
        for (const fn of clientListeners) fn(String(data));
      },
      close: () => {},
      onMessage: (fn) => {
        serverMessage = fn;
      },
      onClose: () => {},
    };
    await mux.attach(serverSocket, actor, { path: '/rpc', connId: 'rpc-1' });
    const clientSocket: WsSocket = {
      send: (data) => serverMessage?.(data),
      close: () => {},
      onMessage: (fn) => clientListeners.push(fn as any),
      onClose: () => {},
    };
    const client = createRpcClient<typeof routes>({
      transport: wsRpcTransport({ socket: clientSocket }),
    });
    await expect(client['/reports/get']({ id: 'r3' })).resolves.toEqual({
      id: 'r3',
      title: 'Report r3',
    });
    await expect(client['/reports/get']({} as any)).rejects.toBeInstanceOf(
      RpcError
    );

    const silentSocket: WsSocket = {
      send: () => {},
      close: () => {},
      onMessage: () => {},
      onClose: () => {},
    };
    const impatient = createRpcClient<typeof routes>({
      transport: wsRpcTransport({ socket: silentSocket }),
    });
    await expect(
      impatient['/reports/get']({ id: 'r4' }, { timeoutMs: 20 })
    ).rejects.toMatchObject({ code: 'TIMEOUT' });
  });
});

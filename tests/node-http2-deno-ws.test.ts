import { describe, expect, test } from 'bun:test';
import * as http2 from 'node:http2';
import { serveNode } from '../src/adapters/node.js';
import { denoUpgradeHandler } from '../src/adapters/ws-deno.js';
import { defineEndpoint } from '../src/endpoint.js';
import { endGO } from '../src/endGO.js';
import { reply } from '../src/effects.js';
import { createInitialRequestor } from '../src/requestor.js';
import type { ServerContext } from '../src/types.js';
import { StreamMultiplexer } from '../src/ws/index.js';

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('until() timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
}

function echoApp() {
  const app = new endGO();
  app.register(
    defineEndpoint({
      id: 'echo',
      path: '/echo',
      signature: 'ACTOR_EVT_SRV',
      eventHandler: (_actor, event) =>
        reply({ transport: event.transport, method: event.method }),
    }),
  );
  return app;
}

describe('serveNode HTTP/2 option', () => {
  test('h2c compat server labels events http2 and serves the app', async () => {
    const server = serveNode(echoApp(), {
      port: 0,
      hostname: '127.0.0.1',
      http2: true,
    }) as unknown as {
      once: (e: string, fn: () => void) => void;
      address: () => { port: number };
      close: (cb: () => void) => void;
    };
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const session = http2.connect(`http://127.0.0.1:${server.address().port}`);
      try {
        const req = session.request({ ':path': '/echo', ':method': 'GET' });
        let data = '';
        req.setEncoding('utf8');
        req.on('data', (chunk: string) => {
          data += chunk;
        });
        const headers = await new Promise<Record<string, string>>((resolve) =>
          req.on('response', resolve),
        );
        await new Promise<void>((resolve) => req.on('end', resolve));
        expect(headers[':status']).toBe(200);
        expect(JSON.parse(data)).toEqual({ transport: 'http2', method: 'GET' });
      } finally {
        session.close();
      }
    } finally {
      await new Promise<void>((resolve) => server.close(resolve));
    }
  });

  test('default shell stays HTTP/1.1 and labels events http1', async () => {
    const server = serveNode(echoApp(), {
      port: 0,
      hostname: '127.0.0.1',
    }) as unknown as {
      once: (e: string, fn: () => void) => void;
      address: () => { port: number };
      close: (cb: () => void) => void;
    };
    try {
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const res = await fetch(`http://127.0.0.1:${server.address().port}/echo`);
      expect(res.status).toBe(200);
      expect(await res.json()).toEqual({ transport: 'http1', method: 'GET' });
    } finally {
      await new Promise<void>((resolve) => server.close(resolve));
    }
  });

  test('invalid http2 option fails closed at startup', () => {
    expect(() =>
      serveNode(echoApp(), { port: 0, http2: 'yes' as never }),
    ).toThrow(/http2 option must be a boolean/);
  });
});

// --- Deno WebSocket upgrade seam over a fake Deno global ---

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
    router: {} as never,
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

class FakeDenoSocket {
  sent: string[] = [];
  closedWith?: { code?: number; reason?: string };
  private listeners = new Map<string, Array<(event: never) => void>>();
  send(data: string | Uint8Array) {
    this.sent.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
  }
  close(code?: number, reason?: string) {
    this.closedWith = { code, reason };
  }
  addEventListener(type: string, fn: (event: never) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  emit(type: string, event: unknown) {
    for (const fn of this.listeners.get(type) ?? []) fn(event as never);
  }
  frames() {
    return this.sent.map((s) => JSON.parse(s));
  }
}

const actor = createInitialRequestor(new Request('https://example.com/'));

function fakeDeno(socket: FakeDenoSocket) {
  const state = { upgrades: 0 };
  const denoGlobal = {
    listen: () => {
      throw new Error('unused');
    },
    upgradeWebSocket: (_request: Request) => {
      state.upgrades += 1;
      return { socket, response: new Response(null, { status: 200 }) };
    },
  };
  return { denoGlobal, state };
}

describe('denoUpgradeHandler', () => {
  test('upgrade attaches the socket to the multiplexer; frames round-trip', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    mux.register('/chat/send', {
      handler: (_actor, event) => reply({ echo: (event.input as { text: string }).text }),
    });
    const socket = new FakeDenoSocket();
    const { denoGlobal, state } = fakeDeno(socket);
    const handler = denoUpgradeHandler(mux, {
      actorFor: () => actor,
      denoGlobal,
    });
    const res = await handler(
      new Request('https://example.com/chat', {
        headers: { upgrade: 'websocket' },
      }),
    );
    expect(res.status).toBe(200);
    expect(state.upgrades).toBe(1);
    expect(mux.connectionCount()).toBe(1);
    socket.emit('message', {
      data: JSON.stringify({ id: '1', routeKey: '/chat/send', input: { text: 'hi' } }),
    });
    await until(() => socket.frames().length === 1);
    expect(socket.frames()[0]).toMatchObject({ type: 'reply', id: '1', input: { echo: 'hi' } });
  });

  test('messages arriving during the attach gate are buffered, not dropped', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    mux.register('/chat/send', { handler: () => reply({ ok: true }) });
    const socket = new FakeDenoSocket();
    const { denoGlobal } = fakeDeno(socket);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const handler = denoUpgradeHandler(mux, {
      actorFor: () => actor,
      denoGlobal,
      authorize: async () => {
        await gate;
        return true;
      },
    });
    const pending = handler(
      new Request('https://example.com/chat', {
        headers: { upgrade: 'websocket' },
      }),
    );
    await tick(20);
    // Client speaks before attach finished registering handlers.
    socket.emit('message', {
      data: JSON.stringify({ id: 'early', routeKey: '/chat/send', input: {} }),
    });
    release();
    await pending;
    await until(() => socket.frames().length === 1);
    expect(socket.frames()[0].id).toBe('early');
  });

  test('non-upgrade, origin, and actor rejection never reach upgrade', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    const socket = new FakeDenoSocket();
    const { denoGlobal, state } = fakeDeno(socket);
    const handler = denoUpgradeHandler(mux, {
      actorFor: () => {
        throw new Error('bad credentials');
      },
      checkOrigin: (req) => req.headers.get('origin') === 'https://ok.example',
      denoGlobal,
    });
    expect((await handler(new Request('https://example.com/chat'))).status).toBe(426);
    expect(
      (
        await handler(
          new Request('https://example.com/chat', {
            headers: { upgrade: 'websocket', origin: 'https://bad.example' },
          }),
        )
      ).status,
    ).toBe(403);
    expect(
      (
        await handler(
          new Request('https://example.com/chat', {
            headers: { upgrade: 'websocket', origin: 'https://ok.example' },
          }),
        )
      ).status,
    ).toBe(403);
    expect(state.upgrades).toBe(0);
  });

  test('construction fails closed without a Deno upgrade seam', () => {
    const mux = new StreamMultiplexer(fakeServer());
    expect(() =>
      denoUpgradeHandler(mux, { actorFor: () => actor, denoGlobal: {} }),
    ).toThrow(/Deno runtime is not available/);
    expect(() =>
      denoUpgradeHandler(mux, {
        actorFor: () => actor,
        denoGlobal: { listen: () => {} },
      }),
    ).toThrow(/no upgradeWebSocket seam/);
  });
});

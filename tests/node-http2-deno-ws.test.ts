import { describe, expect, test } from 'bun:test';
import * as http from 'node:http';
import * as http2 from 'node:http2';
import * as net from 'node:net';
import { serveNode } from '../src/adapters/node.js';
import { denoUpgradeHandler } from '../src/adapters/ws-deno.js';
import { defineEndpoint } from '../src/endpoint.js';
import { endGO } from '../src/endGO.js';
import { reply } from '../src/effects.js';
import { createInitialRequestor } from '../src/requestor.js';
import type { ServerContext } from '../src/types.js';
import { adaptWebSocket, StreamMultiplexer } from '../src/ws/index.js';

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
  binaryType: 'blob' | 'arraybuffer' = 'blob';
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

describe('adversarial review: Node body backpressure and request-target discipline', () => {
  async function startNode(
    fetchFn: (req: Request) => Response | Promise<Response>,
    http2Opt = false,
  ) {
    const server = serveNode(
      { fetch: fetchFn },
      { port: 0, hostname: '127.0.0.1', http2: http2Opt },
    ) as unknown as {
      once: (e: string, fn: () => void) => void;
      address: () => { port: number };
      close: (cb: () => void) => void;
    };
    await new Promise<void>((resolve) => server.once('listening', resolve));
    return {
      port: server.address().port,
      close: () => new Promise<void>((resolve) => server.close(resolve)),
    };
  }

  test('HTTP/2 :path //evil.example is rejected 400, app never runs; :authority surfaces as host', async () => {
    let calls = 0;
    const { port, close } = await startNode((req) => {
      calls += 1;
      return Response.json({
        host: req.headers.get('host'),
        url: req.url,
      });
    }, true);
    try {
      const session = http2.connect(`http://127.0.0.1:${port}`);
      try {
        const evil = session.request({
          ':path': '//evil.example/echo',
          ':method': 'GET',
          ':authority': `127.0.0.1:${port}`,
        });
        const evilStatus = await new Promise<number>((resolve) =>
          evil.on('response', (h) => resolve(h[':status'] as number)),
        );
        evil.resume();
        await new Promise<void>((resolve) => evil.on('end', resolve));
        expect(evilStatus).toBe(400);
        expect(calls).toBe(0);

        const ok = session.request({
          ':path': '/echo',
          ':method': 'GET',
          ':authority': 'example.test:8443',
        });
        let data = '';
        ok.setEncoding('utf8');
        ok.on('data', (chunk: string) => {
          data += chunk;
        });
        await new Promise<void>((resolve) => ok.on('end', resolve));
        expect(JSON.parse(data)).toEqual({
          host: 'example.test:8443',
          url: 'http://example.test:8443/echo',
        });
      } finally {
        session.close();
      }
    } finally {
      await close();
    }
  });

  test('HTTP/1.1 absolute-form target is rejected 400', async () => {
    let calls = 0;
    const { port, close } = await startNode(() => {
      calls += 1;
      return new Response('ok');
    });
    try {
      const raw = await new Promise<string>((resolve) => {
        const socket = net.createConnection(port, '127.0.0.1', () => {
          socket.write(
            'GET http://evil.example/echo HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n',
          );
        });
        let data = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          data += chunk;
        });
        socket.on('close', () => resolve(data));
        socket.on('error', () => resolve(data));
      });
      expect(raw).toContain('400');
      expect(calls).toBe(0);
    } finally {
      await close();
    }
  });

  test('empty Host header is rejected 400, not routed as localhost; absent Host still falls back', async () => {
    let calls = 0;
    const { port, close } = await startNode(() => {
      calls += 1;
      return new Response('ok');
    });
    const rawRequest = (request: string) =>
      new Promise<string>((resolve) => {
        const socket = net.createConnection(port, '127.0.0.1', () => {
          socket.write(request);
        });
        let data = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk: string) => {
          data += chunk;
        });
        socket.on('close', () => resolve(data));
        socket.on('error', () => resolve(data));
      });
    try {
      const empty = await rawRequest(
        'GET /echo HTTP/1.1\r\nHost:\r\nConnection: close\r\n\r\n',
      );
      expect(empty).toContain('400');
      expect(calls).toBe(0);
      const absent = await rawRequest('GET /echo HTTP/1.0\r\n\r\n');
      expect(absent).toContain('200');
      expect(calls).toBe(1);
    } finally {
      await close();
    }
  });

  test('streaming echo of a large body works and keep-alive is preserved', async () => {
    const { port, close } = await startNode(async (req) => {
      const body = await req.text();
      return Response.json({ length: body.length });
    });
    try {
      const agent = new http.Agent({ keepAlive: true });
      const post = (payload: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = http.request(
            {
              host: '127.0.0.1',
              port,
              path: '/echo',
              method: 'POST',
              agent,
              headers: { 'content-length': Buffer.byteLength(payload) },
            },
            (res) => {
              let data = '';
              res.setEncoding('utf8');
              res.on('data', (c: string) => {
                data += c;
              });
              res.on('end', () => resolve({ status: res.statusCode!, body: data }));
            },
          );
          req.on('error', reject);
          // Write in slices so the pull-based stream is exercised.
          const slice = 16 * 1024;
          for (let i = 0; i < payload.length; i += slice) {
            req.write(payload.slice(i, i + slice));
          }
          req.end();
        });
      const big = 'x'.repeat(256 * 1024);
      expect(await post(big)).toEqual({
        status: 200,
        body: JSON.stringify({ length: big.length }),
      });
      expect((await post('again')).status).toBe(200);
      agent.destroy();
    } finally {
      await close();
    }
  });

  test('early response with unread body: response delivered, socket destroyed, body not buffered', async () => {
    const { port, close } = await startNode(() =>
      Response.json({ early: true }),
    );
    try {
      const result = await new Promise<{ data: string; closed: boolean }>(
        (resolve) => {
          const socket = net.createConnection(port, '127.0.0.1', () => {
            socket.write(
              'POST /echo HTTP/1.1\r\nHost: 127.0.0.1\r\n' +
                'Content-Length: 1000000\r\n\r\npartial-body',
            );
          });
          let data = '';
          socket.setEncoding('utf8');
          socket.on('data', (chunk: string) => {
            data += chunk;
          });
          socket.on('close', () => resolve({ data, closed: true }));
          socket.on('error', () => resolve({ data, closed: true }));
          setTimeout(() => {
            socket.destroy();
            resolve({ data, closed: false });
          }, 3000);
        },
      );
      expect(result.data).toContain('200');
      expect(result.data).toContain('early');
      expect(result.closed).toBe(true); // server destroyed the unread-body socket
    } finally {
      await close();
    }
  });
});

describe('adversarial review: Deno WS binary frames and attach-gate bound', () => {
  async function attachedMux(opts: Record<string, unknown> = {}) {
    const mux = new StreamMultiplexer(fakeServer());
    mux.register('/chat/send', {
      handler: (_actor, event) =>
        reply({ echo: (event.input as { text: string }).text }),
    });
    const socket = new FakeDenoSocket();
    const { denoGlobal } = fakeDeno(socket);
    const handler = denoUpgradeHandler(mux, {
      actorFor: () => actor,
      denoGlobal,
      ...opts,
    } as never);
    const pending = handler(
      new Request('https://example.com/chat', {
        headers: { upgrade: 'websocket' },
      }),
    );
    return { mux, socket, pending };
  }
  const frameJson = (id: string) =>
    JSON.stringify({ id, routeKey: '/chat/send', input: { text: id } });

  test('binaryType set to arraybuffer; Blob and ArrayBuffer frames deliver bytes, not "[object Blob]"', async () => {
    const { socket, pending } = await attachedMux();
    await pending;
    expect(socket.binaryType).toBe('arraybuffer');
    socket.emit('message', { data: new Blob([frameJson('blob')]) });
    socket.emit('message', {
      data: new TextEncoder().encode(frameJson('buffer')).buffer,
    });
    await until(() => socket.frames().length === 2);
    expect(socket.frames().map((f: { id: string }) => f.id)).toEqual([
      'blob',
      'buffer',
    ]);
  });

  test('unknown data type closes 1003 instead of String(data)', async () => {
    const { socket, pending } = await attachedMux();
    await pending;
    socket.emit('message', { data: { nope: true } });
    await until(() => socket.closedWith?.code === 1003);
    expect(socket.frames()).toEqual([]);
  });

  test('attach-gate buffer is capped in count and bytes; overflow closes 1009', async () => {
    for (const opts of [
      { maxAttachBufferedMessages: 2 },
      { maxAttachBufferedBytes: 10 },
    ]) {
      let release!: () => void;
      const gate = new Promise<void>((r) => {
        release = r;
      });
      const { mux, socket, pending } = await attachedMux({
        ...opts,
        authorize: async () => {
          await gate;
          return true;
        },
      });
      await tick(20);
      for (let i = 0; i < 5; i++) {
        socket.emit('message', { data: frameJson(`m${i}`) });
      }
      await until(() => socket.closedWith?.code === 1009);
      release();
      await pending;
      await tick(20);
      expect(socket.frames()).toEqual([]); // buffered messages dropped
      expect(mux.connectionCount()).toBe(0);
    }
  });
});

describe('look-again: WS pending cap reserved at event time behind a slow Blob', () => {
  class SlowBlob extends Blob {
    constructor(
      parts: BlobPart[],
      private readonly gate: Promise<void>,
    ) {
      super(parts);
    }
    override async arrayBuffer(): Promise<ArrayBuffer> {
      await this.gate;
      return super.arrayBuffer();
    }
  }

  test('Deno attach gate: flood behind slow Blob closes 1009 promptly', async () => {
    let releaseBlob!: () => void;
    const blobGate = new Promise<void>((r) => {
      releaseBlob = r;
    });
    let releaseAuthorize!: () => void;
    const authorizeGate = new Promise<void>((r) => {
      releaseAuthorize = r;
    });
    const mux = new StreamMultiplexer(fakeServer());
    mux.register('/chat/send', {
      handler: (_actor, event) =>
        reply({ echo: (event.input as { text: string }).text }),
    });
    const socket = new FakeDenoSocket();
    const { denoGlobal } = fakeDeno(socket);
    const handler = denoUpgradeHandler(mux, {
      actorFor: () => actor,
      denoGlobal,
      maxAttachBufferedMessages: 2,
      authorize: async () => {
        await authorizeGate;
        return true;
      },
    } as never);
    const pending = handler(
      new Request('https://example.com/chat', {
        headers: { upgrade: 'websocket' },
      }),
    );
    await tick(20); // upgrade done, attach gate held by authorize
    const frame = (id: string) =>
      JSON.stringify({ id, routeKey: '/chat/send', input: { text: id } });
    socket.emit('message', { data: new SlowBlob([frame('slow')], blobGate) });
    socket.emit('message', { data: frame('queued') });
    // Third message exceeds the reserved cap while the Blob is
    // still unread: 1009 now, not after the Blob resolves.
    socket.emit('message', { data: frame('overflow') });
    expect(socket.closedWith?.code).toBe(1009);
    releaseBlob();
    releaseAuthorize();
    await pending;
    await tick(20);
    expect(socket.frames()).toEqual([]);
  });

  test('adaptWebSocket: flood behind slow Blob closes 1009 promptly (count and bytes)', async () => {
    for (const opts of [{ maxPendingMessages: 2 }, { maxPendingBytes: 10 }]) {
      let releaseBlob!: () => void;
      const blobGate = new Promise<void>((r) => {
        releaseBlob = r;
      });
      const listeners = new Map<string, Array<(event: never) => void>>();
      let closedWith: number | undefined;
      const ws = {
        binaryType: 'blob',
        send: () => {},
        close: (code?: number) => {
          closedWith = code;
        },
        addEventListener: (type: string, fn: (event: never) => void) => {
          const list = listeners.get(type) ?? [];
          list.push(fn);
          listeners.set(type, list);
        },
      };
      const delivered: Array<string | Uint8Array> = [];
      const adapted = adaptWebSocket(ws, opts);
      adapted.onMessage?.((data) => delivered.push(data));
      const emit = (data: unknown) => {
        for (const fn of listeners.get('message') ?? []) {
          fn({ data } as never);
        }
      };
      emit(new SlowBlob(['12345678'], blobGate));
      emit('queued-message');
      emit('overflow-message');
      expect(closedWith).toBe(1009);
      releaseBlob();
      await tick(20);
      expect(delivered).toEqual([]);
    }
  });
});

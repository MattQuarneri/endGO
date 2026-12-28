import { describe, expect, test } from 'bun:test';
import {
  createInitialRequestor,
  emit,
  reply,
  setSession,
  type ServerContext,
} from '../src/index.js';
import { StreamMultiplexer, type WsSocket } from '../src/ws/index.js';
import {
  bunUpgradeHandler,
  bunWebSocketHandlers,
} from '../src/adapters/ws-bun.js';
import { cloudflareUpgradeHandler } from '../src/adapters/ws-cloudflare.js';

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

class FakeSocket implements WsSocket {
  sent: string[] = [];
  closedWith?: { code?: number; reason?: string };
  private messageFn?: (data: string | Uint8Array) => void;
  private closeFn?: (code?: number, reason?: string) => void;
  send(data: string | Uint8Array) {
    this.sent.push(typeof data === 'string' ? data : new TextDecoder().decode(data));
  }
  close(code?: number, reason?: string) {
    this.closedWith = { code, reason };
    this.closeFn?.(code, reason);
  }
  onMessage(fn: (data: string | Uint8Array) => void) {
    this.messageFn = fn;
  }
  onClose(fn: (code?: number, reason?: string) => void) {
    this.closeFn = fn;
  }
  async receive(frame: unknown) {
    this.messageFn?.(JSON.stringify(frame));
    // Multiplexer queues frames; let the queue drain.
    await new Promise((r) => setTimeout(r, 10));
  }
  frames() {
    return this.sent.map((s) => JSON.parse(s));
  }
}

const actor = createInitialRequestor(new Request('https://example.com/'));

describe('StreamMultiplexer', () => {
  test('handshake rejection closes 4403 before accepting messages', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    const socket = new FakeSocket();
    const attached = await mux.attach(socket, actor, {
      path: '/chat',
      authorize: () => false,
    });
    expect(attached).toBeUndefined();
    expect(socket.closedWith?.code).toBe(4403);
    expect(mux.connectionCount()).toBe(0);
  });

  test('multiplexed frames: reply correlation, emit fan-out, setSession', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    mux.register('/chat/send', {
      handler: (_actor, event) => [
        setSession({ last: (event.input as any).text }),
        emit({ type: 'topic', name: 'chat' }, { broadcast: true }),
        reply({ echo: (event.input as any).text }),
      ],
    });
    const a = new FakeSocket();
    const b = new FakeSocket();
    await mux.attach(a, actor, { path: '/chat', connId: 'a', sessionId: 's-a' });
    await mux.attach(b, actor, { path: '/chat', connId: 'b', sessionId: 's-b' });

    await a.receive({ id: '1', routeKey: '/chat/send', input: { text: 'hi' } });
    const aFrames = a.frames();
    expect(aFrames.some((f) => f.type === 'reply' && f.id === '1' && f.input.echo === 'hi')).toBe(true);
    expect(b.frames().some((f) => f.type === 'emit' && f.input.broadcast === true)).toBe(true);
    expect(mux.stores.session.get('s-a')).toEqual({ last: 'hi' });
  });

  test('unknown route and oversize frame get structured error frames', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    mux.register('/chat/send', { handler: () => reply({ ok: true }) });
    const socket = new FakeSocket();
    await mux.attach(socket, actor, { path: '/chat', connId: 'a', maxFrameBytes: 10 });
    await socket.receive({ id: 'x', routeKey: '/nope', input: {} });
    expect(socket.frames()[0].error.code).toBe('VERSION_NOT_FOUND');
    await socket.receive({ id: 'y', routeKey: '/chat/send', input: { text: 'a'.repeat(50) } });
    expect(socket.frames()[1].error.code).toBe('FRAME_TOO_LARGE');
  });

  test('dedicated ACTOR_STREAM_BIDI route pins stream per connection', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    mux.register('/voice/stream', {
      signature: 'ACTOR_STREAM_BIDI',
      handler: () => reply(null),
      streamHandler: async (_actor, input) => {
        const out: any[] = [];
        for await (const msg of input as AsyncIterable<any>) {
          out.push({
            routeKey: msg.routeKey,
            payload: new Uint8Array(),
            data: { heard: msg.data?.n },
          });
          if (out.length === 1) break;
        }
        return (async function* () {
          yield* out;
        })();
      },
    });
    const socket = new FakeSocket();
    await mux.attach(socket, actor, { path: '/voice', connId: 'v1' });
    await socket.receive({ id: 'm1', routeKey: '/voice/stream', input: { n: 3 } });
    await new Promise((r) => setTimeout(r, 20));
    expect(
      socket.frames().some((f) => f.type === 'reply' && f.input?.heard === 3)
    ).toBe(true);
  });

  test('close effect closes socket; conn.close cleans connection state', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    mux.register('/chat/bye', {
      handler: () => ({ kind: 'close', code: 1000, reason: 'bye' }) as any,
    });
    const socket = new FakeSocket();
    await mux.attach(socket, actor, { path: '/chat', connId: 'a' });
    await socket.receive({ id: '1', routeKey: '/chat/bye', input: {} });
    expect(socket.closedWith).toEqual({ code: 1000, reason: 'bye' });
    await new Promise((r) => setTimeout(r, 10));
    expect(mux.connectionCount()).toBe(0);
  });
});

describe('WS runtime adapter seams', () => {
  test('Bun upgrade: origin rejection before upgrade, commit on success', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    const handler = bunUpgradeHandler(mux, {
      actorFor: () => actor,
      checkOrigin: (req) => req.headers.get('origin') === 'https://ok.example',
    });
    let upgraded = false;
    const server = {
      upgrade: () => {
        upgraded = true;
        return true;
      },
    };
    const denied = await handler(
      new Request('https://example.com/chat', {
        headers: { upgrade: 'websocket', origin: 'https://bad.example' },
      }),
      server
    );
    expect(denied?.status).toBe(403);
    expect(upgraded).toBe(false);
    const ok = await handler(
      new Request('https://example.com/chat', {
        headers: { upgrade: 'websocket', origin: 'https://ok.example' },
      }),
      server
    );
    expect(ok).toBeUndefined();
    expect(upgraded).toBe(true);
    expect(typeof bunWebSocketHandlers(mux).open).toBe('function');
  });

  test('Cloudflare upgrade: injected pair, 101, handshake gate', async () => {
    const mux = new StreamMultiplexer(fakeServer());
    const serverSocket = new FakeSocket() as any;
    serverSocket.accept = () => {};
    serverSocket.addEventListener = () => {};
    const res = await cloudflareUpgradeHandler(
      mux,
      new Request('https://example.com/chat', {
        headers: { upgrade: 'websocket' },
      }),
      {
        actorFor: () => actor,
        createPair: () => ({ client: {}, server: serverSocket }),
      }
    );
    expect(res.status).toBe(101);
    const notUpgrade = await cloudflareUpgradeHandler(
      mux,
      new Request('https://example.com/chat'),
      { actorFor: () => actor }
    );
    expect(notUpgrade.status).toBe(426);
  });
});

describe('look-again: multiplexer dispatch queue is bounded', () => {
  test('flood behind a slow handler closes 1009 at the queue cap', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const mux = new StreamMultiplexer(fakeServer());
    mux.register('/chat/send', {
      handler: async () => {
        await gate;
        return reply({ ok: true });
      },
    });
    const socket = new FakeSocket();
    await mux.attach(socket, actor, {
      path: '/chat',
      connId: 'q',
      maxQueuedMessages: 2,
    });
    void socket.receive({ id: '1', routeKey: '/chat/send', input: {} });
    void socket.receive({ id: '2', routeKey: '/chat/send', input: {} });
    void socket.receive({ id: '3', routeKey: '/chat/send', input: {} });
    expect(socket.closedWith?.code).toBe(1009);
    await new Promise((r) => setTimeout(r, 20));
    expect(mux.connectionCount()).toBe(0);
    release();
    await new Promise((r) => setTimeout(r, 20));
    expect(socket.frames()).toEqual([]);
  });
});

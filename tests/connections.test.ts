import { describe, expect, test } from 'bun:test';
import * as net from 'node:net';
import { declaredManifest, operatorConfigFromEnv } from '../src/capabilities.js';
import {
  bunTcpHost,
  bunUdpHost,
  defineConnectionEndpoint,
  denoTcpHost,
  denoUdpHost,
  nodeTcpHost,
  nodeUdpHost,
  serveTcp,
  serveUdp,
  type ConnectionHandle,
  type TcpConnectionLike,
  type TcpHostLike,
  type UdpHostLike,
  type UdpSenderLike,
} from '../src/connections/index.js';
import { close, emit, reply, setSession } from '../src/effects.js';
import { createInitialRequestor } from '../src/requestor.js';
import type { Requestor } from '../src/types.js';

const enc = new TextEncoder();
const dec = new TextDecoder();

function frame(payload: string | Uint8Array): Uint8Array {
  const bytes = typeof payload === 'string' ? enc.encode(payload) : payload;
  const out = new Uint8Array(bytes.length + 4);
  new DataView(out.buffer).setUint32(0, bytes.length, false);
  out.set(bytes, 4);
  return out;
}

function parseFrames(chunks: readonly Uint8Array[]): string[] {
  const total = chunks.reduce((n, c) => n + c.length, 0);
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  const out: string[] = [];
  let i = 0;
  while (i + 4 <= all.length) {
    const length = new DataView(all.buffer, all.byteOffset + i, 4).getUint32(0, false);
    out.push(dec.decode(all.subarray(i + 4, i + 4 + length)));
    i += 4 + length;
  }
  return out;
}

async function until(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('until() timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
}
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));

class FakeTcpConnection implements TcpConnectionLike {
  written: Uint8Array[] = [];
  ended = false;
  destroyed = false;
  paused = false;
  writeResult: boolean | void = true;
  private dataFn?: (chunk: Uint8Array) => void;
  private endFn?: () => void;
  private closeFn?: () => void;
  private errorFn?: (err: unknown) => void;
  private drainFn?: () => void;
  write(data: Uint8Array) {
    this.written.push(new Uint8Array(data));
    return this.writeResult;
  }
  end() {
    this.ended = true;
  }
  destroy() {
    this.destroyed = true;
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
  onData(fn: (chunk: Uint8Array) => void) {
    this.dataFn = fn;
  }
  onEnd(fn: () => void) {
    this.endFn = fn;
  }
  onClose(fn: () => void) {
    this.closeFn = fn;
  }
  onError(fn: (err: unknown) => void) {
    this.errorFn = fn;
  }
  onDrain(fn: () => void) {
    this.drainFn = fn;
  }
  receive(chunk: Uint8Array | string) {
    this.dataFn?.(chunk as Uint8Array);
  }
  peerEnd() {
    this.endFn?.();
  }
  peerClose() {
    this.closeFn?.();
  }
  drain() {
    this.drainFn?.();
  }
  frames(): string[] {
    return parseFrames(this.written);
  }
  text(): string {
    return this.written.map((c) => dec.decode(c)).join('');
  }
}

class FakeTcpHost implements TcpHostLike {
  listenCalls = 0;
  closed = false;
  boundPort?: number;
  private onConnection?: (conn: TcpConnectionLike) => void;
  listen(
    options: { port: number; hostname?: string },
    onConnection: (conn: TcpConnectionLike) => void,
  ) {
    this.listenCalls += 1;
    this.onConnection = onConnection;
    const port = this.boundPort ?? (options.port || 41001);
    return {
      address: { hostname: options.hostname ?? '127.0.0.1', port },
      close: async () => {
        this.closed = true;
      },
    };
  }
  connect(conn = new FakeTcpConnection()): FakeTcpConnection {
    this.onConnection!(conn);
    return conn;
  }
}

class FakeUdpHost implements UdpHostLike {
  bindCalls = 0;
  closed = false;
  boundPort?: number;
  sent: Array<{ data: Uint8Array; target: UdpSenderLike }> = [];
  private onMessage?: (
    data: Uint8Array,
    sender: UdpSenderLike,
    meta?: { truncated?: boolean },
  ) => void;
  bind(
    options: { port: number; hostname?: string },
    onMessage: (
      data: Uint8Array,
      sender: UdpSenderLike,
      meta?: { truncated?: boolean },
    ) => void,
  ) {
    this.bindCalls += 1;
    this.onMessage = onMessage;
    const port = this.boundPort ?? (options.port || 41002);
    return {
      address: { hostname: options.hostname ?? '127.0.0.1', port },
      send: async (data: Uint8Array, target: UdpSenderLike) => {
        this.sent.push({ data: new Uint8Array(data), target });
      },
      close: async () => {
        this.closed = true;
      },
    };
  }
  deliver(
    data: string | Uint8Array,
    sender: UdpSenderLike = { hostname: '127.0.0.1', port: 5000 },
    meta?: { truncated?: boolean },
  ) {
    this.onMessage!(
      typeof data === 'string' ? enc.encode(data) : data,
      sender,
      meta,
    );
  }
  sentText(): string[] {
    return this.sent.map((s) => dec.decode(s.data));
  }
}

const echoTcp = (overrides: Record<string, unknown> = {}) =>
  defineConnectionEndpoint({
    id: 'echo',
    transport: 'tcp',
    eventHandler: (_actor, event) =>
      event.kind === 'msg.received' ? reply(event.payload) : undefined,
    ...overrides,
  } as never);

const echoUdp = (overrides: Record<string, unknown> = {}) =>
  defineConnectionEndpoint({
    id: 'echo-udp',
    transport: 'udp',
    eventHandler: (_actor, event) => reply(event.payload),
    ...overrides,
  } as never);

describe('defineConnectionEndpoint declaration validation', () => {
  test('defaults are finite, resolved, and frozen', () => {
    const ep = echoTcp();
    expect(ep.framing).toBe('length-prefixed');
    expect(ep.routeKey).toBe('/echo');
    expect(ep.maxMessageBytes).toBe(64 * 1024);
    expect(ep.maxReplyBytes).toBe(64 * 1024);
    expect(Object.isFrozen(ep)).toBe(true);
    const udp = echoUdp();
    expect(udp.framing).toBeNull();
    expect(udp.maxDatagramBytes).toBe(8 * 1024);
    expect(udp.maxReplyBytes).toBe(8 * 1024);
  });

  test('invalid declarations fail at declaration time', () => {
    const handler = () => undefined;
    expect(() =>
      defineConnectionEndpoint({ id: '', transport: 'tcp', eventHandler: handler }),
    ).toThrow(/id/);
    expect(() =>
      defineConnectionEndpoint({
        id: 'x',
        transport: 'udp',
        framing: 'length-prefixed',
        eventHandler: handler,
      } as never),
    ).toThrow(/framing is TCP only/);
    expect(() =>
      defineConnectionEndpoint({
        id: 'x',
        transport: 'udp',
        maxDatagramBytes: 70000,
        eventHandler: handler,
      }),
    ).toThrow(/at most 65507/);
    expect(() =>
      defineConnectionEndpoint({
        id: 'x',
        transport: 'tcp',
        maxMessageBytes: 0,
        eventHandler: handler,
      }),
    ).toThrow(/positive integer/);
    expect(() =>
      defineConnectionEndpoint({
        id: 'x',
        transport: 'tcp',
        maxMessageBytes: 1000,
        maxBufferedBytes: 100,
        eventHandler: handler,
      }),
    ).toThrow(/maxBufferedBytes/);
    expect(() =>
      defineConnectionEndpoint({ id: 'x', transport: 'tcp' } as never),
    ).toThrow(/exactly one/);
    expect(() =>
      defineConnectionEndpoint({
        id: 'x',
        transport: 'udp',
        streamHandler: async function* () {},
      } as never),
    ).toThrow(/TCP only/);
    expect(() =>
      defineConnectionEndpoint({
        id: 'x',
        transport: 'tcp',
        actor: createInitialRequestor(new Request('https://example.com/')),
        actorFor: () => createInitialRequestor(new Request('https://example.com/')),
        eventHandler: handler,
      }),
    ).toThrow(/mutually exclusive/);
  });

  test('a visitor actor carrying roles is refused', () => {
    const visitor = {
      ...createInitialRequestor(new Request('https://example.com/')),
      roles: ['admin'],
    } as Requestor;
    expect(() =>
      defineConnectionEndpoint({
        id: 'x',
        transport: 'tcp',
        actor: visitor,
        eventHandler: () => undefined,
      }),
    ).toThrow(/visitor/);
  });
});

describe('TCP shell over a fake host', () => {
  test('framed echo: split chunks, pipelining, ordering, open/close events', async () => {
    const kinds: string[] = [];
    const ep = defineConnectionEndpoint({
      id: 'ordered',
      transport: 'tcp',
      eventHandler: async (_actor, event) => {
        kinds.push(event.kind);
        if (event.kind !== 'msg.received') return undefined;
        const text = dec.decode(event.payload);
        // First message is slowest; replies must still be in order.
        await tick(text === 'first' ? 30 : 1);
        return reply(text.toUpperCase());
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, hostname: '127.0.0.1', host });
    expect(handle.port).toBe(41001);
    const conn = host.connect();
    const first = frame('first');
    conn.receive(first.subarray(0, 3));
    conn.receive(first.subarray(3));
    conn.receive(frame('second'));
    await until(() => conn.frames().length === 2);
    expect(conn.frames()).toEqual(['FIRST', 'SECOND']);
    conn.peerEnd();
    await until(() => conn.ended);
    expect(kinds).toEqual(['conn.open', 'msg.received', 'msg.received', 'conn.close']);
    expect(handle.stats().messages).toBe(2);
    expect(handle.stats().replies).toBe(2);
    await handle.close();
    expect(host.closed).toBe(true);
  });

  test('line-delimited framing with CRLF and empty lines', async () => {
    const host = new FakeTcpHost();
    const handle = await serveTcp(echoTcp({ framing: 'line-delimited' }), {
      port: 0,
      host,
    });
    const conn = host.connect();
    conn.receive(enc.encode('hello\r\n\nwor'));
    await until(() => conn.text() === 'hello\n\n');
    conn.receive(enc.encode('ld\n'));
    await until(() => conn.text() === 'hello\n\nworld\n');
    conn.peerEnd();
    await handle.close();
  });

  test('oversize framed message closes without dispatch; partial frame discarded', async () => {
    let messages = 0;
    const ep = defineConnectionEndpoint({
      id: 'small',
      transport: 'tcp',
      maxMessageBytes: 4,
      eventHandler: (_a, event) => {
        if (event.kind === 'msg.received') messages += 1;
        return undefined;
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const conn = host.connect();
    await tick();
    conn.receive(frame('too-long'));
    await until(() => conn.destroyed);
    expect(messages).toBe(0);
    expect(handle.stats().oversize).toBe(1);

    const conn2 = host.connect();
    await tick();
    conn2.receive(frame('ok').subarray(0, 5)); // partial
    conn2.peerEnd();
    await until(() => conn2.ended);
    expect(messages).toBe(0);
    expect(handle.stats().partialDiscarded).toBe(1);
    await handle.close();
  });

  test('inbound buffer cap fails closed on pipelining beyond the bound', async () => {
    const host = new FakeTcpHost();
    const handle = await serveTcp(
      echoTcp({ maxMessageBytes: 64, maxBufferedBytes: 128 }),
      { port: 0, host },
    );
    const conn = host.connect();
    await tick();
    conn.receive(new Uint8Array(200));
    await until(() => conn.destroyed);
    expect(handle.stats().oversize).toBe(1);
    await handle.close();
  });

  test('authorize deny at open and per-message; handler never runs', async () => {
    let handled = 0;
    const ep = defineConnectionEndpoint({
      id: 'guarded',
      transport: 'tcp',
      authorize: (_actor, event) => event.kind !== 'conn.open',
      eventHandler: () => {
        handled += 1;
        return undefined;
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const conn = host.connect();
    await until(() => conn.destroyed);
    expect(handled).toBe(0);
    expect(handle.stats().denied).toBe(1);
    await handle.close();

    const ep2 = defineConnectionEndpoint({
      id: 'guarded2',
      transport: 'tcp',
      authorize: (_actor, event) =>
        event.kind !== 'msg.received' ||
        dec.decode(event.payload) !== 'secret',
      eventHandler: (_a, event) =>
        event.kind === 'msg.received' ? reply(event.payload) : undefined,
    });
    const host2 = new FakeTcpHost();
    const handle2 = await serveTcp(ep2, { port: 0, host: host2 });
    const conn2 = host2.connect();
    conn2.receive(frame('secret'));
    await until(() => conn2.destroyed);
    expect(conn2.frames()).toEqual([]);
    await handle2.close();
  });

  test('handler throw and invalid effects close with no error payload reflected', async () => {
    const host = new FakeTcpHost();
    const handle = await serveTcp(
      defineConnectionEndpoint({
        id: 'boom',
        transport: 'tcp',
        eventHandler: (_a, event) => {
          if (event.kind === 'msg.received') throw new Error('secret stack detail');
          return undefined;
        },
      }),
      { port: 0, host },
    );
    const conn = host.connect();
    conn.receive(frame('x'));
    await until(() => conn.destroyed);
    expect(conn.written).toEqual([]);
    expect(handle.stats().handlerErrors).toBe(1);
    await handle.close();
  });

  test('effect batch is atomic: undeliverable/oversize part applies nothing', async () => {
    const host = new FakeTcpHost();
    const handle = await serveTcp(
      defineConnectionEndpoint({
        id: 'atomic',
        transport: 'tcp',
        maxMessageBytes: 16,
        maxReplyBytes: 16,
        eventHandler: (_a, event) => {
          if (event.kind !== 'msg.received') return undefined;
          const text = dec.decode(event.payload);
          if (text === 'oversize') {
            return [emit({ type: 'topic', name: 'all' }, 'hi'), reply('x'.repeat(64))];
          }
          if (text === 'unknown') {
            return [reply('ok'), emit({ type: 'connection', id: 'nope' }, 'hi')];
          }
          return reply(text);
        },
      }),
      { port: 0, host },
    );
    const listener = host.connect();
    const actorConn = host.connect();
    await tick();
    actorConn.receive(frame('oversize'));
    await until(() => actorConn.destroyed);
    expect(listener.frames()).toEqual([]); // emit never applied
    const actor2 = host.connect();
    await tick();
    actor2.receive(frame('unknown'));
    await until(() => actor2.destroyed);
    expect(actor2.frames()).toEqual([]); // reply never applied
    expect(handle.stats().invalidEffects).toBe(2);
    await handle.close();
  });

  test('multiple replies and effects after close are invalid batches', async () => {
    const host = new FakeTcpHost();
    const handle = await serveTcp(
      defineConnectionEndpoint({
        id: 'multi',
        transport: 'tcp',
        eventHandler: (_a, event) =>
          event.kind === 'msg.received' ? [reply('a'), reply('b')] : undefined,
      }),
      { port: 0, host },
    );
    const conn = host.connect();
    conn.receive(frame('x'));
    await until(() => conn.destroyed);
    expect(conn.frames()).toEqual([]);
    await handle.close();
  });

  test('close effect applies after reply; pipelined remainder discarded', async () => {
    const host = new FakeTcpHost();
    const handle = await serveTcp(
      defineConnectionEndpoint({
        id: 'closer',
        transport: 'tcp',
        eventHandler: (_a, event) =>
          event.kind === 'msg.received'
            ? [reply('bye'), close(1000, 'done')]
            : undefined,
      }),
      { port: 0, host },
    );
    const conn = host.connect();
    const both = new Uint8Array(frame('one').length + frame('two').length);
    both.set(frame('one'), 0);
    both.set(frame('two'), frame('one').length);
    conn.receive(both);
    await until(() => conn.ended);
    expect(conn.frames()).toEqual(['bye']);
    expect(handle.stats().dropped).toBe(1);
    await handle.close();
  });

  test('setSession is visible on the connection; emit reaches topic/session/connection', async () => {
    const host = new FakeTcpHost();
    const handle = await serveTcp(
      defineConnectionEndpoint({
        id: 'sessiony',
        transport: 'tcp',
        eventHandler: (_a, event, ctx) => {
          if (event.kind !== 'msg.received') return undefined;
          const text = dec.decode(event.payload);
          if (text === 'set') return [setSession({ name: 'ada' }), reply('set')];
          if (text === 'get') return reply(String(ctx.session.get('name')));
          if (text === 'shout') {
            return [
              emit({ type: 'topic', name: 'all' }, 'news'),
              emit({ type: 'session', id: ctx.session.id() }, 'me'),
              emit({ type: 'connection', id: ctx.conn.id() }, 'direct'),
              reply('shouted'),
            ];
          }
          return undefined;
        },
      }),
      { port: 0, host },
    );
    const a = host.connect();
    const b = host.connect();
    await tick();
    a.receive(frame('set'));
    await until(() => a.frames().includes('set'));
    a.receive(frame('get'));
    await until(() => a.frames().includes('ada'));
    a.receive(frame('shout'));
    await until(() => a.frames().includes('shouted'));
    expect(a.frames()).toContain('news');
    expect(a.frames()).toContain('me');
    expect(a.frames()).toContain('direct');
    expect(b.frames()).toEqual(['news']);
    await handle.close();
  });

  test('actor snapshot is frozen; env is the explicit value only', async () => {
    const seen: Array<{ actor: Requestor; env: unknown }> = [];
    const mutableActor = {
      ...createInitialRequestor(new Request('https://example.com/')),
      user: { id: 'u1' },
      roles: ['reader'],
    } as unknown as Requestor;
    const env: Record<string, unknown> = { stage: 'test' };
    const ep = defineConnectionEndpoint({
      id: 'actorful',
      transport: 'tcp',
      actorFor: () => mutableActor,
      eventHandler: (actor, event, ctx) => {
        if (event.kind === 'msg.received') {
          seen.push({ actor, env: ctx.env });
          return reply('ok');
        }
        return undefined;
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host, env });
    env.stage = 'mutated';
    const conn = host.connect();
    await tick(); // conn.open resolves + freezes the actor snapshot
    (mutableActor.roles as string[]).push('admin');
    conn.receive(frame('x'));
    await until(() => conn.frames().length === 1);
    expect(seen[0].actor.roles).toEqual(['reader']);
    expect(Object.isFrozen(seen[0].actor)).toBe(true);
    expect(seen[0].env).toEqual({ stage: 'test' });
    expect(Object.isFrozen(seen[0].env as object)).toBe(true);
    await handle.close();
  });

  test('actorFor returning a visitor with roles, or throwing, closes', async () => {
    for (const actorFor of [
      () =>
        ({
          ...createInitialRequestor(new Request('https://example.com/')),
          roles: ['admin'],
        }) as Requestor,
      () => {
        throw new Error('nope');
      },
    ]) {
      const host = new FakeTcpHost();
      const handle = await serveTcp(
        defineConnectionEndpoint({
          id: 'bad-actor',
          transport: 'tcp',
          actorFor,
          eventHandler: () => reply('never'),
        }),
        { port: 0, host },
      );
      const conn = host.connect();
      await until(() => conn.destroyed);
      expect(conn.frames()).toEqual([]);
      await handle.close();
    }
  });

  test('maxConnections sheds excess accepts explicitly', async () => {
    const host = new FakeTcpHost();
    const handle = await serveTcp(echoTcp({ maxConnections: 1 }), {
      port: 0,
      host,
    });
    const first = host.connect();
    await tick();
    const second = host.connect();
    expect(second.destroyed).toBe(true);
    expect(handle.stats().rejected).toBe(1);
    first.peerEnd();
    await handle.close();
  });

  test('double-serve refused; close is idempotent; re-serve after close works', async () => {
    const ep = echoTcp();
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    await expect(serveTcp(ep, { port: 0, host: new FakeTcpHost() })).rejects.toThrow(
      /already being served/,
    );
    await handle.close();
    await handle.close();
    const handle2 = await serveTcp(ep, { port: 0, host: new FakeTcpHost() });
    await handle2.close();
  });

  test('close drains in-flight handler, then releases', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const ep = defineConnectionEndpoint({
      id: 'slow',
      transport: 'tcp',
      eventHandler: async (_a, event) => {
        if (event.kind !== 'msg.received') return undefined;
        await gate;
        return reply('done');
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const conn = host.connect();
    conn.receive(frame('x'));
    await tick(20);
    let closed = false;
    const closing = handle.close().then(() => {
      closed = true;
    });
    await tick(20);
    expect(closed).toBe(false);
    release();
    await closing;
    expect(conn.frames()).toEqual(['done']);
  });

  test('close drain timeout destroys stuck connections and still resolves', async () => {
    const ep = defineConnectionEndpoint({
      id: 'stuck',
      transport: 'tcp',
      eventHandler: async (_a, event) => {
        if (event.kind !== 'msg.received') return undefined;
        await new Promise(() => {});
        return reply('never');
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host, drainTimeoutMs: 30 });
    const conn = host.connect();
    conn.receive(frame('x'));
    await tick(20);
    await handle.close();
    expect(conn.destroyed).toBe(true);
  });

  test('lying/misshapen hosts fail closed at startup or accept', async () => {
    const lying = new FakeTcpHost();
    lying.boundPort = 9999;
    await expect(serveTcp(echoTcp(), { port: 1234, host: lying })).rejects.toThrow(
      /lying host/,
    );
    await expect(
      serveTcp(echoTcp(), { port: 0, host: {} as never }),
    ).rejects.toThrow(/shape mismatch/);

    const host = new FakeTcpHost();
    const handle = await serveTcp(echoTcp(), { port: 0, host });
    const bogus = { destroy() { this.destroyed = true; }, destroyed: false };
    host.connect(bogus as never);
    expect(bogus.destroyed).toBe(true);
    expect(handle.stats().rejected).toBe(1);
    const conn = host.connect();
    await tick();
    conn.receive('not-bytes');
    await until(() => conn.destroyed);
    await handle.close();
  });

  test('write returning false without onDrain fails the connection, not unbounded buffering', async () => {
    const host = new FakeTcpHost();
    const handle = await serveTcp(echoTcp(), { port: 0, host });
    const conn = host.connect();
    conn.writeResult = false;
    (conn as { onDrain?: unknown }).onDrain = undefined;
    // Re-register: shell captured onDrain at accept; simulate a host that
    // never had one by connecting a fresh minimal connection instead.
    const minimal = new FakeTcpConnection();
    minimal.writeResult = false;
    delete (minimal as { onDrain?: unknown }).onDrain;
    // The class method lives on the prototype; shadow with undefined via
    // a wrapper object the validator reads directly.
    const wrapper: TcpConnectionLike = {
      write: (d) => minimal.write(d),
      end: () => minimal.end(),
      destroy: () => minimal.destroy(),
      onData: (fn) => minimal.onData(fn),
      onEnd: (fn) => minimal.onEnd(fn),
      onClose: (fn) => minimal.onClose(fn),
    };
    host.connect(wrapper);
    await tick();
    minimal.receive(frame('x'));
    await until(() => minimal.destroyed);
    conn.peerEnd();
    await handle.close();
  });

  test('manifest reconciliation happens before bind', async () => {
    const host = new FakeTcpHost();
    await expect(
      serveTcp(echoTcp(), {
        port: 0,
        host,
        manifest: declaredManifest('node'),
        operator: operatorConfigFromEnv({ ENDGO_TRANSPORTS: 'http1' }),
      }),
    ).rejects.toThrow(/ENDGO_TRANSPORTS/);
    expect(host.listenCalls).toBe(0);

    await expect(
      serveTcp(echoTcp(), {
        port: 0,
        host: new FakeTcpHost(),
        operator: operatorConfigFromEnv({ ENDGO_TRANSPORTS: 'tcp' }),
      }),
    ).rejects.toThrow(/needs a manifest/);

    await expect(
      serveTcp(echoTcp({ require: ['trailers'] }), {
        port: 0,
        host: new FakeTcpHost(),
      }),
    ).rejects.toThrow(/no manifest/);

    // Cloudflare TCP is manifest 'none' (beta platform path, no
    // shell): reconciliation refuses before bind, even with a host.
    const cfHost = new FakeTcpHost();
    await expect(
      serveTcp(echoTcp(), {
        port: 0,
        host: cfHost,
        manifest: declaredManifest('cloudflare-workers'),
      }),
    ).rejects.toThrow(/does not provide/);
    expect(cfHost.listenCalls).toBe(0);

    // Beta satisfaction is recorded on the handle.
    const betaManifest = declaredManifest('node');
    const betaHandle = await serveTcp(echoTcp(), {
      port: 0,
      host: new FakeTcpHost(),
      manifest: {
        ...betaManifest,
        transports: { ...betaManifest.transports, tcp: 'beta' as const },
      },
    });
    expect(betaHandle.decisions.join(' ')).toContain('beta');
    await betaHandle.close();
  });

  test('streamHandler pins per connection with ordered output', async () => {
    const ep = defineConnectionEndpoint({
      id: 'streamy',
      transport: 'tcp',
      streamHandler: async function* (_actor, input) {
        for await (const message of input as AsyncIterable<{ payload: Uint8Array }>) {
          yield {
            routeKey: '/streamy',
            payload: enc.encode(dec.decode(message.payload).toUpperCase()),
          };
        }
      } as never,
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const conn = host.connect();
    conn.receive(frame('a'));
    conn.receive(frame('b'));
    await until(() => conn.frames().length === 2);
    expect(conn.frames()).toEqual(['A', 'B']);
    conn.peerEnd();
    await until(() => conn.ended);
    await handle.close();
  });

  test('real loopback via auto-resolved Bun host', async () => {
    const handle = await serveTcp(echoTcp(), { port: 0, hostname: '127.0.0.1' });
    try {
      const received: Uint8Array[] = [];
      const client = await Bun.connect({
        hostname: '127.0.0.1',
        port: handle.port,
        socket: {
          data(_socket, data) {
            received.push(new Uint8Array(data));
          },
          open(socket) {
            socket.write(frame('ping'));
          },
        },
      });
      await until(() => parseFrames(received).length === 1);
      expect(parseFrames(received)).toEqual(['ping']);
      client.end();
    } finally {
      await handle.close();
    }
  });

  test('real loopback via node:net host adapter', async () => {
    const handle = await serveTcp(echoTcp(), {
      port: 0,
      hostname: '127.0.0.1',
      host: nodeTcpHost(net),
    });
    try {
      const received: Uint8Array[] = [];
      const client = net.createConnection(handle.port, '127.0.0.1');
      client.on('data', (data) => received.push(new Uint8Array(data)));
      await new Promise<void>((resolve) => client.once('connect', resolve));
      client.write(frame('node-ping'));
      await until(() => parseFrames(received).length === 1);
      expect(parseFrames(received)).toEqual(['node-ping']);
      client.end();
    } finally {
      await handle.close();
    }
  });
});

describe('UDP shell over a fake host', () => {
  test('echo replies only to the sender, in arrival order', async () => {
    const ep = defineConnectionEndpoint({
      id: 'udp-ordered',
      transport: 'udp',
      eventHandler: async (_a, event) => {
        const text = dec.decode(event.payload);
        await tick(text === 'first' ? 25 : 1);
        return reply(text.toUpperCase());
      },
    });
    const host = new FakeUdpHost();
    const handle = await serveUdp(ep, { port: 0, hostname: '127.0.0.1', host });
    host.deliver('first', { hostname: '127.0.0.1', port: 5001 });
    host.deliver('second', { hostname: '127.0.0.1', port: 5002 });
    await until(() => host.sent.length === 2);
    expect(host.sentText()).toEqual(['FIRST', 'SECOND']);
    expect(host.sent[0].target.port).toBe(5001);
    expect(host.sent[1].target.port).toBe(5002);
    await handle.close();
    await handle.close();
    expect(host.closed).toBe(true);
  });

  test('oversize/truncated/invalid datagrams drop with telemetry, no reply', async () => {
    const records: string[] = [];
    const host = new FakeUdpHost();
    const handle = await serveUdp(echoUdp({ maxDatagramBytes: 4 }), {
      port: 0,
      host,
      onTelemetry: (r) => records.push(`${r.outcome}:${r.code ?? ''}`),
    });
    host.deliver('too-long');
    host.deliver('ok', { hostname: '127.0.0.1', port: 5000 }, { truncated: true });
    host.deliver('ok', { hostname: '', port: 0 });
    host.deliver('ok');
    await until(() => host.sent.length === 1);
    expect(host.sentText()).toEqual(['ok']);
    expect(handle.stats().oversize).toBe(2);
    expect(handle.stats().dropped).toBe(3);
    expect(records).toContain('oversize:DATAGRAM_TOO_LARGE');
    expect(records).toContain('oversize:DATAGRAM_TRUNCATED');
    await handle.close();
  });

  test('deny, handler throw, close effect, oversize reply: drop, never reflect', async () => {
    const host = new FakeUdpHost();
    const handle = await serveUdp(
      defineConnectionEndpoint({
        id: 'udp-errors',
        transport: 'udp',
        maxDatagramBytes: 16,
        maxReplyBytes: 16,
        authorize: (_a, event) => dec.decode(event.payload) !== 'denied',
        eventHandler: (_a, event) => {
          const text = dec.decode(event.payload);
          if (text === 'boom') throw new Error('secret');
          if (text === 'close') return close(1000);
          if (text === 'big') {
            return [emit({ type: 'topic', name: 'all' }, 'hi'), reply('x'.repeat(64))];
          }
          return reply(text);
        },
      }),
      { port: 0, host },
    );
    for (const text of ['denied', 'boom', 'close', 'big', 'fine']) {
      host.deliver(text);
    }
    await until(() => host.sent.length === 1);
    await tick(20);
    expect(host.sentText()).toEqual(['fine']);
    expect(handle.stats().denied).toBe(1);
    expect(handle.stats().handlerErrors).toBe(1);
    expect(handle.stats().invalidEffects).toBe(2);
    await handle.close();
  });

  test('queue bound drops explicitly under a blocked handler', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const ep = defineConnectionEndpoint({
      id: 'udp-queue',
      transport: 'udp',
      streamPolicy: { mode: 'multiplex', maxInFlight: 1 },
      eventHandler: async (_a, event) => {
        await gate;
        return reply(event.payload);
      },
    });
    const host = new FakeUdpHost();
    const handle = await serveUdp(ep, { port: 0, host });
    host.deliver('a');
    host.deliver('b');
    host.deliver('c');
    await tick(20);
    expect(handle.stats().dropped).toBe(1);
    release();
    await until(() => host.sent.length === 2);
    expect(host.sentText()).toEqual(['a', 'b']);
    await handle.close();
  });

  test('sender session affinity: setSession persists per sender, evicts oldest', async () => {
    const ep = defineConnectionEndpoint({
      id: 'udp-session',
      transport: 'udp',
      sessionAffinity: 'sender',
      maxSessions: 2,
      eventHandler: (_a, event, ctx) => {
        const text = dec.decode(event.payload);
        if (text.startsWith('set:')) {
          return [setSession({ name: text.slice(4) }), reply('set')];
        }
        return reply(String(ctx.session.get('name') ?? 'none'));
      },
    });
    const host = new FakeUdpHost();
    const handle = await serveUdp(ep, { port: 0, host });
    const a = { hostname: '127.0.0.1', port: 6001 };
    const b = { hostname: '127.0.0.1', port: 6002 };
    const c = { hostname: '127.0.0.1', port: 6003 };
    host.deliver('set:ada', a);
    await until(() => host.sent.length === 1);
    host.deliver('get', a);
    host.deliver('get', b);
    await until(() => host.sent.length === 3);
    expect(host.sentText()).toEqual(['set', 'ada', 'none']);
    host.deliver('get', c); // evicts a (oldest)
    await until(() => host.sent.length === 4);
    host.deliver('get', a);
    await until(() => host.sent.length === 5);
    expect(host.sentText()[4]).toBe('none');
    expect(handle.connectionCount()).toBe(2);
    await handle.close();
  });

  test('emit needs a known sender session; topic fans out to known senders', async () => {
    const ep = defineConnectionEndpoint({
      id: 'udp-emit',
      transport: 'udp',
      sessionAffinity: 'sender',
      eventHandler: (_a, event, ctx) => {
        const text = dec.decode(event.payload);
        if (text === 'shout') {
          return [emit({ type: 'topic', name: 'all' }, 'news'), reply('ok')];
        }
        if (text === 'self') {
          return [emit({ type: 'session', id: ctx.session.id() }, 'me'), reply('ok')];
        }
        if (text === 'unknown') {
          return [reply('ok'), emit({ type: 'session', id: 'nope' }, 'hi')];
        }
        return reply(text);
      },
    });
    const host = new FakeUdpHost();
    const handle = await serveUdp(ep, { port: 0, host });
    host.deliver('hello', { hostname: '127.0.0.1', port: 7001 });
    host.deliver('hello', { hostname: '127.0.0.1', port: 7002 });
    await until(() => host.sent.length === 2);
    host.deliver('shout', { hostname: '127.0.0.1', port: 7001 });
    await until(() => host.sent.length === 5);
    expect(host.sentText().filter((t) => t === 'news')).toHaveLength(2);
    host.deliver('unknown', { hostname: '127.0.0.1', port: 7001 });
    await tick(30);
    // Atomic: the reply in the invalid batch was not sent either.
    expect(host.sent.length).toBe(5);
    await handle.close();
  });

  test('manifest gate, lying host, double-serve', async () => {
    const host = new FakeUdpHost();
    await expect(
      serveUdp(echoUdp(), {
        port: 0,
        host,
        manifest: declaredManifest('cloudflare-workers'),
      }),
    ).rejects.toThrow(/does not provide/);
    expect(host.bindCalls).toBe(0);

    const lying = new FakeUdpHost();
    lying.boundPort = 9998;
    await expect(serveUdp(echoUdp(), { port: 1235, host: lying })).rejects.toThrow(
      /lying host/,
    );

    const ep = echoUdp();
    const handle: ConnectionHandle = await serveUdp(ep, {
      port: 0,
      host: new FakeUdpHost(),
    });
    await expect(serveUdp(ep, { port: 0, host: new FakeUdpHost() })).rejects.toThrow(
      /already being served/,
    );
    await handle.close();
  });
});

describe('platform host factories over fake platform globals', () => {
  test('nodeUdpHost adapts a fake dgram module', async () => {
    const listeners = new Map<string, (...args: never[]) => void>();
    const sent: unknown[] = [];
    const fakeSocket = {
      bind: (_port: number, _host: string, cb: () => void) => cb(),
      send: (data: Uint8Array, port: number, address: string, cb: (e: Error | null) => void) => {
        sent.push([dec.decode(data), port, address]);
        cb(null);
      },
      close: (cb?: () => void) => cb?.(),
      address: () => ({ address: '127.0.0.1', port: 42001, family: 'IPv4' }),
      on: (event: string, fn: (...args: never[]) => void) => {
        listeners.set(event, fn);
      },
    };
    const handle = await serveUdp(echoUdp(), {
      port: 0,
      hostname: '127.0.0.1',
      host: nodeUdpHost({ createSocket: () => fakeSocket }),
    });
    expect(handle.port).toBe(42001);
    listeners.get('message')!(enc.encode('ping') as never, {
      address: '127.0.0.1',
      port: 5000,
    } as never);
    await until(() => sent.length === 1);
    expect(sent).toEqual([['PING'.toLowerCase(), 5000, '127.0.0.1']]);
    await handle.close();
  });

  test('bunTcpHost routes handlers and flushes partial writes on drain', async () => {
    let handlers: Record<string, (...args: never[]) => void> = {};
    const socket = {
      data: undefined as unknown,
      written: [] as Uint8Array[],
      writeBudget: 3,
      write(data: Uint8Array) {
        // Budget is total bytes accepted before drain, like a full
        // host buffer: further writes accept 0 until drain.
        const n = Math.min(this.writeBudget, data.length);
        this.writeBudget -= n;
        this.written.push(new Uint8Array(data.subarray(0, n)));
        return n;
      },
      end() {},
      terminate() {},
      pause() {},
      resume() {},
    };
    const fakeBun = {
      listen: (options: { socket: typeof handlers }) => {
        handlers = options.socket;
        return { port: 42002, hostname: '127.0.0.1', stop: () => {} };
      },
      udpSocket: async () => {
        throw new Error('unused');
      },
    };
    const handle = await serveTcp(echoTcp(), {
      port: 0,
      hostname: '127.0.0.1',
      host: bunTcpHost(fakeBun),
    });
    handlers.open(socket as never);
    await tick();
    handlers.data(socket as never, frame('hello') as never);
    await tick(20);
    // Partial write: only the budget went out; drain flushes the rest.
    expect(socket.written.reduce((n, c) => n + c.length, 0)).toBe(3);
    socket.writeBudget = 100;
    handlers.drain(socket as never);
    await tick(20);
    expect(parseFrames(socket.written)).toEqual(['hello']);
    handlers.close(socket as never);
    await handle.close();
  });

  test('bunUdpHost surfaces truncated datagrams and send failure', async () => {
    let handlers: Record<string, (...args: never[]) => void> = {};
    const fakeBun = {
      listen: () => {
        throw new Error('unused');
      },
      udpSocket: async (options: { socket: typeof handlers }) => {
        handlers = options.socket;
        return {
          port: 42003,
          hostname: '127.0.0.1',
          send: () => false,
          close: () => {},
        };
      },
    };
    const handle = await serveUdp(echoUdp(), {
      port: 0,
      hostname: '127.0.0.1',
      host: bunUdpHost(fakeBun),
    });
    const fakeSocket = {};
    handlers.data(
      fakeSocket as never,
      enc.encode('partial') as never,
      5000 as never,
      '127.0.0.1' as never,
      { truncated: true } as never,
    );
    await tick(20);
    expect(handle.stats().oversize).toBe(1);
    handlers.data(
      fakeSocket as never,
      enc.encode('ping') as never,
      5000 as never,
      '127.0.0.1' as never,
      { truncated: false } as never,
    );
    await tick(20);
    // Send reported failure: counted as dropped, not silently ok.
    expect(handle.stats().dropped).toBeGreaterThanOrEqual(1);
    await handle.close();
  });

  test('denoTcpHost accepts, reads, writes; denoUdpHost fails closed without unstable API', async () => {
    const inbound: Array<Uint8Array | null> = [frame('deno-ping'), null];
    const written: Uint8Array[] = [];
    let accepted = false;
    const fakeConn = {
      read: async (buffer: Uint8Array) => {
        const next = inbound.shift();
        if (next === null || next === undefined) return null;
        buffer.set(next);
        return next.length;
      },
      write: async (data: Uint8Array) => {
        written.push(new Uint8Array(data));
        return data.length;
      },
      close: () => {},
      closeWrite: async () => {},
    };
    const fakeDeno = {
      listen: () => ({
        addr: { hostname: '127.0.0.1', port: 42004, transport: 'tcp' },
        accept: async () => {
          if (accepted) await new Promise(() => {});
          accepted = true;
          return fakeConn;
        },
        close: () => {},
      }),
    };
    const handle = await serveTcp(echoTcp(), {
      port: 0,
      hostname: '127.0.0.1',
      host: denoTcpHost(fakeDeno),
    });
    await until(() => parseFrames(written).length === 1);
    expect(parseFrames(written)).toEqual(['deno-ping']);
    await handle.close();

    const udpHandle = serveUdp(echoUdp(), {
      port: 0,
      host: denoUdpHost(fakeDeno),
    });
    await expect(udpHandle).rejects.toThrow(/--unstable-net/);
  });

  test('misshapen platform globals are rejected by the factories', () => {
    expect(() => bunTcpHost({})).toThrow(/shape mismatch/);
    expect(() => denoTcpHost({})).toThrow(/shape mismatch/);
    expect(() => nodeTcpHost({})).toThrow(/shape mismatch/);
    expect(() => nodeUdpHost({})).toThrow(/shape mismatch/);
  });
});

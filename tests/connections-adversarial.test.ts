import { describe, expect, test } from 'bun:test';
import * as net from 'node:net';
import {
  bunTcpHost,
  defineConnectionEndpoint,
  nodeTcpHost,
  serveTcp,
  serveUdp,
  type TcpConnectionLike,
  type TcpHostLike,
  type UdpHostLike,
  type UdpSenderLike,
} from '../src/connections/index.js';
import { close as closeEffect, emit, reply } from '../src/effects.js';
import { createInitialRequestor } from '../src/requestor.js';
import type { Requestor } from '../src/types.js';

const enc = new TextEncoder();
const dec = new TextDecoder();
const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms));
async function until(fn: () => boolean, timeoutMs = 2000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('until() timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
}
function frame(payload: string): Uint8Array {
  const bytes = enc.encode(payload);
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

class FakeConn implements TcpConnectionLike {
  written: Uint8Array[] = [];
  ended = false;
  destroyed = false;
  failWrites = false;
  writeGate?: Promise<void>;
  private dataFn?: (chunk: Uint8Array) => void;
  private endFn?: () => void;
  private closeFn?: () => void;
  write(data: Uint8Array) {
    if (this.failWrites) throw new Error('write exploded');
    this.written.push(new Uint8Array(data));
    if (this.writeGate) return this.writeGate.then(() => true);
    return true;
  }
  end() {
    this.ended = true;
  }
  destroy() {
    this.destroyed = true;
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
  receive(chunk: Uint8Array) {
    this.dataFn?.(chunk);
  }
  peerEnd() {
    this.endFn?.();
  }
  peerClose() {
    this.closeFn?.();
  }
  frames(): string[] {
    return parseFrames(this.written);
  }
}

class FakeTcpHost implements TcpHostLike {
  closed = false;
  boundPort?: number;
  boundHostname?: string;
  hangClose = false;
  onListenConnect?: FakeConn;
  private onConnection?: (conn: TcpConnectionLike) => void;
  listen(
    options: { port: number; hostname?: string },
    onConnection: (conn: TcpConnectionLike) => void,
  ) {
    this.onConnection = onConnection;
    if (this.onListenConnect) onConnection(this.onListenConnect);
    return {
      address: {
        hostname: this.boundHostname ?? options.hostname ?? '127.0.0.1',
        port: this.boundPort ?? (options.port || 41001),
      },
      close: async () => {
        this.closed = true;
        if (this.hangClose) await new Promise(() => {});
      },
    };
  }
  connect(conn = new FakeConn()): FakeConn {
    this.onConnection!(conn);
    return conn;
  }
}

class FakeUdpHost implements UdpHostLike {
  closed = false;
  boundPort?: number;
  boundHostname?: string;
  hangClose = false;
  onBindDeliver?: { data: string; sender: UdpSenderLike };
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
    this.onMessage = onMessage;
    if (this.onBindDeliver) {
      onMessage(enc.encode(this.onBindDeliver.data), this.onBindDeliver.sender);
    }
    return {
      address: {
        hostname: this.boundHostname ?? options.hostname ?? '127.0.0.1',
        port: this.boundPort ?? (options.port || 41002),
      },
      send: async (data: Uint8Array, target: UdpSenderLike) => {
        this.sent.push({ data: new Uint8Array(data), target });
      },
      close: async () => {
        this.closed = true;
        if (this.hangClose) await new Promise(() => {});
      },
    };
  }
  deliver(data: string, sender: UdpSenderLike = { hostname: '127.0.0.1', port: 5000 }) {
    this.onMessage!(enc.encode(data), sender);
  }
  sentText(): string[] {
    return this.sent.map((s) => dec.decode(s.data));
  }
}

const echoTcp = (overrides: Record<string, unknown> = {}) =>
  defineConnectionEndpoint({
    id: 'echo',
    transport: 'tcp',
    eventHandler: (_a, event) =>
      event.kind === 'msg.received' ? reply(event.payload) : undefined,
    ...overrides,
  } as never);
const echoUdp = (overrides: Record<string, unknown> = {}) =>
  defineConnectionEndpoint({
    id: 'echo-udp',
    transport: 'udp',
    eventHandler: (_a, event) => reply(event.payload),
    ...overrides,
  } as never);

describe('finding 1: close() never hangs on a live connection / lying host', () => {
  test('real Node TCP: idle live connection does not deadlock handle.close()', async () => {
    const handle = await serveTcp(echoTcp(), {
      port: 0,
      hostname: '127.0.0.1',
      host: nodeTcpHost(net),
      drainTimeoutMs: 50,
    });
    const client = net.createConnection(handle.port, '127.0.0.1');
    await new Promise<void>((resolve) => client.once('connect', resolve));
    client.write(frame('ping'));
    await tick(30);
    // Client stays open and idle; server.close() alone would wait forever.
    await handle.close();
    client.destroy();
  });

  test('host listener/socket close() that never resolves is bounded', async () => {
    const tcpHost = new FakeTcpHost();
    tcpHost.hangClose = true;
    const records: string[] = [];
    const tcp = await serveTcp(echoTcp(), {
      port: 0,
      host: tcpHost,
      drainTimeoutMs: 30,
      onTelemetry: (r) => records.push(`${r.outcome}:${r.code ?? ''}`),
    });
    await tcp.close();
    expect(tcpHost.closed).toBe(true);
    expect(records).toContain('host-close-timeout:LISTENER_CLOSE_TIMEOUT');

    const udpHost = new FakeUdpHost();
    udpHost.hangClose = true;
    const udp = await serveUdp(echoUdp(), {
      port: 0,
      host: udpHost,
      drainTimeoutMs: 30,
    });
    await udp.close();
    expect(udpHost.closed).toBe(true);
  });
});

describe('finding 2: lying-host refusal leaks nothing, pre-validation dispatch gated', () => {
  test('TCP connection delivered during listen is destroyed undispatched when port lies', async () => {
    let handled = 0;
    const host = new FakeTcpHost();
    host.boundPort = 9999;
    const early = new FakeConn();
    host.onListenConnect = early;
    await expect(
      serveTcp(
        defineConnectionEndpoint({
          id: 'gated',
          transport: 'tcp',
          eventHandler: () => {
            handled += 1;
            return reply('x');
          },
        }),
        { port: 1234, hostname: '127.0.0.1', host },
      ),
    ).rejects.toThrow(/lying host/);
    expect(early.destroyed).toBe(true);
    expect(host.closed).toBe(true); // listener closed, not leaked
    expect(handled).toBe(0);
  });

  test('TCP connection during honest listen is buffered then dispatched after validation', async () => {
    const host = new FakeTcpHost();
    const early = new FakeConn();
    host.onListenConnect = early;
    const handle = await serveTcp(echoTcp(), {
      port: 0,
      hostname: '127.0.0.1',
      host,
    });
    early.receive(frame('early'));
    await until(() => early.frames().length === 1);
    expect(early.frames()).toEqual(['early']);
    await handle.close();
  });

  test('UDP datagram during bind drops counted and socket closes when hostname lies', async () => {
    let handled = 0;
    const host = new FakeUdpHost();
    host.boundHostname = '0.0.0.0';
    host.onBindDeliver = { data: 'hi', sender: { hostname: '127.0.0.1', port: 5000 } };
    await expect(
      serveUdp(
        defineConnectionEndpoint({
          id: 'gated-udp',
          transport: 'udp',
          eventHandler: () => {
            handled += 1;
            return reply('x');
          },
        }),
        { port: 0, hostname: '127.0.0.1', host },
      ),
    ).rejects.toThrow(/bind scope/);
    expect(host.closed).toBe(true);
    expect(handled).toBe(0);
    expect(host.sent).toEqual([]);
  });
});

describe('finding 8: bind-scope lies refused', () => {
  test('requested loopback, reported all-interfaces: refused (tcp + udp)', async () => {
    const tcpHost = new FakeTcpHost();
    tcpHost.boundHostname = '0.0.0.0';
    await expect(
      serveTcp(echoTcp(), { port: 0, hostname: '127.0.0.1', host: tcpHost }),
    ).rejects.toThrow(/bind scope/);
    expect(tcpHost.closed).toBe(true);

    const udpHost = new FakeUdpHost();
    udpHost.boundHostname = '::';
    await expect(
      serveUdp(echoUdp(), { port: 0, hostname: '127.0.0.1', host: udpHost }),
    ).rejects.toThrow(/bind scope/);
    expect(udpHost.closed).toBe(true);
  });

  test('localhost resolving to loopback, and wildcard for wildcard, are accepted', async () => {
    const host = new FakeTcpHost();
    host.boundHostname = '127.0.0.1';
    const handle = await serveTcp(echoTcp(), {
      port: 0,
      hostname: 'localhost',
      host,
    });
    await handle.close();
    const host2 = new FakeTcpHost();
    host2.boundHostname = '::';
    const handle2 = await serveTcp(echoTcp(), {
      port: 0,
      hostname: '0.0.0.0',
      host: host2,
    });
    await handle2.close();
  });
});

describe('finding 5: authorize bypass via emit fan-out', () => {
  test('TCP topic emit skips pending-authorize connections', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let opens = 0;
    const ep = defineConnectionEndpoint({
      id: 'topic-gate',
      transport: 'tcp',
      authorize: async (_a, event) => {
        if (event.kind === 'conn.open') {
          opens += 1;
          if (opens === 2) await gate; // second connection pending
        }
        return true;
      },
      eventHandler: (_a, event) => {
        if (event.kind !== 'msg.received') return undefined;
        return [emit({ type: 'topic', name: 'all' }, 'news'), reply('ok')];
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const a = host.connect();
    await tick();
    const b = host.connect();
    await tick();
    a.receive(frame('shout'));
    await until(() => a.frames().includes('ok'));
    expect(a.frames()).toContain('news');
    expect(b.frames()).toEqual([]); // pending authorize: no fan-out
    release();
    await tick(20);
    a.receive(frame('shout'));
    await until(() => b.frames().includes('news'));
    await handle.close();
  });

  test('UDP denied sender gets no session, no topic emits, evicts nobody', async () => {
    const ep = defineConnectionEndpoint({
      id: 'udp-gate',
      transport: 'udp',
      sessionAffinity: 'sender',
      maxSessions: 1,
      authorize: (_a, event) => dec.decode(event.payload) !== 'denied',
      eventHandler: (_a, event) => {
        const text = dec.decode(event.payload);
        if (text === 'shout') {
          return [emit({ type: 'topic', name: 'all' }, 'news'), reply('ok')];
        }
        return reply(text);
      },
    });
    const host = new FakeUdpHost();
    const handle = await serveUdp(ep, { port: 0, host });
    const legit = { hostname: '127.0.0.1', port: 7001 };
    const denied = { hostname: '127.0.0.1', port: 7002 };
    host.deliver('hello', legit);
    await until(() => host.sent.length === 1);
    host.deliver('denied', denied);
    await tick(20);
    expect(handle.connectionCount()).toBe(1); // legit not evicted
    host.deliver('shout', legit);
    await until(() => host.sent.length === 3);
    const newsTargets = host.sent
      .filter((s) => dec.decode(s.data) === 'news')
      .map((s) => s.target.port);
    expect(newsTargets).toEqual([7001]); // denied sender receives nothing
    await handle.close();
  });
});

describe('finding 6: side-channel atomicity, budget, apply failures', () => {
  test('side-channel publish is discarded when the returned batch is invalid or handler throws', async () => {
    const ep = defineConnectionEndpoint({
      id: 'side-atomic',
      transport: 'tcp',
      maxReplyBytes: 16,
      eventHandler: (_a, event, ctx) => {
        if (event.kind !== 'msg.received') return undefined;
        const text = dec.decode(event.payload);
        ctx.sideChannel.publish('all', 'leaked?');
        if (text === 'invalid') return reply('x'.repeat(64));
        if (text === 'throw') throw new Error('boom');
        return reply('ok');
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const listener = host.connect();
    await tick();
    const a = host.connect();
    await tick();
    a.receive(frame('invalid'));
    await until(() => a.destroyed);
    expect(listener.frames()).toEqual([]);
    const b = host.connect();
    await tick();
    b.receive(frame('throw'));
    await until(() => b.destroyed);
    expect(listener.frames()).toEqual([]);
    const c = host.connect();
    await tick();
    c.receive(frame('fine'));
    await until(() => c.frames().includes('ok'));
    expect(listener.frames()).toEqual(['leaked?']); // valid batch: delivered
    await handle.close();
  });

  test('per-event emit budget caps side-channel + effects (UDP amplification)', async () => {
    const ep = defineConnectionEndpoint({
      id: 'udp-budget',
      transport: 'udp',
      sessionAffinity: 'sender',
      maxEmitsPerEvent: 2,
      eventHandler: (_a, event, ctx) => {
        const text = dec.decode(event.payload);
        if (text === 'flood') {
          for (let i = 0; i < 10; i++) ctx.sideChannel.publish('all', 'spam');
          return reply('ok');
        }
        if (text === 'effects') {
          return [
            emit({ type: 'topic', name: 'all' }, 'a'),
            emit({ type: 'topic', name: 'all' }, 'b'),
            emit({ type: 'topic', name: 'all' }, 'c'),
            reply('ok'),
          ];
        }
        return reply(text);
      },
    });
    const host = new FakeUdpHost();
    const handle = await serveUdp(ep, { port: 0, host });
    host.deliver('hello');
    await until(() => host.sent.length === 1);
    host.deliver('flood'); // 3rd publish throws inside handler -> discarded
    await tick(30);
    expect(host.sentText()).toEqual(['hello']);
    host.deliver('effects'); // over budget -> invalid batch, nothing applies
    await tick(30);
    expect(host.sentText()).toEqual(['hello']);
    expect(handle.stats().invalidEffects).toBe(1);
    await handle.close();
  });

  test('apply-time failure is recorded with a stable code, partial batch counted', async () => {
    const records: string[] = [];
    const host = new FakeTcpHost();
    const handle = await serveTcp(echoTcp(), {
      port: 0,
      host,
      onTelemetry: (r) => records.push(`${r.outcome}:${r.code ?? ''}`),
    });
    const conn = host.connect();
    await tick();
    conn.failWrites = true;
    conn.receive(frame('x'));
    await until(() => conn.destroyed);
    expect(handle.stats().applyFailures).toBe(1);
    expect(handle.stats().emitUndelivered).toBe(1);
    expect(records).toContain('apply-failed:APPLY_FAILED');
    await handle.close();
  });

  test('emit target mutation after planning cannot redirect delivery', async () => {
    const target = { type: 'topic', name: 'all' } as { type: string; name: string };
    const ep = defineConnectionEndpoint({
      id: 'target-snapshot',
      transport: 'tcp',
      eventHandler: async (_a, event) => {
        if (event.kind !== 'msg.received') return undefined;
        const effects = [emit(target as never, 'news'), reply('ok')];
        // Mutate after the handler returns, during apply awaits.
        setTimeout(() => {
          target.name = 'other';
          (target as { type: string }).type = 'connection';
        }, 0);
        return effects;
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const listener = host.connect();
    const a = host.connect();
    await tick();
    a.receive(frame('go'));
    await until(() => a.frames().includes('ok'));
    expect(listener.frames()).toContain('news');
    await handle.close();
  });
});

describe('finding 7: UDP session ids salted, absent from telemetry', () => {
  test('session id differs across serves and never appears in telemetry', async () => {
    const seenIds: string[] = [];
    const records: unknown[] = [];
    for (let i = 0; i < 2; i++) {
      const ep = defineConnectionEndpoint({
        id: `udp-salt-${i}`,
        transport: 'udp',
        sessionAffinity: 'sender',
        authorize: (_a, event) => dec.decode(event.payload) !== 'denied',
        eventHandler: (_a, _event, ctx) => {
          seenIds.push(ctx.session.id());
          return reply('ok');
        },
      });
      const host = new FakeUdpHost();
      const handle = await serveUdp(ep, {
        port: 0,
        host,
        onTelemetry: (r) => records.push(r),
      });
      host.deliver('hello', { hostname: '127.0.0.1', port: 5000 });
      await until(() => host.sent.length === 1);
      host.deliver('denied', { hostname: '127.0.0.1', port: 5000 });
      await tick(20);
      await handle.close();
    }
    expect(seenIds).toHaveLength(2);
    expect(seenIds[0]).not.toBe(seenIds[1]); // per-serve salt
    const telemetryText = JSON.stringify(records);
    for (const id of seenIds) expect(telemetryText).not.toContain(id);
    expect(telemetryText).not.toContain('127.0.0.1');
  });
});

describe('finding 9: open/idle timeouts, line framing', () => {
  test('open gate timeout destroys a stuck handshake and frees the slot', async () => {
    const ep = defineConnectionEndpoint({
      id: 'slow-open',
      transport: 'tcp',
      maxConnections: 1,
      openTimeoutMs: 30,
      authorize: async (_a, event) => {
        if (event.kind === 'conn.open') await new Promise(() => {});
        return true;
      },
      eventHandler: () => reply('never'),
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const conn = host.connect();
    await until(() => conn.destroyed);
    await until(() => handle.connectionCount() === 0);
    expect(handle.stats().timeouts).toBe(1);
    await handle.close();
  });

  test('idle timeout closes gracefully; partial trickle does not extend it', async () => {
    const kinds: string[] = [];
    const ep = defineConnectionEndpoint({
      id: 'idle',
      transport: 'tcp',
      framing: 'line-delimited',
      idleTimeoutMs: 60,
      eventHandler: (_a, event) => {
        kinds.push(event.kind);
        return event.kind === 'msg.received' ? reply(event.payload) : undefined;
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const conn = host.connect();
    await tick();
    conn.receive(enc.encode('hi\n'));
    await until(() => conn.written.length === 1);
    // Trickle a partial line; deadline stays anchored at 'hi'.
    for (let i = 0; i < 4; i++) {
      await tick(25);
      conn.receive(enc.encode('x'));
    }
    await until(() => conn.ended);
    expect(kinds).toContain('conn.close');
    expect(handle.stats().timeouts).toBe(1);
    expect(handle.stats().partialDiscarded).toBe(1);
    await handle.close();
  });

  test('line framing across many small chunks and pipelined lines', async () => {
    const host = new FakeTcpHost();
    const handle = await serveTcp(echoTcp({ framing: 'line-delimited' }), {
      port: 0,
      host,
    });
    const conn = host.connect();
    await tick();
    const payload = `${'a'.repeat(500)}\r\nsecond\nthird\n`;
    for (const ch of payload) conn.receive(enc.encode(ch));
    await until(
      () => conn.written.map((c) => dec.decode(c)).join('') ===
        `${'a'.repeat(500)}\nsecond\nthird\n`,
    );
    await handle.close();
  });
});

describe('finding 10: conn.close reply reaches the wire', () => {
  test('close-handler reply is delivered before end; undeliverable counted', async () => {
    const ep = defineConnectionEndpoint({
      id: 'close-reply',
      transport: 'tcp',
      eventHandler: (_a, event) => {
        if (event.kind === 'conn.close') return reply('goodbye');
        if (event.kind === 'msg.received') return reply(event.payload);
        return undefined;
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const conn = host.connect();
    await tick();
    conn.receive(frame('hi'));
    await until(() => conn.frames().length === 1);
    conn.peerEnd();
    await until(() => conn.ended);
    expect(conn.frames()).toEqual(['hi', 'goodbye']);
    expect(handle.stats().replies).toBe(2);

    const conn2 = host.connect();
    await tick();
    conn2.peerClose(); // writable gone: reply counted, not silent
    await tick(30);
    expect(handle.stats().emitUndelivered).toBe(1);
    await handle.close();
  });
});

describe('finding 12: deep actor/env snapshots', () => {
  test('nested plain actor/env mutation does not leak; class env is by reference', async () => {
    const seen: Array<{ actor: Requestor; env: unknown }> = [];
    const mutableActor = {
      ...createInitialRequestor(new Request('https://example.com/')),
      user: { id: 'u1', profile: { name: 'ada' } },
      device: { nested: { flag: true } },
    } as unknown as Requestor;
    const env = { nested: { stage: 'test' } };
    const ep = defineConnectionEndpoint({
      id: 'deep-snapshot',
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
    const conn = host.connect();
    await tick();
    (mutableActor.user as { profile: { name: string } }).profile.name = 'mallory';
    (mutableActor.device as { nested: { flag: boolean } }).nested.flag = false;
    env.nested.stage = 'mutated';
    conn.receive(frame('x'));
    await until(() => conn.frames().length === 1);
    const actor = seen[0].actor as unknown as {
      user: { profile: { name: string } };
      device: { nested: { flag: boolean } };
    };
    expect(actor.user.profile.name).toBe('ada');
    expect(actor.device.nested.flag).toBe(true);
    expect(Object.isFrozen(actor.user.profile)).toBe(true);
    expect(seen[0].env).toEqual({ nested: { stage: 'test' } });
    await handle.close();

    class ClassEnv {
      value = 'one';
    }
    const classEnv = new ClassEnv();
    const seenEnv: unknown[] = [];
    const ep2 = defineConnectionEndpoint({
      id: 'class-env',
      transport: 'tcp',
      eventHandler: (_a, event, ctx) => {
        if (event.kind === 'msg.received') {
          seenEnv.push(ctx.env);
          return reply('ok');
        }
        return undefined;
      },
    });
    const host2 = new FakeTcpHost();
    const handle2 = await serveTcp(ep2, {
      port: 0,
      host: host2,
      env: classEnv as never,
    });
    const conn2 = host2.connect();
    await tick();
    conn2.receive(frame('x'));
    await until(() => conn2.frames().length === 1);
    // Documented semantics: class-instance env is operator-owned,
    // passed by reference, not frozen.
    expect(seenEnv[0]).toBe(classEnv);
    expect(Object.isFrozen(classEnv)).toBe(false);
    await handle2.close();
  });
});

describe('low findings: topic-to-nobody, effects after close, bun phantom, node end()', () => {
  test('UDP topic emit with sessionAffinity none counts undelivered', async () => {
    const ep = defineConnectionEndpoint({
      id: 'udp-topic-none',
      transport: 'udp',
      eventHandler: () => [emit({ type: 'topic', name: 'all' }, 'news'), reply('ok')],
    });
    const host = new FakeUdpHost();
    const handle = await serveUdp(ep, { port: 0, host });
    host.deliver('hi');
    await until(() => host.sent.length === 1);
    expect(host.sentText()).toEqual(['ok']);
    expect(handle.stats().emitUndelivered).toBe(1);
    await handle.close();
  });

  test('effects returning after close() resolves are discarded, counted', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const ep = defineConnectionEndpoint({
      id: 'after-close',
      transport: 'tcp',
      eventHandler: async (_a, event, ctx) => {
        if (event.kind !== 'msg.received') return undefined;
        await gate;
        ctx.sideChannel.publish('all', 'late');
        return [emit({ type: 'topic', name: 'all' }, 'late'), reply('late')];
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host, drainTimeoutMs: 30 });
    const listener = host.connect();
    const conn = host.connect();
    await tick();
    conn.receive(frame('x'));
    await tick(20);
    await handle.close(); // drain timeout destroys conn, close resolves
    release();
    await tick(30);
    expect(listener.frames()).toEqual([]);
    expect(handle.stats().dropped).toBeGreaterThanOrEqual(1);
  });

  test('Bun phantom data/close without open never dispatches', async () => {
    let handlers: Record<string, (...args: never[]) => void> = {};
    let handled = 0;
    const fakeBun = {
      listen: (options: { socket: typeof handlers }) => {
        handlers = options.socket;
        return { port: 42002, hostname: '127.0.0.1', stop: () => {} };
      },
      udpSocket: async () => {
        throw new Error('unused');
      },
    };
    const ep = defineConnectionEndpoint({
      id: 'bun-phantom',
      transport: 'tcp',
      eventHandler: () => {
        handled += 1;
        return reply('x');
      },
    });
    const handle = await serveTcp(ep, {
      port: 0,
      hostname: '127.0.0.1',
      host: bunTcpHost(fakeBun),
    });
    const phantom = {
      write: () => 0,
      end: () => {},
      terminate: () => {},
    };
    handlers.data(phantom as never, frame('hi') as never);
    handlers.close(phantom as never);
    handlers.error(phantom as never, new Error('x') as never);
    await tick(20);
    expect(handled).toBe(0);
    expect(handle.connectionCount()).toBe(0);
    await handle.close();
  });

  test('Node socket end() returning the socket is not a seam mismatch', async () => {
    const listeners = new Map<string, (...args: never[]) => void>();
    const socket = {
      written: [] as Uint8Array[],
      ended: false,
      write(data: Uint8Array) {
        this.written.push(new Uint8Array(data));
        return true;
      },
      end() {
        this.ended = true;
        return this; // Node returns the socket
      },
      destroy() {
        return this;
      },
      pause() {
        return this;
      },
      resume() {
        return this;
      },
      on(event: string, fn: (...args: never[]) => void) {
        listeners.set(event, fn);
        return this;
      },
    };
    let onConnection!: (s: unknown) => void;
    const server = {
      listen: (_port: number, _host: string, cb: () => void) => cb(),
      close: (cb?: () => void) => cb?.(),
      address: () => ({ address: '127.0.0.1', port: 42005, family: 'IPv4' }),
      on: () => server,
    };
    const fakeNet = {
      createServer: (
        _opts: unknown,
        cb: (s: unknown) => void,
      ) => {
        onConnection = cb;
        return server;
      },
    };
    const handle = await serveTcp(echoTcp(), {
      port: 0,
      hostname: '127.0.0.1',
      host: nodeTcpHost(fakeNet),
    });
    onConnection(socket);
    await tick();
    listeners.get('data')!(frame('hi') as never);
    await until(() => socket.written.length === 1);
    listeners.get('end')!();
    await until(() => socket.ended);
    expect(handle.stats().applyFailures).toBe(0);
    await handle.close();
  });

  test('close effect still applies after reply (regression guard)', async () => {
    const ep = defineConnectionEndpoint({
      id: 'closer2',
      transport: 'tcp',
      eventHandler: (_a, event) =>
        event.kind === 'msg.received' ? [reply('bye'), closeEffect(1000)] : undefined,
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const conn = host.connect();
    await tick();
    conn.receive(frame('x'));
    await until(() => conn.ended);
    expect(conn.frames()).toEqual(['bye']);
    await handle.close();
  });
});

describe('low: explicit host assertion is recorded honestly', () => {
  test('handle.decisions names the composition-root host assertion', async () => {
    const handle = await serveTcp(echoTcp(), {
      port: 0,
      host: new FakeTcpHost(),
    });
    expect(handle.decisions.join(' ')).toContain('explicit host seam');
    await handle.close();
  });
});

describe('look-again gating: refused host, invoke budget, apply-after-close', () => {
  test('shape-refused listener/socket with never-resolving close does not hang serve', async () => {
    let tcpCloseCalled = false;
    const tcpHost = {
      listen: async () => ({
        // No address: shape mismatch. Close hangs forever.
        close: async () => {
          tcpCloseCalled = true;
          await new Promise(() => {});
        },
      }),
    };
    const started = Date.now();
    await expect(
      serveTcp(echoTcp(), { port: 0, host: tcpHost as never, drainTimeoutMs: 30 }),
    ).rejects.toThrow(/shape mismatch/);
    expect(tcpCloseCalled).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);

    let udpCloseCalled = false;
    const udpHost = {
      bind: async () => ({
        send: async () => {},
        close: async () => {
          udpCloseCalled = true;
          await new Promise(() => {});
        },
      }),
    };
    await expect(
      serveUdp(echoUdp(), { port: 0, host: udpHost as never, drainTimeoutMs: 30 }),
    ).rejects.toThrow(/shape mismatch/);
    expect(udpCloseCalled).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test('emit budget is shared across the ctx.invoke tree (max 2, self-invoke 20x)', async () => {
    const ep = defineConnectionEndpoint({
      id: 'invoke-budget',
      transport: 'tcp',
      maxEmitsPerEvent: 2,
      eventHandler: async (_a, event, ctx) => {
        if (event.kind !== 'msg.received') return undefined;
        const text = dec.decode(event.payload);
        if (text === 'emit') {
          return [emit({ type: 'topic', name: 'all' }, 'news'), reply('inner')];
        }
        let errors = 0;
        for (let i = 0; i < 20; i++) {
          try {
            await ctx.invoke('/invoke-budget', 'emit');
          } catch {
            errors += 1;
          }
        }
        return reply(`done:${errors}`);
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const listener = host.connect();
    const sender = host.connect();
    await tick();
    sender.receive(frame('go'));
    await until(() => sender.frames().some((f) => f.startsWith('done:')));
    expect(sender.frames()).toContain('done:18');
    expect(listener.frames()).toEqual(['news', 'news']);
    await handle.close();
  });

  test('side-channel and invoked emits draw on the same budget (UDP)', async () => {
    const ep = defineConnectionEndpoint({
      id: 'invoke-budget-udp',
      transport: 'udp',
      sessionAffinity: 'sender',
      maxEmitsPerEvent: 2,
      eventHandler: async (_a, event, ctx) => {
        const text = dec.decode(event.payload);
        if (text === 'emit') {
          return [emit({ type: 'topic', name: 'all' }, 'news'), reply('inner')];
        }
        ctx.sideChannel.publish('all', 'news');
        for (let i = 0; i < 5; i++) {
          try {
            await ctx.invoke('/invoke-budget-udp', 'emit');
          } catch {
            /* budget exhausted */
          }
        }
        return reply('done');
      },
    });
    const host = new FakeUdpHost();
    const handle = await serveUdp(ep, { port: 0, host });
    host.deliver('go');
    await until(() => host.sentText().includes('done'));
    expect(host.sentText().filter((t) => t === 'news')).toHaveLength(2);
    await handle.close();
  });

  test('blocked first send spanning close(): remaining effects discarded and counted', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const ep = defineConnectionEndpoint({
      id: 'apply-after-close',
      transport: 'tcp',
      eventHandler: (_a, event) => {
        if (event.kind !== 'msg.received') return undefined;
        return [
          emit({ type: 'topic', name: 'all' }, 'first'),
          emit({ type: 'topic', name: 'all' }, 'second'),
          reply('ok'),
        ];
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host, drainTimeoutMs: 30 });
    const listener = host.connect();
    listener.writeGate = gate;
    const sender = host.connect();
    await tick();
    sender.receive(frame('go'));
    await tick(20); // first emit blocked on listener write
    await handle.close(); // drain timeout; close resolves while apply blocked
    release();
    await tick(40);
    expect(listener.frames()).toEqual(['first']);
    expect(sender.frames()).toEqual([]);
    expect(handle.stats().dropped).toBeGreaterThanOrEqual(2);
    expect(handle.stats().emitted).toBe(1);
  });
});

describe('look-again residuals: close timeout, UDP denial, held copy, snapshots', () => {
  test('hanging conn.close handler times out, frees the slot, late effects discarded', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    let hangOnce = true;
    const ep = defineConnectionEndpoint({
      id: 'close-hang',
      transport: 'tcp',
      maxConnections: 1,
      closeTimeoutMs: 30,
      eventHandler: async (_a, event) => {
        if (event.kind === 'conn.close' && hangOnce) {
          hangOnce = false;
          await gate;
          return reply('goodbye');
        }
        if (event.kind === 'msg.received') return reply(event.payload);
        return undefined;
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host });
    const conn = host.connect();
    await tick();
    conn.receive(frame('hi'));
    await until(() => conn.frames().length === 1);
    conn.peerEnd();
    await until(() => handle.connectionCount() === 0);
    expect(handle.stats().timeouts).toBe(1);
    // Slot is free despite maxConnections: 1.
    const conn2 = host.connect();
    await tick();
    conn2.receive(frame('again'));
    await until(() => conn2.frames().includes('again'));
    release();
    await tick(30);
    expect(conn.frames()).toEqual(['hi']); // late goodbye discarded
    expect(handle.stats().dropped).toBeGreaterThanOrEqual(1);
    await handle.close();
  });

  test('UDP authorization is not sticky: denial deregisters, re-authorize re-registers', async () => {
    const ep = defineConnectionEndpoint({
      id: 'udp-sticky',
      transport: 'udp',
      sessionAffinity: 'sender',
      authorize: (_a, event) => dec.decode(event.payload) !== 'denied',
      eventHandler: (_a, event) => {
        const text = dec.decode(event.payload);
        if (text === 'shout') {
          return [emit({ type: 'topic', name: 'all' }, 'news'), reply('ok')];
        }
        return reply(text);
      },
    });
    const host = new FakeUdpHost();
    const handle = await serveUdp(ep, { port: 0, host });
    const a = { hostname: '127.0.0.1', port: 7101 };
    const b = { hostname: '127.0.0.1', port: 7102 };
    host.deliver('hello', a);
    host.deliver('hello', b);
    await until(() => host.sent.length === 2);
    expect(handle.connectionCount()).toBe(2);
    host.deliver('denied', a);
    await tick(30);
    expect(handle.connectionCount()).toBe(1); // a deregistered on denial
    host.deliver('shout', b);
    await until(() => host.sentText().includes('ok'));
    const newsTargets = host.sent
      .filter((s) => dec.decode(s.data) === 'news')
      .map((s) => s.target.port);
    expect(newsTargets).toEqual([7102]); // a excluded until re-authorized
    host.deliver('hello', a);
    await tick(30);
    expect(handle.connectionCount()).toBe(2); // re-registered
    await handle.close();
  });

  test('held UDP datagram is copied: host mutation during bind cannot rewrite it', async () => {
    const sent: Array<{ data: Uint8Array; target: UdpSenderLike }> = [];
    const host = {
      bind: async (
        _options: { port: number; hostname?: string },
        onMessage: (data: Uint8Array, sender: UdpSenderLike) => void,
      ) => {
        const data = enc.encode('hello');
        const sender = { hostname: '127.0.0.1', port: 5000 };
        onMessage(data, sender);
        // Host reuses its buffers after delivery, before validation.
        data.set(enc.encode('evil!'));
        sender.port = 9999;
        return {
          address: { hostname: '127.0.0.1', port: 41003 },
          send: async (bytes: Uint8Array, target: UdpSenderLike) => {
            sent.push({ data: new Uint8Array(bytes), target });
          },
          close: async () => {},
        };
      },
    };
    const handle = await serveUdp(echoUdp(), { port: 0, host: host as never });
    await until(() => sent.length === 1);
    expect(dec.decode(sent[0].data)).toBe('hello');
    expect(sent[0].target.port).toBe(5000);
    await handle.close();
  });

  test('Date/Uint8Array in fixed actor and env are per-connection copies', async () => {
    const seen: Array<[number, number, number, number]> = [];
    const actor = {
      user: { id: 'u1', joined: new Date(1234), key: new Uint8Array([7]) },
      tenant: null,
      session: null,
      token: null,
      roles: [],
      permissions: [],
      device: {},
      locale: 'en-US',
      timezone: 'UTC',
      authProvider: null,
    } as unknown as Requestor;
    const env = { when: new Date(5678), bytes: new Uint8Array([9]) };
    const ep = defineConnectionEndpoint({
      id: 'snapshot-copy',
      transport: 'tcp',
      actor,
      eventHandler: (a, event, ctx) => {
        if (event.kind !== 'msg.received') return undefined;
        const user = a.user as { joined: Date; key: Uint8Array };
        const e = ctx.env as { when: Date; bytes: Uint8Array };
        seen.push([user.joined.getTime(), user.key[0], e.when.getTime(), e.bytes[0]]);
        user.joined.setTime(0);
        user.key[0] = 99;
        e.when.setTime(0);
        e.bytes[0] = 99;
        return reply('ok');
      },
    });
    const host = new FakeTcpHost();
    const handle = await serveTcp(ep, { port: 0, host, env });
    const first = host.connect();
    await tick();
    first.receive(frame('x'));
    await until(() => first.frames().length === 1);
    const second = host.connect();
    await tick();
    second.receive(frame('x'));
    await until(() => second.frames().length === 1);
    expect(seen).toEqual([
      [1234, 7, 5678, 9],
      [1234, 7, 5678, 9],
    ]);
    expect((actor.user as { joined: Date }).joined.getTime()).toBe(1234);
    expect(env.when.getTime()).toBe(5678);
    await handle.close();
  });
});

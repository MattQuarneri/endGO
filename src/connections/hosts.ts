/**
 * Platform host adapters for the TCP/UDP shells: Node (net / dgram modules), Bun (Bun.listen / Bun.udpSocket), Deno (Deno.listen /
 * Deno.listenDatagram), each adapted to the neutral TcpHostLike /
 * UdpHostLike seam in src/platform/seams.ts.
 *
 * Auto-resolution order is Bun, then Deno, then Node (Bun and Deno both
 * expose a Node-compat `process`, so Node is checked last). Where no
 * seam exists — Cloudflare Workers (inbound TCP is a beta platform
 * path the shell does not implement; UDP is none), Fastly (none), or
 * an unrecognized runtime — resolution fails closed with guidance.
 * Socket modules are dynamically imported only after a Node runtime is
 * detected, so importing `endgo/connections` elsewhere pulls in no
 * socket module.
 */
import {
  validateBunConnectionGlobal,
  validateDenoConnectionGlobal,
  validateNodeDgramModule,
  validateNodeNetModule,
  type BunTcpSocketLike,
  type ConnectionAddress,
  type DenoConnLike,
  type TcpConnectionLike,
  type TcpHostLike,
  type UdpHostLike,
  type UdpSenderLike,
} from '../platform/seams.js';

function readMember(value: unknown, key: string): unknown {
  try {
    return (value as Record<string, unknown>)[key];
  } catch {
    return undefined;
  }
}

function asFunction(value: unknown): ((...args: never[]) => unknown) | undefined {
  return typeof value === 'function'
    ? (value as (...args: never[]) => unknown)
    : undefined;
}

function checkBoundAddress(
  hostname: unknown,
  port: unknown,
  label: string,
): ConnectionAddress {
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`${label}: host reported invalid bound port ${String(port)}`);
  }
  if (hostname !== undefined && typeof hostname !== 'string') {
    throw new Error(`${label}: host reported invalid bound hostname`);
  }
  return Object.freeze(
    hostname === undefined ? { port } : { hostname, port },
  ) as ConnectionAddress;
}

// ---------------------------------------------------------------------------
// Node
// ---------------------------------------------------------------------------

function adaptNodeSocket(socket: unknown): TcpConnectionLike {
  // Build the neutral connection from whatever members actually exist;
  // the shell shape-validates the result and rejects incomplete sockets
  // instead of this adapter throwing inside the host's accept callback.
  const write = asFunction(readMember(socket, 'write'));
  const end = asFunction(readMember(socket, 'end'));
  const destroy = asFunction(readMember(socket, 'destroy'));
  const pause = asFunction(readMember(socket, 'pause'));
  const resume = asFunction(readMember(socket, 'resume'));
  const on = asFunction(readMember(socket, 'on'));
  const connection: Record<string, unknown> = {};
  if (write) {
    connection.write = (data: Uint8Array) => write.call(socket, data as never);
  }
  // Node socket end/destroy/pause/resume return the socket itself;
  // the neutral seam is void — discard the return so shape
  // validation does not read it as a broken promise.
  if (end) connection.end = () => { end.call(socket); };
  if (destroy) connection.destroy = () => { destroy.call(socket); };
  if (pause) connection.pause = () => { pause.call(socket); };
  if (resume) connection.resume = () => { resume.call(socket); };
  if (on) {
    connection.onData = (fn: (chunk: Uint8Array) => void) =>
      on.call(socket, 'data' as never, fn as never);
    connection.onEnd = (fn: () => void) => on.call(socket, 'end' as never, fn as never);
    connection.onClose = (fn: () => void) =>
      on.call(socket, 'close' as never, fn as never);
    connection.onError = (fn: (err: unknown) => void) =>
      on.call(socket, 'error' as never, fn as never);
    connection.onDrain = (fn: () => void) =>
      on.call(socket, 'drain' as never, fn as never);
  }
  return connection as unknown as TcpConnectionLike;
}

/** Adapt a Node net-shaped module to the neutral TCP host seam. */
export function nodeTcpHost(netModule: unknown): TcpHostLike {
  const net = validateNodeNetModule(netModule);
  return {
    listen: (options, onConnection) =>
      new Promise((resolve, reject) => {
        let settled = false;
        let errorFn: ((err: unknown) => void) | undefined;
        let server: ReturnType<typeof net.createServer>;
        try {
          server = net.createServer({ allowHalfOpen: true }, (socket) => {
            onConnection(adaptNodeSocket(socket));
          });
        } catch (e) {
          reject(e);
          return;
        }
        server.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          } else {
            errorFn?.(err);
          }
        });
        try {
          server.listen(options.port, options.hostname, () => {
            if (settled) return;
            try {
              const addr = server.address();
              if (!addr || typeof addr === 'string') {
                throw new Error('net server reported no bound address');
              }
              const address = checkBoundAddress(addr.address, addr.port, 'node tcp host');
              settled = true;
              resolve({
                address,
                close: () =>
                  new Promise<void>((res, rej) => {
                    server.close((err) => (err ? rej(err) : res()));
                  }),
                onError: (fn) => {
                  errorFn = fn;
                },
              });
            } catch (e) {
              settled = true;
              try {
                server.close();
              } catch {
                /* already failing closed */
              }
              reject(e);
            }
          });
        } catch (e) {
          if (!settled) {
            settled = true;
            reject(e);
          }
        }
      }),
  };
}

/** Adapt a Node dgram-shaped module to the neutral UDP host seam. */
export function nodeUdpHost(dgramModule: unknown): UdpHostLike {
  const dgram = validateNodeDgramModule(dgramModule);
  return {
    bind: (options, onMessage) =>
      new Promise((resolve, reject) => {
        let settled = false;
        let errorFn: ((err: unknown) => void) | undefined;
        let socket: ReturnType<typeof dgram.createSocket>;
        try {
          // Family default is honest, not dual-stack: no hostname (or
          // an IPv4 hostname) binds udp4 only; pass an IPv6 hostname
          // (e.g. '::' or '::1') for udp6. Documented in the design
          // matrix; the bound hostname is reported on the handle.
          socket = dgram.createSocket(
            options.hostname?.includes(':') ? 'udp6' : 'udp4',
          );
        } catch (e) {
          reject(e);
          return;
        }
        socket.on('error', (err) => {
          if (!settled) {
            settled = true;
            reject(err);
          } else {
            errorFn?.(err);
          }
        });
        socket.on('message', (msg, rinfo) => {
          onMessage(msg, { hostname: rinfo.address, port: rinfo.port });
        });
        try {
          socket.bind(options.port, options.hostname, () => {
            if (settled) return;
            try {
              const addr = socket.address();
              const address = checkBoundAddress(addr.address, addr.port, 'node udp host');
              settled = true;
              resolve({
                address,
                send: (data, target) =>
                  new Promise<void>((res, rej) => {
                    socket.send(data, target.port, target.hostname, (err) =>
                      err ? rej(err) : res(),
                    );
                  }),
                close: () =>
                  new Promise<void>((res) => {
                    try {
                      socket.close(() => res());
                    } catch {
                      res();
                    }
                  }),
                onError: (fn) => {
                  errorFn = fn;
                },
              });
            } catch (e) {
              settled = true;
              try {
                socket.close();
              } catch {
                /* already failing closed */
              }
              reject(e);
            }
          });
        } catch (e) {
          if (!settled) {
            settled = true;
            reject(e);
          }
        }
      }),
  };
}

// ---------------------------------------------------------------------------
// Bun
// ---------------------------------------------------------------------------

interface BunConnState {
  dataFn?: (chunk: Uint8Array) => void;
  endFn?: () => void;
  closeFn?: () => void;
  errorFn?: (err: unknown) => void;
  drainFn?: () => void;
  closed: boolean;
  /** Remainder of a partial write, flushed on drain. */
  pending: Uint8Array | null;
  writeWaiters: Array<{ resolve: () => void; reject: (err: unknown) => void }>;
}

/** Adapt a Bun-global-shaped value to the neutral TCP host seam. */
export function bunTcpHost(bunGlobal: unknown): TcpHostLike {
  const bun = validateBunConnectionGlobal(bunGlobal);
  return {
    listen: (options, onConnection) => {
      const states = new WeakMap<object, BunConnState>();
      const ensureState = (socket: BunTcpSocketLike): BunConnState => {
        let state = states.get(socket as object);
        if (state) return state;
        // Only the open handler may call this (see below): data /
        // close / error for a socket that never opened is a phantom
        // connection and must not dispatch.
        state = { closed: false, pending: null, writeWaiters: [] };
        states.set(socket as object, state);
        const current = state;
        const flushPending = (): void => {
          while (current.pending && current.pending.length > 0 && !current.closed) {
            let written: number;
            try {
              written = socket.write(current.pending);
            } catch (e) {
              current.pending = null;
              for (const waiter of current.writeWaiters.splice(0)) waiter.reject(e);
              return;
            }
            if (typeof written !== 'number' || written < 0) {
              const err = new Error('Bun socket write reported an invalid byte count');
              current.pending = null;
              for (const waiter of current.writeWaiters.splice(0)) waiter.reject(err);
              return;
            }
            if (written === 0) return; // wait for drain
            current.pending =
              written >= current.pending.length
                ? null
                : current.pending.subarray(written);
          }
          if (!current.pending) {
            for (const waiter of current.writeWaiters.splice(0)) waiter.resolve();
          }
        };
        const connection: TcpConnectionLike = {
          write: (data) => {
            if (current.closed) {
              return Promise.reject(new Error('Bun socket is closed'));
            }
            const chunk = current.pending
              ? (() => {
                  const merged = new Uint8Array(current.pending.length + data.length);
                  merged.set(current.pending, 0);
                  merged.set(data, current.pending.length);
                  return merged;
                })()
              : data;
            current.pending = chunk;
            const done = new Promise<void>((resolve, reject) => {
              current.writeWaiters.push({ resolve, reject });
            });
            flushPending();
            return done.then(() => true);
          },
          end: () => {
            socket.end();
          },
          destroy: () => {
            if (typeof socket.terminate === 'function') socket.terminate();
            else socket.end();
          },
          pause: () => socket.pause?.(),
          resume: () => socket.resume?.(),
          onData: (fn) => {
            current.dataFn = fn;
          },
          onEnd: (fn) => {
            current.endFn = fn;
          },
          onClose: (fn) => {
            current.closeFn = fn;
          },
          onError: (fn) => {
            current.errorFn = fn;
          },
          onDrain: (fn) => {
            current.drainFn = fn;
          },
        };
        (current as { flushPending?: () => void }).flushPending = flushPending;
        onConnection(connection);
        return current;
      };
      const listener = bun.listen({
        // Bun's typed listen requires a hostname. The default is
        // '0.0.0.0' — IPv4 all-interfaces, narrower than Node/Deno
        // defaults; pass hostname '::' for IPv6 where the host
        // supports it. Documented in the design matrix.
        hostname: options.hostname ?? '0.0.0.0',
        port: options.port,
        socket: {
          open: (socket) => {
            ensureState(socket);
          },
          data: (socket, data) => {
            const state = states.get(socket as object);
            if (!state || state.closed) return; // phantom / post-close
            state.dataFn?.(data);
          },
          end: (socket) => {
            const state = states.get(socket as object);
            if (!state || state.closed) return;
            state.endFn?.();
          },
          close: (socket) => {
            const state = states.get(socket as object);
            if (!state) return; // phantom: never opened, never dispatched
            state.closed = true;
            state.pending = null;
            for (const waiter of state.writeWaiters.splice(0)) {
              waiter.reject(new Error('Bun socket closed during write'));
            }
            state.closeFn?.();
          },
          drain: (socket) => {
            const state = states.get(socket as object);
            if (!state || state.closed) return;
            (state as { flushPending?: () => void }).flushPending?.();
            state.drainFn?.();
          },
          error: (socket, error) => {
            const state = states.get(socket as object);
            if (!state) return;
            state.errorFn?.(error);
          },
        },
      });
      let address: ConnectionAddress;
      try {
        address = checkBoundAddress(listener.hostname, listener.port, 'bun tcp host');
      } catch (e) {
        try {
          listener.stop(true);
        } catch {
          /* already failing closed */
        }
        throw e;
      }
      return {
        address,
        close: () => {
          listener.stop(false);
        },
      };
    },
  };
}

/** Adapt a Bun-global-shaped value to the neutral UDP host seam. */
export function bunUdpHost(bunGlobal: unknown): UdpHostLike {
  const bun = validateBunConnectionGlobal(bunGlobal);
  return {
    bind: async (options, onMessage) => {
      let errorFn: ((err: unknown) => void) | undefined;
      const socket = await bun.udpSocket({
        hostname: options.hostname,
        port: options.port,
        socket: {
          data: (_socket, data, port, address, flags) => {
            onMessage(data, { hostname: address, port }, { truncated: flags?.truncated });
          },
          error: (_socket, error) => {
            errorFn?.(error);
          },
        },
      });
      let address: ConnectionAddress;
      try {
        address = checkBoundAddress(socket.hostname, socket.port, 'bun udp host');
      } catch (e) {
        try {
          socket.close();
        } catch {
          /* already failing closed */
        }
        throw e;
      }
      return {
        address,
        send: (data, target) => {
          const result = socket.send(data, target.port, target.hostname);
          if (result === false || result === 0) {
            throw new Error('Bun udpSocket send reported failure');
          }
        },
        close: () => {
          socket.close();
        },
        onError: (fn) => {
          errorFn = fn;
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Deno
// ---------------------------------------------------------------------------

function adaptDenoConn(conn: DenoConnLike, onConnection: (c: TcpConnectionLike) => void): void {
  let dataFn: ((chunk: Uint8Array) => void) | undefined;
  let endFn: (() => void) | undefined;
  let closeFn: (() => void) | undefined;
  let errorFn: ((err: unknown) => void) | undefined;
  let closed = false;
  let paused = false;
  let resumeWaiter: (() => void) | undefined;
  const fireClose = (): void => {
    if (closed) return;
    closed = true;
    resumeWaiter?.();
    closeFn?.();
  };
  const connection: TcpConnectionLike = {
    write: async (data) => {
      let offset = 0;
      while (offset < data.length) {
        const written = await conn.write(data.subarray(offset));
        if (typeof written !== 'number' || written <= 0) {
          throw new Error('Deno conn write reported no progress');
        }
        offset += written;
      }
      return true;
    },
    end: async () => {
      if (typeof conn.closeWrite === 'function') {
        await conn.closeWrite();
      } else {
        conn.close();
        fireClose();
      }
    },
    destroy: () => {
      try {
        conn.close();
      } catch {
        /* already closed */
      }
      fireClose();
    },
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
      resumeWaiter?.();
      resumeWaiter = undefined;
    },
    onData: (fn) => {
      dataFn = fn;
    },
    onEnd: (fn) => {
      endFn = fn;
    },
    onClose: (fn) => {
      closeFn = fn;
    },
    onError: (fn) => {
      errorFn = fn;
    },
  };
  onConnection(connection);
  void (async () => {
    const buffer = new Uint8Array(16 * 1024);
    try {
      for (;;) {
        if (closed) return;
        if (paused) {
          await new Promise<void>((resolve) => {
            resumeWaiter = resolve;
          });
          continue;
        }
        const n = await conn.read(buffer);
        if (n === null) {
          endFn?.();
          return;
        }
        if (typeof n !== 'number' || n < 0 || n > buffer.length) {
          throw new Error('Deno conn read reported an invalid byte count');
        }
        if (n > 0) dataFn?.(new Uint8Array(buffer.subarray(0, n)));
      }
    } catch (e) {
      if (!closed) errorFn?.(e);
      fireClose();
    }
  })();
}

/** Adapt a Deno-global-shaped value to the neutral TCP host seam. */
export function denoTcpHost(denoGlobal: unknown): TcpHostLike {
  const deno = validateDenoConnectionGlobal(denoGlobal);
  return {
    listen: (options, onConnection) => {
      const listener = deno.listen({
        hostname: options.hostname,
        port: options.port,
        transport: 'tcp',
      });
      let address: ConnectionAddress;
      try {
        address = checkBoundAddress(listener.addr?.hostname, listener.addr?.port, 'deno tcp host');
      } catch (e) {
        try {
          listener.close();
        } catch {
          /* already failing closed */
        }
        throw e;
      }
      let closed = false;
      let errorFn: ((err: unknown) => void) | undefined;
      void (async () => {
        try {
          for (;;) {
            const conn = await listener.accept();
            if (closed) {
              try {
                conn.close();
              } catch {
                /* shutting down */
              }
              return;
            }
            adaptDenoConn(conn, onConnection);
          }
        } catch (e) {
          if (!closed) errorFn?.(e);
        }
      })();
      return {
        address,
        close: () => {
          closed = true;
          listener.close();
        },
        onError: (fn) => {
          errorFn = fn;
        },
      };
    },
  };
}

/** Adapt a Deno-global-shaped value to the neutral UDP host seam. */
export function denoUdpHost(denoGlobal: unknown): UdpHostLike {
  const deno = validateDenoConnectionGlobal(denoGlobal);
  return {
    bind: (options, onMessage) => {
      if (typeof deno.listenDatagram !== 'function') {
        throw new Error(
          'Deno UDP requires Deno.listenDatagram, an unstable API: run with ' +
            '--unstable-net, or supply an explicit host seam to serveUdp',
        );
      }
      const conn = deno.listenDatagram({
        hostname: options.hostname,
        port: options.port,
        transport: 'udp',
      });
      let address: ConnectionAddress;
      try {
        address = checkBoundAddress(conn.addr?.hostname, conn.addr?.port, 'deno udp host');
      } catch (e) {
        try {
          conn.close();
        } catch {
          /* already failing closed */
        }
        throw e;
      }
      let closed = false;
      let errorFn: ((err: unknown) => void) | undefined;
      void (async () => {
        try {
          for (;;) {
            const [data, sender] = await conn.receive();
            if (closed) return;
            const hostname = readMember(sender, 'hostname');
            const port = readMember(sender, 'port');
            // A misshapen sender is passed through for the shell to
            // reject with telemetry; it is never trusted here.
            onMessage(
              data instanceof Uint8Array ? new Uint8Array(data) : (data as Uint8Array),
              { hostname, port } as UdpSenderLike,
            );
          }
        } catch (e) {
          if (!closed) errorFn?.(e);
        }
      })();
      return {
        address,
        send: async (data, target) => {
          const written = await conn.send(data, {
            hostname: target.hostname,
            port: target.port,
            transport: 'udp',
          });
          if (written !== data.length) {
            throw new Error(
              `Deno datagram send wrote ${String(written)} of ${data.length} bytes`,
            );
          }
        },
        close: () => {
          closed = true;
          conn.close();
        },
        onError: (fn) => {
          errorFn = fn;
        },
      };
    },
  };
}

// ---------------------------------------------------------------------------
// Auto-resolution
// ---------------------------------------------------------------------------

export type ConnectionPlatform = 'bun' | 'deno' | 'node';

function detectPlatform(): ConnectionPlatform | null {
  const g = globalThis as Record<string, unknown>;
  const bun = g.Bun as { listen?: unknown; serve?: unknown } | undefined;
  if (bun && typeof bun.listen === 'function' && typeof bun.serve === 'function') {
    return 'bun';
  }
  const deno = g.Deno as { listen?: unknown; serve?: unknown } | undefined;
  if (deno && typeof deno.listen === 'function' && typeof deno.serve === 'function') {
    return 'deno';
  }
  const proc = g.process as { versions?: Record<string, string> } | undefined;
  if (typeof proc?.versions?.node === 'string') return 'node';
  return null;
}

function noSeamError(transport: 'tcp' | 'udp'): Error {
  const g = globalThis as Record<string, unknown>;
  const isWorkers = typeof g.WebSocketPair === 'function' && typeof g.caches === 'object';
  if (isWorkers) {
    return new Error(
      transport === 'tcp'
        ? 'serveTcp: Cloudflare inbound TCP is a beta Spectrum platform path that ' +
            'the endGO shell does not implement; failing closed instead of pretending. ' +
            'Run the TCP shell on Node/Bun/Deno, or supply an explicit host seam.'
        : 'serveUdp: Cloudflare Workers has no UDP shell (manifest: none); failing ' +
            'closed. Run the UDP shell on Node/Bun/Deno, or supply an explicit host seam.',
    );
  }
  return new Error(
    `serve${transport === 'tcp' ? 'Tcp' : 'Udp'}: no ${transport} host seam exists on ` +
      'this runtime (Fastly: none; unrecognized runtimes are not guessed). ' +
      'Run on Node/Bun/Deno, or supply an explicit host seam via { host }.',
  );
}

/** Resolve the current runtime's TCP host seam, or fail closed. */
export async function resolveTcpHost(): Promise<{
  host: TcpHostLike;
  platform: ConnectionPlatform;
}> {
  const platform = detectPlatform();
  const g = globalThis as Record<string, unknown>;
  switch (platform) {
    case 'bun':
      return { host: bunTcpHost(g.Bun), platform };
    case 'deno':
      return { host: denoTcpHost(g.Deno), platform };
    case 'node': {
      const mod: unknown = await import('node:net');
      return { host: nodeTcpHost(mod), platform };
    }
    default:
      throw noSeamError('tcp');
  }
}

/** Resolve the current runtime's UDP host seam, or fail closed. */
export async function resolveUdpHost(): Promise<{
  host: UdpHostLike;
  platform: ConnectionPlatform;
}> {
  const platform = detectPlatform();
  const g = globalThis as Record<string, unknown>;
  switch (platform) {
    case 'bun':
      return { host: bunUdpHost(g.Bun), platform };
    case 'deno': {
      const deno = g.Deno as { listenDatagram?: unknown };
      if (typeof deno.listenDatagram !== 'function') {
        throw new Error(
          'serveUdp: Deno UDP requires Deno.listenDatagram, an unstable API: ' +
            'run with --unstable-net, or supply an explicit host seam via { host }',
        );
      }
      return { host: denoUdpHost(g.Deno), platform };
    }
    case 'node': {
      const mod: unknown = await import('node:dgram');
      return { host: nodeUdpHost(mod), platform };
    }
    default:
      throw noSeamError('udp');
  }
}

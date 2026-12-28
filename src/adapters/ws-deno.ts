/**
 * Deno WebSocket adapter seam: `Deno.upgradeWebSocket` (HTTP/1.1
 * upgrade only) handing sockets to the portable StreamMultiplexer,
 * mirroring the Bun and Cloudflare upgrade seams. The host global is
 * shape-validated at handler construction and fails closed with
 * guidance where the upgrade seam is absent — a handler that silently
 * never upgrades is the failure this prevents.
 */
import {
  validateDenoConnectionGlobal,
  type DenoWebSocketLike,
} from '../platform/seams.js';
import type { Requestor } from '../types.js';
import {
  StreamMultiplexer,
  type WsAttachOptions,
  type WsSocket,
} from '../ws/multiplexer.js';

/** Attach-gate buffering defaults (finite; see DenoWsOptions). */
export const DENO_WS_ATTACH_DEFAULTS = Object.freeze({
  maxBufferedMessages: 64,
  maxBufferedBytes: 1024 * 1024,
});

export interface DenoWsOptions extends Omit<WsAttachOptions, 'path'> {
  /** Resolves the verified actor for a handshake request. */
  readonly actorFor: (request: Request) => Requestor | Promise<Requestor>;
  /** Origin allowlist check; return false to reject before upgrade. */
  readonly checkOrigin?: (request: Request) => boolean;
  /**
   * Max inbound messages buffered while the multiplexer attach gate
   * (authorize / conn.open) runs, before handlers register.
   * Default 64. Past the bound the socket is closed 1009 and the
   * buffered messages are dropped — never unbounded buffering.
   */
  readonly maxAttachBufferedMessages?: number;
  /** Byte bound for the same attach-gate buffer. Default 1 MiB. */
  readonly maxAttachBufferedBytes?: number;
  /**
   * Deno-global-shaped host; defaults to the runtime global.
   * Injectable for tests and non-Deno hosts.
   */
  readonly denoGlobal?: unknown;
}

function positiveIntOption(value: number | undefined, fallback: number, label: string): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new TypeError(`denoUpgradeHandler: ${label} must be a positive integer`);
  }
  return value;
}

/**
 * Adapt a Deno WebSocket to the multiplexer socket seam, buffering
 * inbound messages/close that arrive before the multiplexer registers
 * its handlers (attach runs the conn.open gate first), then flushing
 * them in arrival order. The buffer is bounded in count and bytes;
 * past the bound the socket closes 1009 and buffered messages drop.
 *
 * Binary frames: the shell sets binaryType 'arraybuffer' before
 * attaching. A Blob delivered anyway (host ignored the setting) is
 * read via arrayBuffer() in arrival order — never String(data),
 * which mangles binary to "[object Blob]". Unknown data types close
 * the socket 1003 instead of being coerced.
 */
function bufferedDenoSocket(
  socket: DenoWebSocketLike,
  limits: { maxMessages: number; maxBytes: number },
): WsSocket {
  const bufferedMessages: Array<string | Uint8Array> = [];
  let bufferedBytes = 0;
  let bufferedClose: { code?: number; reason?: string } | null = null;
  let messageFn: ((data: string | Uint8Array) => void) | null = null;
  let closeFn: ((code?: number, reason?: string) => void) | null = null;
  let dead = false;
  // Serializes async Blob reads so delivery stays in arrival order.
  let chain: Promise<void> = Promise.resolve();
  const encoder = new TextEncoder();

  const fail = (code: number, reason: string): void => {
    if (dead) return;
    dead = true;
    bufferedMessages.length = 0;
    bufferedBytes = 0;
    try {
      socket.close(code, reason);
    } catch {
      /* host already gone */
    }
    if (closeFn) closeFn(code, reason);
    else bufferedClose = { code, reason };
  };

  const deliver = (data: string | Uint8Array, byteLength: number): void => {
    if (dead) return;
    if (messageFn) {
      messageFn(data);
      return;
    }
    if (
      bufferedMessages.length + 1 > limits.maxMessages ||
      bufferedBytes + byteLength > limits.maxBytes
    ) {
      fail(1009, 'attach buffer limit exceeded');
      return;
    }
    bufferedMessages.push(data);
    bufferedBytes += byteLength;
  };

  socket.addEventListener('message', (event: { data?: unknown }) => {
    const data = event.data;
    chain = chain.then(async () => {
      if (dead) return;
      if (typeof data === 'string') {
        deliver(data, encoder.encode(data).length);
      } else if (data instanceof Uint8Array) {
        deliver(data, data.length);
      } else if (data instanceof ArrayBuffer) {
        deliver(new Uint8Array(data), data.byteLength);
      } else if (ArrayBuffer.isView(data)) {
        const bytes = new Uint8Array(
          data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength),
        );
        deliver(bytes, bytes.length);
      } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
        // Count the Blob against the attach bound before reading it.
        if (!messageFn && bufferedBytes + data.size > limits.maxBytes) {
          fail(1009, 'attach buffer limit exceeded');
          return;
        }
        const bytes = new Uint8Array(await data.arrayBuffer());
        deliver(bytes, bytes.length);
      } else {
        fail(1003, 'unsupported WebSocket data type');
      }
    }).catch(() => {
      fail(1011, 'WebSocket message decode failed');
    });
  });
  socket.addEventListener('close', (event: { code?: number; reason?: string }) => {
    if (dead) return;
    dead = true;
    if (closeFn) closeFn(event.code, event.reason);
    else bufferedClose = { code: event.code, reason: event.reason };
  });
  return {
    send: (data) => socket.send(data),
    close: (code, reason) => socket.close(code, reason),
    onMessage: (fn) => {
      messageFn = fn;
      for (const message of bufferedMessages.splice(0)) fn(message);
      bufferedBytes = 0;
    },
    onClose: (fn) => {
      closeFn = fn;
      if (bufferedClose) {
        const { code, reason } = bufferedClose;
        bufferedClose = null;
        fn(code, reason);
      }
    },
  };
}

/**
 * Builds a Deno fetch-handler fragment for WebSocket upgrades:
 * returns 426 for non-upgrade requests, 403 for origin/actor
 * rejection before upgrade, else the upgrade response from
 * Deno.upgradeWebSocket with the socket attached to the multiplexer.
 * Compose with serveDeno/denoFetchHandler by routing upgrade requests
 * here first. Throws at construction when the host has no
 * upgradeWebSocket seam.
 */
export function denoUpgradeHandler(
  multiplexer: StreamMultiplexer,
  opts: DenoWsOptions,
): (request: Request) => Promise<Response> {
  const maxMessages = positiveIntOption(
    opts.maxAttachBufferedMessages,
    DENO_WS_ATTACH_DEFAULTS.maxBufferedMessages,
    'maxAttachBufferedMessages',
  );
  const maxBytes = positiveIntOption(
    opts.maxAttachBufferedBytes,
    DENO_WS_ATTACH_DEFAULTS.maxBufferedBytes,
    'maxAttachBufferedBytes',
  );
  let deno;
  try {
    deno = validateDenoConnectionGlobal(
      opts.denoGlobal ?? (globalThis as { Deno?: unknown }).Deno,
    );
  } catch (e) {
    throw new Error(
      'denoUpgradeHandler: Deno runtime is not available or misshapen ' +
        `(${e instanceof Error ? e.message : e}). Use the Bun or Cloudflare ` +
        'WebSocket seams on those runtimes; Node and Fastly have no ' +
        'WebSocket shell yet.',
    );
  }
  if (typeof deno.upgradeWebSocket !== 'function') {
    throw new Error(
      'denoUpgradeHandler: host has no upgradeWebSocket seam; refusing to ' +
        'build a handler that would never upgrade',
    );
  }
  const upgradeWebSocket = deno.upgradeWebSocket;
  return async (request: Request): Promise<Response> => {
    if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') {
      return new Response('Expected WebSocket upgrade', { status: 426 });
    }
    if (opts.checkOrigin && !opts.checkOrigin(request)) {
      return new Response('Origin not allowed', { status: 403 });
    }
    let actor: Requestor;
    try {
      actor = await opts.actorFor(request);
    } catch {
      return new Response('Handshake rejected', { status: 403 });
    }
    const { socket, response } = upgradeWebSocket(request);
    try {
      socket.binaryType = 'arraybuffer';
      if (socket.binaryType !== 'arraybuffer') {
        throw new Error('host did not accept binaryType arraybuffer');
      }
    } catch {
      try {
        socket.close(1011, 'binary frame mode unavailable');
      } catch {
        /* host already gone */
      }
      return new Response('WebSocket binary mode unavailable', { status: 500 });
    }
    const url = new URL(request.url);
    await multiplexer.attach(
      bufferedDenoSocket(socket, { maxMessages, maxBytes }),
      actor,
      {
        ...opts,
        path: url.pathname,
        headers: request.headers,
      },
    );
    return response;
  };
}

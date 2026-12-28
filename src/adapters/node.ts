// Node adapter. The static host http import below is typed in the generic
// core compilation by the endGO-owned structural seam (see
// ../platform/seams.ts and the tsconfig "paths" stub); the real platform
// types are checked against that seam in the scoped conformance program
// (type-tests/platform-node.ts). Importing this adapter entry point on a
// runtime without the host http module fails at load, as before; the
// generic core never imports it.
import * as http from 'node:http';
import * as http2 from 'node:http2';

import {
  validateNodeHttp2Module,
  validateNodeHttpModule,
  type NodeHttpServer,
  type NodeIncomingMessage,
  type NodeServerResponse,
} from '../platform/seams.js';
import { markRequestTransport } from '../transport-label.js';
import type { endGOFetchApp } from './bun.js';

/**
 * Structural Node IncomingMessage subset, so consumers need no platform
 * type package to use this adapter's types.
 */
export type { NodeIncomingMessage } from '../platform/seams.js';

/** Structural Node ServerResponse subset. */
export type { NodeServerResponse } from '../platform/seams.js';

/** Structural Node http.Server subset returned by {@link serveNode}. */
export type { NodeHttpServer } from '../platform/seams.js';

/**
 * Options accepted by {@link serveNode}.
 */
export type NodeServeOptions =
  | number
  | {
      port?: number;
      hostname?: string;
      /**
       * Terminate HTTP/2 in process via the Node http2 compat API
       * (cleartext h2c with prior knowledge; TLS/ALPN termination
       * stays with the ingress in front, and HTTP/1.1 is not accepted
       * on this port — run a second serveNode for that). Explicit
       * opt-in only: the default shell is HTTP/1.1. Events are
       * labeled transport 'http2' from the negotiated version.
       * Trailers and native gRPC binding modes are capability
       * step (c), not claimed by this option.
       */
      http2?: boolean;
    };

/**
 * Converts an `http.IncomingMessage` into a Web Standard `Request`,
 * streaming the request body for methods other than `GET` and `HEAD`.
 */
function toWebRequest(nodeReq: NodeIncomingMessage): Request {
  const socket = nodeReq.socket as { encrypted?: boolean } | undefined;
  const protocol = socket?.encrypted ? 'https' : 'http';
  const authority = nodeReq.headers[':authority'];
  const host =
    (typeof authority === 'string' ? authority : undefined) ||
    nodeReq.headers.host ||
    'localhost';
  const rawPath = nodeReq.url || '/';

  let fullUrl: string;
  try {
    fullUrl = new URL(rawPath, `${protocol}://${host}`).href;
  } catch {
    fullUrl = `${protocol}://${host}/`;
  }

  const headers = new Headers();
  for (const [key, value] of Object.entries(nodeReq.headers)) {
    // HTTP/2 pseudo-headers are framing, not application headers.
    if (value === undefined || key.startsWith(':')) continue;
    if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(key, item);
      }
    } else {
      headers.set(key, value);
    }
  }

  const method = (nodeReq.method || 'GET').toUpperCase();
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
  };

  if (method !== 'GET' && method !== 'HEAD') {
    const encoder = new TextEncoder();
    init.body = new ReadableStream<Uint8Array>({
      start(controller) {
        nodeReq.on('data', (chunk: Uint8Array | string) => {
          const bytes =
            typeof chunk === 'string'
              ? encoder.encode(chunk)
              : chunk instanceof Uint8Array
                ? chunk
                : new Uint8Array(chunk);
          controller.enqueue(bytes);
        });
        nodeReq.on('end', () => {
          controller.close();
        });
        nodeReq.on('error', (err: Error) => {
          controller.error(err);
        });
      },
      cancel() {
        nodeReq.destroy();
      },
    });
    init.duplex = 'half';
  }

  const request = new Request(fullUrl, init);
  markRequestTransport(request, nodeReq.httpVersionMajor === 2 ? 'http2' : 'http1');
  return request;
}

/**
 * Waits for a Node.js `ServerResponse` drain or close event during backpressure.
 */
function waitForDrain(nodeRes: NodeServerResponse): Promise<void> {
  return new Promise((resolve, reject) => {
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const cleanup = () => {
      nodeRes.off('drain', onDrain);
      nodeRes.off('close', onClose);
      nodeRes.off('error', onError);
    };

    nodeRes.once('drain', onDrain);
    nodeRes.once('close', onClose);
    nodeRes.once('error', onError);
  });
}

/**
 * Writes a Web Standard `Response` back to a Node.js `http.ServerResponse`,
 * streaming body chunks with backpressure handling.
 */
async function writeWebResponse(
  webRes: Response,
  nodeRes: NodeServerResponse
): Promise<void> {
  const headersWithCookies = webRes.headers as Headers & {
    getSetCookie?: () => string[];
  };
  const setCookies =
    typeof headersWithCookies.getSetCookie === 'function'
      ? headersWithCookies.getSetCookie()
      : [];

  for (const [key, value] of webRes.headers.entries()) {
    if (key.toLowerCase() === 'set-cookie' && setCookies.length > 0) {
      continue;
    }
    nodeRes.setHeader(key, value);
  }

  if (setCookies.length > 0) {
    nodeRes.setHeader('set-cookie', setCookies);
  }

  nodeRes.writeHead(webRes.status);

  if (!webRes.body) {
    nodeRes.end();
    return;
  }

  const reader = webRes.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (nodeRes.destroyed || nodeRes.writableEnded) {
        await reader.cancel().catch(() => {});
        break;
      }
      if (value && value.byteLength > 0) {
        const canContinue = nodeRes.write(value);
        if (!canContinue) {
          await waitForDrain(nodeRes);
        }
      }
    }
  } finally {
    reader.releaseLock();
    if (!nodeRes.destroyed && !nodeRes.writableEnded) {
      nodeRes.end();
    }
  }
}

/**
 * Starts a Node.js `http.Server` bound to the provided endGO application's `fetch` handler.
 */
export function serveNode(
  app: endGOFetchApp,
  options?: NodeServeOptions,
  callback?: () => void
): NodeHttpServer {
  const port = typeof options === 'number' ? options : options?.port;
  const hostname = typeof options === 'object' ? options?.hostname : undefined;
  const http2Option = typeof options === 'object' ? options?.http2 : undefined;
  if (http2Option !== undefined && typeof http2Option !== 'boolean') {
    throw new TypeError('serveNode: http2 option must be a boolean');
  }
  const useHttp2 = http2Option === true;

  // Fail closed if the loaded host module does not match the seam shape
  // (partial compat layer, future drift) instead of failing obscurely
  // on first request. Validation, server creation (whose result shape
  // the seam wrapper proves), and the synchronous on/listen calls are
  // wrapped so a shape mismatch — including a throwing getter on the
  // returned server — surfaces as one clear startup error, and neither
  // emit nor callback fires for a server that does not exist.
  let server: NodeHttpServer;
  try {
    const handler = async (
      nodeReq: NodeIncomingMessage,
      nodeRes: NodeServerResponse,
    ) => {
      try {
        const webReq = toWebRequest(nodeReq);
        const webRes = await app.fetch(webReq);
        await writeWebResponse(webRes, nodeRes);
      } catch {
        if (!nodeRes.headersSent) {
          nodeRes.writeHead(500, { 'content-type': 'application/json' });
          nodeRes.end(JSON.stringify({ error: 'Internal Server Error' }));
        } else if (!nodeRes.destroyed) {
          nodeRes.destroy();
        }
      }
    };
    server = useHttp2
      ? validateNodeHttp2Module(http2).createServer(handler)
      : validateNodeHttpModule(http).createServer(handler);

    server.on('close', () => {
      void app.emit?.('shutdown', server);
    });

    server.listen(port, hostname, () => {
      void app.emit?.('startup', server);
      callback?.();
    });
  } catch (e) {
    throw new Error(
      `serveNode failed to start a valid ${useHttp2 ? 'http2' : 'http'} server (${e instanceof Error ? e.message : e}).`
    );
  }

  return server;
}

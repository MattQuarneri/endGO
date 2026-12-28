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

/** Malformed request target/authority: answered 400, app never runs. */
class BadRequestError extends Error {}

function isValidAuthority(value: string): boolean {
  if (value.length === 0 || value.length > 255) return false;
  if (/[\s/?#@\\]/.test(value)) return false;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return false;
  }
  let host = value;
  let port: string | undefined;
  if (value.startsWith('[')) {
    const close = value.indexOf(']');
    if (close === -1) return false;
    host = value.slice(1, close);
    const rest = value.slice(close + 1);
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return false;
      port = rest.slice(1);
    }
    if (!/^[0-9a-fA-F:.]+$/.test(host)) return false;
  } else {
    const colon = value.lastIndexOf(':');
    if (colon !== -1) {
      host = value.slice(0, colon);
      port = value.slice(colon + 1);
      if (host.includes(':')) return false; // unbracketed IPv6
    }
    if (!/^[A-Za-z0-9._-]+$/.test(host)) return false;
  }
  if (port !== undefined) {
    if (!/^\d+$/.test(port) || Number(port) > 65535) return false;
  }
  return true;
}

interface ConvertedRequest {
  readonly request: Request;
  /** True when a declared request body was not fully consumed. */
  readonly hasUnreadBody: () => boolean;
}

/**
 * Converts an `http.IncomingMessage` into a Web Standard `Request`,
 * streaming the request body pull-based for methods other than
 * `GET` and `HEAD`: the host stream is paused until the consumer
 * pulls, paused again when the web stream's queue is full, and
 * destroyed on cancel — never enqueued unboundedly ignoring
 * desiredSize.
 *
 * Request-target discipline: only origin-form paths are accepted.
 * A `//evil.example/...` (or `/\`, absolute-form, backslash, or
 * control-character) target is rejected 400 instead of letting the
 * URL parser reinterpret it as a different authority. The HTTP/2
 * `:authority` is surfaced as the `host` header when no Host header
 * is present, an authority/Host mismatch is rejected, and a
 * present-but-empty Host/:authority is rejected instead of falling
 * back to localhost.
 */
function toWebRequest(nodeReq: NodeIncomingMessage): ConvertedRequest {
  const socket = nodeReq.socket as { encrypted?: boolean } | undefined;
  const protocol = socket?.encrypted ? 'https' : 'http';

  const authorityRaw = nodeReq.headers[':authority'];
  const hostRaw = nodeReq.headers.host;
  if (Array.isArray(authorityRaw) || Array.isArray(hostRaw)) {
    throw new BadRequestError('duplicate authority/host');
  }
  const authority = typeof authorityRaw === 'string' ? authorityRaw : undefined;
  const hostHeader = typeof hostRaw === 'string' ? hostRaw : undefined;
  // A present-but-empty Host/:authority is malformed, not absent:
  // it must not fall through to the localhost default below (that
  // fallback is only for HTTP/1.0-style requests with no Host at
  // all), or an empty-Host request would be routed as localhost.
  if (authority === '' || hostHeader === '') {
    throw new BadRequestError('empty authority/host header');
  }
  if (
    authority !== undefined &&
    hostHeader !== undefined &&
    authority.toLowerCase() !== hostHeader.toLowerCase()
  ) {
    throw new BadRequestError(':authority and Host header disagree');
  }
  const host = authority || hostHeader || 'localhost';
  if (!isValidAuthority(host)) {
    throw new BadRequestError('invalid authority/host');
  }
  const schemeRaw = nodeReq.headers[':scheme'];
  if (typeof schemeRaw === 'string' && schemeRaw !== protocol) {
    throw new BadRequestError(':scheme does not match the connection');
  }

  const rawPath = nodeReq.url || '/';
  let path: string;
  if (rawPath === '*') {
    path = '/'; // OPTIONS asterisk-form
  } else {
    if (
      !rawPath.startsWith('/') ||
      rawPath.startsWith('//') ||
      rawPath.includes('\\') ||
      /[\s\u0000-\u001f\u007f]/.test(rawPath)
    ) {
      throw new BadRequestError('request target must be origin-form');
    }
    path = rawPath;
  }
  let fullUrl: string;
  try {
    const url = new URL(path, `${protocol}://${host}`);
    if (url.host.toLowerCase() !== host.toLowerCase()) {
      throw new BadRequestError('request target escaped the authority');
    }
    fullUrl = url.href;
  } catch (e) {
    if (e instanceof BadRequestError) throw e;
    throw new BadRequestError('unparseable request target');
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
  if (!headers.has('host') && authority !== undefined) {
    headers.set('host', authority);
  }

  const method = (nodeReq.method || 'GET').toUpperCase();
  const init: RequestInit & { duplex?: 'half' } = {
    method,
    headers,
  };

  const declaredBody =
    nodeReq.headers['transfer-encoding'] !== undefined ||
    (typeof nodeReq.headers['content-length'] === 'string' &&
      Number(nodeReq.headers['content-length']) > 0);
  let bodyEnded = false;
  let bodyCancelled = false;

  if (method !== 'GET' && method !== 'HEAD') {
    const encoder = new TextEncoder();
    init.body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          nodeReq.on('data', (chunk: Uint8Array | string) => {
            const bytes =
              typeof chunk === 'string'
                ? encoder.encode(chunk)
                : chunk instanceof Uint8Array
                  ? chunk
                  : new Uint8Array(chunk);
            try {
              controller.enqueue(bytes);
            } catch {
              nodeReq.pause();
              return;
            }
            if (
              controller.desiredSize !== null &&
              controller.desiredSize <= 0
            ) {
              nodeReq.pause();
            }
          });
          nodeReq.on('end', () => {
            bodyEnded = true;
            try {
              controller.close();
            } catch {
              /* already closed/cancelled */
            }
          });
          nodeReq.on('error', (err: Error) => {
            bodyEnded = true;
            try {
              controller.error(err);
            } catch {
              /* already closed/cancelled */
            }
          });
          // Attaching 'data' would flow immediately; pause until
          // the consumer pulls.
          nodeReq.pause();
        },
        pull() {
          if (!bodyEnded && !bodyCancelled) nodeReq.resume();
        },
        cancel() {
          bodyCancelled = true;
          nodeReq.destroy();
        },
      },
      { highWaterMark: 1 },
    );
    init.duplex = 'half';
  }

  const request = new Request(fullUrl, init);
  markRequestTransport(request, nodeReq.httpVersionMajor === 2 ? 'http2' : 'http1');
  return {
    request,
    // HTTP/2 DATA frames need no content-length/transfer-encoding
    // declaration, so an un-ended body-capable h2 request is unread
    // by definition after an early response.
    hasUnreadBody: () =>
      !bodyEnded &&
      (declaredBody ||
        (nodeReq.httpVersionMajor === 2 &&
          method !== 'GET' &&
          method !== 'HEAD')),
  };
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

/** Waits until the response is flushed (finish) or the socket closes. */
function waitForFinish(nodeRes: NodeServerResponse): Promise<void> {
  if (nodeRes.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const done = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      nodeRes.off('finish', done);
      nodeRes.off('close', done);
      nodeRes.off('error', done);
    };
    nodeRes.once('finish', done);
    nodeRes.once('close', done);
    nodeRes.once('error', done);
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
    await waitForFinish(nodeRes);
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
  await waitForFinish(nodeRes);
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
      let converted: ConvertedRequest | undefined;
      try {
        converted = toWebRequest(nodeReq);
        const webRes = await app.fetch(converted.request);
        await writeWebResponse(webRes, nodeRes);
        // Early response with an unread request body: the body
        // stream is paused, not buffered; destroy the request so
        // the socket cannot be reused with a body still in flight.
        // (After the response has flushed, per writeWebResponse.)
        if (converted.hasUnreadBody()) nodeReq.destroy();
      } catch (e) {
        if (!nodeRes.headersSent) {
          const badRequest = e instanceof BadRequestError;
          nodeRes.writeHead(badRequest ? 400 : 500, {
            'content-type': 'application/json',
          });
          nodeRes.end(
            JSON.stringify({
              error: badRequest ? 'Bad Request' : 'Internal Server Error',
            }),
          );
          await waitForFinish(nodeRes);
          if (!converted || converted.hasUnreadBody()) nodeReq.destroy();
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

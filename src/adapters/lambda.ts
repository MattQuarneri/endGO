import type { ExecutionContext } from '../types.js';

/**
 * AWS Lambda adapter: compile an endGO app's web `fetch` handler
 * into Lambda's event/result shapes for Function URL and API Gateway
 * HTTP API ingress (payload format 2.0) and REST API ingress
 * (payload format 1.0).
 *
 * Design: docs/deployment-targets.design.md §6. Honest limits:
 * bodies are fully buffered (no response streaming — the capability
 * manifest claims `responseStreaming: false` for `aws-lambda`, so a
 * streaming endpoint fails the deployment-target check instead of
 * silently buffering); no WebSocket (the API Gateway WebSocket API
 * is a different event shape and is refused); `waitUntil` work is
 * awaited inside the invocation because Lambda freezes the
 * environment after the response; the raw event is never forwarded
 * into `env`. Zero dependencies, structural event types.
 *
 * Entry shape:
 *   import { lambdaHandler } from 'endgo/adapters/lambda';
 *   export const handler = lambdaHandler(app);
 */

/** Minimal application contract accepted by the Lambda adapter.
 *  `env` is only ever the operator-supplied `options.env`. */
export interface LambdaFetchApp<TEnv = Record<string, unknown>> {
  fetch: (
    req: Request,
    env?: Partial<TEnv>,
    ctx?: ExecutionContext,
  ) => Response | Promise<Response>;
  emit?: (event: 'startup' | 'shutdown', payload?: unknown) => Promise<void>;
}

export type LambdaPayloadFormat = '1.0' | '2.0';

/** Structural subset of a payload-format 2.0 event (Function URL /
 *  API Gateway HTTP API). Extra fields are ignored, never forwarded. */
export interface LambdaEventV2 {
  version: '2.0';
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string>;
  cookies?: string[];
  requestContext?: {
    domainName?: string;
    http?: { method?: string; path?: string; protocol?: string };
    [key: string]: unknown;
  };
  body?: string | null;
  isBase64Encoded?: boolean;
  [key: string]: unknown;
}

/** Structural subset of a payload-format 1.0 event (REST API). */
export interface LambdaEventV1 {
  httpMethod: string;
  path: string;
  headers?: Record<string, string> | null;
  multiValueHeaders?: Record<string, string[]> | null;
  queryStringParameters?: Record<string, string> | null;
  multiValueQueryStringParameters?: Record<string, string[]> | null;
  requestContext?: { domainName?: string; [key: string]: unknown };
  body?: string | null;
  isBase64Encoded?: boolean;
  [key: string]: unknown;
}

export type LambdaEvent = LambdaEventV1 | LambdaEventV2;

export interface LambdaResultV2 {
  statusCode: number;
  headers: Record<string, string>;
  cookies: string[];
  body: string;
  isBase64Encoded: boolean;
}

export interface LambdaResultV1 {
  statusCode: number;
  headers: Record<string, string>;
  multiValueHeaders: Record<string, string[]>;
  body: string;
  isBase64Encoded: boolean;
}

export type LambdaResult = LambdaResultV1 | LambdaResultV2;

export type LambdaHandler = (
  event: unknown,
  context?: unknown,
) => Promise<LambdaResult>;

export interface LambdaAdapterOptions<TEnv = Record<string, unknown>> {
  /** Operator environment handed to the app as `env`. The raw event
   *  is never merged into it. */
  env?: Partial<TEnv>;
  /** URL scheme for the reconstructed request. Function URL and API
   *  Gateway ingress are HTTPS; `x-forwarded-proto` is not trusted.
   *  Shipped default: 'https'. */
  protocol?: 'https' | 'http';
  /** Decoded request-body cap. Shipped default 6 MiB, the Lambda
   *  sync-invoke payload ceiling. */
  maxRequestBodyBytes?: number;
  /** Buffered response-body cap. Shipped default 6 MiB. */
  maxResponseBodyBytes?: number;
  /** Content types always base64-encoded in the result
   *  (`type/subtype` or `type/*`). Bodies that are not valid UTF-8
   *  are base64-encoded regardless of content type. */
  binaryContentTypes?: readonly string[];
  /** App-error behavior: generic 502 with no message leakage
   *  (shipped default), or rethrow for Lambda error semantics.
   *  Malformed events always throw `LambdaAdapterError`. */
  onError?: '502' | 'throw';
}

/** Shipped defaults awaiting ratification, not decisions (design §8). */
export const DEFAULT_LAMBDA_ADAPTER_OPTIONS = Object.freeze({
  protocol: 'https',
  maxRequestBodyBytes: 6 * 1024 * 1024,
  maxResponseBodyBytes: 6 * 1024 * 1024,
  onError: '502',
} as const);

export const LAMBDA_BINARY_CONTENT_TYPES: readonly string[] = Object.freeze([
  'image/*', 'audio/*', 'video/*', 'font/*',
  'application/octet-stream', 'application/pdf', 'application/zip',
  'application/gzip', 'application/x-gzip', 'application/x-tar',
  'application/wasm', 'application/x-protobuf',
]);

export class LambdaAdapterError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'LambdaAdapterError';
    this.code = code;
  }
}

function fail(code: string, message: string): never {
  throw new LambdaAdapterError(code, message);
}

interface ResolvedOptions<TEnv> {
  env?: Partial<TEnv>;
  protocol: 'https' | 'http';
  maxRequestBodyBytes: number;
  maxResponseBodyBytes: number;
  binaryContentTypes: readonly string[];
  onError: '502' | 'throw';
}

function resolveOptions<TEnv>(
  options: LambdaAdapterOptions<TEnv> = {},
): ResolvedOptions<TEnv> {
  if (typeof options !== 'object' || options === null || Array.isArray(options)) {
    fail('LAMBDA_OPTIONS_INVALID', 'lambda adapter options must be an object');
  }
  const known = ['env', 'protocol', 'maxRequestBodyBytes', 'maxResponseBodyBytes',
    'binaryContentTypes', 'onError'];
  for (const key of Object.keys(options)) {
    if (!known.includes(key)) {
      fail('LAMBDA_OPTIONS_INVALID',
        `lambda adapter options name unknown field "${key}"; known fields: ${known.join(', ')}`);
    }
  }
  const protocol = options.protocol ?? DEFAULT_LAMBDA_ADAPTER_OPTIONS.protocol;
  if (protocol !== 'https' && protocol !== 'http') {
    fail('LAMBDA_OPTIONS_INVALID', `protocol must be "https" or "http", got ${JSON.stringify(protocol)}`);
  }
  const cap = (value: number | undefined, fallback: number, field: string): number => {
    const v = value ?? fallback;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0) {
      fail('LAMBDA_OPTIONS_INVALID', `${field} must be a positive integer, got ${String(v)}`);
    }
    return v;
  };
  const binaryContentTypes = options.binaryContentTypes ?? LAMBDA_BINARY_CONTENT_TYPES;
  if (!Array.isArray(binaryContentTypes)
      || binaryContentTypes.some(
        (t) => typeof t !== 'string' || !/^[a-z0-9!#$&^_.+-]+\/(?:[a-z0-9!#$&^_.+-]+|\*)$/.test(t),
      )) {
    fail('LAMBDA_OPTIONS_INVALID',
      'binaryContentTypes must be content types like "image/png" or "image/*"');
  }
  const onError = options.onError ?? DEFAULT_LAMBDA_ADAPTER_OPTIONS.onError;
  if (onError !== '502' && onError !== 'throw') {
    fail('LAMBDA_OPTIONS_INVALID', `onError must be "502" or "throw", got ${JSON.stringify(onError)}`);
  }
  return {
    env: options.env,
    protocol,
    maxRequestBodyBytes: cap(
      options.maxRequestBodyBytes,
      DEFAULT_LAMBDA_ADAPTER_OPTIONS.maxRequestBodyBytes,
      'maxRequestBodyBytes',
    ),
    maxResponseBodyBytes: cap(
      options.maxResponseBodyBytes,
      DEFAULT_LAMBDA_ADAPTER_OPTIONS.maxResponseBodyBytes,
      'maxResponseBodyBytes',
    ),
    binaryContentTypes: [...binaryContentTypes],
    onError,
  };
}

// ---------------------------------------------------------------------------
// Event -> Request
// ---------------------------------------------------------------------------

const METHOD = /^[A-Z][A-Z0-9!#$%&'*+.^_`|~-]*$/;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const HOST = /^(?:[A-Za-z0-9._-]+|\[[0-9A-Fa-f:]+\])(?::[0-9]{1,5})?$/;
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONTROL = /[\u0000-\u0008\u000a-\u001f\u007f]/;
const HOP_BY_HOP = new Set([
  'connection', 'keep-alive', 'proxy-connection', 'te', 'trailer',
  'transfer-encoding',
]);

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validatePath(path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    fail('LAMBDA_EVENT_INVALID', 'lambda event path must be a string starting with "/"');
  }
  if (CONTROL.test(path) || /[\s\\#?]/.test(path)) {
    fail('LAMBDA_EVENT_INVALID',
      'lambda event path contains whitespace, backslash, fragment, or query characters');
  }
  for (const segment of path.split('/')) {
    const decoded = segment.replace(/%2e/gi, '.');
    if (decoded === '.' || decoded === '..') {
      fail('LAMBDA_EVENT_INVALID',
        'lambda event path contains a dot segment; refusing to normalize it into a different route');
    }
  }
  return path;
}

function collectHeaders(
  pairs: readonly (readonly [string, string])[],
): { headers: Headers; host: string | null; contentLengths: string[] } {
  const headers = new Headers();
  let host: string | null = null;
  const contentLengths: string[] = [];
  const cookieParts: string[] = [];
  for (const [rawName, value] of pairs) {
    if (typeof rawName !== 'string' || !HEADER_NAME.test(rawName)) {
      fail('LAMBDA_EVENT_INVALID', 'lambda event carries an invalid header name');
    }
    if (typeof value !== 'string' || CONTROL.test(value) || /[\r\n]/.test(value)) {
      fail('LAMBDA_EVENT_INVALID',
        `lambda event header "${rawName.toLowerCase()}" carries control characters (header smuggling refused)`);
    }
    const name = rawName.toLowerCase();
    const trimmed = value.trim();
    if (name === 'upgrade' && /websocket/i.test(trimmed)) {
      fail('LAMBDA_WEBSOCKET_UNSUPPORTED',
        'websocket upgrade on HTTP ingress is not served by the Lambda adapter; ' +
        'the API Gateway WebSocket API is a different event shape (manifest: websocket none for aws-lambda)');
    }
    if (HOP_BY_HOP.has(name) || name === 'upgrade') continue;
    if (name === 'host') {
      if (host !== null && host !== trimmed) {
        fail('LAMBDA_EVENT_INVALID', 'lambda event carries conflicting host headers');
      }
      host = trimmed;
      continue;
    }
    if (name === 'content-length') {
      contentLengths.push(trimmed);
      continue;
    }
    if (name === 'cookie') {
      cookieParts.push(trimmed);
      continue;
    }
    try {
      headers.append(name, trimmed);
    } catch {
      fail('LAMBDA_EVENT_INVALID', `lambda event header "${name}" is not a valid web header`);
    }
  }
  if (cookieParts.length > 0) headers.set('cookie', cookieParts.join('; '));
  return { headers, host, contentLengths };
}

function decodeBody(
  body: unknown,
  isBase64Encoded: unknown,
  maxBytes: number,
): Uint8Array | null {
  if (isBase64Encoded !== undefined && typeof isBase64Encoded !== 'boolean') {
    fail('LAMBDA_EVENT_INVALID', 'lambda event isBase64Encoded must be boolean');
  }
  if (body === undefined || body === null || body === '') return null;
  if (typeof body !== 'string') {
    fail('LAMBDA_EVENT_INVALID', 'lambda event body must be a string');
  }
  let bytes: Uint8Array;
  if (isBase64Encoded) {
    if (!BASE64.test(body)) {
      fail('LAMBDA_EVENT_INVALID', 'lambda event body claims base64 but is not strict base64');
    }
    let binary: string;
    try {
      binary = atob(body);
    } catch {
      fail('LAMBDA_EVENT_INVALID', 'lambda event body is not decodable base64');
    }
    bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  } else {
    bytes = new TextEncoder().encode(body);
  }
  if (bytes.length > maxBytes) {
    fail('LAMBDA_BODY_TOO_LARGE',
      `lambda event body is ${bytes.length} bytes, over the adapter cap of ${maxBytes} bytes (buffered adapter; platform sync-invoke ceiling is 6 MiB)`);
  }
  return bytes;
}

export interface ParsedLambdaEvent {
  request: Request;
  format: LambdaPayloadFormat;
}

/** Translate a Lambda HTTP event into a web Request, strictly.
 *  Malformed or smuggling-shaped events throw `LambdaAdapterError`
 *  and never reach the app. */
export function parseLambdaEvent<TEnv = Record<string, unknown>>(
  event: unknown,
  options: LambdaAdapterOptions<TEnv> = {},
): ParsedLambdaEvent {
  const opts = resolveOptions(options);
  if (!isRecord(event)) {
    fail('LAMBDA_EVENT_INVALID',
      'lambda event must be an object (Function URL / API Gateway HTTP API payload 2.0, or REST API payload 1.0)');
  }
  let format: LambdaPayloadFormat;
  let method: string;
  let path: string;
  let query: string;
  const pairs: [string, string][] = [];
  let domainName: string | undefined;

  if (event.version === '2.0') {
    format = '2.0';
    const rc = isRecord(event.requestContext) ? event.requestContext : {};
    const http = isRecord(rc.http) ? rc.http : {};
    method = typeof http.method === 'string' ? http.method.toUpperCase() : '';
    path = validatePath(event.rawPath);
    const rawQuery = event.rawQueryString ?? '';
    if (typeof rawQuery !== 'string' || CONTROL.test(rawQuery) || /[\s#]/.test(rawQuery)) {
      fail('LAMBDA_EVENT_INVALID', 'lambda event rawQueryString contains whitespace or fragment characters');
    }
    query = rawQuery;
    domainName = typeof rc.domainName === 'string' ? rc.domainName : undefined;
    if (event.headers !== undefined) {
      if (!isRecord(event.headers)) {
        fail('LAMBDA_EVENT_INVALID', 'lambda event headers must be an object');
      }
      for (const [name, value] of Object.entries(event.headers)) {
        if (typeof value !== 'string') {
          fail('LAMBDA_EVENT_INVALID', `lambda event header "${name.toLowerCase()}" must be a string`);
        }
        pairs.push([name, value]);
      }
    }
    if (event.cookies !== undefined) {
      if (!Array.isArray(event.cookies)
          || event.cookies.some((c) => typeof c !== 'string')) {
        fail('LAMBDA_EVENT_INVALID', 'lambda event cookies must be an array of strings');
      }
      for (const cookie of event.cookies as string[]) pairs.push(['cookie', cookie]);
    }
  } else if (typeof event.httpMethod === 'string') {
    format = '1.0';
    method = event.httpMethod.toUpperCase();
    path = validatePath(event.path);
    const rc = isRecord(event.requestContext) ? event.requestContext : {};
    domainName = typeof rc.domainName === 'string' ? rc.domainName : undefined;
    const multi = event.multiValueHeaders;
    if (multi !== undefined && multi !== null) {
      if (!isRecord(multi)) {
        fail('LAMBDA_EVENT_INVALID', 'lambda event multiValueHeaders must be an object');
      }
      // multiValueHeaders is the superset when present; the single-
      // value map is ignored rather than merged into duplicates.
      for (const [name, values] of Object.entries(multi)) {
        if (!Array.isArray(values) || values.some((v) => typeof v !== 'string')) {
          fail('LAMBDA_EVENT_INVALID',
            `lambda event multiValueHeaders "${name.toLowerCase()}" must be an array of strings`);
        }
        for (const value of values as string[]) pairs.push([name, value]);
      }
    } else if (event.headers !== undefined && event.headers !== null) {
      if (!isRecord(event.headers)) {
        fail('LAMBDA_EVENT_INVALID', 'lambda event headers must be an object');
      }
      for (const [name, value] of Object.entries(event.headers)) {
        if (typeof value !== 'string') {
          fail('LAMBDA_EVENT_INVALID', `lambda event header "${name.toLowerCase()}" must be a string`);
        }
        pairs.push([name, value]);
      }
    }
    const params = new URLSearchParams();
    const multiQuery = event.multiValueQueryStringParameters;
    const singleQuery = event.queryStringParameters;
    if (multiQuery !== undefined && multiQuery !== null) {
      if (!isRecord(multiQuery)) {
        fail('LAMBDA_EVENT_INVALID', 'lambda event multiValueQueryStringParameters must be an object');
      }
      for (const [name, values] of Object.entries(multiQuery)) {
        if (!Array.isArray(values)
            || values.some((v) => typeof v !== 'string' && v !== null)) {
          fail('LAMBDA_EVENT_INVALID',
            'lambda event multiValueQueryStringParameters values must be arrays of strings');
        }
        for (const value of values as (string | null)[]) params.append(name, value ?? '');
      }
    } else if (singleQuery !== undefined && singleQuery !== null) {
      if (!isRecord(singleQuery)) {
        fail('LAMBDA_EVENT_INVALID', 'lambda event queryStringParameters must be an object');
      }
      for (const [name, value] of Object.entries(singleQuery)) {
        if (typeof value !== 'string' && value !== null) {
          fail('LAMBDA_EVENT_INVALID', 'lambda event queryStringParameters values must be strings');
        }
        params.append(name, value ?? '');
      }
    }
    query = params.toString();
  } else {
    fail('LAMBDA_EVENT_INVALID',
      'unrecognized lambda event shape: expected payload format 2.0 (version "2.0", Function URL / API Gateway HTTP API) or 1.0 (httpMethod, REST API); other event sources (SQS, S3, WebSocket API, ...) are not HTTP ingress');
  }

  if (!METHOD.test(method)) {
    fail('LAMBDA_EVENT_INVALID', 'lambda event carries an invalid HTTP method');
  }
  const { headers, host, contentLengths } = collectHeaders(pairs);
  const effectiveHost = host ?? domainName ?? 'lambda.invalid';
  if (!HOST.test(effectiveHost)) {
    fail('LAMBDA_EVENT_INVALID', 'lambda event host is not a valid host name');
  }
  const portMatch = /:([0-9]{1,5})$/.exec(effectiveHost);
  if (portMatch && Number(portMatch[1]) > 65535) {
    fail('LAMBDA_EVENT_INVALID', 'lambda event host port is out of range');
  }
  if (host !== null) headers.set('host', host);

  const body = decodeBody(event.body, event.isBase64Encoded, opts.maxRequestBodyBytes);
  const bodyLength = body?.length ?? 0;
  for (const declared of contentLengths) {
    if (!/^[0-9]+$/.test(declared) || Number(declared) !== bodyLength) {
      fail('LAMBDA_EVENT_INVALID',
        `lambda event content-length ${JSON.stringify(declared)} disagrees with the decoded body length ${bodyLength} (smuggling refused)`);
    }
  }
  if (body !== null && (method === 'GET' || method === 'HEAD')) {
    fail('LAMBDA_EVENT_INVALID',
      `${method} with a body cannot be expressed as a web Request; refusing to silently drop the body`);
  }

  const url = `${opts.protocol}://${effectiveHost}${path}${query ? `?${query}` : ''}`;
  let request: Request;
  try {
    request = new Request(url, {
      method,
      headers,
      body: body === null ? undefined : (body as BodyInit),
    });
  } catch (err) {
    fail('LAMBDA_EVENT_INVALID',
      `lambda event cannot be expressed as a web Request (${err instanceof Error ? err.message : 'invalid'})`);
  }
  return { request, format };
}

/** Convenience wrapper when only the Request is needed. */
export function lambdaEventToRequest<TEnv = Record<string, unknown>>(
  event: unknown,
  options: LambdaAdapterOptions<TEnv> = {},
): Request {
  return parseLambdaEvent(event, options).request;
}

// ---------------------------------------------------------------------------
// Response -> result
// ---------------------------------------------------------------------------

function isBinaryContentType(
  contentType: string | null,
  patterns: readonly string[],
): boolean {
  if (!contentType) return false;
  const mime = contentType.split(';', 1)[0].trim().toLowerCase();
  return patterns.some((p) => (p.endsWith('/*') ? mime.startsWith(p.slice(0, -1)) : mime === p));
}

function encodeBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Translate a web Response into a Lambda result in the event's
 *  payload format. The body is fully buffered and capped; repeated
 *  headers other than Set-Cookie are combined by the web Headers
 *  model before the adapter sees them (stated limit, design §6). */
export async function responseToLambdaResult<TEnv = Record<string, unknown>>(
  response: Response,
  format: LambdaPayloadFormat,
  options: LambdaAdapterOptions<TEnv> = {},
  requestMethod?: string,
): Promise<LambdaResult> {
  const opts = resolveOptions(options);
  if (!response || typeof response !== 'object'
      || typeof response.status !== 'number'
      || !response.headers || typeof response.headers.entries !== 'function'
      || typeof response.arrayBuffer !== 'function') {
    fail('LAMBDA_RESPONSE_INVALID', 'app did not return a web Response');
  }
  const status = response.status;
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    fail('LAMBDA_RESPONSE_INVALID', `app returned invalid status ${String(status)}`);
  }

  const headers: Record<string, string> = {};
  const getSetCookie = (response.headers as { getSetCookie?: unknown }).getSetCookie;
  const setCookies: string[] = typeof getSetCookie === 'function'
    ? ((getSetCookie as () => string[]).call(response.headers) ?? [])
    : [];
  for (const [name, value] of response.headers.entries()) {
    const lower = name.toLowerCase();
    if (lower === 'set-cookie') {
      if (typeof getSetCookie !== 'function') setCookies.push(value);
      continue;
    }
    if (HOP_BY_HOP.has(lower) || lower === 'content-length') continue;
    if (!HEADER_NAME.test(lower) || CONTROL.test(value) || /[\r\n]/.test(value)) {
      fail('LAMBDA_RESPONSE_INVALID', `app returned an invalid "${lower}" header`);
    }
    headers[lower] = value;
  }
  for (const cookie of setCookies) {
    if (typeof cookie !== 'string' || CONTROL.test(cookie) || /[\r\n]/.test(cookie)) {
      fail('LAMBDA_RESPONSE_INVALID', 'app returned an invalid set-cookie header');
    }
  }

  const noBody = status === 204 || status === 205 || status === 304
    || requestMethod === 'HEAD';
  const bytes = noBody
    ? new Uint8Array(0)
    : new Uint8Array(await response.arrayBuffer());
  if (bytes.length > opts.maxResponseBodyBytes) {
    fail('LAMBDA_BODY_TOO_LARGE',
      `app response body is ${bytes.length} bytes, over the adapter cap of ${opts.maxResponseBodyBytes} bytes (buffered adapter; platform sync-invoke ceiling is 6 MiB)`);
  }

  let body = '';
  let isBase64Encoded = false;
  if (bytes.length > 0) {
    const binary = isBinaryContentType(headers['content-type'] ?? null, opts.binaryContentTypes)
      || headers['content-encoding'] !== undefined;
    if (binary) {
      body = encodeBase64(bytes);
      isBase64Encoded = true;
    } else {
      try {
        body = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
      } catch {
        body = encodeBase64(bytes);
        isBase64Encoded = true;
      }
    }
  }

  if (format === '2.0') {
    return { statusCode: status, headers, cookies: setCookies, body, isBase64Encoded };
  }
  return {
    statusCode: status,
    headers,
    multiValueHeaders: setCookies.length > 0 ? { 'set-cookie': setCookies } : {},
    body,
    isBase64Encoded,
  };
}

// ---------------------------------------------------------------------------
// Handler
// ---------------------------------------------------------------------------

/**
 * Adapt an endGO app to a Lambda handler:
 * `export const handler = lambdaHandler(app)`. Malformed events
 * throw `LambdaAdapterError` before the app runs; app errors return
 * a generic 502 (shipped default) with no message leakage.
 */
export function lambdaHandler<TEnv = Record<string, unknown>>(
  app: LambdaFetchApp<TEnv>,
  options: LambdaAdapterOptions<TEnv> = {},
): LambdaHandler {
  if (!app || typeof app.fetch !== 'function') {
    fail('LAMBDA_OPTIONS_INVALID',
      'lambdaHandler needs an endGO app with a fetch handler; use serveBun from "endgo/adapters/bun" for a listening process, or export default app for Cloudflare Workers');
  }
  const opts = resolveOptions(options);
  try {
    void app.emit?.('startup');
  } catch {
    // A startup listener failure must not prevent handler creation;
    // request handling surfaces app errors per invocation.
  }
  return async (event: unknown): Promise<LambdaResult> => {
    const { request, format } = parseLambdaEvent(event, options);
    const pending: Promise<unknown>[] = [];
    const ctx: ExecutionContext = {
      waitUntil: (promise) => {
        pending.push(Promise.resolve(promise));
      },
    };
    try {
      const response = await app.fetch(request, opts.env, ctx);
      const result = await responseToLambdaResult(response, format, options, request.method);
      // Lambda freezes after the response: background work completes
      // inside the invocation or not at all. Failures settle without
      // changing the response (backgroundAfterResponse is not claimed).
      await Promise.allSettled(pending);
      return result;
    } catch (err) {
      await Promise.allSettled(pending);
      if (opts.onError === 'throw') throw err;
      const body = JSON.stringify({ error: 'internal' });
      const headers = { 'content-type': 'application/json' };
      return format === '2.0'
        ? { statusCode: 502, headers, cookies: [], body, isBase64Encoded: false }
        : { statusCode: 502, headers, multiValueHeaders: {}, body, isBase64Encoded: false };
    }
  };
}

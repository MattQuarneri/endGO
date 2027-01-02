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
// Hop-by-hop headers that must never reach the app: refused, not
// silently dropped, because their presence in a materialized event
// is a discrepancy (smuggling shape), not a transport detail.
// `connection`/`keep-alive` are handled by honoring the Connection
// token list (named headers are removed) since clients legitimately
// send them and ingress may pass them through.
const HOP_BY_HOP_REFUSED = new Set([
  'proxy-connection', 'proxy-authorization', 'te', 'trailer',
  'transfer-encoding', 'upgrade',
]);
const HOP_BY_HOP_DROPPED = new Set(['connection', 'keep-alive']);
const MAX_HEADER_PAIRS = 512;
const MAX_HEADER_BYTES = 64 * 1024;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function validatePath(path: unknown): string {
  if (typeof path !== 'string' || !path.startsWith('/')) {
    fail('LAMBDA_EVENT_INVALID', 'lambda event path must be a string starting with "/"');
  }
  if (CONTROL.test(path) || /[\s\\#?]/.test(path) || /%00/i.test(path)) {
    fail('LAMBDA_EVENT_INVALID',
      'lambda event path contains whitespace, backslash, fragment, query, or NUL characters');
  }
  if (path.startsWith('//')) {
    fail('LAMBDA_EVENT_INVALID',
      'lambda event path starts with "//" (protocol-relative shape); refusing to route it');
  }
  for (const segment of path.split('/')) {
    const decoded = segment.replace(/%2e/gi, '.');
    if (decoded === '.' || decoded === '..' || decoded.startsWith('..;')) {
      fail('LAMBDA_EVENT_INVALID',
        'lambda event path contains a dot segment; refusing to normalize it into a different route');
    }
  }
  return path;
}

function collectHeaders(
  pairs: readonly (readonly [string, string])[],
): { headers: Headers; host: string | null; contentLengths: string[] } {
  if (pairs.length > MAX_HEADER_PAIRS) {
    fail('LAMBDA_EVENT_INVALID',
      `lambda event carries ${pairs.length} headers, over the adapter cap of ${MAX_HEADER_PAIRS}`);
  }
  let headerBytes = 0;
  for (const [name, value] of pairs) headerBytes += name.length + value.length;
  if (headerBytes > MAX_HEADER_BYTES) {
    fail('LAMBDA_EVENT_INVALID',
      `lambda event headers total ${headerBytes} bytes, over the adapter cap of ${MAX_HEADER_BYTES}`);
  }
  // Honor the Connection token list: headers it names are hop-by-hop
  // and are removed before the app sees them.
  const connectionTokens = new Set<string>();
  for (const [rawName, value] of pairs) {
    if (typeof rawName === 'string' && rawName.toLowerCase() === 'connection'
        && typeof value === 'string') {
      for (const token of value.split(',')) {
        const t = token.trim().toLowerCase();
        if (t) connectionTokens.add(t);
      }
    }
  }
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
    if (HOP_BY_HOP_REFUSED.has(name)) {
      fail('LAMBDA_EVENT_INVALID',
        `lambda event carries hop-by-hop header "${name}"; refusing rather than silently dropping it (smuggling shape)`);
    }
    if (HOP_BY_HOP_DROPPED.has(name)) continue;
    if (connectionTokens.has(name)) continue;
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
  if (cookieParts.length > 0) {
    try {
      headers.set('cookie', cookieParts.join('; '));
    } catch {
      fail('LAMBDA_EVENT_INVALID', 'lambda event cookie header is not a valid web header');
    }
  }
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
    // Decoded length is known from the encoded length; refuse
    // before decoding so the cap bounds work, not just the result.
    const padding = body.endsWith('==') ? 2 : body.endsWith('=') ? 1 : 0;
    if (Math.floor(body.length / 4) * 3 - padding > maxBytes) {
      fail('LAMBDA_BODY_TOO_LARGE',
        `lambda event body decodes past the adapter cap of ${maxBytes} bytes (buffered adapter; platform sync-invoke ceiling is 6 MiB)`);
    }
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
    // UTF-8 byte length is never below the UTF-16 unit count.
    if (body.length > maxBytes) {
      fail('LAMBDA_BODY_TOO_LARGE',
        `lambda event body is over the adapter cap of ${maxBytes} bytes (buffered adapter; platform sync-invoke ceiling is 6 MiB)`);
    }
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
  return parseLambdaEventResolved(event, resolveOptions(options));
}

function parseLambdaEventResolved<TEnv>(
  event: unknown,
  opts: ResolvedOptions<TEnv>,
): ParsedLambdaEvent {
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

  const eventVersion = event.version;
  const eventHttpMethod = event.httpMethod;
  if (eventVersion === '2.0') {
    format = '2.0';
    const rc = isRecord(event.requestContext) ? event.requestContext : {};
    const http = isRecord(rc.http) ? rc.http : {};
    method = typeof http.method === 'string' ? http.method.toUpperCase() : '';
    path = validatePath(event.rawPath);
    const rawQuery = event.rawQueryString ?? '';
    if (typeof rawQuery !== 'string' || CONTROL.test(rawQuery) || /[\s#]/.test(rawQuery)
        || rawQuery.startsWith('?')) {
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
  } else if (typeof eventHttpMethod === 'string') {
    format = '1.0';
    method = eventHttpMethod.toUpperCase();
    path = validatePath(event.path);
    const rc = isRecord(event.requestContext) ? event.requestContext : {};
    domainName = typeof rc.domainName === 'string' ? rc.domainName : undefined;
    const multi = event.multiValueHeaders;
    if (multi !== undefined && multi !== null && !isRecord(multi)) {
      fail('LAMBDA_EVENT_INVALID', 'lambda event multiValueHeaders must be an object');
    }
    const multiUsable = isRecord(multi) && Object.keys(multi).length > 0;
    if (multi !== undefined && multi !== null && multiUsable) {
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
    if (multiQuery !== undefined && multiQuery !== null && !isRecord(multiQuery)) {
      fail('LAMBDA_EVENT_INVALID', 'lambda event multiValueQueryStringParameters must be an object');
    }
    const multiQueryUsable = isRecord(multiQuery) && Object.keys(multiQuery).length > 0;
    if (multiQuery !== undefined && multiQuery !== null && multiQueryUsable) {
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
  if (method === 'CONNECT' || method === 'TRACE') {
    fail('LAMBDA_EVENT_INVALID',
      `${method} is not served on Lambda HTTP ingress; refusing rather than forwarding it to the app`);
  }
  const { headers, host, contentLengths } = collectHeaders(pairs);
  const effectiveHost = host ?? domainName;
  if (effectiveHost === undefined) {
    fail('LAMBDA_EVENT_INVALID',
      'lambda event carries neither a host header nor requestContext.domainName; refusing to invent a host for URL construction');
  }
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
  // Some runtimes silently normalize unknown methods to GET when
  // constructing a Request; that would route a non-GET request (with
  // its body) into GET handlers. Verify, never downgrade.
  if (request.method !== method) {
    fail('LAMBDA_EVENT_INVALID',
      `runtime normalized method ${method} to ${request.method}; refusing to serve a downgraded method`);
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
  return responseToLambdaResultResolved(response, format, resolveOptions(options), requestMethod);
}

async function readResponseBodyCapped(
  response: Response,
  maxBytes: number,
): Promise<Uint8Array> {
  // Stream with the cap enforced as bytes arrive: a streaming body
  // must not be buffered unbounded before the cap is checked.
  const body = (response as { body?: unknown }).body;
  const getReader = (body as { getReader?: unknown } | null)?.getReader;
  if (body && typeof getReader === 'function') {
    const reader = (getReader as () => {
      read(): Promise<{ done: boolean; value?: Uint8Array }>;
      cancel(): Promise<void>;
    }).call(body);
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) {
        await reader.cancel().catch(() => {});
        fail('LAMBDA_RESPONSE_INVALID', 'app response body stream yielded a non-byte chunk');
      }
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        fail('LAMBDA_BODY_TOO_LARGE',
          `app response body is over the adapter cap of ${maxBytes} bytes (buffered adapter; platform sync-invoke ceiling is 6 MiB)`);
      }
      chunks.push(value);
    }
    const out = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) { out.set(chunk, offset); offset += chunk.length; }
    return out;
  }
  const buffer = await response.arrayBuffer();
  if (!(buffer instanceof ArrayBuffer)) {
    fail('LAMBDA_RESPONSE_INVALID', 'app response arrayBuffer() did not return an ArrayBuffer');
  }
  if (buffer.byteLength > maxBytes) {
    fail('LAMBDA_BODY_TOO_LARGE',
      `app response body is ${buffer.byteLength} bytes, over the adapter cap of ${maxBytes} bytes (buffered adapter; platform sync-invoke ceiling is 6 MiB)`);
  }
  return new Uint8Array(buffer);
}

async function responseToLambdaResultResolved<TEnv>(
  response: Response,
  format: LambdaPayloadFormat,
  opts: ResolvedOptions<TEnv>,
  requestMethod?: string,
): Promise<LambdaResult> {
  if (!response || typeof response !== 'object'
      || typeof response.status !== 'number'
      || !response.headers || typeof response.headers.entries !== 'function'
      || typeof response.arrayBuffer !== 'function') {
    fail('LAMBDA_RESPONSE_INVALID', 'app did not return a web Response');
  }
  const status = response.status;
  if (!Number.isInteger(status) || status < 200 || status > 599) {
    fail('LAMBDA_RESPONSE_INVALID', `app returned invalid status ${String(status)}`);
  }

  const headers: Record<string, string> = {};
  const getSetCookie = (response.headers as { getSetCookie?: unknown }).getSetCookie;
  let setCookies: string[] = [];
  if (typeof getSetCookie === 'function') {
    const raw = (getSetCookie as () => unknown).call(response.headers);
    if (!Array.isArray(raw) || raw.some((c) => typeof c !== 'string')) {
      fail('LAMBDA_RESPONSE_INVALID', 'app response getSetCookie() did not return an array of strings');
    }
    setCookies = [...raw];
  }
  for (const [name, value] of response.headers.entries()) {
    if (typeof name !== 'string' || typeof value !== 'string') {
      fail('LAMBDA_RESPONSE_INVALID', 'app returned a non-string response header');
    }
    const lower = name.toLowerCase();
    if (lower === 'set-cookie') {
      if (typeof getSetCookie !== 'function') setCookies.push(value);
      continue;
    }
    if (HOP_BY_HOP_REFUSED.has(lower) || HOP_BY_HOP_DROPPED.has(lower)
        || lower === 'content-length') continue;
    if (!HEADER_NAME.test(lower) || CONTROL.test(value) || /[\r\n]/.test(value)
        || lower === '__proto__' || lower === 'constructor' || lower === 'prototype') {
      fail('LAMBDA_RESPONSE_INVALID', `app returned an invalid "${lower}" header`);
    }
    if (Object.prototype.hasOwnProperty.call(headers, lower)) {
      fail('LAMBDA_RESPONSE_INVALID',
        `app returned duplicate "${lower}" response headers the web Headers model should have combined`);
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
    : await readResponseBodyCapped(response, opts.maxResponseBodyBytes);

  let body = '';
  let isBase64Encoded = false;
  if (bytes.length > 0) {
    const contentEncoding = headers['content-encoding']?.trim().toLowerCase();
    const binary = isBinaryContentType(headers['content-type'] ?? null, opts.binaryContentTypes)
      || (contentEncoding !== undefined && contentEncoding !== 'identity');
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
    void Promise.resolve(app.emit?.('startup')).catch(() => {});
  } catch {
    // A startup listener failure must not prevent handler creation;
    // request handling surfaces app errors per invocation.
  }
  return async (event: unknown): Promise<LambdaResult> => {
    const { request, format } = parseLambdaEventResolved(event, opts);
    const pending: Promise<unknown>[] = [];
    const ctx: ExecutionContext = {
      waitUntil: (promise) => {
        pending.push(Promise.resolve(promise));
      },
    };
    try {
      const response = await app.fetch(request, opts.env, ctx);
      const result = await responseToLambdaResultResolved(response, format, opts, request.method);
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

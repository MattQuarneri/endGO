/**
 * endGO Agentic AI TYPE providers: procedural execution against vendor
 * wire shapes (design §4). OpenAI-compatible cloud, local (same wire,
 * loopback-pinned), Anthropic-style messages translation, and the
 * deterministic labelled demo provider.
 *
 * Credential invariants (design §5): a key lives only in its provider
 * closure, is sent only to the pinned origin on fixed paths, redirects
 * are refused rather than followed, and results/errors are field-picked
 * and redacted — raw provider payloads never pass through.
 */
import {
  AgenticAiError,
  aiFail,
  defaultAiFetch,
  redactSecrets,
  type AiFetch,
  type AiFetchResponse,
  type AiProvider,
  type ChatMessage,
  type ProviderCallOptions,
  type ProviderChatChunk,
  type ProviderChatRequest,
  type ProviderChatResult,
  type ProviderEmbeddingResult,
  type ToolCall,
  type Usage,
} from './core.js';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v ? v : undefined;
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : undefined;

// ---------------------------------------------------------------------------
// Base-URL pinning (SSRF / credential-exfiltration guard, design §5.3)
// ---------------------------------------------------------------------------

function ipv4Parts(host: string): number[] | undefined {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return undefined;
  const parts = m.slice(1).map(Number);
  return parts.every((p) => p <= 255) ? parts : undefined;
}


/** Expand an IPv6 literal to 8 groups, or undefined when malformed. */
function expandIpv6(host: string): number[] | undefined {
  let text = host;
  // Trailing dotted-quad (e.g. ::ffff:127.0.0.1 before normalization).
  const dotted = /(\d+\.\d+\.\d+\.\d+)$/.exec(text);
  if (dotted) {
    const parts = ipv4Parts(dotted[1]);
    if (!parts) return undefined;
    const hi = ((parts[0] << 8) | parts[1]).toString(16);
    const lo = ((parts[2] << 8) | parts[3]).toString(16);
    text = `${text.slice(0, dotted.index)}${hi}:${lo}`;
  }
  const halves = text.split('::');
  if (halves.length > 2) return undefined;
  const parse = (s: string): number[] | undefined => {
    if (!s) return [];
    const groups = s.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN));
    return groups.some((g) => Number.isNaN(g)) ? undefined : groups;
  };
  if (halves.length === 1) {
    const groups = parse(halves[0]);
    return groups && groups.length === 8 ? groups : undefined;
  }
  const left = parse(halves[0]);
  const right = parse(halves[1]);
  if (!left || !right || left.length + right.length > 7) return undefined;
  return [...left, ...new Array(8 - left.length - right.length).fill(0), ...right];
}

type HostClass = 'loopback' | 'private' | 'public' | 'hostname';

export function classifyHost(rawHost: string): HostClass {
  const host = rawHost.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || host.endsWith('.localhost')) return 'loopback';
  if (host.endsWith('.local')) return 'private'; // mDNS home network
  const v4 = ipv4Parts(host);
  if (v4) {
    const [a, b] = v4;
    if (a === 127) return 'loopback';
    if (
      a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 169 && b === 254) ||
      (a === 100 && b >= 64 && b <= 127) || (a === 192 && b === 0) ||
      (a === 198 && (b === 18 || b === 19)) || a >= 224
    ) {
      return 'private';
    }
    return 'public';
  }
  if (host.includes(':')) {
    // IPv6 literal (URL parser has normalized it, e.g. an IPv4-mapped
    // address arrives as ::ffff:7f00:1, not ::ffff:127.0.0.1).
    const groups = expandIpv6(host);
    if (!groups) return 'private'; // unparseable literal: fail closed
    if (groups.every((g) => g === 0)) return 'private'; // :: unspecified
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) {
      return 'loopback'; // ::1
    }
    // IPv4-mapped ::ffff:a.b.c.d and IPv4-compatible ::a.b.c.d embed
    // an IPv4 address in the last 32 bits: classify by that address,
    // so a mapped loopback/private address cannot slip past as public.
    const embeddedV4 = (): string =>
      `${groups[6] >> 8}.${groups[6] & 0xff}.${groups[7] >> 8}.${groups[7] & 0xff}`;
    if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) {
      return classifyHost(embeddedV4());
    }
    if (groups.slice(0, 6).every((g) => g === 0)) {
      return classifyHost(embeddedV4());
    }
    if (groups[0] === 0x2002) {
      // 6to4 embeds an IPv4 address in groups 1-2.
      const v4 = `${groups[1] >> 8}.${groups[1] & 0xff}.${groups[2] >> 8}.${groups[2] & 0xff}`;
      return classifyHost(v4) === 'public' ? 'public' : 'private';
    }
    const head = groups[0];
    if ((head & 0xffc0) === 0xfe80) return 'private'; // fe80::/10 link-local
    if ((head & 0xfe00) === 0xfc00) return 'private'; // fc00::/7 unique-local
    if ((head & 0xff00) === 0xff00) return 'private'; // multicast
    return 'public';
  }
  return 'hostname';
}

export type BaseUrlMode = 'cloud' | 'local' | 'mcp';

/**
 * Validate and pin a provider base URL at construction. The returned
 * string is the only origin the credential can ever be sent to; paths
 * are fixed by the provider, model names travel in bodies.
 */
export function pinBaseUrl(
  raw: string,
  mode: BaseUrlMode,
  opts: { allowPrivateNetwork?: boolean; what?: string } = {},
): string {
  const what = opts.what ?? 'baseUrl';
  if (typeof raw !== 'string' || !raw || /[\s\x00-\x1f\x7f]/.test(raw)) {
    aiFail('PROVIDER_NOT_CONFIGURED', `${what} must be a URL string (fail closed)`);
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    aiFail('PROVIDER_NOT_CONFIGURED', `${what} is not a valid URL (fail closed)`);
  }
  url = url!;
  if (url.username || url.password) {
    aiFail('PROVIDER_BASE_URL_REFUSED', `${what} must not carry userinfo credentials`);
  }
  if (url.search || url.hash) {
    aiFail('PROVIDER_BASE_URL_REFUSED', `${what} must not carry a query string or fragment`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    aiFail('PROVIDER_BASE_URL_REFUSED', `${what} must be http or https`);
  }
  const hostClass = classifyHost(url.hostname);
  const allowPrivate = opts.allowPrivateNetwork === true;
  if (mode === 'cloud') {
    if (url.protocol !== 'https:') {
      aiFail('PROVIDER_BASE_URL_REFUSED', `${what} for a cloud provider must be https so the key never travels in cleartext`);
    }
    if (hostClass === 'loopback' || hostClass === 'private') {
      aiFail(
        'PROVIDER_BASE_URL_REFUSED',
        `${what} host is loopback/private; a cloud provider key is never sent there ` +
        '(use the local provider for a local endpoint)',
      );
    }
  } else if (mode === 'local') {
    if (hostClass === 'public') {
      aiFail(
        'PROVIDER_BASE_URL_REFUSED',
        `${what} host is public; the local provider refuses to be repointed at the internet`,
      );
    }
    if (hostClass !== 'loopback' && !allowPrivate) {
      aiFail(
        'PROVIDER_BASE_URL_REFUSED',
        `${what} host is not loopback; set allowPrivateNetwork explicitly for a LAN model server`,
      );
    }
  } else {
    // mcp: https anywhere non-private; http only to loopback; LAN opt-in.
    if (hostClass === 'private' && !allowPrivate) {
      aiFail(
        'PROVIDER_BASE_URL_REFUSED',
        `${what} host is private; set allowPrivateNetwork explicitly for a LAN MCP server`,
      );
    }
    if (url.protocol === 'http:' && hostClass !== 'loopback' && !allowPrivate) {
      aiFail('PROVIDER_BASE_URL_REFUSED', `${what} over http is loopback-only (https elsewhere)`);
    }
    if (url.protocol === 'http:' && hostClass === 'public') {
      aiFail('PROVIDER_BASE_URL_REFUSED', `${what} over http to a public host is refused`);
    }
  }
  return url.toString().replace(/\/$/, '');
}

function validateApiKey(key: string | undefined, what: string, required: boolean): string | undefined {
  if (key === undefined || key === '') {
    if (required) aiFail('PROVIDER_NOT_CONFIGURED', `${what} is required (fail closed)`);
    return undefined;
  }
  if (typeof key !== 'string' || /[\s\x00-\x1f\x7f]/.test(key)) {
    aiFail('PROVIDER_NOT_CONFIGURED', `${what} is malformed (fail closed)`);
  }
  return key;
}

// ---------------------------------------------------------------------------
// Shared HTTP plumbing over the structural fetch seam
// ---------------------------------------------------------------------------

const MAX_ERROR_BODY_BYTES = 8192;
const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;

async function readBodyCapped(
  response: AiFetchResponse,
  cap: number,
  what: string,
): Promise<string> {
  // Prefer streaming read so a hostile/huge body is bounded before it
  // is fully buffered; fall back to text() for minimal fetch seams.
  const body = response.body as
    | { getReader?: () => ReadableStreamDefaultReader<Uint8Array> }
    | AsyncIterable<Uint8Array>
    | null;
  if (body && typeof (body as { getReader?: unknown }).getReader === 'function') {
    const reader = (body as { getReader: () => ReadableStreamDefaultReader<Uint8Array> }).getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > cap) {
        await reader.cancel().catch(() => undefined);
        aiFail('PROVIDER_RESPONSE_TOO_LARGE', `${what} response exceeds ${cap} bytes`, 502);
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
  const text = await response.text();
  if (new TextEncoder().encode(text).length > cap) {
    aiFail('PROVIDER_RESPONSE_TOO_LARGE', `${what} response exceeds ${cap} bytes`, 502);
  }
  return text;
}

async function providerError(
  response: AiFetchResponse,
  what: string,
  secrets: readonly string[],
): Promise<AgenticAiError> {
  if (response.status >= 300 && response.status < 400) {
    return new AgenticAiError(
      'PROVIDER_REDIRECT_REFUSED',
      `${what} answered ${response.status} redirect; redirects are never followed with credentials attached`,
      502,
    );
  }
  let detail = '';
  try {
    const text = await readBodyCapped(response, MAX_ERROR_BODY_BYTES, what);
    try {
      const parsed = obj(JSON.parse(text));
      const error = obj(parsed.error);
      const message = str(error.message) ?? str(parsed.message) ?? str(error.type);
      const code = str(error.code) ?? str(error.type);
      if (message) detail = `: ${message}${code && code !== message ? ` (${code})` : ''}`;
    } catch {
      // Non-JSON error body: never echo it raw.
      detail = '';
    }
  } catch {
    detail = '';
  }
  return new AgenticAiError(
    response.status === 401 || response.status === 403
      ? 'PROVIDER_AUTH_FAILED'
      : response.status === 429
        ? 'PROVIDER_RATE_LIMITED'
        : response.status >= 500
          ? 'PROVIDER_UNAVAILABLE'
          : 'PROVIDER_REQUEST_REJECTED',
    redactSecrets(`${what} request failed with HTTP ${response.status}${detail}`, secrets).slice(0, 500),
    response.status >= 400 && response.status < 600 ? response.status : 502,
  );
}

async function callJson(
  fetchSeam: AiFetch,
  what: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  secrets: readonly string[],
  signal?: AbortSignal,
): Promise<Obj> {
  let response: AiFetchResponse;
  try {
    response = await fetchSeam(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json', ...headers },
      body: JSON.stringify(body),
      signal,
      redirect: 'manual',
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new AgenticAiError(
      'PROVIDER_UNREACHABLE',
      redactSecrets(
        `${what} unreachable: ${err instanceof Error ? err.message : String(err)}`,
        secrets,
      ).slice(0, 500),
      502,
    );
  }
  if (!response.ok) throw await providerError(response, what, secrets);
  const text = await readBodyCapped(response, MAX_JSON_BODY_BYTES, what);
  try {
    return obj(JSON.parse(text));
  } catch {
    aiFail('PROVIDER_RESPONSE_INVALID', `${what} returned non-JSON success body`, 502);
  }
}

/**
 * Incremental SSE frame parser: yields `data:` payloads (and event
 * names) as they complete. Pull-based — the reader is only advanced
 * when the consumer asks, which is the backpressure. Consumer exit or
 * abort cancels the reader.
 */
export async function* sseFrames(
  response: AiFetchResponse,
  opts: { maxBytes: number; what: string; signal?: AbortSignal },
): AsyncIterable<{ event?: string; data: string }> {
  const body = response.body as
    | { getReader?: () => ReadableStreamDefaultReader<Uint8Array> }
    | AsyncIterable<Uint8Array>
    | null;
  if (!body) {
    aiFail('PROVIDER_RESPONSE_INVALID', `${opts.what} streaming response has no body`, 502);
  }
  const decoder = new TextDecoder();
  let buffer = '';
  let total = 0;
  let eventName: string | undefined;
  let dataLines: string[] = [];

  const flush = (): { event?: string; data: string } | undefined => {
    if (dataLines.length === 0) {
      eventName = undefined;
      return undefined;
    }
    const frame = { event: eventName, data: dataLines.join('\n') };
    eventName = undefined;
    dataLines = [];
    return frame;
  };

  async function* byteChunks(): AsyncIterable<Uint8Array> {
    const b = body as { getReader?: unknown };
    if (typeof b.getReader === 'function') {
      const reader = (body as { getReader: () => ReadableStreamDefaultReader<Uint8Array> }).getReader();
      const onAbort = () => void reader.cancel().catch(() => undefined);
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          yield value;
        }
      } finally {
        opts.signal?.removeEventListener('abort', onAbort);
        await reader.cancel().catch(() => undefined);
      }
    } else if (Symbol.asyncIterator in (body as object)) {
      for await (const chunk of body as AsyncIterable<Uint8Array>) {
        yield chunk;
      }
    } else {
      // Minimal seam: whole body via text().
      yield new TextEncoder().encode(await response.text());
    }
  }

  for await (const chunk of byteChunks()) {
    total += chunk.byteLength;
    if (total > opts.maxBytes) {
      aiFail('PROVIDER_STREAM_TOO_LARGE', `${opts.what} stream exceeds ${opts.maxBytes} bytes`, 502);
    }
    buffer += decoder.decode(chunk, { stream: true });
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (line === '') {
        const frame = flush();
        if (frame) yield frame;
      } else if (line.startsWith(':')) {
        // SSE comment / heartbeat: ignored.
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      } else if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      }
      // id:/retry: fields are ignored by design.
    }
    if (buffer.length > 1024 * 1024) {
      aiFail('PROVIDER_STREAM_INVALID', `${opts.what} stream frame exceeds 1 MiB without a newline`, 502);
    }
  }
  buffer += decoder.decode();
  if (buffer.trim()) {
    // Trailing partial line: treat a final data: line as a frame.
    const line = buffer.replace(/\r$/, '');
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  const frame = flush();
  if (frame) yield frame;
}

async function callStream(
  fetchSeam: AiFetch,
  what: string,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  secrets: readonly string[],
  signal?: AbortSignal,
): Promise<AiFetchResponse> {
  let response: AiFetchResponse;
  try {
    response = await fetchSeam(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...headers },
      body: JSON.stringify(body),
      signal,
      redirect: 'manual',
    });
  } catch (err) {
    if (err instanceof Error && err.name === 'AbortError') throw err;
    throw new AgenticAiError(
      'PROVIDER_UNREACHABLE',
      redactSecrets(
        `${what} unreachable: ${err instanceof Error ? err.message : String(err)}`,
        secrets,
      ).slice(0, 500),
      502,
    );
  }
  if (!response.ok) throw await providerError(response, what, secrets);
  return response;
}

// ---------------------------------------------------------------------------
// OpenAI-compatible wire (cloud + local share it; pinning differs)
// ---------------------------------------------------------------------------

function openAiMessages(messages: ChatMessage[]): unknown[] {
  return messages.map((m) => {
    const out: Obj = { role: m.role, content: m.content };
    if (m.name) out.name = m.name;
    if (m.toolCallId) out.tool_call_id = m.toolCallId;
    if (m.toolCalls?.length) {
      out.tool_calls = m.toolCalls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: c.arguments },
      }));
    }
    return out;
  });
}

function openAiBody(request: ProviderChatRequest, stream: boolean): Obj {
  const body: Obj = {
    model: request.model,
    messages: openAiMessages(request.messages),
    stream,
  };
  if (stream) body.stream_options = { include_usage: true };
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
  if (request.stop !== undefined) body.stop = request.stop;
  if (request.seed !== undefined) body.seed = request.seed;
  if (request.presencePenalty !== undefined) body.presence_penalty = request.presencePenalty;
  if (request.frequencyPenalty !== undefined) body.frequency_penalty = request.frequencyPenalty;
  if (request.tools?.length) {
    body.tools = request.tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        ...(t.description ? { description: t.description } : {}),
        parameters: t.parameters ?? { type: 'object', properties: {} },
      },
    }));
  }
  if (request.toolChoice !== undefined) {
    body.tool_choice = typeof request.toolChoice === 'object'
      ? { type: 'function', function: { name: request.toolChoice.name } }
      : request.toolChoice;
  }
  return body;
}

function openAiUsage(raw: unknown): Usage | undefined {
  const u = obj(raw);
  const usage: Usage = {
    promptTokens: num(u.prompt_tokens),
    completionTokens: num(u.completion_tokens),
    totalTokens: num(u.total_tokens),
  };
  return usage.promptTokens === undefined && usage.completionTokens === undefined &&
      usage.totalTokens === undefined
    ? undefined
    : usage;
}

function openAiToolCalls(raw: unknown): ToolCall[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined;
  return raw.map((entry, i) => {
    const call = obj(entry);
    const fn = obj(call.function);
    return {
      id: str(call.id) ?? `call_${i}`,
      name: str(fn.name) ?? '',
      arguments: typeof fn.arguments === 'string' ? fn.arguments : '',
    };
  });
}

export interface OpenAiCompatibleProviderOptions {
  id?: string;
  label?: string;
  baseUrl: string;
  apiKey: string;
  fetch?: AiFetch;
}

export interface LocalProviderOptions {
  id?: string;
  label?: string;
  /** Default http://127.0.0.1:11434/v1 (Ollama's OpenAI-compatible base). */
  baseUrl?: string;
  apiKey?: string;
  /** Explicit opt-in for a LAN model server; loopback is the default. */
  allowPrivateNetwork?: boolean;
  fetch?: AiFetch;
}

function createOpenAiWireProvider(config: {
  id: string;
  label: string;
  locality: 'local' | 'cloud';
  baseUrl: string;
  apiKey?: string;
  fetchSeam: AiFetch;
}): AiProvider {
  const { id, label, locality, baseUrl, apiKey, fetchSeam } = config;
  const what = `${label} provider '${id}'`;
  const headers: Record<string, string> = apiKey
    ? { authorization: `Bearer ${apiKey}` }
    : {};
  const secrets = apiKey ? [apiKey] : [];
  return {
    id,
    label,
    demo: false,
    locality,
    async chat(request, opts: ProviderCallOptions = {}): Promise<ProviderChatResult> {
      const parsed = await callJson(
        fetchSeam, what, `${baseUrl}/chat/completions`, headers,
        openAiBody(request, false), secrets, opts.signal,
      );
      const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
      const choice = obj(choices[0]);
      const message = obj(choice.message);
      if (choices.length === 0 || typeof message.role !== 'string') {
        aiFail('PROVIDER_RESPONSE_INVALID', `${what} returned no choices`, 502);
      }
      return {
        id: str(parsed.id) ?? `chatcmpl-${id}`,
        content: typeof message.content === 'string' ? message.content : null,
        toolCalls: openAiToolCalls(message.tool_calls),
        finishReason: str(choice.finish_reason) ?? 'stop',
        usage: openAiUsage(parsed.usage),
      };
    },
    async *chatStream(
      request,
      opts: ProviderCallOptions = {},
    ): AsyncIterable<ProviderChatChunk> {
      const response = await callStream(
        fetchSeam, what, `${baseUrl}/chat/completions`, headers,
        openAiBody(request, true), secrets, opts.signal,
      );
      let sawDone = false;
      for await (const frame of sseFrames(response, {
        maxBytes: opts.maxStreamBytes ?? 16 * 1024 * 1024,
        what,
        signal: opts.signal,
      })) {
        if (frame.data === '[DONE]') {
          sawDone = true;
          break;
        }
        let parsed: Obj;
        try {
          parsed = obj(JSON.parse(frame.data));
        } catch {
          aiFail('PROVIDER_STREAM_INVALID', `${what} stream sent a non-JSON data frame`, 502);
        }
        parsed = parsed!;
        if (parsed.error) {
          const error = obj(parsed.error);
          aiFail(
            'PROVIDER_STREAM_ERROR',
            redactSecrets(
              `${what} stream error: ${str(error.message) ?? 'unknown'}`,
              secrets,
            ).slice(0, 500),
            502,
          );
        }
        const choices = Array.isArray(parsed.choices) ? parsed.choices : [];
        const choice = obj(choices[0]);
        const delta = obj(choice.delta);
        const toolDeltas = Array.isArray(delta.tool_calls)
          ? delta.tool_calls.map((entry) => {
              const call = obj(entry);
              const fn = obj(call.function);
              return {
                index: typeof call.index === 'number' ? call.index : 0,
                ...(str(call.id) ? { id: str(call.id) } : {}),
                ...(str(fn.name) ? { name: str(fn.name) } : {}),
                ...(typeof fn.arguments === 'string'
                  ? { argumentsDelta: fn.arguments }
                  : {}),
              };
            })
          : undefined;
        yield {
          id: str(parsed.id),
          delta: {
            ...(typeof delta.content === 'string' ? { content: delta.content } : {}),
            ...(toolDeltas?.length ? { toolCalls: toolDeltas } : {}),
          },
          ...(str(choice.finish_reason) ? { finishReason: str(choice.finish_reason) } : {}),
          ...(openAiUsage(parsed.usage) ? { usage: openAiUsage(parsed.usage) } : {}),
        };
      }
      if (!sawDone) {
        // A stream that ends without [DONE] may be truncated; surface
        // it rather than present a partial completion as whole.
        aiFail('PROVIDER_STREAM_TRUNCATED', `${what} stream ended without [DONE]`, 502);
      }
    },
    async embed(request, opts: ProviderCallOptions = {}): Promise<ProviderEmbeddingResult> {
      const parsed = await callJson(
        fetchSeam, what, `${baseUrl}/embeddings`, headers,
        { model: request.model, input: request.input }, secrets, opts.signal,
      );
      const data = Array.isArray(parsed.data) ? parsed.data : [];
      const embeddings = data
        .map((entry) => obj(entry))
        .sort((a, b) => (num(a.index) ?? 0) - (num(b.index) ?? 0))
        .map((entry) => (Array.isArray(entry.embedding) ? entry.embedding : [])) as number[][];
      return { embeddings, usage: openAiUsage(parsed.usage) };
    },
  };
}

export function createOpenAiCompatibleProvider(
  options: OpenAiCompatibleProviderOptions,
): AiProvider {
  if (!options || typeof options !== 'object') {
    aiFail('PROVIDER_NOT_CONFIGURED', 'OpenAI-compatible provider requires {baseUrl, apiKey}');
  }
  const apiKey = validateApiKey(options.apiKey, 'apiKey', true)!;
  return createOpenAiWireProvider({
    id: options.id ?? 'openai',
    label: options.label ?? 'OpenAI-compatible cloud',
    locality: 'cloud',
    baseUrl: pinBaseUrl(options.baseUrl, 'cloud'),
    apiKey,
    fetchSeam: options.fetch ?? defaultAiFetch(),
  });
}

export const DEFAULT_LOCAL_BASE_URL = 'http://127.0.0.1:11434/v1';

export function createLocalProvider(options: LocalProviderOptions = {}): AiProvider {
  return createOpenAiWireProvider({
    id: options.id ?? 'local',
    label: options.label ?? 'Local model server',
    locality: 'local',
    baseUrl: pinBaseUrl(options.baseUrl ?? DEFAULT_LOCAL_BASE_URL, 'local', {
      allowPrivateNetwork: options.allowPrivateNetwork,
    }),
    apiKey: validateApiKey(options.apiKey, 'local apiKey', false),
    fetchSeam: options.fetch ?? defaultAiFetch(),
  });
}

export function openAiProviderFromEnv(
  env: Record<string, string | undefined>,
  fetchSeam?: AiFetch,
): AiProvider {
  if (!env.OPENAI_API_KEY) {
    aiFail('PROVIDER_NOT_CONFIGURED', 'OPENAI_API_KEY is not set (fail closed)', 503);
  }
  return createOpenAiCompatibleProvider({
    baseUrl: env.ENDGO_AI_CLOUD_BASE_URL ?? 'https://api.openai.com/v1',
    apiKey: env.OPENAI_API_KEY,
    fetch: fetchSeam,
  });
}

export function localProviderFromEnv(
  env: Record<string, string | undefined>,
  fetchSeam?: AiFetch,
): AiProvider {
  return createLocalProvider({
    baseUrl: env.ENDGO_AI_LOCAL_BASE_URL ?? DEFAULT_LOCAL_BASE_URL,
    apiKey: env.ENDGO_AI_LOCAL_API_KEY,
    allowPrivateNetwork: env.ENDGO_AI_LOCAL_ALLOW_LAN === '1',
    fetch: fetchSeam,
  });
}

// ---------------------------------------------------------------------------
// Anthropic-style messages translation
// ---------------------------------------------------------------------------

export interface AnthropicProviderOptions {
  id?: string;
  label?: string;
  baseUrl?: string;
  apiKey: string;
  /** Shipped default '2023-06-01', awaiting ratification. */
  anthropicVersion?: string;
  /** Anthropic requires max_tokens; shipped default when unset: 4096. */
  defaultMaxTokens?: number;
  fetch?: AiFetch;
}

function anthropicBody(
  request: ProviderChatRequest,
  stream: boolean,
  defaultMaxTokens: number,
): Obj {
  const systemParts: string[] = [];
  const messages: Obj[] = [];
  const textOf = (m: ChatMessage): string =>
    typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((p) => p.text).join('')
        : '';
  for (const m of request.messages) {
    if (m.role === 'system') {
      const text = textOf(m);
      if (text) systemParts.push(text);
    } else if (m.role === 'tool') {
      messages.push({
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: m.toolCallId,
          content: typeof m.content === 'string' ? m.content : textOf(m),
        }],
      });
    } else if (m.role === 'assistant' && m.toolCalls?.length) {
      const blocks: Obj[] = [];
      const text = textOf(m);
      if (text) blocks.push({ type: 'text', text });
      for (const call of m.toolCalls) {
        let input: unknown;
        try {
          input = JSON.parse(call.arguments || '{}');
        } catch {
          input = { _raw: call.arguments };
        }
        blocks.push({ type: 'tool_use', id: call.id, name: call.name, input });
      }
      messages.push({ role: 'assistant', content: blocks });
    } else {
      messages.push({ role: m.role, content: textOf(m) });
    }
  }
  // Anthropic requires alternating roles; merge consecutive same-role
  // messages (tool results arrive as user turns after user turns).
  const merged: Obj[] = [];
  for (const m of messages) {
    const prev = merged[merged.length - 1];
    if (prev && prev.role === m.role) {
      const prevBlocks = Array.isArray(prev.content)
        ? prev.content
        : [{ type: 'text', text: prev.content }];
      const blocks = Array.isArray(m.content)
        ? m.content
        : [{ type: 'text', text: m.content }];
      prev.content = [...prevBlocks, ...blocks];
    } else {
      merged.push({ ...m });
    }
  }
  const body: Obj = {
    model: request.model,
    max_tokens: request.maxTokens ?? defaultMaxTokens,
    messages: merged,
    stream,
  };
  if (systemParts.length) body.system = systemParts.join('\n\n');
  if (request.temperature !== undefined) body.temperature = request.temperature;
  if (request.topP !== undefined) body.top_p = request.topP;
  if (request.stop !== undefined) {
    body.stop_sequences = Array.isArray(request.stop) ? request.stop : [request.stop];
  }
  if (request.tools?.length) {
    body.tools = request.tools.map((t) => ({
      name: t.name,
      ...(t.description ? { description: t.description } : {}),
      input_schema: t.parameters ?? { type: 'object', properties: {} },
    }));
  }
  if (request.toolChoice !== undefined) {
    body.tool_choice = typeof request.toolChoice === 'object'
      ? { type: 'tool', name: request.toolChoice.name }
      : request.toolChoice === 'required'
        ? { type: 'any' }
        : { type: request.toolChoice };
  }
  return body;
}

function anthropicFinish(stopReason: string | undefined): string {
  switch (stopReason) {
    case 'max_tokens':
      return 'length';
    case 'tool_use':
      return 'tool_calls';
    case 'stop_sequence':
      return 'stop';
    default:
      return 'stop';
  }
}

function anthropicUsage(raw: unknown): Usage | undefined {
  const u = obj(raw);
  const prompt = num(u.input_tokens);
  const completion = num(u.output_tokens);
  if (prompt === undefined && completion === undefined) return undefined;
  return {
    promptTokens: prompt,
    completionTokens: completion,
    totalTokens: prompt !== undefined && completion !== undefined
      ? prompt + completion
      : undefined,
  };
}

export function createAnthropicProvider(options: AnthropicProviderOptions): AiProvider {
  if (!options || typeof options !== 'object') {
    aiFail('PROVIDER_NOT_CONFIGURED', 'Anthropic provider requires {apiKey}');
  }
  const apiKey = validateApiKey(options.apiKey, 'apiKey', true)!;
  const id = options.id ?? 'anthropic';
  const label = options.label ?? 'Anthropic-style cloud';
  const what = `${label} provider '${id}'`;
  const baseUrl = pinBaseUrl(options.baseUrl ?? 'https://api.anthropic.com/v1', 'cloud');
  const fetchSeam = options.fetch ?? defaultAiFetch();
  const defaultMaxTokens = options.defaultMaxTokens ?? 4096;
  if (!Number.isInteger(defaultMaxTokens) || defaultMaxTokens < 1 || defaultMaxTokens > 1_000_000) {
    aiFail('PROVIDER_NOT_CONFIGURED', 'defaultMaxTokens must be an integer within 1..1000000');
  }
  const version = options.anthropicVersion ?? '2023-06-01';
  if (!/^\d{4}-\d{2}-\d{2}$/.test(version)) {
    aiFail('PROVIDER_NOT_CONFIGURED', 'anthropicVersion must be YYYY-MM-DD');
  }
  const headers = { 'x-api-key': apiKey, 'anthropic-version': version };
  const secrets = [apiKey];
  return {
    id,
    label,
    demo: false,
    locality: 'cloud',
    async chat(request, opts: ProviderCallOptions = {}): Promise<ProviderChatResult> {
      const parsed = await callJson(
        fetchSeam, what, `${baseUrl}/messages`, headers,
        anthropicBody(request, false, defaultMaxTokens), secrets, opts.signal,
      );
      const blocks = Array.isArray(parsed.content) ? parsed.content : [];
      if (blocks.length === 0 && !str(parsed.stop_reason)) {
        aiFail('PROVIDER_RESPONSE_INVALID', `${what} returned no content blocks`, 502);
      }
      const texts: string[] = [];
      const toolCalls: ToolCall[] = [];
      for (const rawBlock of blocks) {
        const block = obj(rawBlock);
        if (block.type === 'text' && typeof block.text === 'string') {
          texts.push(block.text);
        } else if (block.type === 'tool_use') {
          toolCalls.push({
            id: str(block.id) ?? `toolu_${toolCalls.length}`,
            name: str(block.name) ?? '',
            arguments: JSON.stringify(block.input ?? {}),
          });
        }
        // Other block types (thinking, citations) are not translated
        // in this slice (design §9) and never pass through raw.
      }
      return {
        id: str(parsed.id) ?? `msg-${id}`,
        content: texts.length ? texts.join('') : null,
        toolCalls: toolCalls.length ? toolCalls : undefined,
        finishReason: anthropicFinish(str(parsed.stop_reason)),
        usage: anthropicUsage(parsed.usage),
      };
    },
    async *chatStream(
      request,
      opts: ProviderCallOptions = {},
    ): AsyncIterable<ProviderChatChunk> {
      const response = await callStream(
        fetchSeam, what, `${baseUrl}/messages`, headers,
        anthropicBody(request, true, defaultMaxTokens), secrets, opts.signal,
      );
      let messageId: string | undefined;
      let inputTokens: number | undefined;
      let sawStop = false;
      const toolIndexByBlock = new Map<number, number>();
      for await (const frame of sseFrames(response, {
        maxBytes: opts.maxStreamBytes ?? 16 * 1024 * 1024,
        what,
        signal: opts.signal,
      })) {
        let parsed: Obj;
        try {
          parsed = obj(JSON.parse(frame.data));
        } catch {
          aiFail('PROVIDER_STREAM_INVALID', `${what} stream sent a non-JSON data frame`, 502);
        }
        parsed = parsed!;
        const type = str(parsed.type) ?? frame.event;
        if (type === 'error') {
          const error = obj(parsed.error);
          aiFail(
            'PROVIDER_STREAM_ERROR',
            redactSecrets(`${what} stream error: ${str(error.message) ?? 'unknown'}`, secrets).slice(0, 500),
            502,
          );
        } else if (type === 'message_start') {
          const message = obj(parsed.message);
          messageId = str(message.id);
          inputTokens = num(obj(message.usage).input_tokens);
        } else if (type === 'content_block_start') {
          const block = obj(parsed.content_block);
          const blockIndex = typeof parsed.index === 'number' ? parsed.index : 0;
          if (block.type === 'tool_use') {
            const toolIndex = toolIndexByBlock.size;
            toolIndexByBlock.set(blockIndex, toolIndex);
            yield {
              id: messageId,
              delta: {
                toolCalls: [{
                  index: toolIndex,
                  id: str(block.id),
                  name: str(block.name),
                  argumentsDelta: '',
                }],
              },
            };
          }
        } else if (type === 'content_block_delta') {
          const delta = obj(parsed.delta);
          const blockIndex = typeof parsed.index === 'number' ? parsed.index : 0;
          if (delta.type === 'text_delta' && typeof delta.text === 'string') {
            yield { id: messageId, delta: { content: delta.text } };
          } else if (delta.type === 'input_json_delta' && typeof delta.partial_json === 'string') {
            yield {
              id: messageId,
              delta: {
                toolCalls: [{
                  index: toolIndexByBlock.get(blockIndex) ?? 0,
                  argumentsDelta: delta.partial_json,
                }],
              },
            };
          }
        } else if (type === 'message_delta') {
          const delta = obj(parsed.delta);
          const outputTokens = num(obj(parsed.usage).output_tokens);
          yield {
            id: messageId,
            delta: {},
            finishReason: anthropicFinish(str(delta.stop_reason)),
            usage: {
              promptTokens: inputTokens,
              completionTokens: outputTokens,
              totalTokens: inputTokens !== undefined && outputTokens !== undefined
                ? inputTokens + outputTokens
                : undefined,
            },
          };
        } else if (type === 'message_stop') {
          sawStop = true;
          break;
        }
        // ping and unknown event types are ignored.
      }
      if (!sawStop) {
        aiFail('PROVIDER_STREAM_TRUNCATED', `${what} stream ended without message_stop`, 502);
      }
    },
    // No embed(): Anthropic-style APIs offer no embeddings here; the
    // gateway refuses with EMBEDDINGS_UNSUPPORTED rather than fake it.
  };
}

export function anthropicProviderFromEnv(
  env: Record<string, string | undefined>,
  fetchSeam?: AiFetch,
): AiProvider {
  if (!env.ANTHROPIC_API_KEY) {
    aiFail('PROVIDER_NOT_CONFIGURED', 'ANTHROPIC_API_KEY is not set (fail closed)', 503);
  }
  return createAnthropicProvider({
    baseUrl: env.ENDGO_AI_ANTHROPIC_BASE_URL,
    apiKey: env.ANTHROPIC_API_KEY,
    fetch: fetchSeam,
  });
}

// ---------------------------------------------------------------------------
// Demo provider: deterministic, labelled, no keys, no network
// ---------------------------------------------------------------------------

function demoReply(request: ProviderChatRequest): { content: string; toolCalls?: ToolCall[] } {
  const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
  const lastTool = [...request.messages].reverse().find((m) => m.role === 'tool');
  const textOf = (m: ChatMessage | undefined): string =>
    !m ? '' : typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content)
        ? m.content.map((p) => p.text).join('')
        : '';
  // Deterministic tool demo: 'demo:tool' in the prompt calls the first
  // declared tool once; after a tool result arrives it answers.
  if (
    request.tools?.length && textOf(lastUser).includes('demo:tool') &&
    request.messages[request.messages.length - 1]?.role !== 'tool'
  ) {
    return {
      content: '',
      toolCalls: [{
        id: 'demo-call-1',
        name: request.tools[0].name,
        arguments: '{}',
      }],
    };
  }
  if (lastTool && request.messages[request.messages.length - 1]?.role === 'tool') {
    return { content: `[demo] tool result received: ${textOf(lastTool).slice(0, 200)}` };
  }
  const prompt = textOf(lastUser).trim();
  return {
    content: prompt
      ? `[demo] echo: ${prompt.slice(0, 500)}`
      : '[demo] hello from the endGO Agentic AI demo provider (no real model connected)',
  };
}

function demoUsage(request: ProviderChatRequest, reply: string): Usage {
  const promptTokens = request.messages.reduce(
    (sum, m) => sum + (typeof m.content === 'string' ? m.content.split(/\s+/).filter(Boolean).length : 0),
    0,
  );
  const completionTokens = reply.split(/\s+/).filter(Boolean).length;
  return { promptTokens, completionTokens, totalTokens: promptTokens + completionTokens };
}

export function createDemoAiProvider(options: { id?: string } = {}): AiProvider {
  const id = options.id ?? 'demo';
  let seq = 0;
  return {
    id,
    label: 'Demo provider (no real model)',
    demo: true,
    locality: 'demo',
    async chat(request): Promise<ProviderChatResult> {
      const reply = demoReply(request);
      return {
        id: `demo-chatcmpl-${++seq}`,
        content: reply.content || null,
        toolCalls: reply.toolCalls,
        finishReason: reply.toolCalls ? 'tool_calls' : 'stop',
        usage: demoUsage(request, reply.content),
      };
    },
    async *chatStream(request): AsyncIterable<ProviderChatChunk> {
      const reply = demoReply(request);
      const chunkId = `demo-chatcmpl-${++seq}`;
      if (reply.toolCalls) {
        yield {
          id: chunkId,
          delta: {
            toolCalls: reply.toolCalls.map((c, index) => ({
              index, id: c.id, name: c.name, argumentsDelta: c.arguments,
            })),
          },
          finishReason: 'tool_calls',
          usage: demoUsage(request, reply.content),
        };
        return;
      }
      const words = reply.content.split(/(?<=\s)/);
      for (const word of words) {
        yield { id: chunkId, delta: { content: word } };
      }
      yield {
        id: chunkId,
        delta: {},
        finishReason: 'stop',
        usage: demoUsage(request, reply.content),
      };
    },
    async embed(request): Promise<ProviderEmbeddingResult> {
      // Deterministic hash projection: same input, same vector.
      const embeddings = request.input.map((input) => {
        const vector = new Array<number>(16).fill(0);
        for (let i = 0; i < input.length; i++) {
          vector[i % 16] += ((input.charCodeAt(i) * (i + 7)) % 97) / 97;
        }
        const norm = Math.sqrt(vector.reduce((s, v) => s + v * v, 0)) || 1;
        return vector.map((v) => v / norm);
      });
      const promptTokens = request.input.reduce(
        (sum, s) => sum + s.split(/\s+/).filter(Boolean).length, 0,
      );
      return {
        embeddings,
        usage: { promptTokens, totalTokens: promptTokens },
      };
    },
  };
}

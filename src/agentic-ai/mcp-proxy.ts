/**
 * endGO Agentic AI MCP client proxy (design §1, §4).
 *
 * The gateway connects OUT to operator-configured MCP servers as a
 * client: JSON-RPC 2.0 over streamable HTTP (`initialize`,
 * `tools/list`, `tools/call`), exact-name tool allowlist enforced
 * before any call leaves the process. This is deliberately distinct
 * from the meta-MCP catalog seam (`endgo/mcp`): no endGO operation is
 * exposed over an MCP wire and decisions D1–D9 are untouched.
 * Stdio MCP servers are pending truth 40.
 */
import { LruTable } from '../structures/lru.js';
import {
  AgenticAiError,
  aiFail,
  defaultAiFetch,
  redactSecrets,
  TOOL_NAME_RE,
  type AiFetch,
  type ToolDefinition,
} from './core.js';
import { pinBaseUrl, sseFrames } from './providers.js';

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {};
const str = (v: unknown): string | undefined =>
  typeof v === 'string' && v ? v : undefined;

export interface McpToolInfo extends ToolDefinition {
  server: string;
}

export interface McpToolResult {
  content: { type: 'text'; text: string }[];
  isError: boolean;
  structuredContent?: unknown;
}

export interface McpProxyOptions {
  id: string;
  url: string;
  /** Exact tool names allowed. Wildcards are refused (design §5.7). */
  allowTools: readonly string[];
  authToken?: string;
  allowPrivateNetwork?: boolean;
  /** Shipped default 30s, bounds 1s..300s. */
  timeoutMs?: number;
  /** tools/list cache TTL seconds; shipped default 60, 0 disables. */
  toolsCacheTtlSeconds?: number;
  /** Response cap; shipped default 1 MiB. */
  maxResponseBytes?: number;
  fetch?: AiFetch;
  now?: () => number;
}

export interface McpProxy {
  readonly id: string;
  readonly allowTools: readonly string[];
  describe(): { id: string; origin: string; allowTools: string[] };
  listTools(): Promise<McpToolInfo[]>;
  callTool(
    name: string,
    args?: Record<string, unknown>,
    opts?: { signal?: AbortSignal },
  ): Promise<McpToolResult>;
}

const PROTOCOL_VERSION = '2025-03-26';

export function createMcpProxy(options: McpProxyOptions): McpProxy {
  if (!options || typeof options !== 'object') {
    aiFail('PROVIDER_NOT_CONFIGURED', 'MCP proxy requires {id, url, allowTools}');
  }
  const { id } = options;
  if (typeof id !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/.test(id)) {
    aiFail('PROVIDER_NOT_CONFIGURED', 'MCP proxy id must be a short identifier (used in tool namespacing)');
  }
  if (!Array.isArray(options.allowTools)) {
    aiFail('PROVIDER_NOT_CONFIGURED', 'MCP proxy allowTools must be an array of exact tool names');
  }
  const allow = new Set<string>();
  for (const name of options.allowTools) {
    if (name === '*') {
      aiFail(
        'MCP_ALLOWLIST_WILDCARD_REFUSED',
        'MCP allowTools wildcards are refused; name each tool explicitly (design §5.7)',
      );
    }
    if (typeof name !== 'string' || !TOOL_NAME_RE.test(name)) {
      aiFail('PROVIDER_NOT_CONFIGURED', `MCP allowTools entry '${String(name)}' is not a tool name`);
    }
    allow.add(name);
  }
  const url = pinBaseUrl(options.url, 'mcp', {
    allowPrivateNetwork: options.allowPrivateNetwork,
    what: 'MCP server url',
  });
  const authToken = options.authToken;
  if (authToken !== undefined && (typeof authToken !== 'string' ||
      !authToken || /[\s\x00-\x1f\x7f]/.test(authToken))) {
    aiFail('PROVIDER_NOT_CONFIGURED', 'MCP authToken is malformed (fail closed)');
  }
  const timeoutMs = options.timeoutMs ?? 30_000;
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 300_000) {
    aiFail('PROVIDER_NOT_CONFIGURED', 'MCP timeoutMs must be an integer within 1000..300000');
  }
  const maxResponseBytes = options.maxResponseBytes ?? 1024 * 1024;
  if (!Number.isInteger(maxResponseBytes) || maxResponseBytes < 4096) {
    aiFail('PROVIDER_NOT_CONFIGURED', 'MCP maxResponseBytes must be an integer of at least 4096');
  }
  const fetchSeam = options.fetch ?? defaultAiFetch();
  const secrets = authToken ? [authToken] : [];
  const cacheTtl = options.toolsCacheTtlSeconds ?? 60;
  const toolsCache = new LruTable<McpToolInfo[]>({
    capacity: 4,
    ttlSeconds: cacheTtl === 0 ? undefined : cacheTtl,
    now: options.now,
  });
  let nextId = 0;
  let sessionId: string | undefined;
  let initialized: Promise<void> | undefined;

  async function rpc(
    method: string,
    params: Obj | undefined,
    opts: { notification?: boolean; signal?: AbortSignal } = {},
  ): Promise<Obj> {
    const requestId = opts.notification ? undefined : ++nextId;
    const payload: Obj = {
      jsonrpc: '2.0',
      method,
      ...(requestId !== undefined ? { id: requestId } : {}),
      ...(params ? { params } : {}),
    };
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': PROTOCOL_VERSION,
    };
    if (authToken) headers.authorization = `Bearer ${authToken}`;
    if (sessionId) headers['mcp-session-id'] = sessionId;

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) controller.abort();
      else opts.signal.addEventListener('abort', onAbort, { once: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new AgenticAiError(
          'MCP_TIMEOUT',
          `MCP server '${id}' ${method} timed out after ${timeoutMs}ms`,
          504,
        ));
      }, timeoutMs);
    });
    try {
      const work = (async (): Promise<Obj> => {
        let response;
        try {
          response = await fetchSeam(url, {
            method: 'POST',
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
            redirect: 'manual',
          });
        } catch (err) {
          if (err instanceof Error && err.name === 'AbortError') throw err;
          throw new AgenticAiError(
            'MCP_UNREACHABLE',
            redactSecrets(
              `MCP server '${id}' unreachable: ${err instanceof Error ? err.message : String(err)}`,
              secrets,
            ).slice(0, 500),
            502,
          );
        }
        const newSession = response.headers.get('mcp-session-id');
        if (newSession && /^[A-Za-z0-9._~+/=-]{1,256}$/.test(newSession)) {
          sessionId = newSession;
        }
        if (response.status >= 300 && response.status < 400) {
          aiFail(
            'MCP_REDIRECT_REFUSED',
            `MCP server '${id}' answered ${response.status} redirect; redirects are never followed with credentials attached`,
            502,
          );
        }
        if (opts.notification) {
          if (!response.ok && response.status !== 202) {
            aiFail('MCP_PROTOCOL_ERROR', `MCP server '${id}' rejected ${method} with HTTP ${response.status}`, 502);
          }
          return {};
        }
        if (!response.ok) {
          aiFail('MCP_PROTOCOL_ERROR', `MCP server '${id}' ${method} failed with HTTP ${response.status}`, 502);
        }
        const contentType = response.headers.get('content-type') ?? '';
        let message: Obj | undefined;
        if (contentType.includes('text/event-stream')) {
          for await (const frame of sseFrames(response, {
            maxBytes: maxResponseBytes,
            what: `MCP server '${id}'`,
            signal: controller.signal,
          })) {
            let parsed: Obj;
            try {
              parsed = obj(JSON.parse(frame.data));
            } catch {
              continue; // non-JSON SSE frames are not JSON-RPC messages
            }
            if (parsed.id === requestId) {
              message = parsed;
              break;
            }
            // Server notifications/requests mid-call are not answered
            // in this slice; only our response is consumed.
          }
          if (!message) {
            aiFail('MCP_PROTOCOL_ERROR', `MCP server '${id}' stream ended without a response to ${method}`, 502);
          }
        } else {
          const text = await response.text();
          if (new TextEncoder().encode(text).length > maxResponseBytes) {
            aiFail('MCP_RESPONSE_TOO_LARGE', `MCP server '${id}' response exceeds ${maxResponseBytes} bytes`, 502);
          }
          try {
            message = obj(JSON.parse(text));
          } catch {
            aiFail('MCP_PROTOCOL_ERROR', `MCP server '${id}' returned non-JSON for ${method}`, 502);
          }
        }
        message = message!;
        if (message.id !== requestId) {
          aiFail('MCP_PROTOCOL_ERROR', `MCP server '${id}' response id does not match the request`, 502);
        }
        if (message.error) {
          const error = obj(message.error);
          aiFail(
            'MCP_TOOL_ERROR',
            redactSecrets(
              `MCP server '${id}' ${method} error: ${str(error.message) ?? 'unknown'}`,
              secrets,
            ).slice(0, 500),
            502,
          );
        }
        return obj(message.result);
      })();
      return await Promise.race([work, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }

  async function ensureInitialized(): Promise<void> {
    initialized ??= (async () => {
      await rpc('initialize', {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'endgo-agentic-ai', version: '1.0.0' },
      });
      await rpc('notifications/initialized', undefined, { notification: true });
    })().catch((err) => {
      initialized = undefined; // a failed handshake may be retried
      throw err;
    });
    return initialized;
  }

  return {
    id,
    allowTools: [...allow],
    describe() {
      return { id, origin: new URL(url).origin, allowTools: [...allow] };
    },
    async listTools(): Promise<McpToolInfo[]> {
      if (cacheTtl !== 0) {
        const cached = toolsCache.get('tools');
        if (cached) return JSON.parse(JSON.stringify(cached)) as McpToolInfo[];
      }
      await ensureInitialized();
      const result = await rpc('tools/list', {});
      const rawTools = Array.isArray(result.tools) ? result.tools : [];
      const tools: McpToolInfo[] = [];
      for (const raw of rawTools) {
        const tool = obj(raw);
        const name = str(tool.name);
        // Discovery is allowlist-filtered; enforcement rechecks at
        // call time regardless (design §5.7).
        if (!name || !allow.has(name) || !TOOL_NAME_RE.test(name)) continue;
        const schema = obj(tool.inputSchema);
        tools.push({
          server: id,
          name,
          ...(str(tool.description)
            ? { description: str(tool.description)!.slice(0, 4096) }
            : {}),
          parameters: JSON.stringify(schema).length <= 64 * 1024
            ? (JSON.parse(JSON.stringify(schema)) as Record<string, unknown>)
            : { type: 'object', properties: {} },
        });
      }
      if (cacheTtl !== 0) toolsCache.set('tools', tools);
      return JSON.parse(JSON.stringify(tools)) as McpToolInfo[];
    },
    async callTool(name, args = {}, opts = {}): Promise<McpToolResult> {
      // Allowlist first, before any request is built — a model asking
      // for a non-allowlisted tool causes zero network traffic.
      if (typeof name !== 'string' || !allow.has(name)) {
        aiFail(
          'MCP_TOOL_NOT_ALLOWED',
          `tool '${String(name)}' is not in the allowlist for MCP server '${id}'`,
          403,
        );
      }
      if (!args || typeof args !== 'object' || Array.isArray(args)) {
        aiFail('INVALID_PARAMS', 'tool arguments must be an object');
      }
      if (new TextEncoder().encode(JSON.stringify(args)).length > 256 * 1024) {
        aiFail('INVALID_PARAMS', 'tool arguments exceed 256 KiB', 413);
      }
      await ensureInitialized();
      const result = await rpc(
        'tools/call',
        { name, arguments: args },
        { signal: opts.signal },
      );
      const rawContent = Array.isArray(result.content) ? result.content : [];
      const content: { type: 'text'; text: string }[] = [];
      for (const raw of rawContent) {
        const block = obj(raw);
        if (block.type === 'text' && typeof block.text === 'string') {
          content.push({ type: 'text', text: block.text });
        } else if (typeof block.type === 'string') {
          // Non-text blocks are named, never passed through raw.
          content.push({ type: 'text', text: `[${block.type} content omitted]` });
        }
      }
      const structured = result.structuredContent;
      return {
        content,
        isError: result.isError === true,
        ...(structured !== undefined &&
            JSON.stringify(structured).length <= 256 * 1024
          ? { structuredContent: structured }
          : {}),
      };
    },
  };
}

export function mcpProxyFromEnv(
  env: Record<string, string | undefined>,
  fetchSeam?: AiFetch,
): McpProxy {
  if (!env.ENDGO_AI_MCP_URL) {
    aiFail('PROVIDER_NOT_CONFIGURED', 'ENDGO_AI_MCP_URL is not set (fail closed)', 503);
  }
  const tools = (env.ENDGO_AI_MCP_TOOLS ?? '')
    .split(',').map((t) => t.trim()).filter(Boolean);
  if (tools.length === 0) {
    aiFail(
      'PROVIDER_NOT_CONFIGURED',
      'ENDGO_AI_MCP_TOOLS must name the allowlisted tools (comma-separated exact names)',
      503,
    );
  }
  return createMcpProxy({
    id: env.ENDGO_AI_MCP_ID ?? 'mcp',
    url: env.ENDGO_AI_MCP_URL,
    allowTools: tools,
    authToken: env.ENDGO_AI_MCP_TOKEN,
    allowPrivateNetwork: env.ENDGO_AI_MCP_ALLOW_LAN === '1',
    fetch: fetchSeam,
  });
}

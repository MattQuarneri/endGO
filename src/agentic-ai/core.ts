/**
 * endGO Agentic AI core (`endgo/agentic-ai`): the KIND layer.
 *
 * KIND = "Keeps Intentions Notionally Declared" (Matthew, 2027-01-02):
 * ChatCompletion / Embedding / AgentRun / Context+Template / Tool /
 * FileResource declared in provider-neutral shapes modelled on the
 * shapes vendors standardized on (OpenAI Chat Completions; MCP for
 * tools). TYPE providers (providers.ts, mcp-proxy.ts) do the procedural
 * execution. Design: docs/agentic-ai.design.md.
 *
 * Invariants (unconfigurable, design §5): provider keys live only in
 * provider closures and are sent only to pinned origins; model aliases
 * resolve through the declared route table or fail closed (no
 * unmapped passthrough, no provider chosen by request content);
 * fallback happens only when policy says so and is always ledgered;
 * the usage ledger holds no prompt content by default.
 */
import {
  redactSecrets,
  sha256Hex,
  stableStringify,
} from '../cloud-management/core.js';

export { redactSecrets, sha256Hex, stableStringify };

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class AgenticAiError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = 'AgenticAiError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export function aiFail(code: string, message: string, httpStatus = 400): never {
  throw new AgenticAiError(code, message, httpStatus);
}

// ---------------------------------------------------------------------------
// KIND types: ChatCompletion / Embedding / Tool
// ---------------------------------------------------------------------------

export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ChatContentPart {
  type: 'text';
  text: string;
}

export interface ToolCall {
  id: string;
  name: string;
  /** JSON-encoded arguments, as on the OpenAI wire. */
  arguments: string;
}

export interface ChatMessage {
  role: ChatRole;
  content: string | ChatContentPart[] | null;
  name?: string;
  toolCallId?: string;
  toolCalls?: ToolCall[];
}

export interface ToolDefinition {
  name: string;
  description?: string;
  /** JSON Schema for the arguments object. */
  parameters?: Record<string, unknown>;
}

export type ToolChoice = 'auto' | 'none' | 'required' | { name: string };

export interface ChatRequest {
  /** Model alias from the route table — never a raw provider model. */
  model: string;
  messages: ChatMessage[];
  temperature?: number;
  topP?: number;
  maxTokens?: number;
  stop?: string | string[];
  seed?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  tools?: ToolDefinition[];
  toolChoice?: ToolChoice;
  stream?: boolean;
}

export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface AttemptRecord {
  provider: string;
  providerModel: string;
  outcome: 'ok' | 'error';
  code?: string;
}

export interface ChatResult {
  id: string;
  /** Alias the caller asked for. */
  model: string;
  /** Provider/model that actually served (fallback is never silent). */
  provider: string;
  providerModel: string;
  message: { role: 'assistant'; content: string | null; toolCalls?: ToolCall[] };
  finishReason: string;
  /** Provider-reported only; absent when the provider did not report. */
  usage?: Usage;
  demo: boolean;
  attempts: AttemptRecord[];
}

export interface ToolCallDelta {
  index: number;
  id?: string;
  name?: string;
  argumentsDelta?: string;
}

export interface ChatChunk {
  id?: string;
  model: string;
  provider: string;
  providerModel: string;
  delta: { content?: string; toolCalls?: ToolCallDelta[] };
  finishReason?: string;
  usage?: Usage;
  demo: boolean;
}

export interface EmbeddingRequest {
  model: string;
  input: string | string[];
}

export interface EmbeddingResult {
  model: string;
  provider: string;
  providerModel: string;
  embeddings: number[][];
  usage?: Usage;
  demo: boolean;
  attempts: AttemptRecord[];
}

// ---------------------------------------------------------------------------
// TYPE provider seam
// ---------------------------------------------------------------------------

export type ProviderLocality = 'local' | 'cloud' | 'demo';

/** What a provider receives: KIND request with the provider model resolved. */
export interface ProviderChatRequest extends Omit<ChatRequest, 'model'> {
  model: string;
}

export interface ProviderChatResult {
  id: string;
  content: string | null;
  toolCalls?: ToolCall[];
  finishReason: string;
  usage?: Usage;
}

export interface ProviderChatChunk {
  id?: string;
  delta: { content?: string; toolCalls?: ToolCallDelta[] };
  finishReason?: string;
  usage?: Usage;
}

export interface ProviderEmbeddingResult {
  embeddings: number[][];
  usage?: Usage;
}

export interface ProviderCallOptions {
  signal?: AbortSignal;
  maxStreamBytes?: number;
}

/**
 * A TYPE provider behind the seam. Implementations must return
 * field-picked records only (never raw provider payloads), keep any
 * credential inside the closure, send it only to the pinned origin on
 * fixed paths, and refuse redirects rather than follow them.
 */
export interface AiProvider {
  readonly id: string;
  readonly label: string;
  readonly demo: boolean;
  readonly locality: ProviderLocality;
  chat(request: ProviderChatRequest, opts?: ProviderCallOptions): Promise<ProviderChatResult>;
  chatStream(
    request: ProviderChatRequest,
    opts?: ProviderCallOptions,
  ): AsyncIterable<ProviderChatChunk>;
  embed?(
    request: { model: string; input: string[] },
    opts?: ProviderCallOptions,
  ): Promise<ProviderEmbeddingResult>;
}

/** Structural fetch seam: the subset of fetch providers need. */
export interface AiFetchResponse {
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  body: unknown;
}
export interface AiFetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal?: AbortSignal;
  redirect?: 'manual' | 'error' | 'follow';
}
export type AiFetch = (url: string, init: AiFetchInit) => Promise<AiFetchResponse>;

export function defaultAiFetch(): AiFetch {
  const f = (globalThis as { fetch?: unknown }).fetch;
  if (typeof f !== 'function') {
    aiFail('FETCH_UNAVAILABLE', 'no global fetch; inject a fetch seam', 500);
  }
  return f as AiFetch;
}

// ---------------------------------------------------------------------------
// Policy — configuration over codification. Shipped defaults awaiting
// ratification, not decisions (design §6).
// ---------------------------------------------------------------------------

export type FallbackMode = 'never' | 'on-unavailable' | 'on-error';

export interface AgenticAiPolicy {
  readonly fallbackMode: FallbackMode;
  readonly maxMessages: number;
  readonly maxPromptBytes: number;
  readonly maxOutputTokensCap: number;
  readonly requestTimeoutMs: number;
  readonly maxStreamBytes: number;
  readonly maxAgentSteps: number;
  readonly maxToolResultBytes: number;
  /** 0 = unbounded. Stops the agent loop past reported usage. */
  readonly maxAgentTotalTokens: number;
  readonly ledgerCapacity: number;
  /** Privacy shipped default: false. Ledger holds no prompt text. */
  readonly recordPromptContent: boolean;
  readonly mcpToolsCacheTtlSeconds: number;
  readonly maxFileBytes: number;
  readonly maxTemplateBytes: number;
}

export type AgenticAiPolicyInput = Partial<AgenticAiPolicy>;

export const DEFAULT_AGENTIC_AI_POLICY: AgenticAiPolicy = {
  fallbackMode: 'never',
  maxMessages: 256,
  maxPromptBytes: 1024 * 1024,
  maxOutputTokensCap: 32768,
  requestTimeoutMs: 120_000,
  maxStreamBytes: 16 * 1024 * 1024,
  maxAgentSteps: 4,
  maxToolResultBytes: 64 * 1024,
  maxAgentTotalTokens: 0,
  ledgerCapacity: 1000,
  recordPromptContent: false,
  mcpToolsCacheTtlSeconds: 60,
  maxFileBytes: 4 * 1024 * 1024,
  maxTemplateBytes: 256 * 1024,
};

const POLICY_KEYS = new Set(Object.keys(DEFAULT_AGENTIC_AI_POLICY));

export function resolveAgenticAiPolicy(
  input: AgenticAiPolicyInput = {},
): AgenticAiPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    aiFail('POLICY_INVALID', 'policy must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!POLICY_KEYS.has(key)) {
      aiFail('POLICY_INVALID', `unknown policy key '${key}' (typos fail closed, never silently ignored)`);
    }
  }
  const policy: AgenticAiPolicy = { ...DEFAULT_AGENTIC_AI_POLICY, ...input };
  const bad = (msg: string): never => aiFail('POLICY_INVALID', msg);
  if (!['never', 'on-unavailable', 'on-error'].includes(policy.fallbackMode)) {
    bad("policy.fallbackMode must be 'never' | 'on-unavailable' | 'on-error'");
  }
  if (typeof policy.recordPromptContent !== 'boolean') {
    bad('policy.recordPromptContent must be a boolean');
  }
  const num = (name: keyof AgenticAiPolicy, min: number, max: number, integer = false) => {
    const v = policy[name] as number;
    if (
      typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max ||
      (integer && !Number.isInteger(v))
    ) {
      bad(`policy.${name} must be a finite ${integer ? 'integer ' : ''}number within ${min}..${max}`);
    }
  };
  num('maxMessages', 1, 4096, true);
  // Code ceilings: configuration narrows within them, never widens past.
  num('maxPromptBytes', 1024, 16 * 1024 * 1024, true);
  num('maxOutputTokensCap', 1, 1_000_000, true);
  num('requestTimeoutMs', 100, 900_000, true);
  num('maxStreamBytes', 1024, 256 * 1024 * 1024, true);
  num('maxAgentSteps', 1, 16, true);
  num('maxToolResultBytes', 256, 4 * 1024 * 1024, true);
  num('maxAgentTotalTokens', 0, 100_000_000, true);
  num('ledgerCapacity', 10, 100_000, true);
  num('mcpToolsCacheTtlSeconds', 0, 3600, true);
  num('maxFileBytes', 1024, 64 * 1024 * 1024, true);
  num('maxTemplateBytes', 1024, 4 * 1024 * 1024, true);
  return Object.freeze(policy);
}

// ---------------------------------------------------------------------------
// Routes: alias -> provider + model (configuration, design §6)
// ---------------------------------------------------------------------------

export interface RouteTarget {
  provider: string;
  model: string;
}
export interface ModelRoute {
  alias: string;
  primary: RouteTarget;
  fallbacks?: RouteTarget[];
}

export const ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export const TOOL_NAME_RE = /^[A-Za-z0-9_-]{1,64}$/;

function validateTarget(target: unknown, where: string): RouteTarget {
  if (!target || typeof target !== 'object' || Array.isArray(target)) {
    aiFail('ROUTE_INVALID', `${where} must be {provider, model}`);
  }
  const t = target as Record<string, unknown>;
  for (const key of Object.keys(t)) {
    if (key !== 'provider' && key !== 'model') {
      aiFail('ROUTE_INVALID', `${where} has unknown field '${key}'`);
    }
  }
  if (typeof t.provider !== 'string' || !ALIAS_RE.test(t.provider)) {
    aiFail('ROUTE_INVALID', `${where}.provider must be a provider id`);
  }
  // Model names travel in the request body, never a URL; still refuse
  // whitespace/control so a model string can never smuggle structure.
  if (
    typeof t.model !== 'string' || !t.model || t.model.length > 256 ||
    /[\s\x00-\x1f\x7f]/.test(t.model)
  ) {
    aiFail('ROUTE_INVALID', `${where}.model must be a non-empty model name without whitespace`);
  }
  return { provider: t.provider, model: t.model };
}

// ---------------------------------------------------------------------------
// Request validation (runtime, untyped callers included)
// ---------------------------------------------------------------------------

const CHAT_KEYS = new Set([
  'model', 'messages', 'temperature', 'topP', 'maxTokens', 'stop', 'seed',
  'presencePenalty', 'frequencyPenalty', 'tools', 'toolChoice', 'stream',
]);
const MESSAGE_KEYS = new Set(['role', 'content', 'name', 'toolCallId', 'toolCalls']);
const ROLES = new Set(['system', 'user', 'assistant', 'tool']);

function byteLength(text: string): number {
  return new TextEncoder().encode(text).length;
}

export function validateChatRequest(
  input: unknown,
  policy: AgenticAiPolicy,
): ChatRequest {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    aiFail('INVALID_PARAMS', 'chat request must be an object');
  }
  const req = input as Record<string, unknown>;
  for (const key of Object.keys(req)) {
    if (!CHAT_KEYS.has(key)) {
      aiFail('INVALID_PARAMS', `unknown chat field '${key}' (refused, never silently ignored)`);
    }
  }
  if (typeof req.model !== 'string' || !ALIAS_RE.test(req.model)) {
    aiFail('INVALID_PARAMS', 'model must be a configured alias');
  }
  if (!Array.isArray(req.messages) || req.messages.length === 0) {
    aiFail('INVALID_PARAMS', 'messages must be a non-empty array');
  }
  if (req.messages.length > policy.maxMessages) {
    aiFail('INVALID_PARAMS', `messages exceeds policy maxMessages ${policy.maxMessages}`, 413);
  }
  const messages: ChatMessage[] = req.messages.map((raw, i) => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      aiFail('INVALID_PARAMS', `messages[${i}] must be an object`);
    }
    const m = raw as Record<string, unknown>;
    for (const key of Object.keys(m)) {
      if (!MESSAGE_KEYS.has(key)) aiFail('INVALID_PARAMS', `messages[${i}] unknown field '${key}'`);
    }
    if (typeof m.role !== 'string' || !ROLES.has(m.role)) {
      aiFail('INVALID_PARAMS', `messages[${i}].role must be system|user|assistant|tool`);
    }
    let content: ChatMessage['content'];
    if (typeof m.content === 'string') {
      content = m.content;
    } else if (m.content === null || m.content === undefined) {
      content = null;
    } else if (Array.isArray(m.content)) {
      if (m.content.length === 0) {
        aiFail('INVALID_PARAMS', `messages[${i}].content parts must not be empty`);
      }
      content = m.content.map((part, j) => {
        if (!part || typeof part !== 'object' || Array.isArray(part)) {
          aiFail('INVALID_PARAMS', `messages[${i}].content[${j}] must be an object`);
        }
        const p = part as Record<string, unknown>;
        // Text parts only in this slice; image/audio fail closed rather
        // than pass through unexamined (design §9).
        if (p.type !== 'text' || typeof p.text !== 'string') {
          aiFail('INVALID_PARAMS', `messages[${i}].content[${j}] must be {type:'text', text} (other part types are not supported yet)`);
        }
        for (const key of Object.keys(p)) {
          if (key !== 'type' && key !== 'text') {
            aiFail('INVALID_PARAMS', `messages[${i}].content[${j}] unknown field '${key}'`);
          }
        }
        return { type: 'text' as const, text: p.text };
      });
    } else {
      aiFail('INVALID_PARAMS', `messages[${i}].content must be a string, text parts, or null`);
    }
    const message: ChatMessage = { role: m.role as ChatRole, content };
    if (m.name !== undefined) {
      if (typeof m.name !== 'string' || !TOOL_NAME_RE.test(m.name)) {
        aiFail('INVALID_PARAMS', `messages[${i}].name must be a tool-style name`);
      }
      message.name = m.name;
    }
    if (message.role === 'tool') {
      if (typeof m.toolCallId !== 'string' || !m.toolCallId || m.toolCallId.length > 256) {
        aiFail('INVALID_PARAMS', `messages[${i}] with role 'tool' requires toolCallId`);
      }
      message.toolCallId = m.toolCallId;
      if (typeof content !== 'string') {
        aiFail('INVALID_PARAMS', `messages[${i}] tool content must be a string`);
      }
    } else if (m.toolCallId !== undefined) {
      aiFail('INVALID_PARAMS', `messages[${i}].toolCallId is only valid on role 'tool'`);
    }
    if (m.toolCalls !== undefined) {
      if (message.role !== 'assistant' || !Array.isArray(m.toolCalls)) {
        aiFail('INVALID_PARAMS', `messages[${i}].toolCalls is only valid on assistant messages`);
      }
      message.toolCalls = m.toolCalls.map((rawCall, j) => {
        if (!rawCall || typeof rawCall !== 'object' || Array.isArray(rawCall)) {
          aiFail('INVALID_PARAMS', `messages[${i}].toolCalls[${j}] must be an object`);
        }
        const c = rawCall as Record<string, unknown>;
        for (const key of Object.keys(c)) {
          if (!['id', 'name', 'arguments'].includes(key)) {
            aiFail('INVALID_PARAMS', `messages[${i}].toolCalls[${j}] unknown field '${key}'`);
          }
        }
        if (typeof c.id !== 'string' || !c.id || c.id.length > 256) {
          aiFail('INVALID_PARAMS', `messages[${i}].toolCalls[${j}].id is required`);
        }
        if (typeof c.name !== 'string' || !TOOL_NAME_RE.test(c.name)) {
          aiFail('INVALID_PARAMS', `messages[${i}].toolCalls[${j}].name must be a tool name`);
        }
        if (typeof c.arguments !== 'string' || byteLength(c.arguments) > 256 * 1024) {
          aiFail('INVALID_PARAMS', `messages[${i}].toolCalls[${j}].arguments must be a JSON string`);
        }
        return { id: c.id, name: c.name, arguments: c.arguments };
      });
    }
    if (content === null && !message.toolCalls?.length) {
      aiFail('INVALID_PARAMS', `messages[${i}] needs content or toolCalls`);
    }
    return message;
  });
  const promptBytes = byteLength(JSON.stringify(messages));
  if (promptBytes > policy.maxPromptBytes) {
    aiFail('PROMPT_TOO_LARGE', `messages serialize to ${promptBytes} bytes; policy maxPromptBytes is ${policy.maxPromptBytes}`, 413);
  }
  const out: ChatRequest = { model: req.model, messages };
  const numField = (
    key: 'temperature' | 'topP' | 'presencePenalty' | 'frequencyPenalty',
    min: number, max: number,
  ) => {
    const v = req[key];
    if (v === undefined) return;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      aiFail('INVALID_PARAMS', `${key} must be a finite number within ${min}..${max}`);
    }
    out[key] = v;
  };
  numField('temperature', 0, 2);
  numField('topP', 0, 1);
  numField('presencePenalty', -2, 2);
  numField('frequencyPenalty', -2, 2);
  if (req.maxTokens !== undefined) {
    const v = req.maxTokens;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > policy.maxOutputTokensCap) {
      aiFail('INVALID_PARAMS', `maxTokens must be an integer within 1..${policy.maxOutputTokensCap} (policy cap)`);
    }
    out.maxTokens = v;
  }
  if (req.seed !== undefined) {
    if (typeof req.seed !== 'number' || !Number.isInteger(req.seed)) {
      aiFail('INVALID_PARAMS', 'seed must be an integer');
    }
    out.seed = req.seed;
  }
  if (req.stop !== undefined) {
    const stops = Array.isArray(req.stop) ? req.stop : [req.stop];
    if (stops.length > 4 || stops.some((s) => typeof s !== 'string' || !s || s.length > 256)) {
      aiFail('INVALID_PARAMS', 'stop must be a string or up to 4 strings of at most 256 chars');
    }
    out.stop = req.stop as string | string[];
  }
  if (req.stream !== undefined) {
    if (typeof req.stream !== 'boolean') aiFail('INVALID_PARAMS', 'stream must be a boolean');
    out.stream = req.stream;
  }
  if (req.tools !== undefined) {
    if (!Array.isArray(req.tools) || req.tools.length > 128) {
      aiFail('INVALID_PARAMS', 'tools must be an array of at most 128 definitions');
    }
    const seen = new Set<string>();
    out.tools = req.tools.map((raw, i) => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        aiFail('INVALID_PARAMS', `tools[${i}] must be an object`);
      }
      const t = raw as Record<string, unknown>;
      for (const key of Object.keys(t)) {
        if (!['name', 'description', 'parameters'].includes(key)) {
          aiFail('INVALID_PARAMS', `tools[${i}] unknown field '${key}'`);
        }
      }
      if (typeof t.name !== 'string' || !TOOL_NAME_RE.test(t.name)) {
        aiFail('INVALID_PARAMS', `tools[${i}].name must match ${TOOL_NAME_RE}`);
      }
      if (seen.has(t.name)) aiFail('INVALID_PARAMS', `duplicate tool name '${t.name}'`);
      seen.add(t.name);
      const tool: ToolDefinition = { name: t.name };
      if (t.description !== undefined) {
        if (typeof t.description !== 'string' || t.description.length > 4096) {
          aiFail('INVALID_PARAMS', `tools[${i}].description must be a string of at most 4096 chars`);
        }
        tool.description = t.description;
      }
      if (t.parameters !== undefined) {
        if (!t.parameters || typeof t.parameters !== 'object' || Array.isArray(t.parameters)) {
          aiFail('INVALID_PARAMS', `tools[${i}].parameters must be a JSON Schema object`);
        }
        if (byteLength(JSON.stringify(t.parameters)) > 64 * 1024) {
          aiFail('INVALID_PARAMS', `tools[${i}].parameters exceeds 64 KiB`);
        }
        tool.parameters = JSON.parse(JSON.stringify(t.parameters)) as Record<string, unknown>;
      }
      return tool;
    });
  }
  if (req.toolChoice !== undefined) {
    const tc = req.toolChoice;
    if (tc === 'auto' || tc === 'none' || tc === 'required') {
      out.toolChoice = tc;
    } else if (tc && typeof tc === 'object' && !Array.isArray(tc)) {
      const name = (tc as Record<string, unknown>).name;
      if (typeof name !== 'string' || !TOOL_NAME_RE.test(name) ||
          Object.keys(tc as object).length !== 1) {
        aiFail('INVALID_PARAMS', 'toolChoice object must be {name} with a tool name');
      }
      out.toolChoice = { name };
    } else {
      aiFail('INVALID_PARAMS', "toolChoice must be 'auto' | 'none' | 'required' | {name}");
    }
    if (out.toolChoice !== 'none' && !out.tools?.length) {
      aiFail('INVALID_PARAMS', 'toolChoice requires tools');
    }
    if (typeof out.toolChoice === 'object' &&
        !out.tools?.some((t) => t.name === (out.toolChoice as { name: string }).name)) {
      aiFail('INVALID_PARAMS', 'toolChoice names a tool that is not in tools');
    }
  }
  return out;
}

export function validateEmbeddingRequest(
  input: unknown,
  policy: AgenticAiPolicy,
): { model: string; input: string[] } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    aiFail('INVALID_PARAMS', 'embedding request must be an object');
  }
  const req = input as Record<string, unknown>;
  for (const key of Object.keys(req)) {
    if (key !== 'model' && key !== 'input') {
      aiFail('INVALID_PARAMS', `unknown embedding field '${key}'`);
    }
  }
  if (typeof req.model !== 'string' || !ALIAS_RE.test(req.model)) {
    aiFail('INVALID_PARAMS', 'model must be a configured alias');
  }
  const inputs = Array.isArray(req.input) ? req.input : [req.input];
  if (
    inputs.length === 0 || inputs.length > 256 ||
    inputs.some((s) => typeof s !== 'string' || !s)
  ) {
    aiFail('INVALID_PARAMS', 'input must be a non-empty string or array of up to 256 non-empty strings');
  }
  if (byteLength(JSON.stringify(inputs)) > policy.maxPromptBytes) {
    aiFail('PROMPT_TOO_LARGE', 'embedding input exceeds policy maxPromptBytes', 413);
  }
  return { model: req.model, input: inputs as string[] };
}

// ---------------------------------------------------------------------------
// Ledger (hash-chained, no prompt content by default)
// ---------------------------------------------------------------------------

export type LedgerKind = 'chat' | 'embedding' | 'agent' | 'mcp-tool';
export type LedgerOutcome = 'ok' | 'refused' | 'error' | 'fallback';

export interface AiLedgerEntry {
  seq: number;
  at: string;
  kind: LedgerKind;
  alias?: string;
  provider?: string;
  providerModel?: string;
  outcome: LedgerOutcome;
  usage?: Usage;
  latencyMs?: number;
  messageCount?: number;
  promptBytes?: number;
  /** Only present when policy.recordPromptContent is explicitly on. */
  promptContent?: string;
  detail: string;
  demo: boolean;
  prevHash: string;
  hash: string;
}

export interface AiGatewayOptions {
  providers: readonly AiProvider[];
  routes: readonly ModelRoute[];
  policy?: AgenticAiPolicyInput;
  /** Secret values scrubbed from every emitted string (defence in depth). */
  secretsToRedact?: readonly string[];
  now?: () => number;
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

function sanitizeUsage(raw: unknown): Usage | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const u = raw as Record<string, unknown>;
  const pick = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : undefined;
  const usage: Usage = {
    promptTokens: pick(u.promptTokens),
    completionTokens: pick(u.completionTokens),
    totalTokens: pick(u.totalTokens),
  };
  if (usage.totalTokens === undefined &&
      usage.promptTokens !== undefined && usage.completionTokens !== undefined) {
    usage.totalTokens = usage.promptTokens + usage.completionTokens;
  }
  return usage.promptTokens === undefined && usage.completionTokens === undefined &&
      usage.totalTokens === undefined
    ? undefined
    : usage;
}

export class AiGateway {
  readonly policy: AgenticAiPolicy;
  private readonly providers = new Map<string, AiProvider>();
  private readonly routes = new Map<string, { primary: RouteTarget; fallbacks: RouteTarget[] }>();
  private readonly secrets: readonly string[];
  private readonly nowFn: () => number;
  private ledgerEntries: AiLedgerEntry[] = [];
  private ledgerDropped = 0;
  private ledgerQueue: Promise<unknown> = Promise.resolve();

  constructor(options: AiGatewayOptions) {
    this.policy = resolveAgenticAiPolicy(options.policy);
    this.secrets = options.secretsToRedact ?? [];
    this.nowFn = options.now ?? Date.now;
    for (const provider of options.providers ?? []) {
      if (!provider || typeof provider.id !== 'string' || !ALIAS_RE.test(provider.id)) {
        aiFail('PROVIDER_INVALID', 'each provider needs an id matching the alias pattern');
      }
      if (this.providers.has(provider.id)) {
        aiFail('PROVIDER_INVALID', `duplicate provider id '${provider.id}'`);
      }
      if (typeof provider.chat !== 'function' || typeof provider.chatStream !== 'function') {
        aiFail('PROVIDER_INVALID', `provider '${provider.id}' must implement chat/chatStream`);
      }
      this.providers.set(provider.id, provider);
    }
    for (const route of options.routes ?? []) {
      if (!route || typeof route.alias !== 'string' || !ALIAS_RE.test(route.alias)) {
        aiFail('ROUTE_INVALID', 'each route needs an alias matching the alias pattern');
      }
      if (this.routes.has(route.alias)) {
        aiFail('ROUTE_INVALID', `duplicate model alias '${route.alias}'`);
      }
      const primary = validateTarget(route.primary, `route '${route.alias}'.primary`);
      const fallbacks = (route.fallbacks ?? []).map((f, i) =>
        validateTarget(f, `route '${route.alias}'.fallbacks[${i}]`));
      if (fallbacks.length > 4) {
        aiFail('ROUTE_INVALID', `route '${route.alias}' has more than 4 fallbacks`);
      }
      for (const target of [primary, ...fallbacks]) {
        if (!this.providers.has(target.provider)) {
          aiFail(
            'ROUTE_INVALID',
            `route '${route.alias}' names unknown provider '${target.provider}' ` +
            `(configured: ${[...this.providers.keys()].join(', ') || 'none'})`,
          );
        }
      }
      this.routes.set(route.alias, { primary, fallbacks });
    }
  }

  // -- introspection -------------------------------------------------------

  providerIds(): string[] {
    return [...this.providers.keys()];
  }

  describeProviders(): { id: string; label: string; demo: boolean; locality: ProviderLocality }[] {
    return [...this.providers.values()].map((p) => ({
      id: p.id, label: p.label, demo: p.demo, locality: p.locality,
    }));
  }

  /** Alias table for GET /v1/models. Never carries credentials. */
  listModels(): {
    id: string; provider: string; providerModel: string;
    locality: ProviderLocality; demo: boolean; fallbacks: RouteTarget[];
  }[] {
    return [...this.routes.entries()].map(([alias, route]) => {
      const provider = this.providers.get(route.primary.provider)!;
      return {
        id: alias,
        provider: provider.id,
        providerModel: route.primary.model,
        locality: provider.locality,
        demo: provider.demo,
        fallbacks: clone(route.fallbacks),
      };
    });
  }

  hasModel(alias: string): boolean {
    return this.routes.has(alias);
  }

  publicPolicy(): Record<string, unknown> {
    return { ...this.policy };
  }

  ledger(): AiLedgerEntry[] {
    return clone(this.ledgerEntries);
  }

  ledgerInfo(): { retained: number; dropped: number; capacity: number } {
    return {
      retained: this.ledgerEntries.length,
      dropped: this.ledgerDropped,
      capacity: this.policy.ledgerCapacity,
    };
  }

  async verifyLedger(): Promise<boolean> {
    let prevSeq: number | undefined;
    for (const entry of this.ledgerEntries) {
      const { hash, ...base } = entry;
      if ((await sha256Hex(stableStringify(base))) !== hash) return false;
      if (prevSeq !== undefined && entry.seq !== prevSeq + 1) return false;
      prevSeq = entry.seq;
    }
    for (let i = 1; i < this.ledgerEntries.length; i++) {
      if (this.ledgerEntries[i].prevHash !== this.ledgerEntries[i - 1].hash) return false;
    }
    return true;
  }

  /** Aggregate provider-reported usage over retained ledger entries. */
  usageTotals(): { provider: string; providerModel: string; requests: number; totalTokens: number }[] {
    const totals = new Map<string, { provider: string; providerModel: string; requests: number; totalTokens: number }>();
    for (const entry of this.ledgerEntries) {
      if (!entry.provider || (entry.outcome !== 'ok' && entry.outcome !== 'fallback')) continue;
      const key = `${entry.provider}\0${entry.providerModel ?? ''}`;
      const row = totals.get(key) ?? {
        provider: entry.provider, providerModel: entry.providerModel ?? '',
        requests: 0, totalTokens: 0,
      };
      row.requests++;
      row.totalTokens += entry.usage?.totalTokens ?? 0;
      totals.set(key, row);
    }
    return [...totals.values()];
  }

  // -- ledger internals ------------------------------------------------------

  /** Record an entry (agent runs / MCP tool calls ledger through here). */
  recordLedger(entry: {
    kind: LedgerKind;
    alias?: string;
    provider?: string;
    providerModel?: string;
    outcome: LedgerOutcome;
    usage?: Usage;
    latencyMs?: number;
    messageCount?: number;
    promptBytes?: number;
    promptContent?: string;
    detail: string;
    demo: boolean;
  }): Promise<void> {
    const run = this.ledgerQueue.then(async () => {
      const prev = this.ledgerEntries[this.ledgerEntries.length - 1];
      const base: Omit<AiLedgerEntry, 'hash'> = {
        seq: (prev?.seq ?? this.ledgerDropped) + 1,
        at: new Date(this.nowFn()).toISOString(),
        kind: entry.kind,
        ...(entry.alias ? { alias: entry.alias } : {}),
        ...(entry.provider ? { provider: entry.provider } : {}),
        ...(entry.providerModel ? { providerModel: entry.providerModel } : {}),
        outcome: entry.outcome,
        ...(entry.usage ? { usage: entry.usage } : {}),
        ...(entry.latencyMs !== undefined ? { latencyMs: Math.round(entry.latencyMs) } : {}),
        ...(entry.messageCount !== undefined ? { messageCount: entry.messageCount } : {}),
        ...(entry.promptBytes !== undefined ? { promptBytes: entry.promptBytes } : {}),
        // Prompt content is recorded only under the explicit policy
        // opt-in, redacted and truncated even then (design §6).
        ...(this.policy.recordPromptContent && entry.promptContent
          ? { promptContent: redactSecrets(entry.promptContent, this.secrets).slice(0, 4096) }
          : {}),
        detail: redactSecrets(entry.detail, this.secrets).slice(0, 500),
        demo: entry.demo,
        prevHash: prev?.hash ?? 'genesis',
      };
      const hash = await sha256Hex(stableStringify(base));
      this.ledgerEntries.push({ ...base, hash });
      while (this.ledgerEntries.length > this.policy.ledgerCapacity) {
        this.ledgerEntries.shift();
        this.ledgerDropped++;
      }
    });
    this.ledgerQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private promptLedgerFields(request: ChatRequest): {
    messageCount: number; promptBytes: number; promptContent?: string;
  } {
    const serialized = JSON.stringify(request.messages);
    return {
      messageCount: request.messages.length,
      promptBytes: byteLength(serialized),
      ...(this.policy.recordPromptContent ? { promptContent: serialized } : {}),
    };
  }


  /**
   * Scrub prompt text out of a ledger detail string. A provider error
   * can echo prompt content back (content-filter rejections do); the
   * ledger must not become a prompt store by the back door when
   * recordPromptContent is off (the privacy shipped default).
   */
  private scrubPrompt(detail: string, request: ChatRequest): string {
    if (this.policy.recordPromptContent) return detail;
    let out = detail;
    for (const message of request.messages) {
      const texts = typeof message.content === 'string'
        ? [message.content]
        : Array.isArray(message.content)
          ? message.content.map((p) => p.text)
          : [];
      for (const text of texts) {
        for (const piece of [text, ...text.split('\n')]) {
          if (piece.length >= 8) out = out.split(piece).join('[prompt redacted]');
        }
      }
    }
    return out;
  }

  // -- error normalization ---------------------------------------------------

  /** Scrub + bound an error from a provider (untrusted text). */
  normalizeError(err: unknown): AgenticAiError {
    if (err instanceof AgenticAiError) {
      return new AgenticAiError(
        /^[A-Z][A-Z0-9_]*$/.test(err.code) ? err.code : 'PROVIDER_ERROR',
        redactSecrets(err.message, this.secrets).slice(0, 500),
        err.httpStatus,
      );
    }
    if (err instanceof Error && err.name === 'AbortError') {
      return new AgenticAiError('REQUEST_ABORTED', 'request aborted by caller', 499);
    }
    const message = err instanceof Error ? err.message : String(err);
    return new AgenticAiError(
      'PROVIDER_ERROR',
      redactSecrets(message, this.secrets).slice(0, 500),
      502,
    );
  }

  private redactExact(text: string): string {
    let out = text;
    for (const secret of this.secrets) {
      if (secret && secret.length >= 4) out = out.split(secret).join('[redacted]');
    }
    return out;
  }

  private fallbackEligible(error: AgenticAiError): boolean {
    switch (this.policy.fallbackMode) {
      case 'never':
        return false;
      case 'on-error':
        return error.code !== 'REQUEST_ABORTED';
      case 'on-unavailable':
        // Network failure, timeout, or provider 5xx only. A 4xx (bad
        // request, bad key, rate limit) never silently becomes a
        // different provider's bill (design §6).
        return (
          error.code === 'PROVIDER_UNREACHABLE' ||
          error.code === 'PROVIDER_TIMEOUT' ||
          (error.httpStatus >= 500 && error.code.startsWith('PROVIDER_'))
        );
    }
  }

  private resolveRoute(alias: string): { primary: RouteTarget; fallbacks: RouteTarget[] } {
    const route = this.routes.get(alias);
    if (!route) {
      aiFail(
        'UNKNOWN_MODEL',
        `unknown model alias '${alias}' (configured: ${[...this.routes.keys()].join(', ') || 'none'}); ` +
        'unmapped model names are never passed through to a provider',
        404,
      );
    }
    return route!;
  }

  private async withTimeout<T>(
    work: (signal: AbortSignal) => Promise<T>,
    callerSignal?: AbortSignal,
  ): Promise<T> {
    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (callerSignal) {
      if (callerSignal.aborted) controller.abort();
      else callerSignal.addEventListener('abort', onAbort, { once: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new AgenticAiError(
          'PROVIDER_TIMEOUT',
          `provider attempt timed out after ${this.policy.requestTimeoutMs}ms`,
          504,
        ));
      }, this.policy.requestTimeoutMs);
    });
    try {
      return await Promise.race([work(controller.signal), timeout]);
    } finally {
      if (timer) clearTimeout(timer);
      callerSignal?.removeEventListener('abort', onAbort);
    }
  }

  // -- chat ------------------------------------------------------------------

  async chat(input: ChatRequest, opts: { signal?: AbortSignal } = {}): Promise<ChatResult> {
    const started = this.nowFn();
    let request: ChatRequest;
    try {
      request = validateChatRequest(input, this.policy);
    } catch (err) {
      const coded = this.normalizeError(err);
      await this.recordLedger({
        kind: 'chat', outcome: 'refused', detail: `${coded.code}: ${coded.message}`,
        demo: false,
      });
      throw coded;
    }
    if (request.stream) {
      const coded = new AgenticAiError(
        'INVALID_PARAMS', 'chat() does not stream; use chatStream() for stream:true', 400);
      await this.recordLedger({
        kind: 'chat', alias: request.model, outcome: 'refused',
        detail: `${coded.code}: ${coded.message}`, demo: false,
      });
      throw coded;
    }
    let route;
    try {
      route = this.resolveRoute(request.model);
    } catch (err) {
      const coded = this.normalizeError(err);
      await this.recordLedger({
        kind: 'chat', alias: request.model, outcome: 'refused',
        ...this.promptLedgerFields(request),
        detail: `${coded.code}: ${coded.message}`, demo: false,
      });
      throw coded;
    }
    const targets = [route.primary, ...route.fallbacks];
    const attempts: AttemptRecord[] = [];
    let lastError: AgenticAiError | undefined;
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const provider = this.providers.get(target.provider)!;
      const isFallback = i > 0;
      try {
        const { model: _alias, stream: _stream, ...rest } = request;
        const raw = await this.withTimeout(
          (signal) => provider.chat({ ...rest, model: target.model }, { signal }),
          opts.signal,
        );
        const result = this.shapeChatResult(request, provider, target, raw, attempts);
        attempts.push({ provider: provider.id, providerModel: target.model, outcome: 'ok' });
        result.attempts = attempts;
        await this.recordLedger({
          kind: 'chat', alias: request.model, provider: provider.id,
          providerModel: target.model,
          outcome: isFallback ? 'fallback' : 'ok',
          usage: result.usage, latencyMs: this.nowFn() - started,
          ...this.promptLedgerFields(request),
          detail: isFallback
            ? `served by fallback ${provider.id}/${target.model} after ${attempts.length - 1} failed attempt(s)`
            : `served by ${provider.id}/${target.model}`,
          demo: provider.demo,
        });
        return result;
      } catch (err) {
        const coded = this.normalizeError(err);
        attempts.push({
          provider: provider.id, providerModel: target.model,
          outcome: 'error', code: coded.code,
        });
        await this.recordLedger({
          kind: 'chat', alias: request.model, provider: provider.id,
          providerModel: target.model, outcome: 'error',
          latencyMs: this.nowFn() - started,
          ...this.promptLedgerFields(request),
          detail: this.scrubPrompt(`${coded.code}: ${coded.message}`, request),
          demo: provider.demo,
        });
        lastError = coded;
        if (i === targets.length - 1 || !this.fallbackEligible(coded)) break;
      }
    }
    throw lastError ?? new AgenticAiError('PROVIDER_ERROR', 'no provider attempt ran', 502);
  }

  private shapeChatResult(
    request: ChatRequest,
    provider: AiProvider,
    target: RouteTarget,
    raw: ProviderChatResult,
    attempts: AttemptRecord[],
  ): ChatResult {
    if (!raw || typeof raw !== 'object') {
      aiFail('PROVIDER_RESPONSE_INVALID', `provider '${provider.id}' returned a malformed result`, 502);
    }
    const content = raw.content === null || raw.content === undefined
      ? null
      : typeof raw.content === 'string'
        ? this.redactExact(raw.content)
        : aiFail('PROVIDER_RESPONSE_INVALID', `provider '${provider.id}' returned non-string content`, 502);
    let toolCalls: ToolCall[] | undefined;
    if (raw.toolCalls !== undefined) {
      if (!Array.isArray(raw.toolCalls) || raw.toolCalls.length > 64) {
        aiFail('PROVIDER_RESPONSE_INVALID', `provider '${provider.id}' returned malformed tool calls`, 502);
      }
      toolCalls = raw.toolCalls.map((call) => {
        if (
          !call || typeof call.id !== 'string' || !call.id ||
          typeof call.name !== 'string' || !TOOL_NAME_RE.test(call.name) ||
          typeof call.arguments !== 'string'
        ) {
          aiFail('PROVIDER_RESPONSE_INVALID', `provider '${provider.id}' returned a malformed tool call`, 502);
        }
        return {
          id: call.id.slice(0, 256),
          name: call.name,
          arguments: this.redactExact(call.arguments).slice(0, 256 * 1024),
        };
      });
    }
    return {
      id: typeof raw.id === 'string' && raw.id ? raw.id.slice(0, 256) : `chatcmpl-${provider.id}`,
      model: request.model,
      provider: provider.id,
      providerModel: target.model,
      message: {
        role: 'assistant',
        content,
        ...(toolCalls?.length ? { toolCalls } : {}),
      },
      finishReason: typeof raw.finishReason === 'string' && raw.finishReason
        ? raw.finishReason.slice(0, 64)
        : 'stop',
      usage: sanitizeUsage(raw.usage),
      demo: provider.demo,
      attempts,
    };
  }

  /**
   * Streaming chat. Fallback is possible only before the first chunk;
   * once bytes flow, an error surfaces as an error (design §6). The
   * iterator is pull-based: one chunk in flight, consumer pace is the
   * backpressure; breaking out cancels the provider stream.
   */
  async *chatStream(
    input: ChatRequest,
    opts: { signal?: AbortSignal } = {},
  ): AsyncIterable<ChatChunk> {
    const started = this.nowFn();
    const request = validateChatRequest({ ...input, stream: true }, this.policy);
    let route;
    try {
      route = this.resolveRoute(request.model);
    } catch (err) {
      const coded = this.normalizeError(err);
      await this.recordLedger({
        kind: 'chat', alias: request.model, outcome: 'refused',
        ...this.promptLedgerFields(request),
        detail: `${coded.code}: ${coded.message}`, demo: false,
      });
      throw coded;
    }
    const targets = [route.primary, ...route.fallbacks];
    let lastError: AgenticAiError | undefined;
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const provider = this.providers.get(target.provider)!;
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      if (opts.signal) {
        if (opts.signal.aborted) controller.abort();
        else opts.signal.addEventListener('abort', onAbort, { once: true });
      }
      let emitted = 0;
      let usage: Usage | undefined;
      let completed = false;
      let iterator: AsyncIterator<ProviderChatChunk> | undefined;
      try {
        const { model: _alias, stream: _stream, ...rest } = request;
        const iterable = provider.chatStream(
          { ...rest, model: target.model },
          { signal: controller.signal, maxStreamBytes: this.policy.maxStreamBytes },
        );
        const providerIterator = iterable[Symbol.asyncIterator]();
        iterator = providerIterator;
        // First-byte timeout: the policy timeout bounds time to first
        // chunk; a healthy long stream is bounded by maxStreamBytes.
        let first = true;
        for (;;) {
          let next: IteratorResult<ProviderChatChunk>;
          if (first) {
            next = await this.withTimeout(() => providerIterator.next(), opts.signal);
            first = false;
          } else {
            next = await providerIterator.next();
          }
          if (next.done) break;
          const raw = next.value;
          const chunk: ChatChunk = {
            id: typeof raw.id === 'string' ? raw.id.slice(0, 256) : undefined,
            model: request.model,
            provider: provider.id,
            providerModel: target.model,
            delta: {
              ...(typeof raw.delta?.content === 'string'
                ? { content: this.redactExact(raw.delta.content) }
                : {}),
              ...(Array.isArray(raw.delta?.toolCalls)
                ? { toolCalls: clone(raw.delta.toolCalls) }
                : {}),
            },
            ...(typeof raw.finishReason === 'string' && raw.finishReason
              ? { finishReason: raw.finishReason.slice(0, 64) }
              : {}),
            ...(sanitizeUsage(raw.usage) ? { usage: sanitizeUsage(raw.usage) } : {}),
            demo: provider.demo,
          };
          if (chunk.usage) usage = chunk.usage;
          emitted++;
          yield chunk;
        }
        completed = true;
        await this.recordLedger({
          kind: 'chat', alias: request.model, provider: provider.id,
          providerModel: target.model, outcome: i > 0 ? 'fallback' : 'ok',
          usage, latencyMs: this.nowFn() - started,
          ...this.promptLedgerFields(request),
          detail: `streamed ${emitted} chunk(s) from ${provider.id}/${target.model}`,
          demo: provider.demo,
        });
        return;
      } catch (err) {
        const coded = this.normalizeError(err);
        await this.recordLedger({
          kind: 'chat', alias: request.model, provider: provider.id,
          providerModel: target.model, outcome: 'error',
          usage, latencyMs: this.nowFn() - started,
          ...this.promptLedgerFields(request),
          detail: this.scrubPrompt(`${coded.code}: ${coded.message} (after ${emitted} chunk(s))`, request),
          demo: provider.demo,
        });
        lastError = coded;
        // Mid-stream: never switch providers under a partial completion.
        if (emitted > 0 || i === targets.length - 1 || !this.fallbackEligible(coded)) {
          throw coded;
        }
      } finally {
        if (!completed) {
          controller.abort();
          // Consumer break / error: return the provider iterator so
          // its cleanup (reader cancel) actually runs.
          await iterator?.return?.().catch(() => undefined);
        }
        opts.signal?.removeEventListener('abort', onAbort);
      }
    }
    throw lastError ?? new AgenticAiError('PROVIDER_ERROR', 'no provider attempt ran', 502);
  }

  // -- embeddings --------------------------------------------------------------

  async embed(
    input: EmbeddingRequest,
    opts: { signal?: AbortSignal } = {},
  ): Promise<EmbeddingResult> {
    const started = this.nowFn();
    const request = validateEmbeddingRequest(input, this.policy);
    let route;
    try {
      route = this.resolveRoute(request.model);
    } catch (err) {
      const coded = this.normalizeError(err);
      await this.recordLedger({
        kind: 'embedding', alias: request.model, outcome: 'refused',
        detail: `${coded.code}: ${coded.message}`, demo: false,
      });
      throw coded;
    }
    const targets = [route.primary, ...route.fallbacks];
    const attempts: AttemptRecord[] = [];
    let lastError: AgenticAiError | undefined;
    for (let i = 0; i < targets.length; i++) {
      const target = targets[i];
      const provider = this.providers.get(target.provider)!;
      try {
        if (typeof provider.embed !== 'function') {
          aiFail(
            'EMBEDDINGS_UNSUPPORTED',
            `provider '${provider.id}' does not offer embeddings`,
            501,
          );
        }
        const raw = await this.withTimeout(
          (signal) => provider.embed!({ model: target.model, input: request.input }, { signal }),
          opts.signal,
        );
        if (
          !raw || !Array.isArray(raw.embeddings) ||
          raw.embeddings.length !== request.input.length ||
          raw.embeddings.some(
            (v) => !Array.isArray(v) || v.length === 0 || v.length > 65536 ||
              v.some((n) => typeof n !== 'number' || !Number.isFinite(n)),
          )
        ) {
          aiFail('PROVIDER_RESPONSE_INVALID', `provider '${provider.id}' returned malformed embeddings`, 502);
        }
        attempts.push({ provider: provider.id, providerModel: target.model, outcome: 'ok' });
        const result: EmbeddingResult = {
          model: request.model,
          provider: provider.id,
          providerModel: target.model,
          embeddings: raw.embeddings,
          usage: sanitizeUsage(raw.usage),
          demo: provider.demo,
          attempts,
        };
        await this.recordLedger({
          kind: 'embedding', alias: request.model, provider: provider.id,
          providerModel: target.model, outcome: i > 0 ? 'fallback' : 'ok',
          usage: result.usage, latencyMs: this.nowFn() - started,
          messageCount: request.input.length,
          promptBytes: byteLength(JSON.stringify(request.input)),
          detail: `embedded ${request.input.length} input(s) via ${provider.id}/${target.model}`,
          demo: provider.demo,
        });
        return result;
      } catch (err) {
        const coded = this.normalizeError(err);
        attempts.push({
          provider: provider.id, providerModel: target.model,
          outcome: 'error', code: coded.code,
        });
        await this.recordLedger({
          kind: 'embedding', alias: request.model, provider: provider.id,
          providerModel: target.model, outcome: 'error',
          latencyMs: this.nowFn() - started,
          detail: `${coded.code}: ${coded.message}`,
          demo: provider.demo,
        });
        lastError = coded;
        if (i === targets.length - 1 || !this.fallbackEligible(coded)) break;
      }
    }
    throw lastError ?? new AgenticAiError('PROVIDER_ERROR', 'no provider attempt ran', 502);
  }
}

export function createAiGateway(options: AiGatewayOptions): AiGateway {
  return new AiGateway(options);
}

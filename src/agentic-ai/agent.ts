/**
 * endGO Agentic AI agent runs (design §7): event-triggered prompts.
 *
 * trigger -> template render -> completion -> optional tool/MCP proxy
 * loop, bounded by policy (steps, tool-result size, reported-token
 * cap). The Dag structure models the step graph so ordering and
 * terminal states are graph states, not scattered booleans. Tool
 * execution is allowlist-only, rechecked by the MCP proxy at call
 * time; a model naming an unknown or non-allowlisted tool gets a tool
 * error fed back, never an execution.
 */
import { Dag } from '../structures/dag.js';
import {
  AgenticAiError,
  aiFail,
  redactSecrets,
  TOOL_NAME_RE,
  type AiGateway,
  type ChatMessage,
  type ToolDefinition,
  type Usage,
} from './core.js';
import type { McpProxy } from './mcp-proxy.js';
import type { FileRegistry, FileResource, TemplateRegistry } from './templates.js';

export interface AgentRunInput {
  templateId: string;
  templateVersion?: number;
  variables?: Record<string, string | number | boolean>;
  /** Event descriptor; fields reach the template only as declared event.* variables. */
  event?: Record<string, unknown>;
  /** MCP server ids to expose tools from; default: all configured. */
  mcpServers?: string[];
  /** Override the template's model alias for this run. */
  model?: string;
  maxTokens?: number;
  temperature?: number;
  saveOutputAsFile?: { name: string; version: number; mediaType?: string };
}

export interface AgentStep {
  step: number;
  kind: 'render' | 'completion' | 'tool';
  name?: string;
  outcome: 'ok' | 'refused' | 'error';
  detail: string;
}

export interface AgentRunResult {
  templateId: string;
  templateVersion: number;
  model: string;
  provider: string;
  providerModel: string;
  content: string | null;
  finishReason: string;
  stoppedReason: 'final' | 'max-steps' | 'token-cap';
  steps: AgentStep[];
  usage: Usage;
  demo: boolean;
  outputFile?: FileResource;
}

export interface AgentRunnerOptions {
  gateway: AiGateway;
  templates: TemplateRegistry;
  files?: FileRegistry;
  mcpProxies?: readonly McpProxy[];
  secretsToRedact?: readonly string[];
}

const AGENT_INPUT_KEYS = new Set([
  'templateId', 'templateVersion', 'variables', 'event', 'mcpServers',
  'model', 'maxTokens', 'temperature', 'saveOutputAsFile',
]);

export class AgentRunner {
  private readonly gateway: AiGateway;
  private readonly templates: TemplateRegistry;
  private readonly files?: FileRegistry;
  private readonly proxies = new Map<string, McpProxy>();
  private readonly secrets: readonly string[];

  constructor(options: AgentRunnerOptions) {
    this.gateway = options.gateway;
    this.templates = options.templates;
    this.files = options.files;
    this.secrets = options.secretsToRedact ?? [];
    for (const proxy of options.mcpProxies ?? []) {
      if (this.proxies.has(proxy.id)) {
        aiFail('PROVIDER_INVALID', `duplicate MCP proxy id '${proxy.id}'`);
      }
      this.proxies.set(proxy.id, proxy);
    }
  }

  mcpServerIds(): string[] {
    return [...this.proxies.keys()];
  }

  describeMcpServers(): { id: string; origin: string; allowTools: string[] }[] {
    return [...this.proxies.values()].map((p) => p.describe());
  }

  async run(
    input: AgentRunInput,
    opts: { signal?: AbortSignal } = {},
  ): Promise<AgentRunResult> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      aiFail('INVALID_PARAMS', 'agent run input must be an object');
    }
    for (const key of Object.keys(input)) {
      if (!AGENT_INPUT_KEYS.has(key)) {
        aiFail('INVALID_PARAMS', `unknown agent field '${key}'`);
      }
    }
    if (typeof input.templateId !== 'string' || !input.templateId) {
      aiFail('INVALID_PARAMS', 'templateId is required');
    }
    if (input.event !== undefined &&
        new TextEncoder().encode(JSON.stringify(input.event)).length > 64 * 1024) {
      aiFail('INVALID_PARAMS', 'event exceeds 64 KiB', 413);
    }
    const policy = this.gateway.policy;
    const dag = new Dag();
    const steps: AgentStep[] = [];
    const record = (step: AgentStep) => {
      steps.push({ ...step, detail: redactSecrets(step.detail, this.secrets).slice(0, 500) });
    };

    dag.addNode('render');
    const rendered = await this.templates.render({
      templateId: input.templateId,
      templateVersion: input.templateVersion,
      variables: input.variables,
      event: input.event,
    });
    dag.applyState('render', 'done');
    record({
      step: 0, kind: 'render', outcome: 'ok',
      detail: `rendered template ${rendered.templateId}@v${rendered.templateVersion}` +
        (rendered.contextId ? ` with context ${rendered.contextId}@v${rendered.contextVersion}` : '') +
        (rendered.fileRefs.length ? ` + ${rendered.fileRefs.length} FILE(s)` : ''),
    });

    // Expose allowlisted MCP tools as namespaced function definitions.
    const serverIds = [...new Set(input.mcpServers ?? [...this.proxies.keys()])];
    if (!Array.isArray(serverIds) || serverIds.some((s) => typeof s !== 'string')) {
      aiFail('INVALID_PARAMS', 'mcpServers must be an array of MCP server ids');
    }
    const toolDefs: ToolDefinition[] = [];
    const toolRoute = new Map<string, { proxy: McpProxy; tool: string }>();
    for (const serverId of serverIds) {
      const proxy = this.proxies.get(serverId);
      if (!proxy) {
        aiFail(
          'UNKNOWN_MCP_SERVER',
          `unknown MCP server '${serverId}' (configured: ${this.mcpServerIds().join(', ') || 'none'})`,
          404,
        );
      }
      for (const tool of await proxy!.listTools()) {
        const namespaced = `${proxy!.id}__${tool.name}`;
        if (!TOOL_NAME_RE.test(namespaced)) {
          aiFail(
            'MCP_TOOL_NAME_INVALID',
            `namespaced tool '${namespaced}' exceeds the tool-name shape; shorten the server id or tool name`,
          );
        }
        if (toolRoute.has(namespaced)) {
          aiFail(
            'MCP_TOOL_NAME_COLLISION',
            `namespaced tool '${namespaced}' is claimed by two MCP servers; ` +
            'rename a server id so tool routing is unambiguous',
          );
        }
        toolDefs.push({
          name: namespaced,
          description: tool.description,
          parameters: tool.parameters,
        });
        toolRoute.set(namespaced, { proxy: proxy!, tool: tool.name });
      }
    }

    const model = input.model ?? rendered.model;
    const messages: ChatMessage[] = [...rendered.messages];
    const usage: Usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
    let usageReported = false;
    let lastProvider = '';
    let lastProviderModel = '';
    let lastDemo = false;
    let content: string | null = null;
    let finishReason = 'stop';
    let stoppedReason: AgentRunResult['stoppedReason'] = 'max-steps';

    for (let step = 1; step <= policy.maxAgentSteps; step++) {
      const nodeId = `complete-${step}`;
      dag.addNode(nodeId);
      dag.addEdge(step === 1 ? 'render' : `complete-${step - 1}`, nodeId);
      if (!dag.ready().includes(nodeId)) {
        aiFail('AGENT_STEP_ORDER', `agent step ${step} is not ready in the step graph`, 500);
      }
      dag.applyState(nodeId, 'running');
      const result = await this.gateway.chat(
        {
          model,
          messages,
          ...(toolDefs.length ? { tools: toolDefs, toolChoice: 'auto' as const } : {}),
          ...(input.maxTokens !== undefined ? { maxTokens: input.maxTokens } : {}),
          ...(input.temperature !== undefined ? { temperature: input.temperature } : {}),
        },
        { signal: opts.signal },
      );
      dag.applyState(nodeId, 'done');
      lastProvider = result.provider;
      lastProviderModel = result.providerModel;
      lastDemo = result.demo;
      content = result.message.content;
      finishReason = result.finishReason;
      if (result.usage) {
        usageReported = true;
        usage.promptTokens = (usage.promptTokens ?? 0) + (result.usage.promptTokens ?? 0);
        usage.completionTokens =
          (usage.completionTokens ?? 0) + (result.usage.completionTokens ?? 0);
        usage.totalTokens = (usage.totalTokens ?? 0) + (result.usage.totalTokens ?? 0);
      }
      record({
        step, kind: 'completion', outcome: 'ok',
        detail: `${result.provider}/${result.providerModel} finish=${result.finishReason}` +
          (result.message.toolCalls?.length
            ? ` toolCalls=${result.message.toolCalls.map((c) => c.name).join(',')}`
            : ''),
      });

      const toolCalls = result.message.toolCalls ?? [];
      if (toolCalls.length === 0) {
        stoppedReason = 'final';
        break;
      }
      if (
        policy.maxAgentTotalTokens > 0 && usageReported &&
        (usage.totalTokens ?? 0) > policy.maxAgentTotalTokens
      ) {
        stoppedReason = 'token-cap';
        record({
          step, kind: 'completion', outcome: 'refused',
          detail: `reported usage ${usage.totalTokens} exceeds policy maxAgentTotalTokens ${policy.maxAgentTotalTokens}; tool loop stopped`,
        });
        break;
      }
      if (step === policy.maxAgentSteps) {
        stoppedReason = 'max-steps';
        break;
      }

      messages.push({
        role: 'assistant',
        content: result.message.content,
        toolCalls,
      });
      for (const call of toolCalls) {
        const route = toolRoute.get(call.name);
        if (!route) {
          // Model named a tool that was not exposed (unknown or not
          // allowlisted): refused, fed back as a tool error, and —
          // critically — never executed.
          record({
            step, kind: 'tool', name: call.name, outcome: 'refused',
            detail: `tool '${call.name}' is not exposed/allowlisted; not executed`,
          });
          await this.gateway.recordLedger({
            kind: 'mcp-tool', alias: model, outcome: 'refused',
            detail: `agent tool '${call.name}' refused: not exposed/allowlisted`,
            demo: lastDemo,
          });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: JSON.stringify({
              error: `tool '${call.name}' is not available`,
            }),
          });
          continue;
        }
        let args: Record<string, unknown>;
        try {
          const parsed: unknown = JSON.parse(call.arguments || '{}');
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('arguments must be a JSON object');
          }
          args = parsed as Record<string, unknown>;
        } catch {
          record({
            step, kind: 'tool', name: call.name, outcome: 'refused',
            detail: `tool '${call.name}' arguments are not a JSON object; not executed`,
          });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: JSON.stringify({ error: 'tool arguments must be a JSON object' }),
          });
          continue;
        }
        try {
          const toolResult = await route.proxy.callTool(route.tool, args, {
            signal: opts.signal,
          });
          let text = toolResult.content.map((c) => c.text).join('\n');
          if (toolResult.structuredContent !== undefined && !text) {
            text = JSON.stringify(toolResult.structuredContent);
          }
          const bytes = new TextEncoder().encode(text).length;
          let truncated = false;
          if (bytes > policy.maxToolResultBytes) {
            text = new TextDecoder().decode(
              new TextEncoder().encode(text).slice(0, policy.maxToolResultBytes),
            );
            truncated = true;
          }
          record({
            step, kind: 'tool', name: call.name,
            outcome: toolResult.isError ? 'error' : 'ok',
            detail: `${route.proxy.id}/${route.tool} -> ${bytes} byte(s)` +
              (truncated ? ` (truncated to ${policy.maxToolResultBytes})` : '') +
              (toolResult.isError ? ' (tool reported error)' : ''),
          });
          await this.gateway.recordLedger({
            kind: 'mcp-tool', alias: model, provider: route.proxy.id,
            outcome: toolResult.isError ? 'error' : 'ok',
            detail: `agent tool ${route.proxy.id}/${route.tool} (${bytes} byte result)`,
            demo: lastDemo,
          });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: truncated
              ? `${text}\n[truncated by gateway policy maxToolResultBytes]`
              : text,
          });
        } catch (err) {
          const coded = err instanceof AgenticAiError
            ? err
            : new AgenticAiError('MCP_TOOL_ERROR', String(err), 502);
          record({
            step, kind: 'tool', name: call.name, outcome: 'error',
            detail: `${coded.code}: ${coded.message}`,
          });
          await this.gateway.recordLedger({
            kind: 'mcp-tool', alias: model, provider: route.proxy.id,
            outcome: 'error',
            detail: `agent tool ${route.proxy.id}/${route.tool}: ${coded.code}`,
            demo: lastDemo,
          });
          messages.push({
            role: 'tool',
            toolCallId: call.id,
            name: call.name,
            content: JSON.stringify({
              error: redactSecrets(coded.message, this.secrets).slice(0, 500),
            }),
          });
        }
      }
    }

    let outputFile: FileResource | undefined;
    if (input.saveOutputAsFile) {
      if (!this.files) {
        aiFail('FILE_REGISTRY_UNAVAILABLE', 'saveOutputAsFile needs a file registry wired', 503);
      }
      try {
        outputFile = await this.files!.register({
          name: input.saveOutputAsFile.name,
          version: input.saveOutputAsFile.version,
          mediaType: input.saveOutputAsFile.mediaType ?? 'text/plain',
          content: content ?? '',
          source: 'generated',
        });
      } catch (err) {
        // The run happened and spent tokens: ledger it before the
        // FILE failure surfaces, or the audit trail loses the run.
        const coded = err instanceof AgenticAiError
          ? err
          : new AgenticAiError('FILE_ERROR', String(err), 500);
        await this.gateway.recordLedger({
          kind: 'agent', alias: model, provider: lastProvider,
          providerModel: lastProviderModel, outcome: 'error',
          usage: usageReported ? usage : undefined,
          detail: `agent run ${rendered.templateId}@v${rendered.templateVersion} ` +
            `stopped=${stoppedReason} steps=${steps.length}; output FILE failed: ${coded.code}`,
          demo: lastDemo,
        });
        throw coded;
      }
    }

    await this.gateway.recordLedger({
      kind: 'agent', alias: model, provider: lastProvider,
      providerModel: lastProviderModel,
      outcome: stoppedReason === 'final' ? 'ok' : 'refused',
      usage: usageReported ? usage : undefined,
      detail: `agent run ${rendered.templateId}@v${rendered.templateVersion} ` +
        `stopped=${stoppedReason} steps=${steps.length}` +
        (outputFile ? ` output=${outputFile.id}` : ''),
      demo: lastDemo,
    });

    return {
      templateId: rendered.templateId,
      templateVersion: rendered.templateVersion,
      model,
      provider: lastProvider,
      providerModel: lastProviderModel,
      content,
      finishReason,
      stoppedReason,
      steps,
      usage: usageReported ? usage : {},
      demo: lastDemo,
      ...(outputFile ? { outputFile } : {}),
    };
  }
}

export function createAgentRunner(options: AgentRunnerOptions): AgentRunner {
  return new AgentRunner(options);
}

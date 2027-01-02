/**
 * endGO Agentic AI (`endgo/agentic-ai`): a home AI gateway package.
 *
 * KIND layer (Keeps Intentions Notionally Declared — Matthew,
 * 2027-01-02): ChatCompletion, Embedding, AgentRun, Context+Template,
 * Tool/MCP proxy, FILE resources. TYPE providers (Text Yielding
 * Procedural Execution): OpenAI-compatible cloud, local
 * (loopback-pinned), Anthropic-style translation, labelled demo, and
 * an MCP client proxy with exact-name tool allowlists.
 *
 * Design: docs/agentic-ai.design.md. Credentials come from the
 * environment, live only in provider closures, and are sent only to
 * pinned origins. The MCP proxy is a client to external servers; the
 * meta-MCP wire decisions D1–D9 (`endgo/mcp` catalog seam) are not
 * decided or touched here.
 */
export * from './core.js';
export * from './providers.js';
export * from './templates.js';
export * from './mcp-proxy.js';
export * from './agent.js';

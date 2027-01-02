/**
 * PENDING truths 37-40 — docs/agentic-ai.design.md §2.
 * Live AI verification needs a real local model, real cloud keys, and a
 * real MCP server, none of which exist in this environment, so these
 * must fail here. They graduate on recorded live evidence, not by
 * weakening the assertion. Run: npm run test:pending.
 */
import { describe, expect, test } from 'bun:test';

describe('pending: live local model (truth 37)', () => {
  test('chat + streaming + embeddings against a live loopback model server', () => {
    expect(process.env.ENDGO_AI_LOCAL_E2E).toBe('1');
    expect(process.env.ENDGO_AI_LOCAL_MODEL).toBeTruthy();
    expect(process.env.ENDGO_AI_LOCAL_BASE_URL ?? 'http://127.0.0.1:11434/v1')
      .toMatch(/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])/);
  });
});

describe('pending: live cloud provider (truth 38)', () => {
  test('chat + streaming + usage against a live cloud API with a real key', () => {
    expect(process.env.ENDGO_AI_CLOUD_E2E).toBe('1');
    expect(
      Boolean(process.env.OPENAI_API_KEY) || Boolean(process.env.ANTHROPIC_API_KEY),
    ).toBe(true);
  });
});

describe('pending: live MCP server proxy (truth 39)', () => {
  test('initialize + tools/list + allowlisted tools/call against a live MCP server', () => {
    expect(process.env.ENDGO_AI_MCP_E2E).toBe('1');
    expect(process.env.ENDGO_AI_MCP_URL).toBeTruthy();
    expect(process.env.ENDGO_AI_MCP_TOOLS).toBeTruthy();
  });
});

describe('pending: stdio MCP servers (truth 40)', () => {
  test('an MCP proxy over child-process stdio exists behind a declared seam', async () => {
    const mod = (await import('../src/agentic-ai/index.js')) as Record<string, unknown>;
    expect(typeof mod.createStdioMcpProxy).toBe('function');
    expect(process.env.ENDGO_AI_MCP_STDIO_E2E).toBe('1');
  });
});

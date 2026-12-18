/**
 * Test-suite harness: one case registry, three drivers.
 *
 * Cases are declarative registrations. The webpage, the agent CLI
 * (run.ts), and `bun test` all execute the same registry through
 * runCases(). The capability manifest is the suite's oracle: a case
 * whose required capability the current target does not provide is
 * skipped with the manifest's reason, never silently passed.
 */
import type { CapabilityManifest, CapabilityName } from '../../src/capabilities.js';

export type Driver = 'server' | 'browser';
export type CaseStatus = 'pass' | 'fail' | 'skip';

export interface CaseContext {
  /** Base URL of the suite app when served over a real socket, else null. */
  readonly baseUrl: string | null;
  readonly manifest: CapabilityManifest;
  /** In-process fetch into the suite app (always available). */
  readonly fetch: (request: Request) => Promise<Response>;
  /** Bearer token the suite's auth-protected endpoints accept. */
  readonly token: string;
}

export interface TestCase {
  readonly id: string;
  readonly group: string;
  readonly name: string;
  readonly driver: Driver;
  /** Capabilities the manifest must provide, or the case skips with reason. */
  readonly requires?: readonly CapabilityName[];
  /** True when the case needs a real socket (baseUrl), not in-process fetch. */
  readonly needsSocket?: boolean;
  readonly run: (ctx: CaseContext, assert: Assert) => Promise<void> | void;
}

export interface CaseResult {
  readonly id: string;
  readonly group: string;
  readonly name: string;
  readonly driver: Driver;
  readonly status: CaseStatus;
  readonly detail: string;
  readonly ms: number;
}

export interface Assert {
  ok(cond: unknown, label: string): void;
  eq(actual: unknown, expected: unknown, label: string): void;
}

class AssertError extends Error {}

function makeAssert(checks: string[]): Assert {
  return {
    ok(cond, label) {
      checks.push(label);
      if (!cond) throw new AssertError(`assertion failed: ${label}`);
    },
    eq(actual, expected, label) {
      checks.push(label);
      if (actual !== expected) {
        throw new AssertError(
          `assertion failed: ${label} (expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)})`,
        );
      }
    },
  };
}

const registry: TestCase[] = [];

export function defineCase(testCase: TestCase): void {
  if (registry.some((c) => c.id === testCase.id)) {
    throw new Error(`duplicate test case id: ${testCase.id}`);
  }
  registry.push(testCase);
}

export function listCases(): readonly TestCase[] {
  return registry;
}

function capabilityAvailable(manifest: CapabilityManifest, cap: CapabilityName): boolean {
  switch (cap) {
    case 'http1': return manifest.transports.http1 !== 'none';
    case 'http2': return manifest.transports.http2 !== 'none';
    case 'http3': return manifest.transports.http3 !== 'none';
    case 'websocket': return manifest.transports.websocket.support !== 'none';
    case 'grpc': return manifest.transports.grpc.support !== 'none';
    case 'backgroundAfterResponse': return manifest.execution.backgroundAfterResponse;
    default: return manifest.features[cap];
  }
}

export interface RunOptions {
  readonly filter?: string;
  readonly includeBrowser?: boolean;
}

export async function runCases(ctx: CaseContext, options: RunOptions = {}): Promise<CaseResult[]> {
  const results: CaseResult[] = [];
  for (const testCase of registry) {
    if (options.filter && !`${testCase.group}/${testCase.id}`.includes(options.filter)) continue;
    const start = performance.now();
    const done = (status: CaseStatus, detail: string): CaseResult => ({
      id: testCase.id, group: testCase.group, name: testCase.name,
      driver: testCase.driver, status, detail,
      ms: Math.round(performance.now() - start),
    });

    if (testCase.driver === 'browser' && !options.includeBrowser) {
      results.push(done('skip', 'browser-driver case: run from the test-suite page'));
      continue;
    }
    const missing = (testCase.requires ?? []).filter((cap) => !capabilityAvailable(ctx.manifest, cap));
    if (missing.length > 0) {
      results.push(done('skip',
        `manifest: adapter ${ctx.manifest.adapter} does not provide ${missing.join(', ')}`));
      continue;
    }
    if (testCase.needsSocket && !ctx.baseUrl) {
      results.push(done('skip', 'needs a real socket; start the suite server and pass baseUrl'));
      continue;
    }

    const checks: string[] = [];
    try {
      await testCase.run(ctx, makeAssert(checks));
      results.push(done('pass', checks.join('; ')));
    } catch (err) {
      results.push(done('fail', err instanceof Error ? err.message : String(err)));
    }
  }
  return results;
}

export function summarize(results: readonly CaseResult[]): { pass: number; fail: number; skip: number } {
  return {
    pass: results.filter((r) => r.status === 'pass').length,
    fail: results.filter((r) => r.status === 'fail').length,
    skip: results.filter((r) => r.status === 'skip').length,
  };
}

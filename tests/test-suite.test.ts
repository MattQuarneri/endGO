import { describe, expect, test } from 'bun:test';
import { createSuiteApp } from '../examples/test-suite/app.js';
import { runCases, summarize } from '../examples/test-suite/harness.js';

describe('test-suite app (endGO testing endGO)', () => {
  test('all server-driver cases pass or skip with a manifest reason', async () => {
    const suite = await createSuiteApp();
    const results = await runCases(suite.context(null));
    const failures = results.filter((r) => r.status === 'fail');
    expect(failures).toEqual([]);
    const summary = summarize(results);
    expect(summary.pass).toBeGreaterThan(0);
    for (const skip of results.filter((r) => r.status === 'skip')) {
      expect(skip.detail.length).toBeGreaterThan(0);
    }
  });

  test('registry endpoint lists cases with drivers', async () => {
    const suite = await createSuiteApp();
    const res = await suite.fetch(new Request('http://suite.internal/tests'));
    expect(res.status).toBe(200);
    const body = await res.json() as { cases: { id: string; driver: string }[] };
    expect(body.cases.some((c) => c.driver === 'browser')).toBe(true);
    expect(body.cases.some((c) => c.id === 'sdep-deploy-promote-dispatch')).toBe(true);
  });
});

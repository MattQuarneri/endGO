/**
 * Agent CLI driver: run the registry headlessly, print JSON, exit
 * non-zero on any failure.
 *   bun run examples/test-suite/run.ts [--filter auth]
 */
import { createSuiteApp } from './app.js';
import { runCases, summarize } from './harness.js';

const filterIdx = process.argv.indexOf('--filter');
const filter = filterIdx >= 0 ? process.argv[filterIdx + 1] : undefined;

const suite = await createSuiteApp(process.env as Record<string, string | undefined>);
const results = await runCases(suite.context(null), { filter });
console.log(JSON.stringify({ summary: summarize(results), results }, null, 2));
process.exit(results.some((r) => r.status === 'fail') ? 1 : 0);

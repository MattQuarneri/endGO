import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

// Docs-derived naming/package contract (2026-12-28 batch):
// the project is "endGO" in prose, but the npm package specifier is
// lowercase `endgo` — module resolution is case-sensitive, so a shipped
// doc teaching `from 'endGO'` teaches an import that cannot resolve.
// The agent skill and guide ship inside the npm package, so an agent
// that installs endGO from npm actually receives them.
//
// Scope is shipped documentation surfaces (README, docs/, platforms/,
// examples/, skills/) plus src/: error strings there teach imports too
// (serveNode from "endgo/adapters/node"), so a wrong-case specifier in
// src/ is the same unresolvable-import bug. Prose "endGO" is preserved
// everywhere; only quoted/backticked specifier forms are flagged.

const root = join(import.meta.dir, '..');

function collect(dir: string, exts: readonly string[]): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules') continue;
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) out.push(...collect(full, exts));
    else if (exts.some((ext) => entry.endsWith(ext))) out.push(full);
  }
  return out;
}

const srcFiles = collect(join(root, 'src'), ['.ts']);

const shippedDocs = [
  join(root, 'README.md'),
  join(root, 'PLATFORMS_QUICKREF.md'),
  ...collect(join(root, 'docs'), ['.md']),
  ...collect(join(root, 'platforms'), ['.md', '.ts', '.js', '.mjs']),
  ...collect(join(root, 'examples'), ['.md', '.ts', '.js', '.mjs', '.html']),
  ...collect(join(root, 'skills'), ['.md']),
];

// An import specifier naming the package with the wrong case:
//   from 'endGO'  /  from "endGO/adapters/node"  /  import('endGO/...')
// plus the backticked subpath form docs use in prose: `endGO/routers`.
// Bare prose/header values like 'endGO' (X-Powered-By) are not imports
// and are not flagged.
const WRONG_CASE_SPECIFIER =
  /(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"]endGO(?:\/|['"])|`endGO\//;

// In src/, any quoted wrong-case subpath is a specifier being taught
// (error guidance included), so the scan is stricter there.
const WRONG_CASE_SRC_SPECIFIER = /['"`]endGO\//;

describe('naming: endGO prose, endgo specifier', () => {
  test('no shipped doc teaches a wrong-case endGO import specifier', () => {
    const offenders: string[] = [];
    for (const file of shippedDocs) {
      const text = readFileSync(file, 'utf8');
      text.split('\n').forEach((line, i) => {
        if (WRONG_CASE_SPECIFIER.test(line)) {
          offenders.push(`${file.slice(root.length + 1)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  test('no src file teaches a wrong-case endGO specifier', () => {
    const offenders: string[] = [];
    for (const file of srcFiles) {
      const text = readFileSync(file, 'utf8');
      text.split('\n').forEach((line, i) => {
        if (WRONG_CASE_SRC_SPECIFIER.test(line)) {
          offenders.push(`${file.slice(root.length + 1)}:${i + 1}: ${line.trim()}`);
        }
      });
    }
    expect(offenders).toEqual([]);
  });

  test('listen()/adapter guidance names the right entry shape per runtime', () => {
    const endgo = readFileSync(join(root, 'src/endGO.ts'), 'utf8');
    // Deno is serveDeno/denoFetchHandler, Fastly is serveFastly, Workers
    // is export default, Bun is listen/serveBun, Node is serveNode. The
    // old message claimed export-default works for Deno; it does not.
    expect(endgo).toContain('serveDeno/denoFetchHandler');
    expect(endgo).toContain('serveFastly');
    expect(endgo).not.toContain('Workers/Deno');
    const bun = readFileSync(join(root, 'src/adapters/bun.ts'), 'utf8');
    expect(bun).toContain('serveDeno/denoFetchHandler');
    expect(bun).not.toContain('Workers/Deno');
  });

  test('package name is lowercase endgo', () => {
    const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
    expect(pkg.name).toBe('endgo');
  });
});

describe('package: skill and guide ship in the npm package', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));

  test('files includes skills and the agent guide', () => {
    expect(pkg.files).toContain('skills');
    expect(pkg.files).toContain('docs/agent-guide.md');
    expect(pkg.files).toContain('docs/README.md');
    expect(pkg.files).toContain('docs/connection-adapters.design.md');
  });

  test('the shipped skill and guide exist at the declared paths', () => {
    expect(readFileSync(join(root, 'skills/endgo/SKILL.md'), 'utf8')).toContain('# endGO');
    expect(readFileSync(join(root, 'docs/agent-guide.md'), 'utf8')).toContain('# endGO agent guide');
    expect(
      readFileSync(join(root, 'docs/connection-adapters.design.md'), 'utf8'),
    ).toContain('connection');
  });
});

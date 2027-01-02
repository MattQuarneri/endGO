import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { containerPort, createContainerApp } from '../examples/container/server.js';

const dir = join(import.meta.dir, '..', 'examples', 'container');
const read = (name: string) => readFileSync(join(dir, name), 'utf8');

describe('container example entry server', () => {
  test('health endpoint answers ok through the app fetch handler', async () => {
    const app = createContainerApp();
    const res = await app.fetch(new Request('http://localhost:8080/health'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ status: 'ok' });
    const root = await app.fetch(new Request('http://localhost:8080/'));
    expect((await root.json()).materialization).toBe('container');
  });

  test('port contract: $PORT honored, 8080 shipped default, garbage refused', () => {
    expect(containerPort({})).toBe(8080);
    expect(containerPort({ PORT: '9090' })).toBe(9090);
    expect(() => containerPort({ PORT: 'banana' })).toThrow(/PORT/);
    expect(() => containerPort({ PORT: '0' })).toThrow(/PORT/);
    expect(() => containerPort({ PORT: '70000' })).toThrow(/PORT/);
    expect(() => containerPort({ PORT: '8080.5' })).toThrow(/PORT/);
  });
});

describe('container example packaging hygiene', () => {
  const dockerfile = read('Dockerfile');
  const readme = read('README.md');

  test('Dockerfile: pinned-ish Bun base, non-root, healthcheck, no baked secrets', () => {
    expect(dockerfile).toMatch(/^FROM oven\/bun:1\.4-alpine$/m);
    expect(dockerfile).toMatch(/^USER bun$/m);
    expect(dockerfile).toContain('HEALTHCHECK');
    expect(dockerfile).toContain('/health');
    expect(dockerfile).toContain('EXPOSE 8080');
    // No ARG/ENV carrying a credential-shaped name with a value, and
    // no credential material anywhere in the image definition.
    expect(dockerfile).not.toMatch(/^\s*(ARG|ENV)\s+\w*(SECRET|TOKEN|PASSWORD|KEY)\w*\s*=/im);
    expect(dockerfile).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
  });

  test('.dockerignore and Dockerfile.dockerignore are identical and exclude secrets/state', () => {
    const ignore = read('.dockerignore');
    expect(read('Dockerfile.dockerignore')).toBe(ignore);
    for (const pattern of ['**/.env', '**/.dev.vars', '**/node_modules', '.git']) {
      expect(ignore).toContain(pattern);
    }
  });

  test('README labels registry commands unverified-live and names all three registries', () => {
    expect(readme).toContain('Unverified-live');
    expect(readme).toContain('pending truth 35');
    for (const registry of ['Artifact Registry', 'ECR', 'Azure Container Registry']) {
      expect(readme).toContain(registry);
    }
    // Placeholder credentials only: no real-looking secret values.
    expect(readme).not.toMatch(/BEGIN [A-Z ]*PRIVATE KEY/);
    expect(readme).not.toMatch(/(password|secret|token)\s*=\s*[A-Za-z0-9+/]{16,}/i);
  });
});

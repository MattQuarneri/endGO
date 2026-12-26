import { describe, expect, test } from 'bun:test';
import { endGO, type endGOLogger } from '../src/index.ts';
import { denoFetchHandler, serveDeno } from '../src/adapters/deno.ts';
import {
  validateDenoGlobal,
} from '../src/platform/seams.ts';

const silentLogger: endGOLogger = {
  info: () => {},
  error: () => {},
  warn: () => {},
  debug: () => {},
};

function healthApp() {
  const app = new endGO({ logger: silentLogger });
  app.end('/health', ({ server }) =>
    server.reply(200, { status: 'ok', envKeys: Object.keys(server.env ?? {}) }),
  );
  return app;
}

type GlobalRecord = Record<string, unknown>;

function withGlobal(name: string, value: unknown, fn: () => void): void {
  const g = globalThis as GlobalRecord;
  const had = name in g;
  const previous = g[name];
  if (value === undefined) delete g[name];
  else g[name] = value;
  try {
    fn();
  } finally {
    if (had) g[name] = previous;
    else delete g[name];
  }
}

describe('serveDeno adapter', () => {
  test('handler dispatches to app.fetch without forwarding handler info as env', async () => {
    const app = healthApp();
    const handler = denoFetchHandler(app);
    const info = {
      remoteAddr: { transport: 'tcp', hostname: '203.0.113.7', port: 12345 },
      completed: Promise.resolve(),
    };
    const res = await handler(new Request('https://example.com/health'), info);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; envKeys: string[] };
    expect(body.status).toBe('ok');
    expect(body.envKeys).toEqual([]);
  });

  test('explicit env option is forwarded, handler info is not merged into it', async () => {
    const seen: unknown[] = [];
    const app = {
      fetch: async (_req: Request, env?: unknown) => {
        seen.push(env);
        return new Response('ok');
      },
    };
    const handler = denoFetchHandler(app, { MODE: 'test' });
    await handler(new Request('https://example.com/'), {
      remoteAddr: { hostname: '203.0.113.7' },
    });
    expect(seen).toEqual([{ MODE: 'test' }]);
  });

  test('serveDeno registers the handler with the host and returns its server', async () => {
    const app = healthApp();
    let registered: unknown;
    let registeredOptions: Record<string, unknown> | undefined;
    const fakeServer = { finished: Promise.resolve(), shutdown: async () => {} };
    const fakeDeno = {
      serve: (options: Record<string, unknown>) => {
        registered = options.handler;
        registeredOptions = options;
        return fakeServer;
      },
    };
    let callbackFired = false;
    withGlobal('Deno', fakeDeno, () => {
      const server = serveDeno(app, { port: 8123 }, () => {
        callbackFired = true;
      });
      expect(server).toBe(fakeServer as never);
    });
    expect(callbackFired).toBe(true);
    expect(registeredOptions?.port).toBe(8123);
    expect(typeof registeredOptions?.handler).toBe('function');
    const res = await (registered as Function)(
      new Request('https://example.com/health'),
      { remoteAddr: { hostname: '203.0.113.7' } },
    );
    expect(res.status).toBe(200);
  });

  test('serveDeno fails closed when the Deno global is absent or misshapen', () => {
    const app = healthApp();
    withGlobal('Deno', undefined, () => {
      expect(() => serveDeno(app)).toThrow(/Deno runtime is not available/);
    });
    withGlobal('Deno', {}, () => {
      expect(() => serveDeno(app)).toThrow(/Deno runtime is not available/);
    });
    withGlobal('Deno', { serve: 'nope' }, () => {
      expect(() => serveDeno(app)).toThrow(/Deno runtime is not available/);
    });
  });

  test('garbage server return fails closed before startup is announced', () => {
    const app = healthApp();
    let callbackFired = false;
    withGlobal('Deno', { serve: () => ({}) }, () => {
      expect(() =>
        serveDeno(app, undefined, () => {
          callbackFired = true;
        }),
      ).toThrow(/Deno\.serve failed to start a valid server/);
    });
    expect(callbackFired).toBe(false);
    withGlobal('Deno', { serve: () => ({ shutdown: async () => {}, finished: 42 }) }, () => {
      expect(() => serveDeno(app)).toThrow(/finished/);
    });
  });

  test('validateDenoGlobal rejects partials', () => {
    expect(() => validateDenoGlobal(undefined)).toThrow(TypeError);
    expect(() => validateDenoGlobal({})).toThrow(/serve/);
  });
});

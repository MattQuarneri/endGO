import { describe, expect, test } from 'bun:test';
import { endGO, type endGOLogger } from '../src/index.ts';
import { denoFetchHandler, serveDeno } from '../src/adapters/deno.ts';
import { fastlyFetchListener, serveFastly } from '../src/adapters/fastly.ts';
import {
  validateDenoGlobal,
  validateFastlyFetchEvent,
  validateFastlyGlobal,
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

describe('serveFastly adapter', () => {
  function fakeEvent(url = 'https://example.com/health') {
    const waited: Promise<unknown>[] = [];
    let responded: Promise<Response> | undefined;
    const event = {
      request: new Request(url),
      client: { address: '203.0.113.7' },
      respondWith: (r: Response | Promise<Response>) => {
        responded = Promise.resolve(r);
      },
      waitUntil: (p: Promise<unknown>) => {
        waited.push(p);
      },
    };
    return { event, waited, response: () => responded };
  }

  test('listener respondWiths the app response, env unpolluted', async () => {
    const app = healthApp();
    const listener = fastlyFetchListener(app);
    const { event, response } = fakeEvent();
    listener(event as never);
    const res = await response()!;
    expect(res.status).toBe(200);
    const body = (await res.json()) as { status: string; envKeys: string[] };
    expect(body.status).toBe('ok');
    expect(body.envKeys).toEqual([]);
  });

  test('waitUntil is forwarded to the event', async () => {
    let backgroundRan = false;
    const app = {
      fetch: async (_req: Request, _env?: unknown, ctx?: { waitUntil: (p: Promise<unknown>) => void }) => {
        ctx?.waitUntil(
          Promise.resolve().then(() => {
            backgroundRan = true;
          }),
        );
        return new Response('ok');
      },
    };
    const listener = fastlyFetchListener(app);
    const { event, waited, response } = fakeEvent('https://example.com/');
    listener(event as never);
    await response()!;
    expect(waited.length).toBe(1);
    await waited[0];
    expect(backgroundRan).toBe(true);
  });

  test('serveFastly registers exactly one fetch listener with the host', async () => {
    const app = healthApp();
    const registrations: Array<[string, unknown]> = [];
    const fakeAddEventListener = (type: string, listener: unknown) => {
      registrations.push([type, listener]);
    };
    withGlobal('addEventListener', fakeAddEventListener, () => {
      serveFastly(app);
      expect(registrations.length).toBe(1);
      expect(registrations[0][0]).toBe('fetch');
      // Second registration on the same host is refused, not double-dispatched.
      expect(() => serveFastly(app)).toThrow(/already called/);
      expect(registrations.length).toBe(1);
    });
    const { event, response } = fakeEvent();
    (registrations[0][1] as Function)(event);
    expect((await response()!).status).toBe(200);
  });

  test('serveFastly fails closed when no addEventListener host exists', () => {
    const app = healthApp();
    withGlobal('addEventListener', undefined, () => {
      expect(() => serveFastly(app)).toThrow(/Fastly Compute runtime is not available/);
    });
    withGlobal('addEventListener', 'nope', () => {
      expect(() => serveFastly(app)).toThrow(/Fastly Compute runtime is not available/);
    });
  });

  test('misshapen dispatched event fails closed instead of being trusted', () => {
    const app = healthApp();
    const listener = fastlyFetchListener(app);
    expect(() => listener({} as never)).toThrow(/shape mismatch/);
    expect(() =>
      listener({ request: new Request('https://example.com/') } as never),
    ).toThrow(/respondWith/);
    expect(() =>
      listener({
        request: 'not-a-request',
        respondWith: () => {},
        waitUntil: () => {},
      } as never),
    ).toThrow(/expected a Request/);
  });

  test('validateFastlyGlobal / validateFastlyFetchEvent reject partials', () => {
    expect(() => validateFastlyGlobal({})).toThrow(/addEventListener/);
    expect(() => validateFastlyFetchEvent(null)).toThrow(TypeError);
  });
});

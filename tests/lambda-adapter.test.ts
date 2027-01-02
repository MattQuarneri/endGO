import { describe, expect, test } from 'bun:test';
import {
  LambdaAdapterError,
  lambdaEventToRequest,
  lambdaHandler,
  parseLambdaEvent,
  responseToLambdaResult,
  type LambdaFetchApp,
  type LambdaResultV1,
  type LambdaResultV2,
} from '../src/adapters/lambda.js';
import { endGO } from '../src/endGO.js';

function v2Event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: '2.0',
    routeKey: '$default',
    rawPath: '/health',
    rawQueryString: '',
    headers: { host: 'abc.lambda-url.us-east-1.on.aws', accept: 'application/json' },
    requestContext: {
      domainName: 'abc.lambda-url.us-east-1.on.aws',
      http: { method: 'GET', path: '/health', protocol: 'HTTP/1.1' },
    },
    isBase64Encoded: false,
    ...overrides,
  };
}

function v1Event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    resource: '/{proxy+}',
    path: '/health',
    httpMethod: 'GET',
    headers: { Host: 'api.example.com', Accept: 'application/json' },
    multiValueHeaders: { Host: ['api.example.com'], Accept: ['application/json'] },
    queryStringParameters: null,
    multiValueQueryStringParameters: null,
    requestContext: { domainName: 'api.example.com' },
    body: null,
    isBase64Encoded: false,
    ...overrides,
  };
}

const echoApp: LambdaFetchApp = {
  fetch: async (req) => {
    const body = await req.text();
    return Response.json({
      method: req.method,
      url: req.url,
      cookie: req.headers.get('cookie'),
      body,
    });
  },
};

describe('lambda adapter: payload format 2.0 (Function URL / HTTP API)', () => {
  test('GET event becomes a web Request; JSON response becomes a v2 result', async () => {
    const handler = lambdaHandler(echoApp);
    const result = await handler(v2Event({ rawQueryString: 'a=1&a=2&b=x%20y' })) as LambdaResultV2;
    expect(result.statusCode).toBe(200);
    expect(result.isBase64Encoded).toBe(false);
    expect(result.cookies).toEqual([]);
    const parsed = JSON.parse(result.body);
    expect(parsed.method).toBe('GET');
    expect(parsed.url).toBe('https://abc.lambda-url.us-east-1.on.aws/health?a=1&a=2&b=x%20y');
  });

  test('POST JSON body and cookies array reach the app', async () => {
    const handler = lambdaHandler(echoApp);
    const result = await handler(v2Event({
      rawPath: '/echo',
      headers: { host: 'h.example.com', 'content-type': 'application/json', 'content-length': '7' },
      cookies: ['session=abc', 'theme=dark'],
      requestContext: { domainName: 'h.example.com', http: { method: 'POST' } },
      body: '{"x":1}',
    })) as LambdaResultV2;
    const parsed = JSON.parse(result.body);
    expect(parsed.body).toBe('{"x":1}');
    expect(parsed.cookie).toBe('session=abc; theme=dark');
  });

  test('base64 binary request body is decoded to bytes', async () => {
    const bytes = new Uint8Array([0, 159, 146, 150, 255]);
    const app: LambdaFetchApp = {
      fetch: async (req) => Response.json({ bytes: [...new Uint8Array(await req.arrayBuffer())] }),
    };
    const result = await lambdaHandler(app)(v2Event({
      rawPath: '/upload',
      headers: { host: 'h.example.com', 'content-type': 'application/octet-stream', 'content-length': '5' },
      requestContext: { domainName: 'h.example.com', http: { method: 'POST' } },
      body: Buffer.from(bytes).toString('base64'),
      isBase64Encoded: true,
    })) as LambdaResultV2;
    expect(JSON.parse(result.body).bytes).toEqual([...bytes]);
  });

  test('binary response is base64-encoded; set-cookie rides the cookies array', async () => {
    const app: LambdaFetchApp = {
      fetch: () => {
        const headers = new Headers({ 'content-type': 'image/png' });
        headers.append('set-cookie', 'a=1; Path=/; HttpOnly');
        headers.append('set-cookie', 'b=2; Path=/');
        return new Response(new Uint8Array([137, 80, 78, 71]), { headers });
      },
    };
    const result = await lambdaHandler(app)(v2Event()) as LambdaResultV2;
    expect(result.isBase64Encoded).toBe(true);
    expect([...Buffer.from(result.body, 'base64')]).toEqual([137, 80, 78, 71]);
    expect(result.cookies).toEqual(['a=1; Path=/; HttpOnly', 'b=2; Path=/']);
    expect(result.headers['set-cookie']).toBeUndefined();
    expect(result.headers['content-type']).toBe('image/png');
  });

  test('non-UTF8 text response is base64-encoded even without a binary content type', async () => {
    const result = await responseToLambdaResult(
      new Response(new Uint8Array([0xff, 0xfe, 0x41]), {
        headers: { 'content-type': 'text/plain' },
      }),
      '2.0',
    ) as LambdaResultV2;
    expect(result.isBase64Encoded).toBe(true);
    expect([...Buffer.from(result.body, 'base64')]).toEqual([0xff, 0xfe, 0x41]);
  });
});

describe('lambda adapter: payload format 1.0 (REST API)', () => {
  test('multi-value headers/query and set-cookie multiValueHeaders', async () => {
    const app: LambdaFetchApp = {
      fetch: (req) => {
        const headers = new Headers({ 'content-type': 'application/json' });
        headers.append('set-cookie', 'a=1; Path=/');
        headers.append('set-cookie', 'b=2; Path=/');
        return new Response(JSON.stringify({
          url: req.url,
          accept: req.headers.get('accept'),
          cookie: req.headers.get('cookie'),
        }), { headers });
      },
    };
    const result = await lambdaHandler(app)(v1Event({
      multiValueHeaders: {
        Host: ['api.example.com'],
        Accept: ['text/html', 'application/json'],
        Cookie: ['x=1', 'y=2'],
      },
      multiValueQueryStringParameters: { tag: ['a', 'b'], q: ['hello world'] },
    })) as LambdaResultV1;
    const parsed = JSON.parse(result.body);
    expect(parsed.url).toBe('https://api.example.com/health?tag=a&tag=b&q=hello+world');
    expect(parsed.accept).toBe('text/html, application/json');
    expect(parsed.cookie).toBe('x=1; y=2');
    expect(result.multiValueHeaders['set-cookie']).toEqual(['a=1; Path=/', 'b=2; Path=/']);
  });

  test('single-value maps work when multi-value maps are absent', async () => {
    const result = await lambdaHandler(echoApp)(v1Event({
      multiValueHeaders: null,
      queryStringParameters: { q: '1' },
    })) as LambdaResultV1;
    expect(JSON.parse(result.body).url).toBe('https://api.example.com/health?q=1');
  });
});

describe('lambda adapter: app integration and semantics', () => {
  test('a real endGO app serves through the handler', async () => {
    const app = new endGO();
    app.end('/health', ({ server }) => server.reply(200, { status: 'ok' }));
    const result = await lambdaHandler(app)(v2Event()) as LambdaResultV2;
    expect(result.statusCode).toBe(200);
    expect(JSON.parse(result.body)).toEqual({ status: 'ok' });
  });

  test('env is operator-supplied only; the raw event is not forwarded', async () => {
    let seenEnv: unknown;
    const app: LambdaFetchApp<{ TABLE: string }> = {
      fetch: (_req, env) => {
        seenEnv = env;
        return new Response('ok');
      },
    };
    await lambdaHandler(app, { env: { TABLE: 'notes' } })(
      v2Event({ requestContext: { domainName: 'h.example.com', http: { method: 'GET' }, authorizer: { claims: { sub: 'u1' } } } }),
    );
    expect(seenEnv).toEqual({ TABLE: 'notes' });
  });

  test('waitUntil work completes inside the invocation', async () => {
    let done = false;
    const app: LambdaFetchApp = {
      fetch: (_req, _env, ctx) => {
        ctx?.waitUntil(new Promise<void>((resolve) => {
          setTimeout(() => { done = true; resolve(); }, 5);
        }));
        return new Response('ok');
      },
    };
    await lambdaHandler(app)(v2Event());
    expect(done).toBe(true);
  });

  test('app error returns generic 502 without leaking the message (shipped default)', async () => {
    const app: LambdaFetchApp = {
      fetch: () => { throw new Error('database password is hunter2'); },
    };
    const result = await lambdaHandler(app)(v2Event()) as LambdaResultV2;
    expect(result.statusCode).toBe(502);
    expect(result.body).not.toContain('hunter2');
    await expect(lambdaHandler(app, { onError: 'throw' })(v2Event()))
      .rejects.toThrow('hunter2');
  });

  test('HEAD and 204 responses carry no body', async () => {
    const app: LambdaFetchApp = { fetch: () => new Response('hello') };
    const head = await lambdaHandler(app)(v2Event({
      requestContext: { domainName: 'h.example.com', http: { method: 'HEAD' } },
    })) as LambdaResultV2;
    expect(head.body).toBe('');
    const noContent = await responseToLambdaResult(
      new Response(null, { status: 204 }), '2.0',
    ) as LambdaResultV2;
    expect(noContent.body).toBe('');
  });

  test('response body over the cap is a generic 502, not a truncated 200', async () => {
    const app: LambdaFetchApp = { fetch: () => new Response('x'.repeat(100)) };
    const result = await lambdaHandler(app, { maxResponseBodyBytes: 10 })(v2Event()) as LambdaResultV2;
    expect(result.statusCode).toBe(502);
  });

  test('parseLambdaEvent and lambdaEventToRequest expose the translation', () => {
    const { request, format } = parseLambdaEvent(v1Event());
    expect(format).toBe('1.0');
    expect(request.method).toBe('GET');
    expect(lambdaEventToRequest(v2Event()).url).toContain('/health');
  });
});

describe('lambda adapter: strict event validation', () => {
  const handler = lambdaHandler(echoApp);

  test('non-HTTP event shapes are refused before the app', async () => {
    await expect(handler({ Records: [{ eventSource: 'aws:sqs' }] }))
      .rejects.toThrow(LambdaAdapterError);
    await expect(handler(null)).rejects.toThrow(/payload 2.0/);
    await expect(handler('event')).rejects.toThrow(LambdaAdapterError);
    await expect(handler(v2Event({ version: '3.0' }))).rejects.toThrow(LambdaAdapterError);
  });

  test('header smuggling: CRLF values, bad names, conflicting hosts/content-lengths', async () => {
    await expect(handler(v2Event({
      headers: { host: 'h.example.com', 'x-note': 'ok\r\nInjected: 1' },
    }))).rejects.toThrow(/smuggling/);
    await expect(handler(v2Event({
      headers: { host: 'h.example.com', 'x note': 'v' },
    }))).rejects.toThrow(/invalid header name/);
    await expect(handler(v1Event({
      multiValueHeaders: { Host: ['a.example.com', 'b.example.com'] },
    }))).rejects.toThrow(/conflicting host/);
    await expect(handler(v1Event({
      httpMethod: 'POST',
      multiValueHeaders: { Host: ['api.example.com'], 'Content-Length': ['3', '4'] },
      body: 'abc',
    }))).rejects.toThrow(/content-length/);
    await expect(handler(v2Event({
      headers: { host: 'h.example.com', 'content-length': '999' },
      requestContext: { domainName: 'h.example.com', http: { method: 'POST' } },
      body: 'abc',
    }))).rejects.toThrow(/content-length/);
  });

  test('path injection: backslash, fragment, dot segments, missing slash', async () => {
    for (const rawPath of ['/a\\b', '/a#frag', '/a/../admin', '/%2e%2e/admin', 'health', '/a b']) {
      await expect(handler(v2Event({ rawPath }))).rejects.toThrow(LambdaAdapterError);
    }
  });

  test('websocket upgrade, GET body, bad base64, oversize body refused', async () => {
    await expect(handler(v2Event({
      headers: { host: 'h.example.com', upgrade: 'websocket', connection: 'Upgrade' },
    }))).rejects.toThrow(/websocket/);
    await expect(handler(v2Event({ body: 'surprise' }))).rejects.toThrow(/GET with a body/);
    await expect(handler(v2Event({
      requestContext: { domainName: 'h.example.com', http: { method: 'POST' } },
      body: '!!!not-base64!!!',
      isBase64Encoded: true,
    }))).rejects.toThrow(/base64/);
    await expect(lambdaHandler(echoApp, { maxRequestBodyBytes: 4 })(v2Event({
      requestContext: { domainName: 'h.example.com', http: { method: 'POST' } },
      body: '12345',
    }))).rejects.toThrow(/cap/);
  });

  test('invalid options fail at construction', () => {
    expect(() => lambdaHandler(echoApp, { maxRequestBodyBytes: Number.NaN }))
      .toThrow(LambdaAdapterError);
    expect(() => lambdaHandler(echoApp, { protocol: 'gopher' as never }))
      .toThrow(LambdaAdapterError);
    expect(() => lambdaHandler(echoApp, { stream: true } as never))
      .toThrow(/unknown field/);
    expect(() => lambdaHandler({} as never)).toThrow(/fetch handler/);
  });

  test('x-forwarded-proto/host are not trusted for URL construction', async () => {
    const result = await handler(v2Event({
      headers: {
        host: 'real.example.com',
        'x-forwarded-proto': 'http',
        'x-forwarded-host': 'evil.example.com',
      },
    })) as LambdaResultV2;
    expect(JSON.parse(result.body).url).toStartWith('https://real.example.com/');
  });
});

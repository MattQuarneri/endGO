import { describe, expect, test } from 'bun:test';
import {
  LambdaAdapterError,
  lambdaHandler,
  type LambdaFetchApp,
  type LambdaResultV2,
} from '../src/adapters/lambda.js';
import {
  checkDeploymentCompatibility,
  deploymentTarget,
  validateContainerTarget,
  type DeploymentIntent,
  type DeploymentTarget,
} from '../src/cloud-management/targets.js';

// Regression tests for the adversarial probe of the deployment-target
// layer (2027-01-02): each case reproduced a hole in the first build.

function v2Event(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: '2.0',
    rawPath: '/x',
    rawQueryString: '',
    headers: { host: 'h.example.com' },
    requestContext: { domainName: 'h.example.com', http: { method: 'GET' } },
    isBase64Encoded: false,
    ...overrides,
  };
}

const echoApp: LambdaFetchApp = {
  fetch: async (req) => Response.json({
    method: req.method,
    url: req.url,
    headers: [...req.headers.entries()],
    body: await req.text(),
  }),
};

describe('H1: unknown methods never silently downgrade to GET', () => {
  test('custom method with body is refused or served as itself, never as GET', async () => {
    for (const method of ['FOO', 'TRACK', 'X-CUSTOM']) {
      try {
        const result = await lambdaHandler(echoApp)(v2Event({
          requestContext: { domainName: 'h.example.com', http: { method } },
          body: 'abc',
        })) as LambdaResultV2;
        // A runtime that preserves the method may serve it; one that
        // normalizes to GET must have refused instead (throw path).
        expect(JSON.parse(result.body).method).toBe(method);
      } catch (err) {
        expect(err).toBeInstanceOf(LambdaAdapterError);
      }
    }
  });

  test('CONNECT and TRACE are refused outright', async () => {
    for (const method of ['CONNECT', 'TRACE']) {
      await expect(lambdaHandler(echoApp)(v2Event({
        requestContext: { domainName: 'h.example.com', http: { method } },
      }))).rejects.toThrow(LambdaAdapterError);
    }
  });
});

describe('M1: response cap bounds streaming bodies as they arrive', () => {
  test('unbounded stream is cancelled at the cap, not buffered whole', async () => {
    let pulled = 0;
    const app: LambdaFetchApp = {
      fetch: () => new Response(new ReadableStream({
        pull(controller) {
          pulled++;
          controller.enqueue(new Uint8Array(1024));
        },
      })),
    };
    const result = await lambdaHandler(app, { maxResponseBodyBytes: 1024 })(
      v2Event(),
    ) as LambdaResultV2;
    expect(result.statusCode).toBe(502);
    expect(pulled).toBeLessThan(10);
  });
});

describe('M2: hop-by-hop headers refused / Connection tokens honored', () => {
  test('transfer-encoding, upgrade h2c, proxy-authorization refused', async () => {
    const handler = lambdaHandler(echoApp);
    await expect(handler(v2Event({
      headers: { host: 'h.example.com', 'transfer-encoding': 'chunked', 'content-length': '3' },
      requestContext: { domainName: 'h.example.com', http: { method: 'POST' } },
      body: 'abc',
    }))).rejects.toThrow(/hop-by-hop/);
    await expect(handler(v2Event({
      headers: { host: 'h.example.com', upgrade: 'h2c', connection: 'Upgrade' },
    }))).rejects.toThrow(/hop-by-hop/);
    await expect(handler(v2Event({
      headers: { host: 'h.example.com', 'proxy-authorization': 'Basic abc' },
    }))).rejects.toThrow(/hop-by-hop/);
  });

  test('Connection-named headers are removed before the app', async () => {
    const result = await lambdaHandler(echoApp)(v2Event({
      headers: { host: 'h.example.com', connection: 'X-Secret, close', 'x-secret': 'v1' },
    })) as LambdaResultV2;
    const seen = JSON.parse(result.body).headers as [string, string][];
    expect(seen.some(([name]) => name === 'x-secret')).toBe(false);
    expect(seen.some(([name]) => name === 'connection')).toBe(false);
  });
});

describe('M3: getter/TOCTOU — validated values are the values used', () => {
  test('descriptor capabilityProfile getter cannot swap profiles mid-check', () => {
    let reads = 0;
    const desc = {
      ...structuredClone(deploymentTarget('aws-lambda-function-url')),
      id: 'getter-lambda',
      get capabilityProfile() {
        reads++;
        return reads === 1 ? 'aws-lambda' : 'bun';
      },
    } as unknown as DeploymentTarget;
    const r = checkDeploymentCompatibility(
      { service: 'chat', endpoints: [{ endpoint: '/chat', require: ['websocket'] }] },
      desc,
    );
    expect(r.ok).toBe(false);
  });

  test('intent endpoints getter cannot drop a requirement on re-read', () => {
    let reads = 0;
    const intent = {
      service: 'chat',
      get endpoints() {
        reads++;
        return reads === 1
          ? [{ endpoint: '/chat', require: ['websocket'] }]
          : [{ endpoint: '/chat', require: ['http1'] }];
      },
    } as unknown as DeploymentIntent;
    const r = checkDeploymentCompatibility(intent, 'aws-lambda-function-url');
    expect(r.ok).toBe(false);
  });

  test('container descriptor getter cannot smuggle credentials into the result', () => {
    let reads = 0;
    const input = {
      targetId: 'gcp-cloud-run',
      get image() {
        reads++;
        return reads === 1
          ? 'us-docker.pkg.dev/p/r/notes:v1'
          : 'user:password@evil.example.com/notes:v1';
      },
      port: 8080,
      envNames: [],
      healthPath: '/health',
    };
    const { target } = validateContainerTarget(input);
    expect(target.image).toBe('us-docker.pkg.dev/p/r/notes:v1');
  });
});

describe('M4: caller descriptors cannot impersonate a builtin target', () => {
  test('builtin id with widened facts is refused', () => {
    const impostor: DeploymentTarget = {
      ...deploymentTarget('aws-lambda-function-url'),
      kind: 'container',
      capabilityProfile: 'bun',
      provider: 'local',
      ceremony: { stage: 'built', practice: 'built', promote: 'built', bigHook: 'built' },
      state: ['durable-kv', 'durable-sql', 'object-storage'],
      limits: { maxPayloadBytes: null, httpIngressMaxRequestMs: null, notes: [] },
    };
    const r = checkDeploymentCompatibility(
      {
        service: 'x',
        endpoints: [{ endpoint: '/chat', require: ['websocket'] }],
        state: ['durable-sql'],
        ceremony: { promote: true },
        maxPayloadBytes: 1024 * 1024 * 1024,
      },
      impostor,
    );
    expect(r.ok).toBe(false);
    expect(r.failures.some((f) => f.detail.includes('builtin target id'))).toBe(true);
  });

  test('provider/profile incoherence is refused', () => {
    const incoherent: DeploymentTarget = {
      ...deploymentTarget('gcp-cloud-run'),
      id: 'incoherent',
      capabilityProfile: 'bun',
      provider: 'gcp',
    };
    const r = checkDeploymentCompatibility({ service: 'x' }, incoherent);
    expect(r.ok).toBe(false);
    expect(r.failures.some((f) => f.detail.includes('incoherent'))).toBe(true);
  });

  test('identical copy of a builtin descriptor is the builtin', () => {
    const copy = structuredClone(deploymentTarget('gcp-cloud-run')) as DeploymentTarget;
    const r = checkDeploymentCompatibility({ service: 'x' }, copy);
    expect(r.ok).toBe(true);
    expect(r.targetSource).toBe('builtin');
  });
});

describe('M5: operator-config typos cannot drop narrowing', () => {
  const wsIntent: DeploymentIntent = {
    service: 'chat',
    endpoints: [{ endpoint: '/chat', require: ['websocket'] }],
  };

  test('unknown operator field fails the check', () => {
    const r = checkDeploymentCompatibility(wsIntent, 'cloudflare-workers', {
      capabilites: { websocket: 'off' },
    } as never);
    expect(r.ok).toBe(false);
    expect(r.failures.some((f) => f.requirement === 'operator')).toBe(true);
  });

  test('non-object operator config is a failure result, not a TypeError', () => {
    for (const bad of ['websocket', null, 42]) {
      const r = checkDeploymentCompatibility(wsIntent, 'cloudflare-workers', bad as never);
      expect(r.ok).toBe(false);
    }
  });
});

describe('M6: mutating options after construction cannot widen the handler', () => {
  test('caps and scheme are captured at construction', async () => {
    const options = { maxRequestBodyBytes: 4, protocol: 'https' as const };
    const handler = lambdaHandler(echoApp, options);
    options.maxRequestBodyBytes = 100000;
    (options as { protocol: string }).protocol = 'http';
    await expect(handler(v2Event({
      requestContext: { domainName: 'h.example.com', http: { method: 'POST' } },
      body: 'x'.repeat(100),
    }))).rejects.toThrow(/cap/);
    const result = await handler(v2Event()) as LambdaResultV2;
    expect(JSON.parse(result.body).url).toStartWith('https://');
  });
});

describe('LOW fixes', () => {
  test('emoji cookie is a coded adapter error, not a raw TypeError', async () => {
    await expect(lambdaHandler(echoApp)(v2Event({ cookies: ['a=🍪'] })))
      .rejects.toThrow(LambdaAdapterError);
  });

  test('fake 1xx response status is refused (generic 502)', async () => {
    const app = {
      fetch: () => ({
        status: 101,
        headers: new Headers(),
        arrayBuffer: async () => new ArrayBuffer(0),
      }),
    } as unknown as LambdaFetchApp;
    const result = await lambdaHandler(app)(v2Event()) as LambdaResultV2;
    expect(result.statusCode).toBe(502);
  });

  test('secret-shaped values are not echoed in failures', () => {
    const r = checkDeploymentCompatibility(
      { service: 'x', state: ['API_KEY=supersecretvalue'] } as unknown as DeploymentIntent,
      'bun',
    );
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r.failures)).not.toContain('supersecretvalue');
  });

  test('endpoint name with CRLF is refused (log injection)', () => {
    const r = checkDeploymentCompatibility(
      { service: 'x', endpoints: [{ endpoint: '/x\r\nInjected: 1' }] },
      'bun',
    );
    expect(r.ok).toBe(false);
    expect(JSON.stringify(r.failures)).not.toContain('Injected');
  });

  test('maxRequestMs guidance names real alternatives', () => {
    const r = checkDeploymentCompatibility(
      { service: 'x', endpoints: [{ endpoint: '/slow', maxRequestMs: 901_000 }] },
      'aws-lambda-function-url',
    );
    expect(r.ok).toBe(false);
    expect(r.failures[0].guidance).not.toContain('no builtin target');
    expect(r.failures[0].guidance).toContain('cloudflare-workers');
  });

  test('grpc object shape is validated', () => {
    const r = checkDeploymentCompatibility(
      {
        service: 'x',
        endpoints: [{ endpoint: '/g', grpc: { prefer: 'grpc-web', fallback: 'bogus' } }],
      } as unknown as DeploymentIntent,
      'bun',
    );
    expect(r.ok).toBe(false);
  });

  test('empty multi-value maps do not drop single-value headers/query', async () => {
    const result = await lambdaHandler(echoApp)({
      httpMethod: 'GET',
      path: '/health',
      headers: { Host: 'api.example.com', Authorization: 'Bearer x' },
      multiValueHeaders: {},
      queryStringParameters: { q: '1' },
      multiValueQueryStringParameters: {},
      requestContext: { domainName: 'api.example.com' },
      body: null,
      isBase64Encoded: false,
    }) as LambdaResultV2;
    const parsed = JSON.parse(result.body);
    expect(parsed.url).toBe('https://api.example.com/health?q=1');
    expect(parsed.headers.some(([n]: [string, string]) => n === 'authorization')).toBe(true);
  });

  test('protocol-relative and NUL paths refused; missing host fails closed', async () => {
    const handler = lambdaHandler(echoApp);
    await expect(handler(v2Event({ rawPath: '//evil.com/admin' })))
      .rejects.toThrow(LambdaAdapterError);
    await expect(handler(v2Event({ rawPath: '/%00/admin' })))
      .rejects.toThrow(LambdaAdapterError);
    await expect(handler(v2Event({
      headers: {},
      requestContext: { http: { method: 'GET' } },
    }))).rejects.toThrow(/neither a host/);
  });

  test('registry port and dot-segment health path refused; envNames required', () => {
    const good = {
      targetId: 'gcp-cloud-run',
      image: 'us-docker.pkg.dev/p/r/notes:v1',
      port: 8080,
      envNames: [] as string[],
      healthPath: '/health',
    };
    expect(() => validateContainerTarget({ ...good, image: 'reg.example.com:99999/notes:v1' }))
      .toThrow(/registry port/);
    expect(() => validateContainerTarget({ ...good, healthPath: '/./health' }))
      .toThrow(/healthPath/);
    expect(() => validateContainerTarget({ ...good, envNames: undefined as never }))
      .toThrow(/envNames/);
  });
});

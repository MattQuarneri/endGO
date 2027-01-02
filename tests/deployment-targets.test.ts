import { describe, expect, test } from 'bun:test';
import {
  DEPLOYMENT_TARGETS,
  DEPLOYMENT_TARGET_IDS,
  DeploymentTargetError,
  assertDeploymentCompatibility,
  checkDeploymentCompatibility,
  deploymentTarget,
  validateContainerTarget,
  type DeploymentIntent,
  type DeploymentTarget,
} from '../src/cloud-management/targets.js';
import { declaredManifest, KNOWN_ADAPTERS } from '../src/capabilities.js';

const plainIntent: DeploymentIntent = {
  service: 'notes',
  endpoints: [{ endpoint: '/health', require: ['http1'] }],
  envNames: ['DATABASE_URL'],
};

describe('deployment target descriptors', () => {
  test('ten builtin targets across the three materialization kinds', () => {
    expect(DEPLOYMENT_TARGETS).toHaveLength(10);
    const kinds = new Set(DEPLOYMENT_TARGETS.map((t) => t.kind));
    expect(kinds).toEqual(new Set(['function', 'container', 'local-process']));
    expect(DEPLOYMENT_TARGET_IDS).toContain('aws-lambda-function-url');
    expect(DEPLOYMENT_TARGET_IDS).toContain('aws-lambda-api-gateway');
    expect(DEPLOYMENT_TARGET_IDS).toContain('gcp-cloud-run');
  });

  test('every capability profile named is a known adapter profile, or null (Fastly)', () => {
    for (const t of DEPLOYMENT_TARGETS) {
      if (t.capabilityProfile === null) {
        expect(t.id).toBe('fastly-compute');
      } else {
        expect(KNOWN_ADAPTERS as readonly string[]).toContain(t.capabilityProfile);
      }
      expect(t.factsDeclaredAt).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  test('two Lambda targets share the profile; only the ingress ceiling differs', () => {
    const url = deploymentTarget('aws-lambda-function-url');
    const gw = deploymentTarget('aws-lambda-api-gateway');
    expect(url.capabilityProfile).toBe('aws-lambda');
    expect(gw.capabilityProfile).toBe('aws-lambda');
    expect(url.limits.httpIngressMaxRequestMs).toBeNull();
    expect(gw.limits.httpIngressMaxRequestMs).toBe(30_000);
    expect(url.limits.maxPayloadBytes).toBe(6 * 1024 * 1024);
  });

  test('lambda capability profile claims only what the adapter serves', () => {
    const m = declaredManifest('aws-lambda');
    expect(m.transports.websocket.support).toBe('none');
    expect(m.features.responseStreaming).toBe(false);
    expect(m.features.requestBodyStreaming).toBe(false);
    expect(m.execution.maxRequestMs).toBe(900_000);
    expect(m.execution.backgroundAfterResponse).toBe(false);
    expect(m.execution.scaleToZero).toBe(true);
  });

  test('unknown target id fails closed naming the known targets', () => {
    expect(() => deploymentTarget('heroku')).toThrow(DeploymentTargetError);
    expect(() => deploymentTarget('heroku')).toThrow(/gcp-cloud-run/);
  });

  test('builtin descriptors are frozen against caller mutation', () => {
    const t = deploymentTarget('gcp-cloud-run');
    expect(Object.isFrozen(t)).toBe(true);
    expect(Object.isFrozen(t.limits)).toBe(true);
    expect(Object.isFrozen(t.ceremony)).toBe(true);
    try {
      (t.limits as { maxPayloadBytes: number | null }).maxPayloadBytes = null;
    } catch { /* strict-mode throw is also acceptable */ }
    expect(deploymentTarget('gcp-cloud-run').limits.maxPayloadBytes).toBe(32 * 1024 * 1024);
  });
});

describe('checkDeploymentCompatibility', () => {
  test('plain intention manifests on function, container, and local targets', () => {
    for (const id of ['cloudflare-workers', 'aws-lambda-function-url', 'gcp-cloud-run', 'bun']) {
      const r = checkDeploymentCompatibility(plainIntent, id);
      expect(r.ok).toBe(true);
      expect(r.failures).toEqual([]);
      expect(r.targetSource).toBe('builtin');
      expect(r.envNames).toEqual(['DATABASE_URL']);
      expect(r.notes.join(' ')).toContain('cold start');
    }
  });

  test('websocket intention fails closed on Lambda with guidance naming alternatives', () => {
    const r = checkDeploymentCompatibility(
      { service: 'chat', endpoints: [{ endpoint: '/chat', require: ['websocket'] }] },
      'aws-lambda-function-url',
    );
    expect(r.ok).toBe(false);
    expect(r.failures).toHaveLength(1);
    expect(r.failures[0].requirement).toContain('websocket');
    expect(r.failures[0].guidance).toContain('cloudflare-workers');
    expect(r.failures[0].guidance).toContain('gcp-cloud-run');
  });

  test('streaming intention fails closed on Lambda (buffered adapter, no silent downgrade)', () => {
    const r = checkDeploymentCompatibility(
      { service: 'feed', endpoints: [{ endpoint: '/feed', require: ['responseStreaming'] }] },
      'aws-lambda-api-gateway',
    );
    expect(r.ok).toBe(false);
    expect(r.failures[0].detail).toContain('responseStreaming');
  });

  test('API Gateway ingress ceiling catches what the function ceiling allows', () => {
    const intent: DeploymentIntent = {
      service: 'slow',
      endpoints: [{ endpoint: '/report', maxRequestMs: 60_000 }],
    };
    const gw = checkDeploymentCompatibility(intent, 'aws-lambda-api-gateway');
    expect(gw.ok).toBe(false);
    expect(gw.failures[0].detail).toContain('30000');
    expect(gw.failures[0].guidance).toContain('aws-lambda-function-url');
    expect(checkDeploymentCompatibility(intent, 'aws-lambda-function-url').ok).toBe(true);
    // Beyond the 15min function ceiling, both Lambda targets refuse.
    const tooLong: DeploymentIntent = {
      service: 'slow',
      endpoints: [{ endpoint: '/report', maxRequestMs: 901_000 }],
    };
    expect(checkDeploymentCompatibility(tooLong, 'aws-lambda-function-url').ok).toBe(false);
  });

  test('all unmet requirements are collected, not just the first', () => {
    const r = checkDeploymentCompatibility(
      {
        service: 'everything',
        endpoints: [
          { endpoint: '/chat', require: ['websocket'] },
          { endpoint: '/feed', require: ['responseStreaming'] },
        ],
        state: ['durable-sql'],
        ceremony: { promote: true },
        maxPayloadBytes: 64 * 1024 * 1024,
        requireScaleToZero: false,
      },
      'aws-lambda-function-url',
    );
    expect(r.ok).toBe(false);
    const requirements = r.failures.map((f) => f.requirement);
    expect(requirements.some((x) => x.includes('websocket'))).toBe(true);
    expect(requirements.some((x) => x.includes('responseStreaming'))).toBe(true);
    expect(requirements).toContain('state durable-sql');
    expect(requirements).toContain('ceremony promote');
    expect(requirements).toContain('maxPayloadBytes');
    for (const f of r.failures) expect(f.guidance.length).toBeGreaterThan(0);
  });

  test('ceremony requirement: built on Workers, unbuilt on Cloud Run, none locally', () => {
    const intent: DeploymentIntent = {
      service: 'notes',
      ceremony: { stage: true, practice: true, promote: true, bigHook: true },
    };
    expect(checkDeploymentCompatibility(intent, 'cloudflare-workers').ok).toBe(true);
    const run = checkDeploymentCompatibility(intent, 'gcp-cloud-run');
    expect(run.ok).toBe(false);
    expect(run.failures).toHaveLength(4);
    expect(run.failures[0].guidance).toContain('32');
    const local = checkDeploymentCompatibility(intent, 'bun');
    expect(local.ok).toBe(false);
    expect(local.failures[0].detail).toContain('restart is the deploy');
  });

  test('state requirement: durable bindings only where offered', () => {
    const intent: DeploymentIntent = { service: 'notes', state: ['durable-kv', 'object-storage'] };
    expect(checkDeploymentCompatibility(intent, 'cloudflare-workers').ok).toBe(true);
    const lambda = checkDeploymentCompatibility(intent, 'aws-lambda-function-url');
    expect(lambda.ok).toBe(false);
    expect(lambda.failures).toHaveLength(2);
    expect(lambda.failures[0].guidance).toContain('cloudflare-workers');
  });

  test('scale-to-zero requirement distinguishes ECS/local from serverless', () => {
    const intent: DeploymentIntent = { service: 'notes', requireScaleToZero: true };
    expect(checkDeploymentCompatibility(intent, 'gcp-cloud-run').ok).toBe(true);
    expect(checkDeploymentCompatibility(intent, 'aws-lambda-function-url').ok).toBe(true);
    expect(checkDeploymentCompatibility(intent, 'aws-ecs-alb').ok).toBe(false);
    expect(checkDeploymentCompatibility(intent, 'bun').ok).toBe(false);
  });

  test('Fastly fails closed naming the missing capability profile', () => {
    const r = checkDeploymentCompatibility(plainIntent, 'fastly-compute');
    expect(r.ok).toBe(false);
    expect(r.manifest).toBeNull();
    expect(r.failures.some((f) => f.requirement === 'capability profile')).toBe(true);
  });

  test('operator config narrows only; it cannot widen a target', () => {
    const narrowed = checkDeploymentCompatibility(
      { service: 'chat', endpoints: [{ endpoint: '/chat', require: ['websocket'] }] },
      'cloudflare-workers',
      { capabilities: { websocket: 'off' } },
    );
    expect(narrowed.ok).toBe(false);
    const widened = checkDeploymentCompatibility(plainIntent, 'aws-lambda-function-url', {
      capabilities: { websocket: 'on' },
    });
    expect(widened.ok).toBe(false);
    expect(widened.failures[0].guidance).toContain('narrows only');
  });

  test('assert form throws a coded error carrying every failure', () => {
    try {
      assertDeploymentCompatibility(
        { service: 'chat', endpoints: [{ endpoint: '/chat', require: ['websocket'] }] },
        'node',
      );
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(DeploymentTargetError);
      const e = err as DeploymentTargetError;
      expect(e.code).toBe('DEPLOYMENT_TARGET_INCOMPATIBLE');
      expect(e.failures).toHaveLength(1);
      expect(e.message).toContain('websocket');
    }
    expect(assertDeploymentCompatibility(plainIntent, 'deno').ok).toBe(true);
  });

  test('caller-asserted descriptor is labelled and bounded by its profile', () => {
    const custom: DeploymentTarget = {
      ...deploymentTarget('gcp-cloud-run'),
      id: 'my-cloud-run',
      label: 'My Cloud Run',
    };
    const r = checkDeploymentCompatibility(plainIntent, custom);
    expect(r.ok).toBe(true);
    expect(r.targetSource).toBe('caller-asserted');
    // A caller descriptor claiming the bun profile cannot conjure a
    // capability the profile does not have (trailers), whatever its
    // prose fields say.
    const lying: DeploymentTarget = {
      ...deploymentTarget('bun'),
      id: 'magic-box',
      label: 'Magic Box (supports everything)',
      entry: 'magic',
    };
    const refused = checkDeploymentCompatibility(
      { service: 'x', endpoints: [{ endpoint: '/x', require: ['trailers'] }] },
      lying,
    );
    expect(refused.ok).toBe(false);
  });
});

describe('intent/descriptor shape strictness', () => {
  test('unknown intent field (typo) fails instead of dropping a requirement', () => {
    const r = checkDeploymentCompatibility(
      { service: 'notes', ceremomy: { promote: true } } as unknown as DeploymentIntent,
      'gcp-cloud-run',
    );
    expect(r.ok).toBe(false);
    expect(r.failures.some((f) => f.detail.includes('ceremomy'))).toBe(true);
  });

  test('env values cannot ride the intention', () => {
    const r = checkDeploymentCompatibility(
      { service: 'notes', envNames: ['API_KEY=supersecret'] },
      'bun',
    );
    expect(r.ok).toBe(false);
    expect(r.failures[0].detail).toContain('not an environment variable name');
    expect(JSON.stringify(r.failures)).not.toContain('supersecret');
  });

  test('NaN maxRequestMs and payload are refused, not waved through comparisons', () => {
    const r = checkDeploymentCompatibility(
      {
        service: 'notes',
        endpoints: [{ endpoint: '/x', maxRequestMs: Number.NaN }],
        maxPayloadBytes: Number.NaN,
      },
      'aws-lambda-api-gateway',
    );
    expect(r.ok).toBe(false);
    expect(r.failures.length).toBeGreaterThanOrEqual(2);
  });

  test('duplicate endpoints, env names, and state are refused', () => {
    const r = checkDeploymentCompatibility(
      {
        service: 'notes',
        endpoints: [{ endpoint: '/x' }, { endpoint: '/x' }],
        envNames: ['A', 'A'],
        state: ['durable-kv', 'durable-kv'],
      },
      'cloudflare-workers',
    );
    expect(r.ok).toBe(false);
    expect(r.failures.length).toBe(3);
  });

  test('unknown state offering and ceremony step are refused', () => {
    const r = checkDeploymentCompatibility(
      {
        service: 'notes',
        state: ['durable-magic'],
        ceremony: { deploy: true },
      } as unknown as DeploymentIntent,
      'bun',
    );
    expect(r.ok).toBe(false);
    expect(r.failures.length).toBe(2);
  });

  test('malformed caller descriptor is refused field by field', () => {
    const bad = {
      ...deploymentTarget('gcp-cloud-run'),
      capabilityProfile: 'magic-profile',
      limits: { maxPayloadBytes: -1, httpIngressMaxRequestMs: null, notes: [] },
      surprise: true,
    } as unknown as DeploymentTarget;
    const r = checkDeploymentCompatibility(plainIntent, bad);
    expect(r.ok).toBe(false);
    expect(r.target).toBeNull();
    expect(r.failures.length).toBeGreaterThanOrEqual(3);
  });

  test('mutating the caller descriptor after the check does not rewrite the result', () => {
    const custom = structuredClone(deploymentTarget('gcp-cloud-run')) as DeploymentTarget;
    const r = checkDeploymentCompatibility(plainIntent, custom);
    (custom.limits as { maxPayloadBytes: number | null }).maxPayloadBytes = 1;
    expect(r.target?.limits.maxPayloadBytes).toBe(32 * 1024 * 1024);
    expect(Object.isFrozen(r.target)).toBe(true);
  });
});

describe('validateContainerTarget', () => {
  const good = {
    targetId: 'gcp-cloud-run',
    image: 'us-docker.pkg.dev/my-project/my-repo/notes:2027-01-02',
    port: 8080,
    envNames: ['DATABASE_URL'],
    healthPath: '/health',
  };

  test('accepts registry references for each container target', () => {
    expect(validateContainerTarget(good).warnings).toEqual([]);
    expect(validateContainerTarget({
      ...good,
      targetId: 'aws-ecs-alb',
      image: '123456789012.dkr.ecr.us-east-1.amazonaws.com/notes:2027-01-02',
    }).target.targetId).toBe('aws-ecs-alb');
    expect(validateContainerTarget({
      ...good,
      targetId: 'azure-container-apps',
      image: 'myregistry.azurecr.io/notes@sha256:' + 'a'.repeat(64),
    }).warnings).toEqual([]);
  });

  test('unpinned image warns instead of silently passing', () => {
    expect(validateContainerTarget({ ...good, image: 'notes:latest' }).warnings).toHaveLength(1);
    expect(validateContainerTarget({ ...good, image: 'notes' }).warnings).toHaveLength(1);
  });

  test('embedded registry credentials are refused', () => {
    expect(() => validateContainerTarget({
      ...good,
      image: 'user:password@myregistry.azurecr.io/notes:v1',
    })).toThrow(DeploymentTargetError);
  });

  test('env values, bad ports, bad health paths, non-container targets refused', () => {
    expect(() => validateContainerTarget({ ...good, envNames: ['API_KEY=supersecret'] }))
      .toThrow(/not an environment variable name/);
    expect(() => validateContainerTarget({ ...good, port: 0 })).toThrow(/port/);
    expect(() => validateContainerTarget({ ...good, port: 8080.5 })).toThrow(/port/);
    expect(() => validateContainerTarget({ ...good, port: Number.NaN })).toThrow(/port/);
    expect(() => validateContainerTarget({ ...good, healthPath: '/health?x=1' })).toThrow(/healthPath/);
    expect(() => validateContainerTarget({ ...good, healthPath: '/../etc' })).toThrow(/healthPath/);
    expect(() => validateContainerTarget({ ...good, targetId: 'aws-lambda-function-url' }))
      .toThrow(/container target/);
    expect(() => validateContainerTarget({ ...good, image: 'Notes:V1' })).toThrow(/image/);
  });

  test('secret value in a refused descriptor does not echo in the error', () => {
    try {
      validateContainerTarget({ ...good, envNames: ['API_KEY=supersecret'] });
      throw new Error('should have thrown');
    } catch (err) {
      expect((err as Error).message).not.toContain('supersecret');
    }
  });
});

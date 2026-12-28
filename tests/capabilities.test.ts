import { describe, expect, test } from 'bun:test';
import {
  declaredManifest,
  probeRuntime,
  operatorConfigFromEnv,
  reconcileCapabilities,
  CapabilityError,
  KNOWN_ADAPTERS,
  KNOWN_TRANSPORTS,
} from '../src/capabilities.js';
import { createSdep, parseSdepStatement } from '../src/sdep.js';

describe('declared adapter profiles', () => {
  test('bun: http2 without trailers, no native grpc', () => {
    const m = declaredManifest('bun');
    expect(m.transports.http2).toBe('native');
    expect(m.features.trailers).toBe(false);
    expect(m.transports.grpc.modes).not.toContain('native');
    expect(m.provenance['transports.grpc']).toBe('declared');
  });

  test('azure: 240s request cap, no http3', () => {
    const m = declaredManifest('azure-container-apps');
    expect(m.execution.maxRequestMs).toBe(240_000);
    expect(m.transports.http3).toBe('none');
  });

  test('lambda cannot terminate native grpc; container ingress is not a shell claim', () => {
    expect(declaredManifest('aws-lambda').transports.grpc.modes).not.toContain('native');
    // ECS/ALB ingress can carry native gRPC, but no endGO shell
    // serves the native binding yet (step (c) ahead).
    expect(declaredManifest('aws-ecs-alb').transports.grpc.modes).not.toContain('native');
  });

  test('container profiles do not pass native grpc or trailers requirements (step (c) ahead)', () => {
    for (const adapter of ['aws-ecs-alb', 'gcp-cloud-run', 'azure-container-apps']) {
      const m = declaredManifest(adapter);
      expect(m.transports.grpc.support).toBe('translated');
      expect(m.transports.grpc.modes).toEqual(['grpc-web', 'connect']);
      expect(m.features.trailers).toBe(false);
      expect(() => reconcileCapabilities(
        [{ endpoint: '/billing', grpc: { require: 'native' } }],
        m,
      )).toThrow(/requires grpc mode native/);
      expect(() => reconcileCapabilities(
        [{ endpoint: '/billing', require: ['trailers'] }],
        m,
      )).toThrow(/does not provide/);
      const r = reconcileCapabilities(
        [{ endpoint: '/billing', grpc: { prefer: 'native', fallback: 'grpc-web' } }],
        m,
      );
      expect(r.grpcMode).toBe('grpc-web');
    }
  });

  test('unknown adapter fails closed', () => {
    expect(() => declaredManifest('heroku')).toThrow(CapabilityError);
  });
});

describe('probeRuntime', () => {
  test('detects bun and marks probed provenance', () => {
    const m = probeRuntime({ Bun: { serve: () => {}, version: '1.4.4' } });
    expect(m.adapter).toBe('bun');
    expect(m.provenance['transports.http2']).toBe('probed');
    expect(m.transports.http2).toBe('native');
  });

  test('old bun loses http2/http3', () => {
    const m = probeRuntime({ Bun: { serve: () => {}, version: '1.2.0' } });
    expect(m.transports.http2).toBe('none');
  });

  test('detects workers via WebSocketPair', () => {
    const m = probeRuntime({ WebSocketPair: function () {}, caches: {} });
    expect(m.adapter).toBe('cloudflare-workers');
    expect(m.transports.websocket.hibernation).toBe(true);
  });

  test('deno without upgradeWebSocket loses websocket', () => {
    const m = probeRuntime({ Deno: { serve: () => {} } });
    expect(m.adapter).toBe('deno');
    expect(m.transports.websocket.support).toBe('none');
  });
});

describe('reconcileCapabilities', () => {
  test('require native grpc fails on workers, naming endpoint and layer', () => {
    try {
      reconcileCapabilities(
        [{ endpoint: '/billing', grpc: { require: 'native' } }],
        declaredManifest('cloudflare-workers'),
      );
      throw new Error('should have thrown');
    } catch (err) {
      expect(err).toBeInstanceOf(CapabilityError);
      const e = err as CapabilityError;
      expect(e.endpoint).toBe('/billing');
      expect(e.layer).toBe('manifest');
      expect(e.message).toContain('grpc-web');
    }
  });

  test('prefer native falls back to grpc-web on bun and records the decision', () => {
    const r = reconcileCapabilities(
      [{ endpoint: '/billing', grpc: { prefer: 'native', fallback: 'grpc-web' } }],
      declaredManifest('bun'),
    );
    expect(r.grpcMode).toBe('grpc-web');
    expect(r.decisions).toHaveLength(1);
    expect(r.enabled).toContain('grpc');
  });

  test('operator on cannot widen past the manifest', () => {
    expect(() => reconcileCapabilities(
      [],
      declaredManifest('aws-lambda'),
      { capabilities: { trailers: 'on' } },
    )).toThrow(/never assert a capability into existence/);
  });

  test('operator off narrows and blocks a requiring endpoint', () => {
    expect(() => reconcileCapabilities(
      [{ endpoint: '/live', require: ['websocket'] }],
      declaredManifest('bun'),
      { capabilities: { websocket: 'off' } },
    )).toThrow(/narrowed it off/);
  });

  test('ENDGO_TRANSPORTS gates transports', () => {
    const op = operatorConfigFromEnv({ ENDGO_TRANSPORTS: 'http1,http2' });
    expect(() => reconcileCapabilities(
      [{ endpoint: '/live', require: ['websocket'] }],
      declaredManifest('bun'),
      op,
    )).toThrow(/ENDGO_TRANSPORTS/);
  });

  test('request-duration requirement checked against adapter cap', () => {
    expect(() => reconcileCapabilities(
      [{ endpoint: '/slow', maxRequestMs: 600_000 }],
      declaredManifest('azure-container-apps'),
    )).toThrow(/240000ms/);
  });

  test('bindings link from operator config with configured provenance', () => {
    const op = operatorConfigFromEnv({ ENDGO_BIND_KV: 'SESSIONS' });
    const r = reconcileCapabilities([], declaredManifest('cloudflare-workers'), op);
    expect(r.manifest.bindings.kv).toBe('SESSIONS');
    expect(r.manifest.provenance.bindings).toBe('configured');
  });
});

describe('fail-closed holes found in review (2026-12-18)', () => {
  test('camelCase capabilities narrow via SCREAMING_SNAKE env names', () => {
    const op = operatorConfigFromEnv({ ENDGO_CAPABILITY_REQUEST_BODY_STREAMING: 'off' });
    expect(op.capabilities).toEqual({ requestBodyStreaming: 'off' });
    expect(() => reconcileCapabilities(
      [{ endpoint: '/upload', require: ['requestBodyStreaming'] }],
      declaredManifest('node'),
      op,
    )).toThrow(/narrowed it off/);
  });

  test('typo capability env name is a boot error, not silently ignored', () => {
    expect(() => operatorConfigFromEnv({ ENDGO_CAPABILITY_WEBSOKET: 'off' }))
      .toThrow(/unknown capability/);
    expect(() => operatorConfigFromEnv({ ENDGO_CAPABILITY_GRPC: 'yes' }))
      .toThrow(/use "on" or "off"/);
    expect(() => operatorConfigFromEnv({ ENDGO_TRANSPORTS: 'http1,grpcs' }))
      .toThrow(/unknown transport/);
  });

  test('unknown operator names fail closed however config was built', () => {
    expect(() => reconcileCapabilities([], declaredManifest('node'),
      { capabilities: { websoket: 'off' } })).toThrow(/unknown capability/);
  });

  test('grpc requirement respects ENDGO_TRANSPORTS', () => {
    const op = operatorConfigFromEnv({ ENDGO_TRANSPORTS: 'http1' });
    expect(() => reconcileCapabilities(
      [{ endpoint: '/billing', grpc: { require: 'grpc-web' } }],
      declaredManifest('aws-ecs-alb'),
      op,
    )).toThrow(/ENDGO_TRANSPORTS/);
  });

  test('node does not pass native grpc or trailers requirements it cannot serve', () => {
    const m = declaredManifest('node');
    expect(m.features.trailers).toBe(false);
    expect(m.transports.grpc.modes).not.toContain('native');
    expect(() => reconcileCapabilities(
      [{ endpoint: '/billing', grpc: { require: 'native' } }],
      m,
    )).toThrow(/requires grpc mode native/);
    expect(() => reconcileCapabilities(
      [{ endpoint: '/billing', require: ['trailers'] }],
      m,
    )).toThrow(/does not provide/);
    const r = reconcileCapabilities(
      [{ endpoint: '/billing', grpc: { prefer: 'native', fallback: 'grpc-web' } }],
      m,
    );
    expect(r.grpcMode).toBe('grpc-web');
  });

  test('unknown runtime fails closed instead of inheriting the node profile', () => {
    expect(() => probeRuntime({})).toThrow(/could not identify this runtime/);
  });

  test('per-endpoint grpc modes are recorded; disagreement nulls grpcMode', () => {
    // No declared profile offers native until step (c), so exercise
    // the disagreement logic against a synthetic manifest that does.
    const base = declaredManifest('aws-ecs-alb');
    const manifest = {
      ...base,
      transports: {
        ...base.transports,
        grpc: {
          support: 'native' as const,
          modes: ['native', 'grpc-web'] as const,
          streaming: { client: true, server: true, bidi: true },
        },
      },
    };
    const r = reconcileCapabilities([
      { endpoint: '/a', grpc: { require: 'native' } },
      { endpoint: '/b', grpc: { require: 'grpc-web' } },
    ], manifest);
    expect(r.grpcModes).toEqual({ '/a': 'native', '/b': 'grpc-web' });
    expect(r.grpcMode).toBeNull();
    expect(r.decisions.join(' ')).toContain('disagree on mode');
  });

  test('beta capability satisfying a requirement is recorded as a decision', () => {
    const r = reconcileCapabilities(
      [{ endpoint: '/x', require: ['http3'] }],
      declaredManifest('bun'),
    );
    expect(r.enabled).toContain('http3');
    expect(r.decisions.join(' ')).toContain('beta');
  });
});

describe('SDEP META CAPABILITIES surfacing', () => {
  test('deployment block appears when reconciled capabilities are supplied', async () => {
    const deployment = reconcileCapabilities(
      [{ endpoint: '/billing', grpc: { prefer: 'native', fallback: 'grpc-web' } }],
      declaredManifest('bun'),
    );
    const sdep = createSdep({ allowUnauthenticated: true, deployment });
    const result = await sdep.plane.execute(
      parseSdepStatement('META CAPABILITIES'),
      { subject: 'test', scopes: [] },
    );
    const data = (result as { data: Record<string, any> }).data;
    expect(data.deployment.adapter).toBe('bun');
    expect(data.deployment.grpc_mode).toBe('grpc-web');
    expect(data.deployment.provenance['transports.grpc']).toBe('declared');
  });

  test('no deployment block without the option', async () => {
    const sdep = createSdep({ allowUnauthenticated: true });
    const result = await sdep.plane.execute(
      parseSdepStatement('META CAPABILITIES'),
      { subject: 'test', scopes: [] },
    );
    expect((result as { data: Record<string, unknown> }).data.deployment).toBeUndefined();
  });
});

describe('connection transports in the manifest (tcp/udp, honest claims)', () => {
  test('tcp/udp support per profile matches the shell matrix', () => {
    const expectSupport = (adapter: string, tcp: string, udp: string) => {
      const m = declaredManifest(adapter);
      expect(m.transports.tcp).toBe(tcp as never);
      expect(m.transports.udp).toBe(udp as never);
      expect(m.provenance['transports.tcp']).toBe('declared');
      expect(m.provenance['transports.udp']).toBe('declared');
    };
    expectSupport('node', 'native', 'native');
    expectSupport('bun', 'native', 'beta');
    expectSupport('deno', 'native', 'beta');
    // Cloudflare inbound TCP is a beta platform path, but no endGO
    // shell implements it, so the adapter claim is none (a beta claim
    // would satisfy a requirement the shell fails closed on).
    // UDP is none. Fastly has no profile at all (pinned below).
    expectSupport('cloudflare-workers', 'none', 'none');
    expectSupport('aws-lambda', 'none', 'none');
    expectSupport('aws-ecs-alb', 'none', 'none');
    expectSupport('gcp-cloud-run', 'none', 'none');
    expectSupport('azure-container-apps', 'none', 'none');
  });

  test('http3 is ingress/beta only, never native, on every profile', () => {
    for (const adapter of KNOWN_ADAPTERS) {
      expect(declaredManifest(adapter).transports.http3).not.toBe('native');
    }
    expect(declaredManifest('node').transports.http3).toBe('none');
    expect(declaredManifest('deno').transports.http3).toBe('none');
    expect(declaredManifest('bun').transports.http3).toBe('beta');
    expect(declaredManifest('cloudflare-workers').transports.http3).toBe('ingress');
  });

  test('node claims no websocket shell; bun/deno/workers do', () => {
    expect(declaredManifest('node').transports.websocket.support).toBe('none');
    expect(declaredManifest('bun').transports.websocket.support).toBe('native');
    expect(declaredManifest('deno').transports.websocket.support).toBe('native');
    expect(declaredManifest('cloudflare-workers').transports.websocket.support).toBe('native');
    expect(() => reconcileCapabilities(
      [{ endpoint: '/live', require: ['websocket'] }],
      declaredManifest('node'),
    )).toThrow(/does not provide/);
  });

  test('no fastly-compute profile; probeRuntime fail-closes on unknown hosts', () => {
    expect(() => declaredManifest('fastly-compute')).toThrow(CapabilityError);
    expect(KNOWN_ADAPTERS).not.toContain('fastly-compute' as never);
  });

  test('tcp/udp are known transports and reconcile like other transports', () => {
    expect(KNOWN_TRANSPORTS).toContain('tcp');
    expect(KNOWN_TRANSPORTS).toContain('udp');
    const r = reconcileCapabilities(
      [{ endpoint: 'echo', require: ['tcp', 'udp'] }],
      declaredManifest('node'),
    );
    expect(r.enabled).toContain('tcp');
    expect(r.enabled).toContain('udp');
    // Beta satisfies with a recorded decision (Bun UDP).
    const beta = reconcileCapabilities(
      [{ endpoint: 'echo', require: ['udp'] }],
      declaredManifest('bun'),
    );
    expect(beta.decisions.join(' ')).toContain('beta');
    // Cloudflare TCP is none, not beta: the shell fails closed there.
    expect(() => reconcileCapabilities(
      [{ endpoint: 'echo', require: ['tcp'] }],
      declaredManifest('cloudflare-workers'),
    )).toThrow(/does not provide/);
    expect(() => reconcileCapabilities(
      [{ endpoint: 'echo', require: ['udp'] }],
      declaredManifest('cloudflare-workers'),
    )).toThrow(/does not provide/);
  });

  test('ENDGO_TRANSPORTS / ENDGO_CAPABILITY_* handle tcp/udp, env never widens', () => {
    const op = operatorConfigFromEnv({ ENDGO_TRANSPORTS: 'tcp,udp' });
    expect(op.transports).toEqual(['tcp', 'udp']);
    expect(() => operatorConfigFromEnv({ ENDGO_TRANSPORTS: 'tpc' }))
      .toThrow(/unknown transport/);
    expect(() => operatorConfigFromEnv({ ENDGO_CAPABILITY_TPC: 'on' }))
      .toThrow(/unknown capability/);
    // =on cannot create UDP on Workers.
    expect(() => reconcileCapabilities(
      [], declaredManifest('cloudflare-workers'),
      operatorConfigFromEnv({ ENDGO_CAPABILITY_UDP: 'on' }),
    )).toThrow(/never assert a capability into existence/);
    // =off narrows Node UDP and blocks a requiring endpoint.
    expect(() => reconcileCapabilities(
      [{ endpoint: 'echo', require: ['udp'] }],
      declaredManifest('node'),
      operatorConfigFromEnv({ ENDGO_CAPABILITY_UDP: 'off' }),
    )).toThrow(/narrowed it off/);
    // Allowlist without tcp blocks a tcp endpoint.
    expect(() => reconcileCapabilities(
      [{ endpoint: 'echo', require: ['tcp'] }],
      declaredManifest('node'),
      operatorConfigFromEnv({ ENDGO_TRANSPORTS: 'http1' }),
    )).toThrow(/ENDGO_TRANSPORTS/);
  });

  test('probeRuntime downgrades tcp/udp when host seams are absent', () => {
    const bunNoListen = probeRuntime({ Bun: { serve: () => {}, version: '1.4.4' } });
    expect(bunNoListen.transports.tcp).toBe('none');
    expect(bunNoListen.transports.udp).toBe('none');
    const bunFull = probeRuntime({
      Bun: { serve: () => {}, listen: () => {}, udpSocket: () => {}, version: '1.4.4' },
    });
    expect(bunFull.transports.tcp).toBe('native');
    expect(bunFull.transports.udp).toBe('beta');
    expect(bunFull.provenance['transports.tcp']).toBe('probed');
    const denoStable = probeRuntime({
      Deno: { serve: () => {}, listen: () => {}, upgradeWebSocket: () => {} },
    });
    expect(denoStable.transports.tcp).toBe('native');
    expect(denoStable.transports.udp).toBe('none');
    const denoUnstable = probeRuntime({
      Deno: {
        serve: () => {}, listen: () => {}, listenDatagram: () => {},
        upgradeWebSocket: () => {},
      },
    });
    expect(denoUnstable.transports.udp).toBe('beta');
  });

  test('unknown requirement capability fails closed', () => {
    expect(() => reconcileCapabilities(
      [{ endpoint: 'echo', require: ['tpc' as never] }],
      declaredManifest('node'),
    )).toThrow(/unknown capability/);
  });
});

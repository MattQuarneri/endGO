import { describe, expect, test } from 'bun:test';
import {
  declaredManifest,
  probeRuntime,
  operatorConfigFromEnv,
  reconcileCapabilities,
  CapabilityError,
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

  test('lambda cannot terminate native grpc; ecs-alb can', () => {
    expect(declaredManifest('aws-lambda').transports.grpc.modes).not.toContain('native');
    expect(declaredManifest('aws-ecs-alb').transports.grpc.modes).toContain('native');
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
      declaredManifest('node'),
      { capabilities: { websocket: 'off' } },
    )).toThrow(/narrowed it off/);
  });

  test('ENDGO_TRANSPORTS gates transports', () => {
    const op = operatorConfigFromEnv({ ENDGO_TRANSPORTS: 'http1,http2' });
    expect(() => reconcileCapabilities(
      [{ endpoint: '/live', require: ['websocket'] }],
      declaredManifest('node'),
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
      [{ endpoint: '/billing', grpc: { require: 'native' } }],
      declaredManifest('node'),
      op,
    )).toThrow(/ENDGO_TRANSPORTS/);
  });

  test('unknown runtime fails closed instead of inheriting the node profile', () => {
    expect(() => probeRuntime({})).toThrow(/could not identify this runtime/);
  });

  test('per-endpoint grpc modes are recorded; disagreement nulls grpcMode', () => {
    const r = reconcileCapabilities([
      { endpoint: '/a', grpc: { require: 'native' } },
      { endpoint: '/b', grpc: { require: 'grpc-web' } },
    ], declaredManifest('node'));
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

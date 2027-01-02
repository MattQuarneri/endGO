/**
 * Capability Manifest: reflect to discover, declare to decide,
 * reconcile at boot, fail closed.
 *
 * Design: docs/capability-manifest.design.md. The manifest is feature-level,
 * not protocol-level (Bun speaks HTTP/2 without trailers, so native gRPC
 * still does not ride it), and every field carries provenance:
 * `probed` (feature test at boot), `declared` (platform knowledge reflection
 * cannot reach, versioned with the adapter), `configured` (operator env).
 */

export type Support = 'native' | 'ingress' | 'translated' | 'beta' | 'none';
export type Provenance = 'probed' | 'declared' | 'configured';
export type GrpcMode = 'native' | 'grpc-web' | 'connect';

export interface CapabilityManifest {
  readonly adapter: string;
  readonly adapterVersion: string;
  readonly probedAt: string;
  readonly transports: {
    readonly http1: Support;
    readonly http2: Support;
    readonly http3: Support;
    readonly websocket: {
      readonly support: Support;
      readonly over: readonly ('http1' | 'http2')[];
      readonly hibernation: boolean;
    };
    readonly grpc: {
      readonly support: Support;
      readonly modes: readonly GrpcMode[];
      readonly streaming: { readonly client: boolean; readonly server: boolean; readonly bidi: boolean };
    };
    /** Raw TCP shell support (endgo/connections serveTcp). */
    readonly tcp: Support;
    /** Raw UDP shell support (endgo/connections serveUdp). */
    readonly udp: Support;
  };
  readonly features: {
    readonly trailers: boolean;
    readonly requestBodyStreaming: boolean;
    readonly responseStreaming: boolean;
    readonly fullDuplex: boolean;
    readonly earlyHints: boolean;
  };
  readonly execution: {
    readonly model: 'request-scoped' | 'long-lived';
    readonly maxRequestMs: number | null;
    readonly backgroundAfterResponse: boolean;
    readonly scaleToZero: boolean;
  };
  readonly bindings: Readonly<Record<string, string>>;
  readonly provenance: Readonly<Record<string, Provenance>>;
  /** Date the declared facts were last verified against vendor docs. */
  readonly declaredVerifiedAt: string;
}

export type CapabilityName =
  | 'http1' | 'http2' | 'http3' | 'websocket' | 'grpc' | 'tcp' | 'udp'
  | 'trailers' | 'requestBodyStreaming' | 'responseStreaming'
  | 'fullDuplex' | 'earlyHints' | 'backgroundAfterResponse';

export interface EndpointRequirements {
  readonly endpoint: string;
  readonly require?: readonly CapabilityName[];
  readonly grpc?: { readonly require: GrpcMode } | { readonly prefer: GrpcMode; readonly fallback: GrpcMode };
  readonly maxRequestMs?: number;
}

export interface OperatorConfig {
  /** Transports the operator enabled; undefined = all the manifest allows. */
  readonly transports?: readonly string[];
  /** Capability overrides; only narrowing values are honored. */
  readonly capabilities?: Readonly<Record<string, 'off' | 'on'>>;
  readonly bindings?: Readonly<Record<string, string>>;
}

export interface ReconciledCapabilities {
  readonly manifest: CapabilityManifest;
  readonly enabled: readonly CapabilityName[];
  /** The grpc mode when every grpc endpoint agrees on one; null when none
   *  use grpc or endpoints disagree (see grpcModes for the per-endpoint truth). */
  readonly grpcMode: GrpcMode | null;
  readonly grpcModes: Readonly<Record<string, GrpcMode>>;
  readonly decisions: readonly string[];
}

export const KNOWN_CAPABILITIES: readonly CapabilityName[] = [
  'http1', 'http2', 'http3', 'websocket', 'grpc', 'tcp', 'udp',
  'trailers', 'requestBodyStreaming', 'responseStreaming',
  'fullDuplex', 'earlyHints', 'backgroundAfterResponse',
];

export const KNOWN_TRANSPORTS = [
  'http1', 'http2', 'http3', 'websocket', 'grpc', 'tcp', 'udp',
] as const;

/** ENDGO_CAPABILITY_REQUEST_BODY_STREAMING -> requestBodyStreaming. */
const ENV_CAPABILITY_NAMES: Readonly<Record<string, CapabilityName>> = Object.fromEntries(
  KNOWN_CAPABILITIES.map((cap) => [
    cap.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toUpperCase(),
    cap,
  ]),
);

export class CapabilityError extends Error {
  readonly capability: string;
  readonly endpoint: string | null;
  readonly layer: 'manifest' | 'operator' | 'requirements';
  constructor(capability: string, endpoint: string | null, layer: CapabilityError['layer'], message: string) {
    super(message);
    this.name = 'CapabilityError';
    this.capability = capability;
    this.endpoint = endpoint;
    this.layer = layer;
  }
}

const DECLARED_VERIFIED_AT = '2026-12-17';
const ADAPTER_VERSION = '1';

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

function baseManifest(adapter: string): Mutable<CapabilityManifest> {
  return {
    adapter,
    adapterVersion: ADAPTER_VERSION,
    probedAt: new Date().toISOString(),
    transports: {
      http1: 'none', http2: 'none', http3: 'none',
      websocket: { support: 'none', over: [], hibernation: false },
      grpc: { support: 'none', modes: [], streaming: { client: false, server: false, bidi: false } },
      tcp: 'none', udp: 'none',
    },
    features: {
      trailers: false, requestBodyStreaming: false, responseStreaming: false,
      fullDuplex: false, earlyHints: false,
    },
    execution: { model: 'long-lived', maxRequestMs: null, backgroundAfterResponse: false, scaleToZero: false },
    bindings: {},
    provenance: {},
    declaredVerifiedAt: DECLARED_VERIFIED_AT,
  };
}

function declare(m: Mutable<CapabilityManifest>, path: string): void {
  (m.provenance as Record<string, Provenance>)[path] = 'declared';
}
function probed(m: Mutable<CapabilityManifest>, path: string): void {
  (m.provenance as Record<string, Provenance>)[path] = 'probed';
}

/**
 * Declared adapter profiles from the verified matrix in the design doc.
 * These are platform facts reflection cannot reach; probeRuntime() overlays
 * probed facts for the local runtimes.
 */
export function declaredManifest(adapter: string): CapabilityManifest {
  const m = baseManifest(adapter);
  const t = m.transports as Mutable<CapabilityManifest['transports']>;
  const f = m.features as Mutable<CapabilityManifest['features']>;
  const e = m.execution as Mutable<CapabilityManifest['execution']>;
  switch (adapter) {
    case 'cloudflare-workers':
      t.http1 = 'ingress'; t.http2 = 'ingress'; t.http3 = 'ingress';
      t.websocket = { support: 'native', over: ['http1'], hibernation: true };
      // Native gRPC is a public-beta Spectrum -> Container path, not a
      // Worker capability; grpc-web/connect transcoding is the Worker mode.
      t.grpc = { support: 'beta', modes: ['grpc-web', 'connect'], streaming: { client: false, server: true, bidi: false } };
      // Inbound TCP is a beta Spectrum -> Worker connect() platform
      // path, but the endGO TCP shell does not implement it and fails
      // closed there — so the adapter claim is 'none', not 'beta': a
      // beta claim would satisfy a tcp requirement the shell cannot
      // serve (same rule as Node websocket below). An explicit host
      // seam supplied by the composition root is the only way in,
      // and that assertion is recorded, not manifest-satisfied.
      // UDP is not available.
      t.tcp = 'none'; t.udp = 'none';
      f.requestBodyStreaming = true; f.responseStreaming = true;
      e.model = 'request-scoped'; e.backgroundAfterResponse = true; e.scaleToZero = true;
      break;
    case 'aws-lambda':
      // Claims only what the Lambda adapter (endgo/adapters/lambda)
      // serves over Function URL / API Gateway HTTP ingress: buffered
      // request/response, no WebSocket (the API Gateway WebSocket API
      // is a different event shape the adapter does not accept), no
      // response streaming (streamifyResponse is not implemented),
      // no request-body streaming. http2/http3 are not claimed: the
      // adapter sees a translated event, and an http2 requirement
      // fails closed until live evidence (pending truth 34) says
      // otherwise — same honesty rule as Node websocket above.
      // maxRequestMs is the 15min function ceiling; the tighter
      // API Gateway ingress ceiling lives in the deployment-target
      // descriptor (src/cloud-management/targets.ts).
      t.http1 = 'ingress'; t.http2 = 'none'; t.http3 = 'none';
      t.websocket = { support: 'none', over: [], hibernation: false };
      t.grpc = { support: 'translated', modes: ['grpc-web', 'connect'], streaming: { client: false, server: false, bidi: false } };
      t.tcp = 'none'; t.udp = 'none';
      e.model = 'request-scoped'; e.maxRequestMs = 900_000; e.scaleToZero = true;
      break;
    case 'aws-ecs-alb':
      t.http1 = 'native'; t.http2 = 'native'; t.http3 = 'ingress';
      t.websocket = { support: 'native', over: ['http1'], hibernation: false };
      // ALB ingress can carry native gRPC to a container, but no
      // endGO shell serves the native binding mode yet (capability
      // step (c) ahead, Matthew's mode calls open). Claiming
      // native/trailers would pass requirements the shell cannot
      // serve, so this profile is translated-only until step (c)
      // lands — same honesty rule as Node/Bun/Deno and Cloudflare
      // tcp. A native requirement fails at boot.
      t.grpc = { support: 'translated', modes: ['grpc-web', 'connect'], streaming: { client: false, server: true, bidi: false } };
      f.requestBodyStreaming = true; f.responseStreaming = true; f.fullDuplex = true;
      // ALB ingress is HTTP; no raw TCP/UDP shell claim for this profile.
      t.tcp = 'none'; t.udp = 'none';
      break;
    case 'gcp-cloud-run':
      t.http1 = 'native'; t.http2 = 'native'; t.http3 = 'ingress';
      t.websocket = { support: 'native', over: ['http1'], hibernation: false };
      // Cloud Run ingress supports native gRPC, but no endGO shell
      // serves the native binding mode yet (step (c) ahead):
      // translated-only, trailers unclaimed, native fails at boot.
      t.grpc = { support: 'translated', modes: ['grpc-web', 'connect'], streaming: { client: false, server: true, bidi: false } };
      f.requestBodyStreaming = true; f.responseStreaming = true; f.fullDuplex = true;
      e.maxRequestMs = 3_600_000; e.scaleToZero = true;
      // Cloud Run ingress is HTTP; no raw TCP/UDP shell claim.
      t.tcp = 'none'; t.udp = 'none';
      break;
    case 'azure-container-apps':
      t.http1 = 'ingress'; t.http2 = 'ingress'; t.http3 = 'none';
      t.websocket = { support: 'ingress', over: ['http1'], hibernation: false };
      // Azure ingress supports gRPC, but no endGO shell serves the
      // native binding mode yet (step (c) ahead): translated-only,
      // trailers unclaimed, native fails at boot.
      t.grpc = { support: 'translated', modes: ['grpc-web', 'connect'], streaming: { client: false, server: true, bidi: false } };
      f.requestBodyStreaming = true; f.responseStreaming = true; f.fullDuplex = true;
      e.maxRequestMs = 240_000; e.scaleToZero = true;
      // No verified raw TCP/UDP shell claim for this profile; fail closed.
      t.tcp = 'none'; t.udp = 'none';
      break;
    case 'bun':
      t.http1 = 'native'; t.http2 = 'native'; t.http3 = 'beta';
      t.websocket = { support: 'native', over: ['http1'], hibernation: false };
      // HTTP/2 without trailers: native gRPC does not ride it (yet).
      t.grpc = { support: 'translated', modes: ['grpc-web', 'connect'], streaming: { client: false, server: true, bidi: false } };
      f.requestBodyStreaming = true; f.responseStreaming = true; f.fullDuplex = true;
      // TCP via Bun.listen shell; UDP via Bun.udpSocket seam, beta until loopback receive/send is verified (unverified 2026-12-28).
      t.tcp = 'native'; t.udp = 'beta';
      break;
    case 'node':
      t.http1 = 'native'; t.http2 = 'native'; t.http3 = 'none';
      // No endGO WebSocket shell on Node yet (upgrade event, bring your
      // own framing): claim none so requirements fail at boot.
      t.websocket = { support: 'none', over: [], hibernation: false };
      // The Node HTTP/2 shell terminates h2c, but trailers are not
      // surfaced to handlers and native gRPC binding modes are
      // capability step (c), still ahead (Matthew's mode calls open).
      // Claiming native/trailers would pass requirements the shell
      // cannot serve, so Node is translated-only until step (c) lands
      // — same honesty rule as Bun/Deno and the container profiles
      // above, whose platform ingress could carry native gRPC to a
      // shell that does not exist yet.
      t.grpc = { support: 'translated', modes: ['grpc-web', 'connect'], streaming: { client: false, server: true, bidi: false } };
      f.requestBodyStreaming = true; f.responseStreaming = true; f.fullDuplex = true;
      // TCP/UDP via node:net/node:dgram shells; HTTP/2 via explicit serveNode http2 option.
      t.tcp = 'native'; t.udp = 'native';
      break;
    case 'deno':
      t.http1 = 'native'; t.http2 = 'native'; t.http3 = 'none';
      t.websocket = { support: 'native', over: ['http1'], hibernation: false };
      // h2 present but Fetch exposes no trailers: native gRPC server is not
      // expressible through Deno.serve alone.
      t.grpc = { support: 'translated', modes: ['grpc-web', 'connect'], streaming: { client: false, server: true, bidi: false } };
      f.requestBodyStreaming = true; f.responseStreaming = true; f.fullDuplex = true;
      // TCP via Deno.listen shell; UDP via Deno.listenDatagram, an unstable API (--unstable-net), hence beta.
      t.tcp = 'native'; t.udp = 'beta';
      break;
    default:
      throw new CapabilityError(adapter, null, 'manifest', `unknown adapter profile: ${adapter}`);
  }
  for (const path of [
    'transports.http1', 'transports.http2', 'transports.http3',
    'transports.websocket', 'transports.grpc', 'transports.tcp',
    'transports.udp', 'features', 'execution',
  ]) declare(m, path);
  return m;
}

export const KNOWN_ADAPTERS = [
  'cloudflare-workers', 'aws-lambda', 'aws-ecs-alb', 'gcp-cloud-run',
  'azure-container-apps', 'bun', 'node', 'deno',
] as const;

/**
 * Reflect against the current runtime and overlay probed facts on the
 * declared profile. `env` is injectable for tests.
 */
export function probeRuntime(env: Record<string, unknown> = globalThis as Record<string, unknown>): CapabilityManifest {
  const isBun = typeof (env.Bun as { serve?: unknown } | undefined)?.serve === 'function';
  const isDeno = typeof (env.Deno as { serve?: unknown } | undefined)?.serve === 'function';
  const isWorkers = typeof env.WebSocketPair === 'function' && typeof env.caches === 'object';
  const proc = env.process as { versions?: Record<string, string> } | undefined;
  const isNode = !isBun && typeof proc?.versions?.node === 'string';

  // Fail closed: an unrecognized runtime (Fastly, a new edge isolate, ...)
  // must not silently inherit Node's profile, which claims native gRPC and
  // trailers. Declare the adapter explicitly instead.
  if (!isWorkers && !isBun && !isDeno && !isNode) {
    throw new CapabilityError(
      'runtime', null, 'manifest',
      'probeRuntime could not identify this runtime as Workers, Bun, Deno, or Node; ' +
      'pass declaredManifest(adapter) for the actual target instead of guessing',
    );
  }
  const adapter = isWorkers ? 'cloudflare-workers' : isBun ? 'bun' : isDeno ? 'deno' : 'node';
  const m = declaredManifest(adapter) as Mutable<CapabilityManifest>;
  m.probedAt = new Date().toISOString();

  if (isWorkers) {
    probed(m, 'transports.websocket');
  }
  if (isBun) {
    probed(m, 'transports.http1');
    if (typeof (env.Bun as { listen?: unknown }).listen !== 'function') {
      (m.transports as Mutable<CapabilityManifest['transports']>).tcp = 'none';
    }
    probed(m, 'transports.tcp');
    if (typeof (env.Bun as { udpSocket?: unknown }).udpSocket !== 'function') {
      (m.transports as Mutable<CapabilityManifest['transports']>).udp = 'none';
    }
    probed(m, 'transports.udp');
    const version = (env.Bun as { version?: string }).version ?? '';
    // HTTP/2 in Bun.serve landed in the 1.4 line; older Bun is http1-only.
    const [major, minor] = version.split('.').map(Number);
    if (!(major > 1 || (major === 1 && minor >= 4))) {
      (m.transports as Mutable<CapabilityManifest['transports']>).http2 = 'none';
      (m.transports as Mutable<CapabilityManifest['transports']>).http3 = 'none';
    }
    probed(m, 'transports.http2');
  }
  if (isDeno) {
    if (typeof (env.Deno as { listen?: unknown }).listen !== 'function') {
      (m.transports as Mutable<CapabilityManifest['transports']>).tcp = 'none';
    }
    probed(m, 'transports.tcp');
    // listenDatagram is unstable (--unstable-net): absent without the
    // flag, in which case UDP is none, not beta.
    if (typeof (env.Deno as { listenDatagram?: unknown }).listenDatagram !== 'function') {
      (m.transports as Mutable<CapabilityManifest['transports']>).udp = 'none';
    }
    probed(m, 'transports.udp');
    const upgrade = typeof (env.Deno as { upgradeWebSocket?: unknown }).upgradeWebSocket === 'function';
    if (!upgrade) {
      (m.transports as Mutable<CapabilityManifest['transports']>).websocket =
        { support: 'none', over: [], hibernation: false };
    }
    probed(m, 'transports.websocket');
  }
  if (isNode) {
    probed(m, 'transports.http1');
    probed(m, 'transports.http2');
  }
  return m;
}

/**
 * Parse ENDGO_* operator config. Fail closed on names we do not know: a
 * typo'd ENDGO_CAPABILITY_WEBSOKET=off must be a boot error, not a silently
 * ignored narrowing. Capability names are SCREAMING_SNAKE in env and
 * camelCase in the manifest (REQUEST_BODY_STREAMING -> requestBodyStreaming).
 */
export function operatorConfigFromEnv(env: Record<string, string | undefined>): OperatorConfig {
  const transports = env.ENDGO_TRANSPORTS
    ? env.ENDGO_TRANSPORTS.split(',').map((s) => s.trim()).filter(Boolean)
    : undefined;
  for (const t of transports ?? []) {
    if (!(KNOWN_TRANSPORTS as readonly string[]).includes(t)) {
      throw new CapabilityError(
        t, null, 'operator',
        `ENDGO_TRANSPORTS names unknown transport "${t}"; known transports: ${KNOWN_TRANSPORTS.join(', ')}`,
      );
    }
  }
  const capabilities: Record<string, 'off' | 'on'> = {};
  const bindings: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (value === undefined) continue;
    const cap = /^ENDGO_CAPABILITY_([A-Z0-9_]+)$/.exec(key);
    if (cap) {
      const name = ENV_CAPABILITY_NAMES[cap[1]];
      if (!name) {
        throw new CapabilityError(
          cap[1].toLowerCase(), null, 'operator',
          `${key} names an unknown capability; known capabilities: ` +
          Object.keys(ENV_CAPABILITY_NAMES).join(', '),
        );
      }
      if (value !== 'off' && value !== 'on') {
        throw new CapabilityError(
          name, null, 'operator',
          `${key}=${value} is not a capability setting; use "on" or "off"`,
        );
      }
      capabilities[name] = value;
      continue;
    }
    const bind = /^ENDGO_BIND_([A-Z0-9_]+)$/.exec(key);
    if (bind) bindings[bind[1].toLowerCase()] = value;
  }
  return { transports, capabilities, bindings };
}

function supportOf(m: CapabilityManifest, cap: CapabilityName): Support | boolean {
  switch (cap) {
    case 'http1': return m.transports.http1;
    case 'http2': return m.transports.http2;
    case 'http3': return m.transports.http3;
    case 'websocket': return m.transports.websocket.support;
    case 'grpc': return m.transports.grpc.support;
    case 'tcp': return m.transports.tcp;
    case 'udp': return m.transports.udp;
    case 'backgroundAfterResponse': return m.execution.backgroundAfterResponse;
    default: return m.features[cap];
  }
}

function available(m: CapabilityManifest, cap: CapabilityName): boolean {
  const s = supportOf(m, cap);
  return typeof s === 'boolean' ? s : s !== 'none';
}

/**
 * Reconcile endpoint requirements × manifest × operator config at boot.
 * Fail closed: the first unmet requirement throws a CapabilityError naming
 * the capability, the endpoint, and which layer said no. Operator config
 * can enable, link, and narrow — never widen past the manifest.
 */
export function reconcileCapabilities(
  requirements: readonly EndpointRequirements[],
  manifest: CapabilityManifest,
  operator: OperatorConfig = {},
): ReconciledCapabilities {
  const decisions: string[] = [];

  if (!operator || typeof operator !== 'object' || Array.isArray(operator)) {
    throw new CapabilityError(
      'operator', null, 'operator',
      'operator config must be an object { transports, capabilities, bindings }',
    );
  }
  // Unknown operator fields fail closed: a typo'd key must not
  // silently drop a narrowing, however the config was built.
  for (const key of Object.keys(operator)) {
    if (!['transports', 'capabilities', 'bindings'].includes(key)) {
      throw new CapabilityError(
        key, null, 'operator',
        `operator config names unknown field "${key}"; known fields: transports, capabilities, bindings`,
      );
    }
  }
  for (const [cap, value] of Object.entries(operator.capabilities ?? {})) {
    if (value !== 'off' && value !== 'on') {
      throw new CapabilityError(
        cap, null, 'operator',
        `operator capability ${cap} must be "off" or "on"`,
      );
    }
  }

  // Unknown operator names fail closed however the config was built; a
  // typo must not read as "no narrowing requested".
  for (const cap of Object.keys(operator.capabilities ?? {})) {
    if (!KNOWN_CAPABILITIES.includes(cap as CapabilityName)) {
      throw new CapabilityError(
        cap, null, 'operator',
        `operator config names unknown capability "${cap}"; known capabilities: ${KNOWN_CAPABILITIES.join(', ')}`,
      );
    }
  }
  for (const t of operator.transports ?? []) {
    if (!(KNOWN_TRANSPORTS as readonly string[]).includes(t)) {
      throw new CapabilityError(
        t, null, 'operator',
        `operator config names unknown transport "${t}"; known transports: ${KNOWN_TRANSPORTS.join(', ')}`,
      );
    }
  }

  // Operator 'on' for something the manifest does not have is a boot error,
  // not a runtime 501.
  for (const [cap, value] of Object.entries(operator.capabilities ?? {})) {
    if (value === 'on' && !available(manifest, cap as CapabilityName)) {
      throw new CapabilityError(
        cap, null, 'operator',
        `ENDGO_CAPABILITY_${cap.toUpperCase()}=on but adapter ${manifest.adapter} does not provide ${cap}; ` +
        'operator config can enable and narrow, never assert a capability into existence',
      );
    }
  }

  const narrowed = new Set(
    Object.entries(operator.capabilities ?? {}).filter(([, v]) => v === 'off').map(([k]) => k),
  );
  const transportAllow = operator.transports ? new Set(operator.transports) : null;

  const enabled = new Set<CapabilityName>();
  const grpcModeEntries = new Map<string, GrpcMode>();

  for (const req of requirements) {
    for (const cap of req.require ?? []) {
      if (!KNOWN_CAPABILITIES.includes(cap)) {
        throw new CapabilityError(
          cap, req.endpoint, 'requirements',
          `endpoint ${req.endpoint} requires unknown capability "${cap}"; known capabilities: ${KNOWN_CAPABILITIES.join(', ')}`,
        );
      }
      if (!available(manifest, cap)) {
        throw new CapabilityError(
          cap, req.endpoint, 'manifest',
          `endpoint ${req.endpoint} requires ${cap}, which adapter ${manifest.adapter} does not provide`,
        );
      }
      if (narrowed.has(cap)) {
        throw new CapabilityError(
          cap, req.endpoint, 'operator',
          `endpoint ${req.endpoint} requires ${cap}, but operator config narrowed it off`,
        );
      }
      if (transportAllow && (KNOWN_TRANSPORTS as readonly string[]).includes(cap) && !transportAllow.has(cap)) {
        throw new CapabilityError(
          cap, req.endpoint, 'operator',
          `endpoint ${req.endpoint} requires ${cap}, but ENDGO_TRANSPORTS does not enable it`,
        );
      }
      if (supportOf(manifest, cap) === 'beta') {
        decisions.push(
          `endpoint ${req.endpoint}: ${cap} is beta on ${manifest.adapter}; requirement satisfied by a beta capability`,
        );
      }
      enabled.add(cap);
    }

    if (req.grpc) {
      const modes = manifest.transports.grpc.modes;
      if ('require' in req.grpc) {
        if (!modes.includes(req.grpc.require)) {
          throw new CapabilityError(
            'grpc', req.endpoint, 'manifest',
            `endpoint ${req.endpoint} requires grpc mode ${req.grpc.require}, ` +
            `but adapter ${manifest.adapter} offers [${modes.join(', ') || 'none'}]`,
          );
        }
        grpcModeEntries.set(req.endpoint, req.grpc.require);
      } else if (modes.includes(req.grpc.prefer)) {
        grpcModeEntries.set(req.endpoint, req.grpc.prefer);
      } else if (modes.includes(req.grpc.fallback)) {
        grpcModeEntries.set(req.endpoint, req.grpc.fallback);
        decisions.push(
          `endpoint ${req.endpoint}: grpc prefer ${req.grpc.prefer} unavailable on ${manifest.adapter}, using fallback ${req.grpc.fallback}`,
        );
      } else {
        throw new CapabilityError(
          'grpc', req.endpoint, 'manifest',
          `endpoint ${req.endpoint} wants grpc ${req.grpc.prefer} (fallback ${req.grpc.fallback}), ` +
          `but adapter ${manifest.adapter} offers [${modes.join(', ') || 'none'}]`,
        );
      }
      if (narrowed.has('grpc')) {
        throw new CapabilityError(
          'grpc', req.endpoint, 'operator',
          `endpoint ${req.endpoint} requires grpc, but operator config narrowed it off`,
        );
      }
      if (transportAllow && !transportAllow.has('grpc')) {
        throw new CapabilityError(
          'grpc', req.endpoint, 'operator',
          `endpoint ${req.endpoint} requires grpc, but ENDGO_TRANSPORTS does not enable it`,
        );
      }
      if (manifest.transports.grpc.support === 'beta') {
        decisions.push(
          `endpoint ${req.endpoint}: grpc is beta on ${manifest.adapter}; requirement satisfied by a beta capability`,
        );
      }
      enabled.add('grpc');
    }

    if (req.maxRequestMs !== undefined && manifest.execution.maxRequestMs !== null
        && req.maxRequestMs > manifest.execution.maxRequestMs) {
      throw new CapabilityError(
        'maxRequestMs', req.endpoint, 'manifest',
        `endpoint ${req.endpoint} needs ${req.maxRequestMs}ms requests, ` +
        `but adapter ${manifest.adapter} caps requests at ${manifest.execution.maxRequestMs}ms`,
      );
    }
  }

  const bindings = { ...manifest.bindings, ...(operator.bindings ?? {}) };
  const provenance = { ...manifest.provenance };
  if (operator.bindings && Object.keys(operator.bindings).length > 0) {
    provenance.bindings = 'configured';
  }
  const reconciledManifest: CapabilityManifest = { ...manifest, bindings, provenance };

  const grpcModes: Record<string, GrpcMode> = Object.fromEntries(grpcModeEntries);
  const distinctModes = [...new Set(Object.values(grpcModes))];
  const grpcMode = distinctModes.length === 1 ? distinctModes[0] : null;
  if (distinctModes.length > 1) {
    decisions.push(
      `grpc endpoints disagree on mode (${Object.entries(grpcModes).map(([e, m]) => `${e}=${m}`).join(', ')}); ` +
      'grpcMode is null, per-endpoint modes are in grpcModes',
    );
  }
  return { manifest: reconciledManifest, enabled: [...enabled], grpcMode, grpcModes, decisions };
}

/** The deployment block SDEP META CAPABILITIES surfaces. */
export function capabilitySummary(reconciled: ReconciledCapabilities): Record<string, unknown> {
  const m = reconciled.manifest;
  return {
    adapter: m.adapter,
    adapter_version: m.adapterVersion,
    probed_at: m.probedAt,
    declared_verified_at: m.declaredVerifiedAt,
    transports: m.transports,
    features: m.features,
    execution: m.execution,
    bindings: m.bindings,
    provenance: m.provenance,
    enabled: reconciled.enabled,
    grpc_mode: reconciled.grpcMode,
    grpc_modes: reconciled.grpcModes,
    decisions: reconciled.decisions,
  };
}

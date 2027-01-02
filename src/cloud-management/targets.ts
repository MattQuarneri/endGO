/**
 * Deployment targets (`endgo/cloud-management`): FaaS and container
 * as materialization kinds in the platform model.
 *
 * Design: docs/deployment-targets.design.md. Matthew's framing
 * (2027-01-02): KIND = Keeps Intentions Notionally Declared (the
 * functional kind — what is wanted, declared intent); TYPE = Text
 * Yielding Procedural Execution (the provider type — the procedural
 * text/code that executes the intention against a specific
 * provider). A deployment target below is a TYPE realizing a KIND.
 * A service intention is
 * declared once (endpoints + capability requirements, state needs,
 * required ceremony steps, env names, payload ceiling) and reconciled
 * against a concrete target's declared facts before anything deploys.
 * Where the target cannot honor a requirement the check fails closed
 * and names every unmet requirement with guidance for manifesting
 * the intention (Call 9) — never a silent downgrade.
 *
 * Targets live beside the Cloud Management provider seam because a
 * target is where a provider's ceremony lands. Capability truth
 * stays owned by the capability manifest (`src/capabilities.ts`):
 * the check reconciles through `reconcileCapabilities` rather than
 * duplicating capability logic, and descriptors carry only the
 * limits the manifest does not own (payload, ingress duration).
 * Declared facts are platform knowledge, dated per descriptor, and
 * unverified-live until pending truths 34-36 graduate.
 */
import {
  CapabilityError,
  KNOWN_ADAPTERS,
  declaredManifest,
  reconcileCapabilities,
  type CapabilityManifest,
  type EndpointRequirements,
  type OperatorConfig,
  type ReconciledCapabilities,
} from '../capabilities.js';

// ---------------------------------------------------------------------------
// Vocabulary
// ---------------------------------------------------------------------------

/** The functional KIND (Keeps Intentions Notionally Declared): how
 *  an intention materializes — function, container, or a process on
 *  a machine the operator runs. Kind is the execution contract, not
 *  the artifact format (a Lambda container image is still the
 *  function kind: its entry is Lambda's runtime interface). The
 *  concrete provider TYPE (Text Yielding Procedural Execution) that
 *  realizes a kind is a `DeploymentTarget`. */
export type MaterializationKind = 'function' | 'container' | 'local-process';

export type DeploymentProviderId =
  | 'cloudflare' | 'aws' | 'gcp' | 'azure' | 'fastly' | 'local';

export type CeremonyStep = 'stage' | 'practice' | 'promote' | 'bigHook';

/**
 * Whether endGO can drive a ceremony step on a target today:
 * `built` (a provider adapter does it), `provider-supports-unbuilt`
 * (the platform supports it natively but no endGO adapter drives it
 * yet — a pending truth, and a required step fails closed), or
 * `none` (the target has no such step; restart is the deploy).
 */
export type CeremonySupport = 'built' | 'provider-supports-unbuilt' | 'none';

/** State a target can offer the app as a binding, or an intention
 *  can require. Durable state behind an external service the app
 *  binds itself is not a target offering and must not be claimed. */
export type StateOffering =
  | 'durable-kv'
  | 'durable-sql'
  | 'object-storage'
  | 'ephemeral-filesystem'
  | 'local-filesystem';

export const CEREMONY_STEPS: readonly CeremonyStep[] = [
  'stage', 'practice', 'promote', 'bigHook',
];

export const STATE_OFFERINGS: readonly StateOffering[] = [
  'durable-kv', 'durable-sql', 'object-storage',
  'ephemeral-filesystem', 'local-filesystem',
];

// ---------------------------------------------------------------------------
// Intention and target descriptors
// ---------------------------------------------------------------------------

/**
 * A service intention: what must be true wherever it lands. Names no
 * provider. Middleware travels with the app and declares its needs
 * through the endpoints it wraps; there is deliberately no separate
 * middleware field for nothing to consume.
 */
export interface DeploymentIntent {
  readonly service: string;
  readonly endpoints?: readonly EndpointRequirements[];
  readonly state?: readonly StateOffering[];
  /** Ceremony steps the intention requires. Absent = not required
   *  (shipped default awaiting ratification, design §8). */
  readonly ceremony?: Partial<Record<CeremonyStep, boolean>>;
  /** Environment variable NAMES the app reads. Values never ride
   *  the intention; a `NAME=value` entry is refused. */
  readonly envNames?: readonly string[];
  /** Largest request/response payload the service must carry. */
  readonly maxPayloadBytes?: number;
  readonly requireScaleToZero?: boolean;
}

/** A provider TYPE (Text Yielding Procedural Execution): one
 *  concrete realization of a materialization KIND, with the declared
 *  facts an intention is reconciled against before anything runs. */
export interface DeploymentTarget {
  readonly id: string;
  readonly label: string;
  readonly provider: DeploymentProviderId;
  readonly kind: MaterializationKind;
  /** `declaredManifest` profile name, or null when no capability
   *  profile exists yet (Fastly) — compatibility then fails closed
   *  naming the missing profile instead of guessing one. */
  readonly capabilityProfile: string | null;
  readonly entry: string;
  readonly packaging: string;
  /** Honest cold-start prose, surfaced in check notes. */
  readonly coldStart: string;
  readonly ceremony: Readonly<Record<CeremonyStep, CeremonySupport>>;
  readonly state: readonly StateOffering[];
  readonly limits: {
    /** Sync payload ceiling; null = no single declared cap
     *  (plan-dependent or operator-verified), never "unlimited". */
    readonly maxPayloadBytes: number | null;
    /** Ingress duration ceiling tighter than the execution ceiling
     *  in the manifest (API Gateway 30s before Lambda 15min). */
    readonly httpIngressMaxRequestMs: number | null;
    readonly notes: readonly string[];
  };
  /** Pending truths that would build/verify this target live. */
  readonly pendingTruths: readonly number[];
  /** Date the declared facts were recorded; unverified-live until
   *  the pending truths graduate on live evidence. */
  readonly factsDeclaredAt: string;
}

const FACTS_DECLARED_AT = '2027-01-02';
const MIB = 1024 * 1024;

function freezeTarget(t: DeploymentTarget): DeploymentTarget {
  Object.freeze(t.ceremony);
  Object.freeze(t.state);
  Object.freeze(t.limits.notes);
  Object.freeze(t.limits);
  Object.freeze(t.pendingTruths);
  return Object.freeze(t);
}

const UNBUILT_CEREMONY: Record<CeremonyStep, CeremonySupport> = {
  stage: 'provider-supports-unbuilt',
  practice: 'provider-supports-unbuilt',
  promote: 'provider-supports-unbuilt',
  bigHook: 'provider-supports-unbuilt',
};
const NO_CEREMONY: Record<CeremonyStep, CeremonySupport> = {
  stage: 'none', practice: 'none', promote: 'none', bigHook: 'none',
};

/**
 * The builtin concrete targets. Two Lambda targets share one adapter
 * and capability profile because the ingress is part of the
 * materialization: a Function URL honors the 15min function ceiling,
 * API Gateway cuts requests at its 30s ingress ceiling.
 */
export const DEPLOYMENT_TARGETS: readonly DeploymentTarget[] = Object.freeze([
  freezeTarget({
    id: 'cloudflare-workers',
    label: 'Cloudflare Workers',
    provider: 'cloudflare',
    kind: 'function',
    capabilityProfile: 'cloudflare-workers',
    entry: 'export default app',
    packaging: 'script bundle uploaded as a Worker version',
    coldStart: 'isolate start; usually small, never zero-guaranteed',
    ceremony: { stage: 'built', practice: 'built', promote: 'built', bigHook: 'built' },
    state: ['durable-kv', 'durable-sql', 'object-storage'],
    limits: {
      maxPayloadBytes: null,
      httpIngressMaxRequestMs: null,
      notes: [
        'payload and CPU-time limits are plan-dependent; no single cap is declared',
        'practice is an existence/deployability check, not preview-URL rehearsal (cloud-management.design §6)',
      ],
    },
    pendingTruths: [31],
    factsDeclaredAt: FACTS_DECLARED_AT,
  }),
  freezeTarget({
    id: 'fastly-compute',
    label: 'Fastly Compute',
    provider: 'fastly',
    kind: 'function',
    capabilityProfile: null,
    entry: "serveFastly(app) from 'endgo/adapters/fastly'",
    packaging: 'Wasm package as a service version',
    coldStart: 'isolate start; unverified in this repo',
    ceremony: { ...UNBUILT_CEREMONY },
    state: [],
    limits: {
      maxPayloadBytes: null,
      httpIngressMaxRequestMs: null,
      notes: ['no fastly-compute capability profile exists yet; compatibility fails closed'],
    },
    pendingTruths: [],
    factsDeclaredAt: FACTS_DECLARED_AT,
  }),
  freezeTarget({
    id: 'aws-lambda-function-url',
    label: 'AWS Lambda + Function URL',
    provider: 'aws',
    kind: 'function',
    capabilityProfile: 'aws-lambda',
    entry: "export const handler = lambdaHandler(app) from 'endgo/adapters/lambda'",
    packaging: 'zip archive or container image (still the function kind)',
    coldStart: 'real init cold start; provisioned concurrency is an operator choice',
    ceremony: { ...UNBUILT_CEREMONY },
    state: ['ephemeral-filesystem'],
    limits: {
      maxPayloadBytes: 6 * MIB,
      httpIngressMaxRequestMs: null,
      notes: [
        '6 MiB sync-invoke payload ceiling; buffered adapter, no response streaming',
        'no WebSocket on this ingress (API Gateway WebSocket API is a different event shape)',
      ],
    },
    pendingTruths: [33, 34],
    factsDeclaredAt: FACTS_DECLARED_AT,
  }),
  freezeTarget({
    id: 'aws-lambda-api-gateway',
    label: 'AWS Lambda + API Gateway HTTP API',
    provider: 'aws',
    kind: 'function',
    capabilityProfile: 'aws-lambda',
    entry: "export const handler = lambdaHandler(app) from 'endgo/adapters/lambda'",
    packaging: 'zip archive or container image (still the function kind)',
    coldStart: 'real init cold start; provisioned concurrency is an operator choice',
    ceremony: { ...UNBUILT_CEREMONY },
    state: ['ephemeral-filesystem'],
    limits: {
      maxPayloadBytes: 6 * MIB,
      httpIngressMaxRequestMs: 30_000,
      notes: [
        'API Gateway ingress ceiling 30s in front of the 15min function ceiling',
        '6 MiB Lambda payload ceiling binds below the API Gateway payload limit',
        'REST API (payload format 1.0) events are accepted by the adapter but are not a declared target',
      ],
    },
    pendingTruths: [33, 34],
    factsDeclaredAt: FACTS_DECLARED_AT,
  }),
  freezeTarget({
    id: 'aws-ecs-alb',
    label: 'AWS ECS + Application Load Balancer',
    provider: 'aws',
    kind: 'container',
    capabilityProfile: 'aws-ecs-alb',
    entry: 'process listening on the task port (examples/container/)',
    packaging: 'OCI image in ECR; task definition revisions',
    coldStart: 'no scale-to-zero in this profile; task start is minutes-scale when scaling',
    ceremony: { ...UNBUILT_CEREMONY },
    state: ['ephemeral-filesystem'],
    limits: {
      maxPayloadBytes: null,
      httpIngressMaxRequestMs: null,
      notes: ['ALB idle timeout bounds long-lived connections; no request cap declared'],
    },
    pendingTruths: [33],
    factsDeclaredAt: FACTS_DECLARED_AT,
  }),
  freezeTarget({
    id: 'gcp-cloud-run',
    label: 'GCP Cloud Run',
    provider: 'gcp',
    kind: 'container',
    capabilityProfile: 'gcp-cloud-run',
    entry: 'process listening on $PORT (default 8080; examples/container/)',
    packaging: 'OCI image in Artifact Registry; revisions with traffic splits',
    coldStart: 'scale-from-zero: image pull + process boot on the first request',
    ceremony: { ...UNBUILT_CEREMONY },
    state: ['ephemeral-filesystem'],
    limits: {
      maxPayloadBytes: 32 * MIB,
      httpIngressMaxRequestMs: null,
      notes: ['32 MiB declared request payload ceiling; 60min request ceiling is in the manifest'],
    },
    pendingTruths: [32, 35],
    factsDeclaredAt: FACTS_DECLARED_AT,
  }),
  freezeTarget({
    id: 'azure-container-apps',
    label: 'Azure Container Apps',
    provider: 'azure',
    kind: 'container',
    capabilityProfile: 'azure-container-apps',
    entry: 'process listening on the target port (examples/container/)',
    packaging: 'OCI image in Azure Container Registry; revisions with traffic weights',
    coldStart: 'scale-from-zero cold start (image pull + boot)',
    ceremony: { ...UNBUILT_CEREMONY },
    state: ['ephemeral-filesystem'],
    limits: {
      maxPayloadBytes: null,
      httpIngressMaxRequestMs: null,
      notes: [
        'payload ceiling not declared; operator verifies',
        '240s ingress request ceiling is in the manifest',
      ],
    },
    pendingTruths: [36],
    factsDeclaredAt: FACTS_DECLARED_AT,
  }),
  freezeTarget({
    id: 'bun',
    label: 'Bun (local process)',
    provider: 'local',
    kind: 'local-process',
    capabilityProfile: 'bun',
    entry: "serveBun(app, { port }) from 'endgo/adapters/bun'",
    packaging: 'files on a machine the operator runs',
    coldStart: 'none; the process is already running',
    ceremony: { ...NO_CEREMONY },
    state: ['ephemeral-filesystem', 'local-filesystem'],
    limits: { maxPayloadBytes: null, httpIngressMaxRequestMs: null, notes: [] },
    pendingTruths: [],
    factsDeclaredAt: FACTS_DECLARED_AT,
  }),
  freezeTarget({
    id: 'node',
    label: 'Node (local process)',
    provider: 'local',
    kind: 'local-process',
    capabilityProfile: 'node',
    entry: "serveNode(app, { port }) from 'endgo/adapters/node'",
    packaging: 'files on a machine the operator runs',
    coldStart: 'none; the process is already running',
    ceremony: { ...NO_CEREMONY },
    state: ['ephemeral-filesystem', 'local-filesystem'],
    limits: { maxPayloadBytes: null, httpIngressMaxRequestMs: null, notes: ['no WebSocket shell on Node yet'] },
    pendingTruths: [],
    factsDeclaredAt: FACTS_DECLARED_AT,
  }),
  freezeTarget({
    id: 'deno',
    label: 'Deno (local process)',
    provider: 'local',
    kind: 'local-process',
    capabilityProfile: 'deno',
    entry: "serveDeno(app, { port }) from 'endgo/adapters/deno'",
    packaging: 'files on a machine the operator runs',
    coldStart: 'none; the process is already running',
    ceremony: { ...NO_CEREMONY },
    state: ['ephemeral-filesystem', 'local-filesystem'],
    limits: { maxPayloadBytes: null, httpIngressMaxRequestMs: null, notes: [] },
    pendingTruths: [],
    factsDeclaredAt: FACTS_DECLARED_AT,
  }),
]);

export const DEPLOYMENT_TARGET_IDS: readonly string[] = Object.freeze(
  DEPLOYMENT_TARGETS.map((t) => t.id),
);

// ---------------------------------------------------------------------------
// Errors and results
// ---------------------------------------------------------------------------

export interface DeploymentCompatibilityFailure {
  /** The unmet requirement, named (Call 9 manifesting the intention). */
  readonly requirement: string;
  readonly detail: string;
  /** The remedy: another kind/target, the pending truth, or the fix. */
  readonly guidance: string;
}

export class DeploymentTargetError extends Error {
  readonly code: string;
  readonly failures: readonly DeploymentCompatibilityFailure[];
  constructor(
    code: string,
    message: string,
    failures: readonly DeploymentCompatibilityFailure[] = [],
  ) {
    super(message);
    this.name = 'DeploymentTargetError';
    this.code = code;
    this.failures = failures;
  }
}

export interface DeploymentCompatibility {
  readonly ok: boolean;
  readonly target: DeploymentTarget | null;
  /** `builtin` facts, or `caller-asserted` for a supplied descriptor
   *  (which still cannot widen past its capability profile). */
  readonly targetSource: 'builtin' | 'caller-asserted' | null;
  readonly manifest: CapabilityManifest | null;
  readonly reconciled: ReconciledCapabilities | null;
  readonly failures: readonly DeploymentCompatibilityFailure[];
  readonly decisions: readonly string[];
  readonly notes: readonly string[];
  readonly envNames: readonly string[];
}

/** Look up a builtin target by id; unknown ids fail closed. */
export function deploymentTarget(id: string): DeploymentTarget {
  const found = DEPLOYMENT_TARGETS.find((t) => t.id === id);
  if (!found) {
    throw new DeploymentTargetError(
      'DEPLOYMENT_TARGET_UNKNOWN',
      `unknown deployment target "${id}"; known targets: ${DEPLOYMENT_TARGET_IDS.join(', ')}`,
    );
  }
  return found;
}

// ---------------------------------------------------------------------------
// Shape validation (strict: unknown keys fail, a typo must not
// silently drop a requirement or widen a descriptor)
// ---------------------------------------------------------------------------

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const TARGET_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function failure(
  requirement: string,
  detail: string,
  guidance: string,
): DeploymentCompatibilityFailure {
  return { requirement, detail, guidance };
}

/** Echo a caller-supplied name in a failure only when it is short
 *  printable ASCII; secret-shaped or control-carrying values are
 *  never echoed into errors, ledgers, or logs. */
function safeName(value: unknown): string {
  return typeof value === 'string' && /^[\x21-\x7e]{1,64}$/.test(value)
    ? `"${value}"`
    : '(value not echoed)';
}

function validateEnvNames(
  value: unknown,
  field: string,
  failures: DeploymentCompatibilityFailure[],
): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) {
    failures.push(failure(field, `${field} must be an array of environment variable names`,
      'pass names only, e.g. ["DATABASE_URL"]; values are injected by the platform at run time'));
    return [];
  }
  const names: string[] = [];
  for (const entry of [...value]) {
    if (typeof entry !== 'string' || !ENV_NAME.test(entry)) {
      failures.push(failure(field,
        `${field} entry is not an environment variable name (value not echoed)`,
        'names only, matching [A-Za-z_][A-Za-z0-9_]*; a NAME=value entry would carry a secret value into the intention/descriptor'));
      continue;
    }
    if (names.includes(entry)) {
      failures.push(failure(field, `${field} lists ${entry} twice`, 'list each name once'));
      continue;
    }
    names.push(entry);
  }
  return names;
}

interface ValidatedIntent {
  service: string;
  endpoints: EndpointRequirements[];
  state: StateOffering[];
  ceremony: Partial<Record<CeremonyStep, boolean>>;
  envNames: string[];
  maxPayloadBytes: number | undefined;
  requireScaleToZero: boolean;
}

function validateIntent(
  input: unknown,
  failures: DeploymentCompatibilityFailure[],
): ValidatedIntent | null {
  if (!isRecord(input)) {
    failures.push(failure('intent', 'deployment intent must be an object',
      'declare { service, endpoints, state, ceremony, envNames, maxPayloadBytes, requireScaleToZero }'));
    return null;
  }
  const known = ['service', 'endpoints', 'state', 'ceremony', 'envNames', 'maxPayloadBytes', 'requireScaleToZero'];
  for (const key of Object.keys(input)) {
    if (!known.includes(key)) {
      failures.push(failure('intent', `intent names unknown field ${safeName(key)}`,
        `known fields: ${known.join(', ')}; an unknown field is refused so a typo cannot silently drop a requirement`));
    }
  }
  // Snapshot every field once: a getter that answers differently on
  // re-read must not validate one intention and check another.
  const serviceRaw = input.service;
  const endpointsRaw = input.endpoints;
  const stateRaw = input.state;
  const ceremonyRaw = input.ceremony;
  const envNamesRaw = input.envNames;
  const maxPayloadRaw = input.maxPayloadBytes;
  const requireScaleRaw = input.requireScaleToZero;
  let service = '';
  if (typeof serviceRaw !== 'string' || !SERVICE_NAME.test(serviceRaw)) {
    failures.push(failure('service', 'intent.service must be a service name ([A-Za-z0-9][A-Za-z0-9._-]*)',
      'name the service once; provider-specific naming is the adapter\u2019s job'));
  } else {
    service = serviceRaw;
  }

  const endpoints: EndpointRequirements[] = [];
  if (endpointsRaw !== undefined) {
    if (!Array.isArray(endpointsRaw)) {
      failures.push(failure('endpoints', 'intent.endpoints must be an array of endpoint requirements',
        'use the capability manifest shape: [{ endpoint, require, grpc, maxRequestMs }]'));
    } else {
      const seen = new Set<string>();
      for (const raw of [...endpointsRaw]) {
        if (!isRecord(raw)) {
          failures.push(failure('endpoints', 'each endpoint requirement must be an object',
            'name the endpoint the requirement belongs to, e.g. "/chat"'));
          continue;
        }
        const endpointName = raw.endpoint;
        const requireRaw = raw.require;
        const grpcRaw = raw.grpc;
        const maxRequestRaw = raw.maxRequestMs;
        if (typeof endpointName !== 'string' || endpointName.length === 0
            || endpointName.length > 256 || /[\s\u0000-\u001f\u007f]/.test(endpointName)) {
          failures.push(failure('endpoints',
            'each endpoint requirement needs a printable endpoint name up to 256 chars (value not echoed)',
            'name the endpoint the requirement belongs to, e.g. "/chat"'));
          continue;
        }
        for (const key of Object.keys(raw)) {
          if (!['endpoint', 'require', 'grpc', 'maxRequestMs'].includes(key)) {
            failures.push(failure(`endpoint ${endpointName}`,
              `endpoint ${endpointName} names unknown field ${safeName(key)}`,
              'known fields: endpoint, require, grpc, maxRequestMs'));
          }
        }
        if (seen.has(endpointName)) {
          failures.push(failure(`endpoint ${endpointName}`,
            `endpoint ${endpointName} is declared twice`,
            'merge its requirements into one entry'));
          continue;
        }
        seen.add(endpointName);
        if (requireRaw !== undefined
            && (!Array.isArray(requireRaw) || requireRaw.some((c) => typeof c !== 'string'))) {
          failures.push(failure(`endpoint ${endpointName}`,
            `endpoint ${endpointName} require must be an array of capability names`,
            'capability names are checked against the manifest during reconciliation'));
          continue;
        }
        if (maxRequestRaw !== undefined
            && (typeof maxRequestRaw !== 'number'
              || !Number.isFinite(maxRequestRaw) || maxRequestRaw <= 0)) {
          failures.push(failure(`endpoint ${endpointName} maxRequestMs`,
            `endpoint ${endpointName} maxRequestMs must be a finite positive number (value not echoed)`,
            'declare the longest request the endpoint must serve, in milliseconds'));
          continue;
        }
        if (grpcRaw !== undefined) {
          const modes = ['native', 'grpc-web', 'connect'];
          const grpcOk = isRecord(grpcRaw)
            && Object.keys(grpcRaw).every((k) => ['require', 'prefer', 'fallback'].includes(k))
            && (('require' in grpcRaw && modes.includes(grpcRaw.require as string)
                  && !('prefer' in grpcRaw) && !('fallback' in grpcRaw))
              || (modes.includes(grpcRaw.prefer as string)
                  && modes.includes(grpcRaw.fallback as string)
                  && !('require' in grpcRaw)));
          if (!grpcOk) {
            failures.push(failure(`endpoint ${endpointName} grpc`,
              `endpoint ${endpointName} grpc must be { require } or { prefer, fallback } with modes native | grpc-web | connect`,
              'grpc modes are checked against the manifest during reconciliation'));
            continue;
          }
        }
        endpoints.push({
          endpoint: endpointName,
          ...(requireRaw !== undefined ? { require: [...(requireRaw as string[])] as EndpointRequirements['require'] } : {}),
          ...(grpcRaw !== undefined ? { grpc: { ...(grpcRaw as Record<string, unknown>) } as EndpointRequirements['grpc'] } : {}),
          ...(maxRequestRaw !== undefined ? { maxRequestMs: maxRequestRaw as number } : {}),
        });
      }
    }
  }

  const state: StateOffering[] = [];
  if (stateRaw !== undefined) {
    if (!Array.isArray(stateRaw)) {
      failures.push(failure('state', 'intent.state must be an array of state offerings',
        `known offerings: ${STATE_OFFERINGS.join(', ')}`));
    } else {
      for (const entry of [...stateRaw]) {
        if (typeof entry !== 'string' || !STATE_OFFERINGS.includes(entry as StateOffering)) {
          failures.push(failure('state', 'intent.state names an unknown offering (value not echoed)',
            `known offerings: ${STATE_OFFERINGS.join(', ')}`));
        } else if (state.includes(entry as StateOffering)) {
          failures.push(failure('state', `intent.state lists ${entry} twice`, 'list each offering once'));
        } else {
          state.push(entry as StateOffering);
        }
      }
    }
  }

  const ceremony: Partial<Record<CeremonyStep, boolean>> = {};
  if (ceremonyRaw !== undefined) {
    if (!isRecord(ceremonyRaw)) {
      failures.push(failure('ceremony', 'intent.ceremony must be an object of required steps',
        `steps: ${CEREMONY_STEPS.join(', ')}`));
    } else {
      for (const [key, value] of Object.entries(ceremonyRaw)) {
        if (!CEREMONY_STEPS.includes(key as CeremonyStep)) {
          failures.push(failure('ceremony', `intent.ceremony names unknown step ${safeName(key)}`,
            `steps: ${CEREMONY_STEPS.join(', ')}`));
        } else if (typeof value !== 'boolean') {
          failures.push(failure('ceremony', `intent.ceremony.${key} must be boolean`,
            'true = the intention requires this ceremony step on the target'));
        } else {
          ceremony[key as CeremonyStep] = value;
        }
      }
    }
  }

  const envNames = validateEnvNames(envNamesRaw, 'envNames', failures);

  let maxPayloadBytes: number | undefined;
  if (maxPayloadRaw !== undefined) {
    if (typeof maxPayloadRaw !== 'number'
        || !Number.isSafeInteger(maxPayloadRaw) || maxPayloadRaw <= 0) {
      failures.push(failure('maxPayloadBytes',
        'intent.maxPayloadBytes must be a positive integer (value not echoed)',
        'declare the largest payload the service must carry, in bytes'));
    } else {
      maxPayloadBytes = maxPayloadRaw;
    }
  }

  let requireScaleToZero = false;
  if (requireScaleRaw !== undefined) {
    if (typeof requireScaleRaw !== 'boolean') {
      failures.push(failure('requireScaleToZero', 'intent.requireScaleToZero must be boolean',
        'true = the target must scale to zero when idle'));
    } else {
      requireScaleToZero = requireScaleRaw;
    }
  }

  return { service, endpoints, state, ceremony, envNames, maxPayloadBytes, requireScaleToZero };
}

const PROFILE_PROVIDER: Record<string, DeploymentProviderId> = {
  'cloudflare-workers': 'cloudflare',
  'aws-lambda': 'aws',
  'aws-ecs-alb': 'aws',
  'gcp-cloud-run': 'gcp',
  'azure-container-apps': 'azure',
  bun: 'local',
  node: 'local',
  deno: 'local',
};

const PROFILE_KIND: Record<string, MaterializationKind> = {
  'cloudflare-workers': 'function',
  'aws-lambda': 'function',
  'aws-ecs-alb': 'container',
  'gcp-cloud-run': 'container',
  'azure-container-apps': 'container',
  bun: 'local-process',
  node: 'local-process',
  deno: 'local-process',
};

function validateTargetDescriptor(
  input: unknown,
  failures: DeploymentCompatibilityFailure[],
): DeploymentTarget | null {
  if (!isRecord(input)) {
    failures.push(failure('target', 'deployment target must be a builtin target id or a descriptor object',
      `known targets: ${DEPLOYMENT_TARGET_IDS.join(', ')}`));
    return null;
  }
  const known = ['id', 'label', 'provider', 'kind', 'capabilityProfile', 'entry',
    'packaging', 'coldStart', 'ceremony', 'state', 'limits', 'pendingTruths', 'factsDeclaredAt'];
  for (const key of Object.keys(input)) {
    if (!known.includes(key)) {
      failures.push(failure('target', `target descriptor names unknown field ${safeName(key)}`,
        `known fields: ${known.join(', ')}`));
    }
  }
  // Snapshot every field exactly once (nested objects and arrays
  // copied): the facts validated are the facts checked, even if the
  // caller's object answers differently on re-read or mutates later.
  const ceremonyRaw = input.ceremony;
  const limitsRaw = input.limits;
  const snap = {
    id: input.id,
    label: input.label,
    provider: input.provider,
    kind: input.kind,
    capabilityProfile: input.capabilityProfile,
    entry: input.entry,
    packaging: input.packaging,
    coldStart: input.coldStart,
    ceremony: isRecord(ceremonyRaw) ? { ...ceremonyRaw } : ceremonyRaw,
    state: Array.isArray(input.state) ? [...input.state] : input.state,
    limits: isRecord(limitsRaw)
      ? {
          maxPayloadBytes: limitsRaw.maxPayloadBytes,
          httpIngressMaxRequestMs: limitsRaw.httpIngressMaxRequestMs,
          notes: Array.isArray(limitsRaw.notes) ? [...limitsRaw.notes] : limitsRaw.notes,
          extraKeys: Object.keys(limitsRaw).filter(
            (k) => !['maxPayloadBytes', 'httpIngressMaxRequestMs', 'notes'].includes(k),
          ),
        }
      : limitsRaw,
    pendingTruths: Array.isArray(input.pendingTruths)
      ? [...input.pendingTruths] : input.pendingTruths,
    factsDeclaredAt: input.factsDeclaredAt,
  };
  const bad = (detail: string, guidance: string) => {
    failures.push(failure('target', detail, guidance));
  };
  if (typeof snap.id !== 'string' || !TARGET_ID.test(snap.id)) {
    bad('target.id must be a lowercase slug', 'e.g. "aws-lambda-function-url"');
  }
  for (const field of ['label', 'entry', 'packaging', 'coldStart'] as const) {
    if (typeof snap[field] !== 'string' || (snap[field] as string).length === 0) {
      bad(`target.${field} must be a non-empty string`, 'descriptors state their facts; empty prose hides them');
    }
  }
  if (!['cloudflare', 'aws', 'gcp', 'azure', 'fastly', 'local'].includes(snap.provider as string)) {
    bad(`target.provider ${safeName(snap.provider)} is unknown`,
      'providers: cloudflare, aws, gcp, azure, fastly, local');
  }
  if (!['function', 'container', 'local-process'].includes(snap.kind as string)) {
    bad(`target.kind ${safeName(snap.kind)} is unknown`,
      'materialization kinds: function, container, local-process');
  }
  if (snap.capabilityProfile !== null
      && !(KNOWN_ADAPTERS as readonly string[]).includes(snap.capabilityProfile as string)) {
    bad(`target.capabilityProfile ${safeName(snap.capabilityProfile)} is not a known adapter profile`,
      `known profiles: ${KNOWN_ADAPTERS.join(', ')}; use null when no profile exists yet (fails closed)`);
  } else if (typeof snap.capabilityProfile === 'string'
      && PROFILE_PROVIDER[snap.capabilityProfile] !== snap.provider) {
    // A descriptor may pair a kind with another kind's runtime
    // profile (a container running Bun), but provider/profile
    // incoherence is an impersonation shape, not a materialization.
    bad(
      `target.provider ${safeName(snap.provider)} is incoherent with capabilityProfile ${safeName(snap.capabilityProfile)}`,
      'the profile names the provider whose facts these are; assert the real provider or use the builtin target id',
    );
  }
  if (!isRecord(snap.ceremony)) {
    bad('target.ceremony must state every ceremony step', `steps: ${CEREMONY_STEPS.join(', ')}`);
  } else {
    for (const step of CEREMONY_STEPS) {
      if (!['built', 'provider-supports-unbuilt', 'none'].includes(snap.ceremony[step] as string)) {
        bad(`target.ceremony.${step} must be built | provider-supports-unbuilt | none`,
          'claim only what an endGO adapter drives today');
      }
    }
    for (const key of Object.keys(snap.ceremony)) {
      if (!CEREMONY_STEPS.includes(key as CeremonyStep)) {
        bad(`target.ceremony names unknown step ${safeName(key)}`, `steps: ${CEREMONY_STEPS.join(', ')}`);
      }
    }
  }
  if (!Array.isArray(snap.state)
      || snap.state.some((entry) => !STATE_OFFERINGS.includes(entry as StateOffering))) {
    bad('target.state must list known state offerings', `known offerings: ${STATE_OFFERINGS.join(', ')}`);
  } else if (new Set(snap.state).size !== snap.state.length) {
    bad('target.state lists an offering twice', 'list each offering once');
  }
  if (!isRecord(snap.limits)) {
    bad('target.limits must be an object', 'limits: { maxPayloadBytes, httpIngressMaxRequestMs, notes }');
  } else {
    for (const key of snap.limits.extraKeys as string[]) {
      bad(`target.limits names unknown field ${safeName(key)}`,
        'known fields: maxPayloadBytes, httpIngressMaxRequestMs, notes');
    }
    for (const field of ['maxPayloadBytes', 'httpIngressMaxRequestMs'] as const) {
      const v = snap.limits[field];
      if (v !== null && (typeof v !== 'number' || !Number.isSafeInteger(v) || v <= 0)) {
        bad(`target.limits.${field} must be null or a positive integer`,
          'null = no single declared cap (operator verifies), never a guess');
      }
    }
    if (!Array.isArray(snap.limits.notes)
        || snap.limits.notes.some((n) => typeof n !== 'string')) {
      bad('target.limits.notes must be an array of strings', 'state the limit honestly in prose');
    }
  }
  if (!Array.isArray(snap.pendingTruths)
      || snap.pendingTruths.some((n) => typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0)) {
    bad('target.pendingTruths must be an array of pending-truth numbers',
      'point at the failing tests that would build/verify this target live');
  } else if (new Set(snap.pendingTruths).size !== snap.pendingTruths.length) {
    bad('target.pendingTruths lists a truth twice', 'list each pending truth once');
  }
  if (typeof snap.factsDeclaredAt !== 'string' || !DATE.test(snap.factsDeclaredAt)
      || Number.isNaN(Date.parse(`${snap.factsDeclaredAt}T00:00:00Z`))
      || new Date(`${snap.factsDeclaredAt}T00:00:00Z`).toISOString().slice(0, 10) !== snap.factsDeclaredAt) {
    bad('target.factsDeclaredAt must be a real YYYY-MM-DD date', 'declared facts carry their date');
  }
  if (failures.length > 0) return null;
  const limits = snap.limits as {
    maxPayloadBytes: number | null;
    httpIngressMaxRequestMs: number | null;
    notes: string[];
  };
  return freezeTarget({
    id: snap.id as string,
    label: snap.label as string,
    provider: snap.provider as DeploymentProviderId,
    kind: snap.kind as MaterializationKind,
    capabilityProfile: snap.capabilityProfile as string | null,
    entry: snap.entry as string,
    packaging: snap.packaging as string,
    coldStart: snap.coldStart as string,
    ceremony: snap.ceremony as Record<CeremonyStep, CeremonySupport>,
    state: snap.state as StateOffering[],
    limits: {
      maxPayloadBytes: limits.maxPayloadBytes,
      httpIngressMaxRequestMs: limits.httpIngressMaxRequestMs,
      notes: limits.notes,
    },
    pendingTruths: snap.pendingTruths as number[],
    factsDeclaredAt: snap.factsDeclaredAt as string,
  });
}

// ---------------------------------------------------------------------------
// Compatibility check
// ---------------------------------------------------------------------------

function targetsProviding(predicate: (t: DeploymentTarget) => boolean): string {
  const ids = DEPLOYMENT_TARGETS.filter(predicate).map((t) => t.id);
  return ids.length > 0 ? ids.join(', ') : 'no builtin target';
}

function capabilityGuidance(capability: string): string {
  if (capability === 'maxRequestMs') {
    const providers = targetsProviding((t) => t.capabilityProfile !== null
      && declaredManifest(t.capabilityProfile).execution.maxRequestMs === null);
    return `choose a target with a higher or undeclared request-duration ceiling (${providers}), or shorten the endpoint`;
  }
  const providers = targetsProviding((t) => {
    if (t.capabilityProfile === null) return false;
    try {
      const m = declaredManifest(t.capabilityProfile);
      switch (capability) {
        case 'websocket': return m.transports.websocket.support !== 'none';
        case 'grpc': return m.transports.grpc.support !== 'none';
        case 'tcp': return m.transports.tcp !== 'none';
        case 'udp': return m.transports.udp !== 'none';
        case 'http1': return m.transports.http1 !== 'none';
        case 'http2': return m.transports.http2 !== 'none';
        case 'http3': return m.transports.http3 !== 'none';
        case 'backgroundAfterResponse': return m.execution.backgroundAfterResponse;
        default: return m.features[capability as keyof CapabilityManifest['features']] === true;
      }
    } catch {
      return false;
    }
  });
  return `choose a target that provides ${capability} (${providers}), or drop the requirement from the intention`;
}

/**
 * Reconcile an intention against a concrete target. Collects every
 * unmet requirement with guidance; `ok` only when the target honors
 * the whole intention. Operator config can only narrow, exactly as
 * at boot.
 */
export function checkDeploymentCompatibility(
  intentInput: DeploymentIntent,
  targetInput: string | DeploymentTarget,
  operator: OperatorConfig = {},
): DeploymentCompatibility {
  const failures: DeploymentCompatibilityFailure[] = [];
  const decisions: string[] = [];
  const notes: string[] = [];

  const intent = validateIntent(intentInput, failures);

  // Operator config shape is validated here, not trusted: a typo'd
  // key must not silently drop a narrowing (and null must be a
  // failure result, not a raw TypeError).
  const operatorRaw: unknown = operator;
  if (operatorRaw !== undefined && !isRecord(operatorRaw)) {
    failures.push(failure('operator', 'operator config must be an object',
      'operator config narrows only: { transports, capabilities, bindings }'));
  } else if (isRecord(operatorRaw)) {
    for (const key of Object.keys(operatorRaw)) {
      if (!['transports', 'capabilities', 'bindings'].includes(key)) {
        failures.push(failure('operator', `operator config names unknown field ${safeName(key)}`,
          'known fields: transports, capabilities, bindings; an unknown field is refused so a typo cannot silently drop a narrowing'));
      }
    }
    const caps = operatorRaw.capabilities;
    if (caps !== undefined && (!isRecord(caps)
        || Object.values(caps).some((v) => v !== 'off' && v !== 'on'))) {
      failures.push(failure('operator', 'operator capabilities must map capability names to "off" or "on"',
        'operator config narrows only; it cannot assert a capability into existence'));
    }
    const transports = operatorRaw.transports;
    if (transports !== undefined && (!Array.isArray(transports)
        || transports.some((t) => typeof t !== 'string'))) {
      failures.push(failure('operator', 'operator transports must be an array of transport names',
        'known transports are checked during reconciliation'));
    }
    const bindings = operatorRaw.bindings;
    if (bindings !== undefined && (!isRecord(bindings)
        || Object.values(bindings).some((v) => typeof v !== 'string'))) {
      failures.push(failure('operator', 'operator bindings must map names to strings',
        'binding values are operator configuration, never intention'));
    }
  }

  let target: DeploymentTarget | null = null;
  let targetSource: DeploymentCompatibility['targetSource'] = null;
  if (typeof targetInput === 'string') {
    const found = DEPLOYMENT_TARGETS.find((t) => t.id === targetInput);
    if (found) {
      target = found;
      targetSource = 'builtin';
    } else {
      failures.push(failure('target', `unknown deployment target "${targetInput}"`,
        `known targets: ${DEPLOYMENT_TARGET_IDS.join(', ')}`));
    }
  } else {
    const before = failures.length;
    target = validateTargetDescriptor(targetInput, failures);
    if (target && failures.length === before) {
      const builtin = DEPLOYMENT_TARGETS.find((t) => t.id === target?.id);
      if (builtin && JSON.stringify(builtin) !== JSON.stringify(target)) {
        // A caller descriptor may assert its own facts under its own
        // id, but it may not borrow a builtin id with widened facts.
        failures.push(failure('target',
          `caller-asserted descriptor reuses builtin target id "${target.id}" with different facts`,
          'use the builtin id for the builtin facts, or assert custom facts under a distinct id (labelled caller-asserted)'));
        target = null;
      } else if (builtin) {
        target = builtin;
        targetSource = 'builtin';
      } else {
        targetSource = 'caller-asserted';
      }
    }
  }

  if (!intent || !target) {
    return {
      ok: false, target, targetSource, manifest: null, reconciled: null,
      failures, decisions, notes, envNames: intent?.envNames ?? [],
    };
  }

  notes.push(`${target.label} (${target.kind}): entry ${target.entry}; packaging ${target.packaging}`);
  notes.push(`cold start: ${target.coldStart}`);
  notes.push(...target.limits.notes);
  if (target.pendingTruths.length > 0) {
    notes.push(
      `declared facts ${target.factsDeclaredAt}, unverified-live; pending truths ${target.pendingTruths.join(', ')} carry live verification`,
    );
  }
  if (targetSource === 'caller-asserted') {
    notes.push('target descriptor is caller-asserted; capability truth still comes from its manifest profile');
    if (target.capabilityProfile !== null
        && PROFILE_KIND[target.capabilityProfile] !== target.kind) {
      notes.push(
        `caller-asserted descriptor pairs ${target.kind} kind with the ${target.capabilityProfile} profile (${PROFILE_KIND[target.capabilityProfile]} kind); ceremony/state/limits are asserted facts, not builtin ones`,
      );
    }
  }

  // Capability reconciliation, per endpoint so every unmet endpoint
  // is named, through the same code path as boot reconciliation.
  let manifest: CapabilityManifest | null = null;
  let reconciled: ReconciledCapabilities | null = null;
  if (target.capabilityProfile === null) {
    failures.push(failure('capability profile',
      `target ${target.id} has no capability profile yet, so endpoint requirements cannot be reconciled`,
      'add a declaredManifest profile for this target first, or choose a target with one; guessing a profile would silently widen claims'));
  } else {
    manifest = declaredManifest(target.capabilityProfile);
    const enabled = new Set<string>();
    const grpcModeEntries = new Map<string, string>();
    const seenDetails = new Set<string>();
    const reconcileOne = (reqs: readonly EndpointRequirements[]) => {
      try {
        const r = reconcileCapabilities(reqs, manifest as CapabilityManifest,
          isRecord(operatorRaw) ? operator : {});
        for (const cap of r.enabled) enabled.add(cap);
        for (const [ep, mode] of Object.entries(r.grpcModes)) grpcModeEntries.set(ep, mode);
        decisions.push(...r.decisions);
        reconciled = r;
      } catch (err) {
        if (err instanceof CapabilityError) {
          if (!seenDetails.has(err.message)) {
            seenDetails.add(err.message);
            failures.push(failure(
              err.endpoint ? `endpoint ${err.endpoint} ${err.capability}` : err.capability,
              err.message,
              err.layer === 'operator'
                ? 'operator config narrows only; widen the intention or the target, not the env'
                : capabilityGuidance(err.capability),
            ));
          }
        } else {
          throw err;
        }
      }
    };
    if (intent.endpoints.length === 0) reconcileOne([]);
    for (const req of intent.endpoints) reconcileOne([req]);
    if (reconciled) {
      const grpcModes = Object.fromEntries(grpcModeEntries);
      const distinct = [...new Set(Object.values(grpcModes))];
      reconciled = {
        ...(reconciled as ReconciledCapabilities),
        enabled: [...enabled] as ReconciledCapabilities['enabled'],
        grpcModes: grpcModes as ReconciledCapabilities['grpcModes'],
        grpcMode: (distinct.length === 1 ? distinct[0] : null) as ReconciledCapabilities['grpcMode'],
        decisions: [...decisions],
      };
    }
  }

  // Ingress duration ceiling (descriptor-owned, manifest does not
  // know about the ingress in front of the execution).
  if (target.limits.httpIngressMaxRequestMs !== null) {
    for (const req of intent.endpoints) {
      if (req.maxRequestMs !== undefined
          && req.maxRequestMs > target.limits.httpIngressMaxRequestMs) {
        failures.push(failure(
          `endpoint ${req.endpoint} maxRequestMs`,
          `endpoint ${req.endpoint} needs ${req.maxRequestMs}ms requests, but ${target.id} ingress cuts requests at ${target.limits.httpIngressMaxRequestMs}ms`,
          target.id === 'aws-lambda-api-gateway'
            ? 'use aws-lambda-function-url (honors the 15min function ceiling), a container target, or shorten the endpoint'
            : 'choose a target whose ingress honors the duration, or shorten the endpoint',
        ));
      }
    }
  }

  for (const need of intent.state) {
    if (!target.state.includes(need)) {
      failures.push(failure(`state ${need}`,
        `intention requires ${need}, which ${target.id} does not offer (offers: ${target.state.join(', ') || 'none'})`,
        `choose a target offering ${need} (${targetsProviding((t) => t.state.includes(need))}), or bind an external service explicitly and drop the requirement`));
    }
  }

  for (const step of CEREMONY_STEPS) {
    if (intent.ceremony[step] !== true) continue;
    const support = target.ceremony[step];
    if (support === 'built') continue;
    failures.push(failure(`ceremony ${step}`,
      support === 'none'
        ? `intention requires ceremony step ${step}, which ${target.id} does not have (restart is the deploy)`
        : `intention requires ceremony step ${step} on ${target.id}; the provider supports it but no endGO adapter drives it yet`,
      support === 'none'
        ? `choose a target with a built ceremony (${targetsProviding((t) => t.ceremony[step] === 'built')}), or drop the requirement`
        : `pending truths ${target.pendingTruths.join(', ') || '(none numbered)'} build/verify this provider adapter; until then choose a built-ceremony target (${targetsProviding((t) => t.ceremony[step] === 'built')}) or drop the requirement`));
  }

  if (intent.maxPayloadBytes !== undefined
      && target.limits.maxPayloadBytes !== null
      && intent.maxPayloadBytes > target.limits.maxPayloadBytes) {
    failures.push(failure('maxPayloadBytes',
      `intention must carry ${intent.maxPayloadBytes}-byte payloads, but ${target.id} caps payloads at ${target.limits.maxPayloadBytes} bytes`,
      `choose a target with a higher or undeclared payload ceiling (${targetsProviding((t) => t.limits.maxPayloadBytes === null || (t.limits.maxPayloadBytes as number) >= (intent.maxPayloadBytes as number))}), or shrink the payload`));
  }

  if (intent.requireScaleToZero && manifest && !manifest.execution.scaleToZero) {
    failures.push(failure('scale-to-zero',
      `intention requires scale-to-zero, which ${target.id} does not do`,
      `choose a scale-to-zero target (${targetsProviding((t) => t.capabilityProfile !== null && declaredManifest(t.capabilityProfile).execution.scaleToZero)}), or drop the requirement`));
  }

  return {
    ok: failures.length === 0,
    target,
    targetSource,
    manifest,
    reconciled,
    failures,
    decisions,
    notes,
    envNames: [...intent.envNames],
  };
}

/** Assert form: throws a coded error carrying every failure. */
export function assertDeploymentCompatibility(
  intent: DeploymentIntent,
  target: string | DeploymentTarget,
  operator: OperatorConfig = {},
): DeploymentCompatibility {
  const result = checkDeploymentCompatibility(intent, target, operator);
  if (!result.ok) {
    const summary = result.failures
      .map((f) => `${f.requirement}: ${f.detail} — ${f.guidance}`)
      .join('; ');
    throw new DeploymentTargetError(
      'DEPLOYMENT_TARGET_INCOMPATIBLE',
      `intention does not manifest on ${result.target?.id ?? 'the named target'}: ${summary}`,
      result.failures,
    );
  }
  return result;
}

// ---------------------------------------------------------------------------
// Container target descriptor (packaging seam; no registry client)
// ---------------------------------------------------------------------------

export interface ContainerTarget {
  /** Builtin container target this image is packaged for. */
  readonly targetId: string;
  /** Image reference: [registry/]repository[:tag][@sha256:digest].
   *  Never carries credentials. */
  readonly image: string;
  readonly port: number;
  /** Env NAMES injected by the platform at run time; never values. */
  readonly envNames: readonly string[];
  readonly healthPath: string;
}

const IMAGE_REF =
  /^(?:[a-z0-9]+(?:[.-][a-z0-9]+)*(?::[0-9]+)?\/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:\/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?(?:@sha256:[a-f0-9]{64})?$/;
const HEALTH_PATH = /^\/[A-Za-z0-9._~/-]*$/;

/**
 * Validate a container packaging descriptor. Refuses embedded
 * registry credentials and env values, so a secret cannot ride the
 * descriptor into a ledger, dashboard, or README. Pushing/deploying
 * the image stays documented commands until truths 32/33/35/36.
 */
export function validateContainerTarget(input: ContainerTarget): {
  target: ContainerTarget;
  warnings: string[];
} {
  const failures: DeploymentCompatibilityFailure[] = [];
  const warnings: string[] = [];
  if (!isRecord(input)) {
    throw new DeploymentTargetError('CONTAINER_TARGET_INVALID',
      'container target must be an object { targetId, image, port, envNames, healthPath }');
  }
  for (const key of Object.keys(input)) {
    if (!['targetId', 'image', 'port', 'envNames', 'healthPath'].includes(key)) {
      failures.push(failure('container target', `container target names unknown field ${safeName(key)}`,
        'known fields: targetId, image, port, envNames, healthPath'));
    }
  }
  // Snapshot once: validated values are the returned values.
  const snap = {
    targetId: input.targetId,
    image: input.image,
    port: input.port,
    envNames: input.envNames,
    healthPath: input.healthPath,
  };
  const builtin = typeof snap.targetId === 'string'
    ? DEPLOYMENT_TARGETS.find((t) => t.id === snap.targetId)
    : undefined;
  if (!builtin || builtin.kind !== 'container') {
    failures.push(failure('container targetId',
      `container targetId ${safeName(snap.targetId)} does not name a builtin container target`,
      `container targets: ${DEPLOYMENT_TARGETS.filter((t) => t.kind === 'container').map((t) => t.id).join(', ')}`));
  }
  if (typeof snap.image !== 'string' || snap.image.length === 0 || snap.image.length > 512) {
    failures.push(failure('container image', 'container image must be an image reference string',
      'e.g. "123456789012.dkr.ecr.us-east-1.amazonaws.com/my-service:2027-01-02" or a digest-pinned reference'));
  } else if (snap.image.includes('@') && !/@sha256:[a-f0-9]{64}$/.test(snap.image)) {
    failures.push(failure('container image',
      'container image reference carries an "@" that is not a sha256 digest (embedded credentials?)',
      'registry credentials come from the platform/operator environment, never the image reference'));
  } else if (!IMAGE_REF.test(snap.image)) {
    failures.push(failure('container image',
      'container image is not a valid lowercase image reference (value not echoed)',
      'repository names are lowercase; pin a tag or @sha256: digest'));
  } else if (snap.image.includes('/') && snap.image.split('/')[0].includes(':')
      && (() => {
        const port = Number(snap.image.split('/')[0].split(':')[1]);
        return !Number.isSafeInteger(port) || port < 1 || port > 65535;
      })()) {
    failures.push(failure('container image',
      'container image registry port is out of range (value not echoed)',
      'registry host:port must name a real port 1-65535'));
  } else {
    const hasDigest = snap.image.includes('@sha256:');
    const tag = /:([A-Za-z0-9_][A-Za-z0-9._-]*)$/.exec(
      hasDigest ? snap.image.slice(0, snap.image.indexOf('@')) : snap.image,
    )?.[1];
    if (!hasDigest && (tag === undefined || tag === 'latest')) {
      warnings.push(
        'image reference is unpinned (implicit or explicit :latest); the deployed bytes can change under the same name — pin a tag or digest before production',
      );
    }
  }
  if (typeof snap.port !== 'number' || !Number.isSafeInteger(snap.port)
      || snap.port < 1 || snap.port > 65535) {
    failures.push(failure('container port',
      'container port must be an integer 1-65535 (value not echoed)',
      'the port the process listens on; Cloud Run injects $PORT, the descriptor states the contract'));
  }
  if (snap.envNames === undefined || snap.envNames === null) {
    failures.push(failure('envNames', 'container envNames must be an array of names (possibly empty)',
      'names only; values are injected by the platform at run time'));
  }
  const envNames = validateEnvNames(snap.envNames ?? [], 'envNames', failures);
  if (typeof snap.healthPath !== 'string' || !HEALTH_PATH.test(snap.healthPath)
      || snap.healthPath.includes('//')
      || snap.healthPath.split('/').some((seg) => seg === '.' || seg === '..')) {
    failures.push(failure('container healthPath',
      'container healthPath must be an absolute path without query, fragment, or dot segments (value not echoed)',
      'e.g. "/health"'));
  }
  if (failures.length > 0) {
    throw new DeploymentTargetError(
      'CONTAINER_TARGET_INVALID',
      `container target does not manifest: ${failures.map((f) => `${f.requirement}: ${f.detail} — ${f.guidance}`).join('; ')}`,
      failures,
    );
  }
  return {
    target: Object.freeze({
      targetId: snap.targetId,
      image: snap.image,
      port: snap.port,
      envNames: Object.freeze(envNames),
      healthPath: snap.healthPath,
    }),
    warnings,
  };
}

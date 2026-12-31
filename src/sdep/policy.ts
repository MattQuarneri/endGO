/**
 * SDEP policy — configuration over codification
 * (docs/sdep-canonical.design.md §2).
 *
 * Pure data with shipped defaults. The default values reproduce the
 * behavior SDEP shipped with; they are defaults awaiting ratification,
 * not decisions. Config narrows, never widens: floors/ceilings here
 * (e.g. the 24h idempotency TTL floor) cannot be configured away, and
 * unknown keys are a boot error so a typo in a config file cannot
 * silently fall back to a default. Seams (promoteGuard, authorize,
 * artifactResolver, eventSink, store) are options, not policy.
 */

export interface SdepPolicy {
  readonly deploy: {
    /** DEPLOY straight TO LIVE. Default true (spec-conformant). */
    readonly allowToLive: boolean;
  };
  readonly promote: {
    /** PROMOTE requires the version to be present in STAGE. Default false. */
    readonly requireStaged: boolean;
  };
  readonly dispatch: {
    /**
     * Data-plane `x-sdep-environment: STAGE` header: 'allow' honors it
     * (shipped default, documented behavior), 'deny' ignores it,
     * 'authenticated' honors it only for actors with non-empty scopes.
     * An explicit dispatch() environment option always wins.
     */
    readonly stageHeader: 'allow' | 'deny' | 'authenticated';
  };
  readonly idempotency: {
    /** Replay window. Default 24h; floor 24h (config may only lengthen). */
    readonly ttlMs: number;
  };
  readonly retention: {
    /** Versions kept per service; 0 = unlimited (shipped default). */
    readonly keepVersions: number;
    /** History entries kept per service; 0 = unlimited (shipped default). */
    readonly historyMaxEntries: number;
  };
  readonly guard: {
    /** GUARD_THREAT fires at this fraction of a rule threshold. Default 0.8. */
    readonly threatRatio: number;
    /** Telemetry samples required before guard rules can breach. Default 1. */
    readonly minSamples: number;
  };
  readonly telemetry: {
    /** Cap for the default in-memory telemetry store. Default 100000. */
    readonly maxSamples: number;
  };
  readonly rollback: {
    /**
     * PREVIOUS semantics: 'toggle' (shipped default — rollback swaps
     * current/previous) or 'consume' (PREVIOUS cleared after use, so a
     * second rollback-to-previous cannot drag the pulled version back).
     */
    readonly previousMode: 'toggle' | 'consume';
  };
  readonly webhook: {
    /**
     * Webhook host allowlist. Default [] = any https host (plus http
     * on localhost). Non-empty restricts SUBSCRIBE to these hosts.
     */
    readonly allowedHosts: readonly string[];
  };
}

export interface SdepPolicyInput {
  readonly deploy?: Partial<SdepPolicy['deploy']>;
  readonly promote?: Partial<SdepPolicy['promote']>;
  readonly dispatch?: Partial<SdepPolicy['dispatch']>;
  readonly idempotency?: Partial<SdepPolicy['idempotency']>;
  readonly retention?: Partial<SdepPolicy['retention']>;
  readonly guard?: Partial<SdepPolicy['guard']>;
  readonly telemetry?: Partial<SdepPolicy['telemetry']>;
  readonly rollback?: Partial<SdepPolicy['rollback']>;
  readonly webhook?: Partial<SdepPolicy['webhook']>;
}

/** Shipped defaults — defaults awaiting ratification, not decisions. */
export const DEFAULT_SDEP_POLICY: SdepPolicy = Object.freeze({
  deploy: Object.freeze({ allowToLive: true }),
  promote: Object.freeze({ requireStaged: false }),
  dispatch: Object.freeze({ stageHeader: 'allow' as const }),
  idempotency: Object.freeze({ ttlMs: 24 * 3_600_000 }),
  retention: Object.freeze({ keepVersions: 0, historyMaxEntries: 0 }),
  guard: Object.freeze({ threatRatio: 0.8, minSamples: 1 }),
  telemetry: Object.freeze({ maxSamples: 100_000 }),
  rollback: Object.freeze({ previousMode: 'toggle' as const }),
  webhook: Object.freeze({ allowedHosts: Object.freeze([]) as readonly string[] }),
});

const SECTIONS = Object.keys(DEFAULT_SDEP_POLICY) as Array<keyof SdepPolicy>;

/**
 * Merge a policy input over the shipped defaults. Unknown keys at any
 * level and out-of-range values are boot errors naming the key.
 */
export function resolveSdepPolicy(input: SdepPolicyInput = {}): SdepPolicy {
  const bad = (msg: string): never => {
    throw new Error(`SDEP policy invalid: ${msg}`);
  };
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    bad('policy must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!SECTIONS.includes(key as keyof SdepPolicy)) {
      bad(`unknown policy key ${JSON.stringify(key)} (known: ${SECTIONS.join(', ')})`);
    }
  }
  const merged = {} as Record<string, Record<string, unknown>>;
  for (const section of SECTIONS) {
    const defaults = DEFAULT_SDEP_POLICY[section] as Record<string, unknown>;
    const given = (input[section] ?? {}) as Record<string, unknown>;
    if (given === null || typeof given !== 'object' || Array.isArray(given)) {
      bad(`policy.${section} must be an object`);
    }
    for (const key of Object.keys(given)) {
      // Own keys only: `key in defaults` would accept __proto__ /
      // constructor / toString via the prototype chain.
      if (!Object.keys(defaults).includes(key)) {
        bad(
          `unknown policy key ${JSON.stringify(`${section}.${key}`)} ` +
            `(known: ${Object.keys(defaults).map((k) => `${section}.${k}`).join(', ')})`,
        );
      }
    }
    merged[section] = { ...defaults, ...given };
  }
  const policy = merged as unknown as SdepPolicy;

  const bool = (path: string, value: unknown) => {
    if (typeof value !== 'boolean') bad(`policy.${path} must be a boolean`);
  };
  const intAtLeast = (path: string, value: unknown, min: number) => {
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min) {
      bad(`policy.${path} must be an integer >= ${min}`);
    }
  };
  bool('deploy.allowToLive', policy.deploy.allowToLive);
  bool('promote.requireStaged', policy.promote.requireStaged);
  if (!['allow', 'deny', 'authenticated'].includes(policy.dispatch.stageHeader)) {
    bad(`policy.dispatch.stageHeader must be 'allow', 'deny', or 'authenticated'`);
  }
  if (
    typeof policy.idempotency.ttlMs !== 'number' ||
    !Number.isFinite(policy.idempotency.ttlMs) ||
    policy.idempotency.ttlMs < DEFAULT_SDEP_POLICY.idempotency.ttlMs
  ) {
    bad(
      `policy.idempotency.ttlMs must be >= ${DEFAULT_SDEP_POLICY.idempotency.ttlMs} ` +
        '(24h floor; config may lengthen, never shorten)',
    );
  }
  intAtLeast('retention.keepVersions', policy.retention.keepVersions, 0);
  intAtLeast('retention.historyMaxEntries', policy.retention.historyMaxEntries, 0);
  if (
    typeof policy.guard.threatRatio !== 'number' ||
    !(policy.guard.threatRatio > 0 && policy.guard.threatRatio <= 1)
  ) {
    bad('policy.guard.threatRatio must be within (0, 1]');
  }
  intAtLeast('guard.minSamples', policy.guard.minSamples, 1);
  intAtLeast('telemetry.maxSamples', policy.telemetry.maxSamples, 1);
  if (!['toggle', 'consume'].includes(policy.rollback.previousMode)) {
    bad(`policy.rollback.previousMode must be 'toggle' or 'consume'`);
  }
  if (
    !Array.isArray(policy.webhook.allowedHosts) ||
    policy.webhook.allowedHosts.some((h) => typeof h !== 'string' || h.length === 0)
  ) {
    bad('policy.webhook.allowedHosts must be an array of non-empty host strings');
  }

  // Copy + freeze the one reference-typed value so later mutation of
  // the caller's array cannot widen the resolved policy.
  merged.webhook.allowedHosts = Object.freeze([...policy.webhook.allowedHosts]);
  for (const section of SECTIONS) Object.freeze(merged[section]);
  return Object.freeze(policy);
}

/**
 * SDEP control-plane engine (docs/sdep-canonical.design.md §3):
 * immutable `@timestamp` versions in STAGE/LIVE, the flow controller
 * (IMMEDIATE / ROLLED / DELAYED / weighted ROUTE splits / ROLLBACK),
 * META observability, subscriptions, and data-plane dispatch.
 *
 * State is in-memory behind the plane object (durability is a pending
 * truth); idempotency + audit-history records go through the
 * `SdepStore` seam. Clock, randomness, auth, telemetry, artifact
 * resolution, promote gate, and event sink are injectable. Policy is
 * pure data (`./policy.ts`); the wire pipeline is `./control.ts`.
 */
import { executeEffects as executeCoreEffects, normalizeEffects } from '../effects.js';
import { extractRouteKey } from '../routers/envelope.js';
import type { EnvelopeShape } from '../types.js';
import { streamMessagesToBytes } from '../unified.js';
import { capabilitySummary, type ReconciledCapabilities } from '../capabilities.js';
import {
  InMemoryTelemetryStore,
  MUTATING_COMMANDS,
  SdepError,
  type DeployStatement,
  type DropStatement,
  type Effect,
  type EmitTarget,
  type FlowStrategy,
  type GuardClause,
  type HealthClause,
  type MetaStatement,
  type PromoteStatement,
  type RollbackStatement,
  type RouteStatement,
  type SdepActor,
  type SdepAffinity,
  type SdepChannel,
  type SdepCommand,
  type SdepEnvironment,
  type SdepErrorCode,
  type SdepEvent,
  type SdepEventKind,
  type SdepEventSink,
  type SdepHandler,
  type SdepHandlerBinding,
  type SdepServerContext,
  type SdepSignature,
  type SdepStatement,
  type SdepSubscription,
  type SdepTelemetryStore,
  type SdepTransport,
  type SdepUnifiedEvent,
  type SplitKey,
  type StreamMessage,
  type SubscribeStatement,
} from './parser.js';
import { resolveSdepPolicy, type SdepPolicy, type SdepPolicyInput } from './policy.js';
import { InMemorySdepStore, type SdepHistoryEntry, type SdepStore } from './store.js';

export const SDEP_SIGNATURES: readonly string[] = [
  'REQ_RES',
  'REQ_CTX_RES',
  'ACTOR_PAY_SRV',
  'ACTOR_EVT_SRV',
  'ACTOR_STREAM_BIDI',
];

/** Statements that can bring a version into LIVE (promoteGuard input). */
export type SdepLiveGuardStatement =
  | DeployStatement
  | PromoteStatement
  | RouteStatement
  | RollbackStatement;

export interface SdepOptions {
  readonly vendor?: string;
  readonly runtimes?: readonly string[];
  readonly signatures?: readonly SdepSignature[];
  readonly shapes?: { readonly default: string; readonly supported: readonly string[] };
  readonly contextExtensions?: readonly string[];
  readonly actorPolicies?: readonly string[];
  readonly payloadEncodings?: readonly string[];
  readonly hostInterfaceVersions?: readonly string[];
  /** Injectable clock (ms since epoch). Rolled/delayed progression is lazy + tick(). */
  readonly now?: () => number;
  /** Injectable [0,1) randomness for ROUTE BY RANDOM. */
  readonly random?: () => number;
  readonly telemetry?: SdepTelemetryStore;
  /** Resolve a SOURCE artifact to a handler binding; undefined = unbound. */
  readonly artifactResolver?: (
    source: string,
    stmt: DeployStatement,
  ) => SdepHandlerBinding | SdepHandler | undefined | Promise<SdepHandlerBinding | SdepHandler | undefined>;
  /** Allow DEPLOY of sources with no bound handler (dispatch then 503s). Default false: ARTIFACT_INVALID. */
  readonly allowUnboundArtifacts?: boolean;
  /** Bearer verifier: return the actor, or null/false for UNAUTHORIZED. */
  readonly authorize?: (token: string | null, stmt: SdepStatement) => SdepActor | null | false | Promise<SdepActor | null | false>;
  /** Shared-secret shortcut when no authorize() is supplied. */
  readonly authToken?: string;
  /** Explicitly run the control plane without auth (local dev/tests). */
  readonly allowUnauthenticated?: boolean;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly eventSink?: SdepEventSink;
  readonly logger?: { info(msg: string, ...meta: unknown[]): void; error(msg: string, ...meta: unknown[]): void };
  /** Reconciled deployment capabilities; surfaced by META CAPABILITIES. */
  readonly deployment?: ReconciledCapabilities;
  /** Policy overrides over DEFAULT_SDEP_POLICY (unknown keys boot-error). */
  readonly policy?: SdepPolicyInput;
  /**
   * Practice-gate seam: consulted on every path that brings a version
   * into LIVE when configured — PROMOTE, ROUTE IN LIVE (per split
   * version), ROLLBACK IN LIVE, DEPLOY TO LIVE — and again when a
   * DELAYED LIVE transition activates. Return true/undefined to
   * allow; false or a reason string refuses with FORBIDDEN. Absent =
   * no precondition (current behavior). The guard must not re-enter
   * execute() for the same service (the per-service lock is held).
   */
  readonly promoteGuard?: (input: {
    readonly service: string;
    readonly version: string;
    readonly actor: SdepActor;
    readonly statement: SdepLiveGuardStatement;
  }) => boolean | string | void | Promise<boolean | string | void>;
  /** Idempotency + audit-history record store. Default in-memory. */
  readonly store?: SdepStore;
}

interface VersionRecord {
  version: string;
  runtime: string;
  signature: SdepSignature;
  shape: string;
  affinity: SdepAffinity;
  source: string;
  digest?: string;
  binding?: SdepHandlerBinding;
  environments: Set<SdepEnvironment>;
  health?: HealthClause;
  guard?: GuardClause;
}

interface RouteWeight {
  version: string;
  weight: number;
}

interface ActiveTransition {
  kind: 'ROLLED' | 'DELAYED';
  toVersion: string;
  fromRoutes: RouteWeight[];
  stepPct: number;
  intervalMs: number;
  progressPct: number;
  startedMs: number;
  nextStepMs: number;
  activateMs?: number;
  health?: HealthClause;
  guard?: GuardClause;
  healthFailures: number;
  paused: boolean;
  action: string;
  /** rollback.previousMode 'consume': clear PREVIOUS on completion. */
  consumePrevious?: boolean;
  /** Re-consult promoteGuard when a DELAYED LIVE transition activates. */
  liveGuard?: { actor: SdepActor; statement: SdepLiveGuardStatement; version: string };
}

interface EnvState {
  routes: RouteWeight[];
  splitBy: SplitKey;
  strategy: 'IMMEDIATE' | 'ROLLED' | 'DELAYED' | 'SPLIT';
  generation: number;
  previousVersion?: string;
  transition?: ActiveTransition;
}

interface ServiceState {
  path: string;
  /** Plane-unique incarnation; part of the ETag so a dropped and
   * recreated service never reissues a previous incarnation's ETag. */
  incarnation: number;
  versions: Map<string, VersionRecord>;
  envs: Record<SdepEnvironment, EnvState>;
}

/** Keyed async mutex: serializes critical sections per key in-process. */
class KeyedMutex {
  private readonly tails = new Map<string, Promise<void>>();
  private readonly held = new Set<string>();
  /** True while a critical section for `key` is executing. */
  isHeld(key: string): boolean {
    return this.held.has(key);
  }
  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prior = this.tails.get(key) ?? Promise.resolve();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prior.then(() => gate);
    this.tails.set(key, tail);
    await prior;
    this.held.add(key);
    try {
      return await fn();
    } finally {
      this.held.delete(key);
      release();
      if (this.tails.get(key) === tail) this.tails.delete(key);
    }
  }
}

export interface SdepResult {
  readonly status: 'OK';
  readonly command: SdepCommand;
  readonly service?: string;
  readonly environment?: SdepEnvironment;
  readonly version?: string;
  readonly timestamp: string;
  readonly etag?: string;
  readonly data: Record<string, unknown>;
}

const emptyEnv = (): EnvState => ({
  routes: [],
  splitBy: { kind: 'RANDOM' },
  strategy: 'IMMEDIATE',
  generation: 0,
});

function hashBucket(key: string): number {
  // FNV-1a; deterministic split selection for REQUESTOR / HEADER keys.
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 100;
}

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter = (idCounter + 1) % Number.MAX_SAFE_INTEGER;
  return `${prefix}_${Date.now().toString(36)}${idCounter.toString(36)}`;
}

export class SdepControlPlane {
  private readonly services = new Map<string, ServiceState>();
  private readonly bindingsBySource = new Map<string, SdepHandlerBinding>();
  private readonly subscriptions = new Map<string, SdepSubscription>();
  private readonly sessions = new Map<string, Map<string, unknown>>();
  private readonly conns = new Map<string, Map<string, unknown>>();
  private readonly cacheStore = new Map<string, { value: unknown; expiresMs?: number; tags: Set<string> }>();
  private readonly kvStore = new Map<string, { value: unknown; expiresMs?: number }>();
  /** Every emitted event, in order (the in-memory outbox; delivery is a later slice). */
  readonly events: SdepEvent[] = [];
  readonly telemetry: SdepTelemetryStore;
  /** Effective policy (defaults merged with options.policy). */
  readonly policy: SdepPolicy;
  /** Idempotency + audit-history store seam. */
  readonly store: SdepStore;
  readonly opts: SdepOptions;
  private readonly mutex = new KeyedMutex();
  private incarnationCounter = 0;

  constructor(opts: SdepOptions = {}) {
    this.opts = opts;
    this.policy = resolveSdepPolicy(opts.policy);
    this.store = opts.store ?? new InMemorySdepStore();
    this.telemetry =
      opts.telemetry ?? new InMemoryTelemetryStore(this.policy.telemetry.maxSamples);
  }

  /** Serialize work for one (service, environment) — RCF §7 locks. */
  private withLock<T>(
    service: string | undefined,
    environment: SdepEnvironment | undefined,
    fn: () => Promise<T>,
  ): Promise<T> {
    return this.mutex.run(`${service ?? '*'}:${environment ?? '*'}`, fn);
  }

  private withKeys<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
    const sorted = [...new Set(keys)].sort();
    const run = (i: number): Promise<T> =>
      i >= sorted.length ? fn() : this.mutex.run(sorted[i], () => run(i + 1));
    return run(0);
  }

  private nowMs(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }
  private nowIso(): string {
    return new Date(this.nowMs()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  private versionAt(ms: number): string {
    return `@${new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
  }

  /** Bind a JS handler to a SOURCE artifact reference before DEPLOY. */
  registerHandler(source: string, binding: SdepHandlerBinding | SdepHandler): this {
    this.bindingsBySource.set(
      source,
      typeof binding === 'function' ? { handler: binding } : binding,
    );
    return this;
  }

  capabilities(): Record<string, unknown> {
    return {
      status: 'OK',
      command: 'META',
      sdep_version: '0.2',
      vendor: this.opts.vendor ?? 'endgo',
      runtimes: this.opts.runtimes ?? ['wasm', 'go1.23', 'node22', 'python3.12'],
      signatures: this.opts.signatures ?? [...SDEP_SIGNATURES],
      context_extensions: this.opts.contextExtensions ?? ['conn', 'session', 'cache', 'side_channel', 'kv', 'secrets', 'invoke', 'telemetry'],
      actor_policies: this.opts.actorPolicies ?? ['verified-profile', 'service', 'public'],
      payload_encodings: this.opts.payloadEncodings ?? ['application/json', 'application/octet-stream'],
      host_interface_versions: this.opts.hostInterfaceVersions ?? ['sdep-host-v1'],
      shapes: this.opts.shapes ?? {
        default: 'vendor:endgo-v1',
        supported: ['vendor:endgo-v1', 'std:http-v1', 'std:json-rpc', 'std:cloudevents'],
      },
      ...(this.opts.deployment ? { deployment: capabilitySummary(this.opts.deployment) } : {}),
      // Effective policy values (provenance is a pending truth).
      policy: JSON.parse(JSON.stringify(this.policy)) as Record<string, unknown>,
    };
  }

  private service(path: string, create = false): ServiceState | undefined {
    let svc = this.services.get(path);
    if (!svc && create) {
      svc = {
        path,
        incarnation: ++this.incarnationCounter,
        versions: new Map(),
        envs: { STAGE: emptyEnv(), LIVE: emptyEnv() },
      };
      this.services.set(path, svc);
    }
    return svc;
  }

  private requireService(path: string): ServiceState {
    const svc = this.service(path);
    if (!svc) throw new SdepError('VERSION_NOT_FOUND', `service ${path} does not exist`, { service: path });
    return svc;
  }

  private emit(
    channel: SdepChannel,
    eventType: string,
    service: string | undefined,
    environment: SdepEnvironment | undefined,
    version: string | undefined,
    details: Record<string, unknown> = {},
  ): SdepEvent {
    const event: SdepEvent = {
      event_id: nextId('evt'),
      event_type: eventType,
      channel,
      occurred_at: this.nowIso(),
      service,
      environment,
      version,
      details,
    };
    this.events.push(event);
    const sink = this.opts.eventSink;
    if (sink) {
      const matched = [...this.subscriptions.values()].filter((sub) =>
        this.subscriptionMatches(sub, event),
      );
      const deliver = (sub: SdepSubscription | undefined) => {
        // Sink failures are logged, never swallowed or unhandled.
        try {
          const out = sink(event, sub);
          if (out && typeof (out as Promise<void>).catch === 'function') {
            void (out as Promise<void>).catch((err: unknown) =>
              this.opts.logger?.error('[sdep] event sink failed', err),
            );
          }
        } catch (err) {
          this.opts.logger?.error('[sdep] event sink failed', err);
        }
      };
      if (matched.length === 0) deliver(undefined);
      for (const sub of matched) deliver(sub);
    }
    return event;
  }

  private subscriptionMatches(sub: SdepSubscription, event: SdepEvent): boolean {
    if (sub.channel !== event.channel) return false;
    if (!sub.events.includes('ALL') && !sub.events.includes(event.event_type)) return false;
    if (sub.environment && event.environment && sub.environment !== event.environment) return false;
    if (sub.service === '*') return true;
    if (!event.service) return false;
    if (sub.service.endsWith('/*')) return event.service.startsWith(sub.service.slice(0, -1));
    return sub.service === event.service;
  }

  private async recordHistory(
    svc: ServiceState,
    entry: Omit<SdepHistoryEntry, 'timestamp'>,
  ): Promise<void> {
    await this.store.appendHistory(svc.path, { ...entry, timestamp: this.nowIso() });
    const max = this.policy.retention.historyMaxEntries;
    if (max > 0) await this.store.pruneHistory?.(svc.path, max);
  }

  /**
   * Audit a refused mutating statement in the service history (when
   * the service exists). Used by execute() and by the auth middleware
   * for wire-level scope refusals.
   */
  async noteRefusal(stmt: SdepStatement, actor: SdepActor, err: SdepError): Promise<void> {
    if (!stmt.service || !MUTATING_COMMANDS.has(stmt.command)) return;
    // History is store-keyed by path, so a refusal before the service
    // exists (e.g. policy-refused first DEPLOY) is still audited.
    const svc = this.service(stmt.service) ?? ({ path: stmt.service } as ServiceState);
    await this.recordHistory(svc, {
      action: `${stmt.command}_REFUSED`,
      actor: actor.subject,
      environment: stmt.environment,
      errorCode: err.code,
      ...('version' in stmt && stmt.version ? { version: stmt.version } : {}),
    });
  }

  private etag(svc: ServiceState, env: EnvState): string {
    return `"${svc.incarnation}:${env.generation}"`;
  }

  private flowData(svc: ServiceState, environment: SdepEnvironment): Record<string, unknown> {
    const env = svc.envs[environment];
    const tr = env.transition;
    return {
      strategy: env.strategy,
      state: tr ? (tr.paused ? 'PAUSED' : tr.kind === 'DELAYED' ? 'SCHEDULED' : 'IN_PROGRESS') : 'STABLE',
      split_by: env.splitBy.kind,
      ...(env.previousVersion ? { previous_version: env.previousVersion } : {}),
      ...(tr
        ? {
            progress_pct: tr.progressPct,
            transition: {
              kind: tr.kind,
              to_version: tr.toVersion,
              progress_pct: tr.progressPct,
              paused: tr.paused,
              action: tr.action,
              ...(tr.activateMs !== undefined
                ? { activate_at: new Date(tr.activateMs).toISOString().replace(/\.\d{3}Z$/, 'Z') }
                : {}),
            },
          }
        : {}),
      routes: env.routes.map((r) => ({ version: r.version, weight: r.weight })),
    };
  }

  private result(
    stmt: SdepStatement,
    data: Record<string, unknown>,
    extra: Partial<SdepResult> = {},
  ): SdepResult {
    return {
      status: 'OK',
      command: stmt.command,
      service: stmt.service,
      environment: stmt.environment,
      timestamp: this.nowIso(),
      data,
      ...extra,
    };
  }

  /**
   * Advance ROLLED/DELAYED transitions and heartbeat subscriptions to the
   * injected clock. Called lazily before reads/dispatch; call explicitly
   * (or from a timer) in long-lived servers. Returns events emitted.
   */
  async tick(): Promise<SdepEvent[]> {
    const before = this.events.length;
    for (const svc of this.services.values()) {
      for (const environment of ['STAGE', 'LIVE'] as const) {
        if (!svc.envs[environment].transition) continue;
        // Never queue behind an in-flight execute for the same env:
        // a slow promoteGuard/health probe would otherwise block every
        // dispatch/execute (and deadlock a probe that re-enters
        // dispatch). The holder, or the next tick, advances it.
        if (this.mutex.isHeld(`${svc.path}:${environment}`)) continue;
        await this.withLock(svc.path, environment, () => this.advance(svc, environment));
      }
    }
    for (const sub of this.subscriptions.values()) {
      if (sub.channel !== 'heartbeat' || !sub.intervalMs) continue;
      const elapsedMs = this.nowMs() - sub.lastHeartbeatMs;
      if (elapsedMs >= sub.intervalMs) {
        sub.lastHeartbeatMs = this.nowMs();
        const svc = sub.service !== '*' && !sub.service.endsWith('/*') ? this.service(sub.service) : undefined;
        const environment = sub.environment ?? 'LIVE';
        this.emit('heartbeat', 'HEARTBEAT', svc?.path ?? sub.service, sub.environment, undefined, {
          subscription_id: sub.id,
          ...(svc ? { flow: this.flowData(svc, environment) } : {}),
          ...(svc && sub.metrics ? { metrics: this.heartbeatMetrics(svc, environment, sub, elapsedMs) } : {}),
        });
      }
    }
    return this.events.slice(before);
  }

  private heartbeatMetrics(
    svc: ServiceState,
    environment: SdepEnvironment,
    sub: SdepSubscription,
    elapsedMs: number,
  ): Record<string, unknown> {
    // Window is the time since the previous heartbeat, so a late tick
    // still reports the traffic it actually spans.
    const windowMs = Math.max(elapsedMs, sub.intervalMs ?? 60_000);
    const wanted = new Set((sub.metrics ?? []).map((m) => m.metric));
    const all = wanted.has('ALL');
    const metrics: Record<string, unknown> = {};
    if (all || wanted.has('FLOW')) metrics.flow = this.flowData(svc, environment);
    if (all || wanted.has('THROUGHPUT') || wanted.has('LATENCY')) {
      const samples = this.telemetry.query(svc.path, environment, this.nowMs() - windowMs);
      if (all || wanted.has('THROUGHPUT')) {
        metrics.throughput = {
          window_ms: windowMs,
          requests_total: samples.length,
          rps_avg: samples.length / (windowMs / 1000),
          error_rate_pct: samples.length
            ? (samples.filter((x) => x.error).length / samples.length) * 100
            : 0,
        };
      }
      if (all || wanted.has('LATENCY')) {
        const pcts =
          sub.metrics?.find((m) => m.metric === 'LATENCY')?.percentiles ?? ['p50', 'p95', 'p99'];
        const latency: Record<string, unknown> = { window_ms: windowMs };
        for (const pct of pcts) {
          latency[pct] = percentile(samples.map((x) => x.latencyMs), pct as 'p50' | 'p95' | 'p99');
        }
        metrics.latency_ms = latency;
      }
    }
    return metrics;
  }

  /**
   * Resume a PAUSEd transition in-process (the RESUME grammar verb is
   * a pending truth). Returns false when nothing is paused there.
   */
  async resume(service: string, environment: SdepEnvironment): Promise<boolean> {
    return this.withLock(service, environment, async () => {
      const svc = this.service(service);
      const tr = svc?.envs[environment].transition;
      if (!svc || !tr || !tr.paused) return false;
      tr.paused = false;
      tr.healthFailures = 0;
      await this.advance(svc, environment);
      return true;
    });
  }

  private async advance(svc: ServiceState, environment: SdepEnvironment): Promise<void> {
    const env = svc.envs[environment];
    const tr = env.transition;
    if (!tr || tr.paused) return;
    const now = this.nowMs();
    if (tr.kind === 'DELAYED') {
      if (tr.activateMs !== undefined && now >= tr.activateMs) {
        // The practice gate is re-consulted at activation: a version
        // quarantined (or un-staged) during the delay must not go LIVE
        // on a stale approval.
        const guardRefusal = await this.delayedActivationRefusal(svc, environment, tr);
        if (guardRefusal) {
          env.transition = undefined;
          env.strategy = 'IMMEDIATE';
          env.generation++;
          this.emit('alert', 'POLICY_VIOLATION', svc.path, environment, tr.toVersion, {
            rule: 'promoteGuard',
            action: tr.action,
            reason: guardRefusal,
          });
          await this.recordHistory(svc, {
            version: tr.toVersion,
            action: `${tr.action}_REFUSED`,
            actor: tr.liveGuard?.actor.subject ?? 'sdep',
            environment,
            errorCode: 'FORBIDDEN',
          });
          return;
        }
        // Health/guard are evaluated at activation, before the swap.
        const breach = await this.evaluateGuards(svc, environment, tr);
        if (breach) {
          await this.handleBreach(svc, environment, tr, breach);
          if (env.transition === tr && !tr.paused && tr.guard?.onBreach !== 'NOTIFY') return;
          if (env.transition !== tr || tr.paused) return;
          // NOTIFY: fall through and activate.
        }
        env.previousVersion = tr.consumePrevious ? undefined : env.routes[0]?.version;
        env.routes = [{ version: tr.toVersion, weight: 100 }];
        env.strategy = 'IMMEDIATE';
        env.transition = undefined;
        env.generation++;
        await this.recordHistory(svc, { version: tr.toVersion, action: tr.action, actor: 'sdep', environment });
      }
      return;
    }
    // ROLLED: evaluate health/guard at each step boundary, then progress.
    while (env.transition === tr && !tr.paused && now >= tr.nextStepMs && tr.progressPct < 100) {
      const breach = await this.evaluateGuards(svc, environment, tr);
      if (breach) {
        await this.handleBreach(svc, environment, tr, breach);
        if (env.transition !== tr || tr.paused) return;
      }
      tr.progressPct = Math.min(100, tr.progressPct + tr.stepPct);
      tr.nextStepMs += tr.intervalMs;
      env.routes = this.rolledRoutes(tr);
      env.generation++;
      if (tr.progressPct >= 100) {
        env.previousVersion = tr.consumePrevious ? undefined : tr.fromRoutes[0]?.version;
        env.strategy = 'IMMEDIATE';
        env.transition = undefined;
        await this.recordHistory(svc, { version: tr.toVersion, action: tr.action, actor: 'sdep', environment });
      }
    }
  }

  private rolledRoutes(tr: ActiveTransition): RouteWeight[] {
    if (tr.progressPct >= 100 || tr.fromRoutes.length === 0) {
      return [{ version: tr.toVersion, weight: 100 }];
    }
    const remaining = 100 - tr.progressPct;
    const routes = tr.fromRoutes.map((r) => ({
      version: r.version,
      weight: Math.round((r.weight * remaining) / 100),
    }));
    const used = routes.reduce((a, r) => a + r.weight, 0);
    routes.push({ version: tr.toVersion, weight: 100 - used });
    return routes.filter((r) => r.weight > 0);
  }

  private async evaluateGuards(
    svc: ServiceState,
    environment: SdepEnvironment,
    tr: ActiveTransition,
  ): Promise<string | undefined> {
    if (tr.health) {
      const binding = svc.versions.get(tr.toVersion)?.binding;
      let ok = false;
      if (binding?.health) {
        // The probe races TIMEOUT: a hanging probe is a failed probe.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          const res = await Promise.race([
            Promise.resolve().then(() => binding.health!()),
            new Promise<never>((_resolve, reject) => {
              timer = setTimeout(
                () => reject(new Error(`health probe timed out after ${tr.health!.timeoutMs}ms`)),
                tr.health!.timeoutMs,
              );
            }),
          ]);
          ok = res === true || (res instanceof Response && res.ok);
        } catch {
          ok = false;
        } finally {
          if (timer !== undefined) clearTimeout(timer);
        }
      }
      // No probe bound while HEALTH is declared: fail closed.
      tr.healthFailures = ok ? 0 : tr.healthFailures + 1;
      if (tr.healthFailures >= tr.health.failures) {
        this.emit('alert', 'HEALTH_DEGRADED', svc.path, environment, tr.toVersion, {
          failures: tr.healthFailures,
        });
        return `HEALTH failures ${tr.healthFailures} >= ${tr.health.failures}`;
      }
    }
    if (!tr.guard) return undefined;
    const samples = this.telemetry.query(svc.path, environment, tr.startedMs, tr.toVersion);
    if (samples.length < this.policy.guard.minSamples) return undefined;
    for (const rule of tr.guard.rules) {
      if (rule.metric === 'ERROR_RATE') {
        const rate = (samples.filter((s) => s.error).length / samples.length) * 100;
        if (rate >= rule.thresholdPct) {
          return `ERROR_RATE ${rate.toFixed(2)}% >= ${rule.thresholdPct}%`;
        }
        if (rate >= rule.thresholdPct * this.policy.guard.threatRatio) {
          this.emit('alert', 'GUARD_THREAT', svc.path, environment, tr.toVersion, {
            rule: `ERROR_RATE < ${rule.thresholdPct}%`,
            observed: `${rate.toFixed(2)}%`,
          });
        }
      } else {
        const value = percentile(samples.map((s) => s.latencyMs), rule.percentile);
        if (value >= rule.thresholdMs) {
          return `LATENCY(${rule.percentile}) ${value}ms >= ${rule.thresholdMs}ms`;
        }
      }
    }
    return undefined;
  }

  private async handleBreach(
    svc: ServiceState,
    environment: SdepEnvironment,
    tr: ActiveTransition,
    breach: string,
  ): Promise<void> {
    const action = tr.guard?.onBreach ?? 'ROLLBACK';
    const revertedTo = tr.fromRoutes[0]?.version;
    const details = { rule: breach, action_taken: action, reverted_to: revertedTo };
    // Spec §3 lifecycle name and RCF §6 alert name for the same breach.
    this.emit('lifecycle', 'GUARD_BREACHED', svc.path, environment, tr.toVersion, details);
    this.emit('alert', 'GUARD_TRIGGERED', svc.path, environment, tr.toVersion, details);
    const env = svc.envs[environment];
    if (action === 'ROLLBACK') {
      env.routes = tr.fromRoutes.length ? tr.fromRoutes : env.routes;
      env.strategy = 'IMMEDIATE';
      env.transition = undefined;
      env.generation++;
      await this.recordHistory(svc, { version: revertedTo, action: 'ROLLBACK', actor: 'sdep-guard', environment });
      this.emit('lifecycle', 'ROLLED_BACK', svc.path, environment, revertedTo, details);
    } else if (action === 'PAUSE') {
      tr.paused = true;
      env.generation++;
    }
    // NOTIFY: events above are the notification; traffic unchanged.
  }

  /** Consult the practice gate for one version entering LIVE. */
  private async checkLiveGuard(
    statement: SdepLiveGuardStatement,
    version: string,
    actor: SdepActor,
  ): Promise<void> {
    if (!this.opts.promoteGuard) return;
    let verdict: boolean | string | void;
    try {
      verdict = await this.opts.promoteGuard({
        service: statement.service,
        version,
        actor,
        statement,
      });
    } catch (err) {
      if (err instanceof SdepError) throw err;
      throw new SdepError(
        'FORBIDDEN',
        `${statement.command} refused by promote guard: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (verdict === false || typeof verdict === 'string') {
      throw new SdepError(
        'FORBIDDEN',
        typeof verdict === 'string' ? verdict : `${statement.command} refused by promote guard`,
      );
    }
  }

  private async delayedActivationRefusal(
    svc: ServiceState,
    environment: SdepEnvironment,
    tr: ActiveTransition,
  ): Promise<string | undefined> {
    if (environment !== 'LIVE') return undefined;
    if (
      tr.action === 'PROMOTE' &&
      this.policy.promote.requireStaged &&
      !svc.versions.get(tr.toVersion)?.environments.has('STAGE')
    ) {
      return `promote.requireStaged: ${svc.path}${tr.toVersion} is no longer in STAGE`;
    }
    if (!tr.liveGuard || !this.opts.promoteGuard) return undefined;
    try {
      await this.checkLiveGuard(tr.liveGuard.statement, tr.liveGuard.version, tr.liveGuard.actor);
      return undefined;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  private async applyFlow(
    svc: ServiceState,
    environment: SdepEnvironment,
    version: string,
    flow: FlowStrategy,
    opts: {
      force?: boolean;
      health?: HealthClause;
      guard?: GuardClause;
      action: string;
      preempt?: boolean;
      consumePrevious?: boolean;
      liveGuard?: ActiveTransition['liveGuard'];
    },
  ): Promise<void> {
    const env = svc.envs[environment];
    if (env.transition && !opts.force && !opts.preempt) {
      throw new SdepError(
        'CONFLICT_ACTIVE_ROLLOUT',
        `A ${env.transition.kind} deployment is already IN_PROGRESS for ${svc.path} in ${environment}.`,
        { active_version: env.transition.toVersion, progress_pct: env.transition.progressPct },
      );
    }
    const fromRoutes = env.routes.map((r) => ({ ...r }));
    // The version being displaced (an in-flight rollout's target counts, so
    // ROLLBACK TO PREVIOUS after preempting a rollout returns to that target).
    const displaced = env.transition?.toVersion ?? fromRoutes[0]?.version;
    if (flow.kind === 'IMMEDIATE' || fromRoutes.length === 0) {
      if (opts.consumePrevious) env.previousVersion = undefined;
      else if (displaced && displaced !== version) env.previousVersion = displaced;
      env.routes = [{ version, weight: 100 }];
      env.strategy = 'IMMEDIATE';
      env.transition = undefined;
    } else if (flow.kind === 'ROLLED') {
      const tr: ActiveTransition = {
        kind: 'ROLLED',
        toVersion: version,
        fromRoutes,
        stepPct: flow.stepPct,
        intervalMs: flow.intervalMs,
        progressPct: 0,
        startedMs: this.nowMs(),
        nextStepMs: this.nowMs() + flow.intervalMs,
        health: opts.health,
        guard: opts.guard,
        healthFailures: 0,
        paused: false,
        action: opts.action,
        consumePrevious: opts.consumePrevious,
        liveGuard: opts.liveGuard,
      };
      env.transition = tr;
      env.strategy = 'ROLLED';
      env.routes = fromRoutes;
      // The first step is health/guard-checked before traffic shifts.
      const breach = await this.evaluateGuards(svc, environment, tr);
      if (breach) {
        await this.handleBreach(svc, environment, tr, breach);
        if (env.transition !== tr || tr.paused) {
          if (tr.paused) tr.nextStepMs = tr.startedMs; // first step still due
          env.generation++;
          return;
        }
        // NOTIFY: fall through and apply the first step.
      }
      tr.progressPct = Math.min(100, flow.stepPct);
      env.routes = this.rolledRoutes(tr);
      if (tr.progressPct >= 100) {
        env.previousVersion = opts.consumePrevious ? undefined : fromRoutes[0]?.version;
        env.strategy = 'IMMEDIATE';
        env.transition = undefined;
      }
    } else {
      const activateMs =
        flow.activateAt !== undefined ? Date.parse(flow.activateAt) : this.nowMs() + (flow.delayMs ?? 0);
      env.transition = {
        kind: 'DELAYED',
        toVersion: version,
        fromRoutes,
        stepPct: 100,
        intervalMs: 0,
        progressPct: 0,
        startedMs: this.nowMs(),
        nextStepMs: activateMs,
        activateMs,
        health: opts.health,
        guard: opts.guard,
        healthFailures: 0,
        paused: false,
        action: opts.action,
        consumePrevious: opts.consumePrevious,
        liveGuard: opts.liveGuard,
      };
      env.strategy = 'DELAYED';
    }
    env.generation++;
  }

  /** Execute one parsed statement as `actor`. Throws SdepError on failure. */
  async execute(
    stmt: SdepStatement,
    actor: SdepActor,
    opts: { ifMatch?: string } = {},
  ): Promise<SdepResult> {
    await this.tick();
    // Both environments per service: STAGE and LIVE state interact
    // (retention pruning, PROMOTE target, PREVIOUS), so a STAGE op
    // must not interleave with a LIVE op on the same service.
    const keys = stmt.service
      ? [`${stmt.service}:LIVE`, `${stmt.service}:STAGE`]
      : ['*:*'];
    return this.withKeys(keys, async () => {
      try {
        checkSdepScopes(actor, stmt);
        switch (stmt.command) {
          case 'DEPLOY':
            return await this.execDeploy(stmt, actor, opts.ifMatch);
          case 'PROMOTE':
            return await this.execPromote(stmt, actor, opts.ifMatch);
          case 'ROUTE':
            return await this.execRoute(stmt, actor, opts.ifMatch);
          case 'ROLLBACK':
            return await this.execRollback(stmt, actor);
          case 'DROP':
            return await this.execDrop(stmt, actor, opts.ifMatch);
          case 'META':
            return await this.execMeta(stmt);
          case 'SUBSCRIBE':
            return this.execSubscribe(stmt, actor);
          case 'UNSUBSCRIBE': {
            const sub = this.subscriptions.get(stmt.subscriptionId);
            if (!sub) {
              throw new SdepError(
                'VERSION_NOT_FOUND',
                `subscription ${stmt.subscriptionId} does not exist`,
              );
            }
            if (
              sub.owner !== undefined &&
              sub.owner !== actor.subject &&
              actor.scopes.length > 0 &&
              !actor.scopes.includes('sdep:admin')
            ) {
              throw new SdepError(
                'FORBIDDEN',
                `subscription ${stmt.subscriptionId} belongs to another actor`,
              );
            }
            this.subscriptions.delete(stmt.subscriptionId);
            return this.result(stmt, { subscription_id: stmt.subscriptionId, removed: true });
          }
        }
      } catch (err) {
        if (err instanceof SdepError) {
          await this.noteRefusal(stmt, actor, err).catch(() => undefined);
        }
        throw err;
      }
    });
  }

  private checkIfMatch(svc: ServiceState, environment: SdepEnvironment, ifMatch?: string): void {
    if (ifMatch === undefined) return;
    const current = this.etag(svc, svc.envs[environment]);
    if (ifMatch !== current && ifMatch !== current.replaceAll('"', '')) {
      throw new SdepError('STALE_FLOW_STATE', `If-Match ${ifMatch} does not match current flow state ${current}`, {
        current_etag: current,
      });
    }
  }

  private pruneRetention(svc: ServiceState, justDeployed: string): void {
    const keep = this.policy.retention.keepVersions;
    if (keep <= 0) return;
    const protectedVersions = new Set<string>([justDeployed]);
    for (const environment of ['STAGE', 'LIVE'] as const) {
      const env = svc.envs[environment];
      for (const route of env.routes) protectedVersions.add(route.version);
      if (env.previousVersion) protectedVersions.add(env.previousVersion);
      if (env.transition) {
        protectedVersions.add(env.transition.toVersion);
        // fromRoutes is the breach-restore target; a version whose rolled
        // weight rounded to 0 is unrouted but must survive until the
        // transition resolves.
        for (const route of env.transition.fromRoutes) protectedVersions.add(route.version);
      }
    }
    for (const version of [...svc.versions.keys()]) {
      if (svc.versions.size <= keep) break;
      if (!protectedVersions.has(version)) svc.versions.delete(version);
    }
  }

  private async execDeploy(
    stmt: DeployStatement,
    actor: SdepActor,
    ifMatch?: string,
  ): Promise<SdepResult> {
    if (stmt.environment === 'LIVE' && !this.policy.deploy.allowToLive) {
      this.emit('alert', 'POLICY_VIOLATION', stmt.service, stmt.environment, undefined, {
        rule: 'deploy.allowToLive',
        action: 'DEPLOY',
      });
      throw new SdepError(
        'FORBIDDEN',
        'DEPLOY TO LIVE refused by policy deploy.allowToLive=false; DEPLOY TO STAGE then PROMOTE',
      );
    }
    const existing = this.service(stmt.service);
    if (existing) this.checkIfMatch(existing, stmt.environment, ifMatch);
    else if (ifMatch !== undefined) {
      throw new SdepError(
        'STALE_FLOW_STATE',
        `If-Match ${ifMatch} does not match: service ${stmt.service} does not exist yet`,
        {},
      );
    }
    const caps = this.capabilities();
    if (!(caps.runtimes as string[]).includes(stmt.runtime)) {
      throw new SdepError('UNSUPPORTED_CAPABILITY', `RUNTIME ${stmt.runtime} is unsupported`, { runtime: stmt.runtime });
    }
    if (!(caps.signatures as string[]).includes(stmt.signature)) {
      throw new SdepError('UNSUPPORTED_CAPABILITY', `SIGNATURE ${stmt.signature} is unsupported`);
    }
    const shape = stmt.shape ?? (caps.shapes as { default: string }).default;
    if (!(caps.shapes as { supported: string[] }).supported.includes(shape)) {
      throw new SdepError('UNSUPPORTED_CAPABILITY', `SHAPE ${shape} is unsupported`, { shape });
    }
    let binding = this.bindingsBySource.get(stmt.source);
    if (!binding && this.opts.artifactResolver) {
      const resolved = await this.opts.artifactResolver(stmt.source, stmt);
      if (resolved) binding = typeof resolved === 'function' ? { handler: resolved } : resolved;
    }
    if (!binding && !this.opts.allowUnboundArtifacts) {
      throw new SdepError(
        'ARTIFACT_INVALID',
        `SOURCE ${stmt.source} has no registered handler and no artifact resolver bound it`,
        { source: stmt.source },
      );
    }
    if (binding?.signature && binding.signature !== stmt.signature) {
      throw new SdepError(
        'ARTIFACT_INVALID',
        `handler for ${stmt.source} is bound as ${binding.signature}, not ${stmt.signature}`,
      );
    }
    const digest = binding?.digest?.replace(/^sha256:/i, '').toLowerCase();
    const sourceDigest = /^sha256:([0-9a-f]{64})$/i.exec(stmt.source)?.[1]?.toLowerCase();
    if (sourceDigest && digest && digest !== sourceDigest) {
      throw new SdepError(
        'ARTIFACT_INVALID',
        `SOURCE digest ${sourceDigest} does not match artifact digest ${digest}`,
        { source: stmt.source },
      );
    }
    const svc = this.service(stmt.service, true)!;
    // Authoritative timestamp version; bump by 1s until unique (immutable revisions).
    let version = stmt.version ?? this.versionAt(this.nowMs());
    if (svc.versions.has(version)) {
      if (stmt.version) {
        throw new SdepError('ARTIFACT_INVALID', `version ${version} already exists for ${stmt.service} (versions are immutable)`);
      }
      let ms = this.nowMs();
      while (svc.versions.has(version)) version = this.versionAt((ms += 1000));
    }
    const record: VersionRecord = {
      version,
      runtime: stmt.runtime,
      signature: stmt.signature,
      shape,
      affinity: stmt.affinity ?? 'NONE',
      source: stmt.source,
      digest,
      binding,
      environments: new Set([stmt.environment]),
      health: stmt.health,
      guard: stmt.guard,
    };
    svc.versions.set(version, record);
    try {
      if (stmt.environment === 'LIVE') await this.checkLiveGuard(stmt, version, actor);
      await this.applyFlow(svc, stmt.environment, version, stmt.flow, {
        force: stmt.force,
        health: stmt.health,
        guard: stmt.guard,
        action: 'DEPLOY',
        ...(stmt.environment === 'LIVE'
          ? { liveGuard: { actor, statement: stmt, version } }
          : {}),
      });
    } catch (err) {
      svc.versions.delete(version);
      throw err;
    }
    await this.recordHistory(svc, {
      version,
      action: 'DEPLOY',
      actor: actor.subject,
      runtime: stmt.runtime,
      signature: stmt.signature,
      shape,
      affinity: record.affinity,
      source: stmt.source,
      environment: stmt.environment,
    });
    this.emit('lifecycle', 'DEPLOYED', stmt.service, stmt.environment, version, { source: stmt.source });
    this.pruneRetention(svc, version);
    return this.result(
      stmt,
      { flow: this.flowData(svc, stmt.environment) },
      { version, etag: this.etag(svc, svc.envs[stmt.environment]) },
    );
  }

  private async execPromote(
    stmt: PromoteStatement,
    actor: SdepActor,
    ifMatch?: string,
  ): Promise<SdepResult> {
    const svc = this.requireService(stmt.service);
    this.checkIfMatch(svc, 'LIVE', ifMatch);
    const record = svc.versions.get(stmt.version);
    if (!record) {
      throw new SdepError('VERSION_NOT_FOUND', `${stmt.service}${stmt.version} does not exist`);
    }
    if (this.policy.promote.requireStaged && !record.environments.has('STAGE')) {
      throw new SdepError(
        'FORBIDDEN',
        `PROMOTE refused by policy promote.requireStaged: ${stmt.service}${stmt.version} is not in STAGE`,
      );
    }
    await this.checkLiveGuard(stmt, stmt.version, actor);
    await this.applyFlow(svc, 'LIVE', stmt.version, stmt.flow, {
      force: stmt.force,
      health: stmt.health,
      guard: stmt.guard,
      action: 'PROMOTE',
      liveGuard: { actor, statement: stmt, version: stmt.version },
    });
    record.environments.add('LIVE');
    await this.recordHistory(svc, {
      version: stmt.version,
      action: 'PROMOTE',
      actor: actor.subject,
      runtime: record.runtime,
      signature: record.signature,
      shape: record.shape,
      affinity: record.affinity,
      source: record.source,
      environment: 'LIVE',
    });
    this.emit('lifecycle', 'PROMOTED', stmt.service, 'LIVE', stmt.version, {});
    return this.result(stmt, { flow: this.flowData(svc, 'LIVE') }, { version: stmt.version, etag: this.etag(svc, svc.envs.LIVE) });
  }

  private async execRoute(stmt: RouteStatement, actor: SdepActor, ifMatch?: string): Promise<SdepResult> {
    const svc = this.requireService(stmt.service);
    this.checkIfMatch(svc, stmt.environment, ifMatch);
    const seen = new Set<string>();
    for (const rule of stmt.split) {
      if (seen.has(rule.version)) {
        throw new SdepError('ARTIFACT_INVALID', `ROUTE split lists ${rule.version} more than once`);
      }
      seen.add(rule.version);
      if (rule.weight <= 0) {
        throw new SdepError('ARTIFACT_INVALID', `ROUTE weights must be > 0%, got ${rule.weight}% for ${rule.version}`);
      }
    }
    const total = stmt.split.reduce((a, r) => a + r.weight, 0);
    if (total !== 100) {
      throw new SdepError('ARTIFACT_INVALID', `ROUTE weights must sum to 100%, got ${total}%`, { total });
    }
    for (const rule of stmt.split) {
      if (!svc.versions.has(rule.version)) {
        throw new SdepError('VERSION_NOT_FOUND', `${stmt.service}${rule.version} does not exist`);
      }
    }
    const env = svc.envs[stmt.environment];
    if (env.transition) {
      throw new SdepError(
        'CONFLICT_ACTIVE_ROLLOUT',
        `A ${env.transition.kind} deployment is already IN_PROGRESS for ${stmt.service} in ${stmt.environment}; ROLLBACK preempts it.`,
        { active_version: env.transition.toVersion, progress_pct: env.transition.progressPct },
      );
    }
    if (stmt.environment === 'LIVE') {
      for (const rule of stmt.split) await this.checkLiveGuard(stmt, rule.version, actor);
    }
    env.previousVersion = env.routes[0]?.version;
    env.routes = stmt.split.map((r) => ({ ...r }));
    env.splitBy = stmt.by;
    env.strategy = 'SPLIT';
    env.generation++;
    for (const rule of stmt.split) svc.versions.get(rule.version)!.environments.add(stmt.environment);
    await this.recordHistory(svc, { action: 'ROUTE', actor: actor.subject, environment: stmt.environment });
    this.emit('lifecycle', 'ROUTED', stmt.service, stmt.environment, undefined, {
      split: stmt.split,
      by: stmt.by.kind,
    });
    return this.result(stmt, { flow: this.flowData(svc, stmt.environment) }, { etag: this.etag(svc, env) });
  }

  private async execRollback(stmt: RollbackStatement, actor: SdepActor): Promise<SdepResult> {
    const svc = this.requireService(stmt.service);
    const env = svc.envs[stmt.environment];
    const target = stmt.to === 'PREVIOUS' ? env.previousVersion : stmt.to;
    if (!target || !svc.versions.has(target)) {
      throw new SdepError(
        'VERSION_NOT_FOUND',
        stmt.to === 'PREVIOUS'
          ? `no PREVIOUS version recorded for ${stmt.service} in ${stmt.environment}`
          : `${stmt.service}${stmt.to} does not exist`,
      );
    }
    if (stmt.environment === 'LIVE') await this.checkLiveGuard(stmt, target, actor);
    // ROLLBACK always preempts active rollouts (RCF §7); no FORCE/If-Match needed.
    await this.applyFlow(svc, stmt.environment, target, stmt.flow, {
      preempt: true,
      action: 'ROLLBACK',
      consumePrevious:
        stmt.to === 'PREVIOUS' && this.policy.rollback.previousMode === 'consume',
      ...(stmt.environment === 'LIVE'
        ? { liveGuard: { actor, statement: stmt, version: target } }
        : {}),
    });
    svc.versions.get(target)!.environments.add(stmt.environment);
    await this.recordHistory(svc, { version: target, action: 'ROLLBACK', actor: actor.subject, environment: stmt.environment });
    this.emit('lifecycle', 'ROLLED_BACK', stmt.service, stmt.environment, target, {});
    return this.result(stmt, { flow: this.flowData(svc, stmt.environment) }, { version: target, etag: this.etag(svc, env) });
  }

  private async execDrop(
    stmt: DropStatement,
    actor: SdepActor,
    ifMatch?: string,
  ): Promise<SdepResult> {
    const svc = this.requireService(stmt.service);
    if (stmt.version && !svc.versions.has(stmt.version)) {
      throw new SdepError('VERSION_NOT_FOUND', `${stmt.service}${stmt.version} does not exist`);
    }
    const envs: SdepEnvironment[] = stmt.environment ? [stmt.environment] : ['STAGE', 'LIVE'];
    if (stmt.version) {
      // Refuse (shipped behavior) rather than scrub: a version in an active
      // transition's fromRoutes is the breach-restore / PREVIOUS target, so
      // dropping it mid-rollout would resurrect it on the next tick or leave
      // routes pointing at a deleted version. DROP it after the transition
      // resolves, or DROP the whole environment/service.
      for (const environment of envs) {
        const tr = svc.envs[environment].transition;
        if (tr?.fromRoutes.some((r) => r.version === stmt.version)) {
          throw new SdepError(
            'CONFLICT_ACTIVE_ROLLOUT',
            `${stmt.service}${stmt.version} is the rolled-from version of an active ${tr.kind} transition IN ${environment}; DROP refused until the transition resolves`,
            { active_version: tr.toVersion, progress_pct: tr.progressPct },
          );
        }
      }
    }
    if (ifMatch !== undefined) {
      // Checked against the named environment, or LIVE for a whole-service drop.
      this.checkIfMatch(svc, stmt.environment ?? 'LIVE', ifMatch);
    }
    if (!stmt.version && !stmt.environment) {
      this.services.delete(stmt.service);
      svc.envs.LIVE.generation++;
      svc.envs.STAGE.generation++;
    } else {
      for (const environment of envs) {
        const env = svc.envs[environment];
        if (stmt.version) {
          env.routes = env.routes.filter((r) => r.version !== stmt.version);
          if (env.transition?.toVersion === stmt.version) env.transition = undefined;
          if (env.previousVersion === stmt.version) env.previousVersion = undefined;
          svc.versions.get(stmt.version)?.environments.delete(environment);
        } else {
          env.routes = [];
          env.transition = undefined;
          env.previousVersion = undefined;
          for (const record of svc.versions.values()) record.environments.delete(environment);
        }
        env.generation++;
      }
      if (stmt.version && !stmt.environment) svc.versions.delete(stmt.version);
    }
    await this.recordHistory(svc, { version: stmt.version, action: 'DROP', actor: actor.subject, environment: stmt.environment });
    this.emit('lifecycle', 'DROPPED', stmt.service, stmt.environment, stmt.version, {});
    return this.result(
      stmt,
      { dropped: true },
      { version: stmt.version, etag: this.etag(svc, svc.envs[stmt.environment ?? 'LIVE']) },
    );
  }

  private async execMeta(stmt: MetaStatement): Promise<SdepResult> {
    if (stmt.capabilities) {
      return {
        status: 'OK',
        command: 'META',
        timestamp: this.nowIso(),
        data: this.capabilities(),
      };
    }
    const svc = this.requireService(stmt.service!);
    const environment = stmt.environment ?? 'LIVE';
    const windowMs = stmt.windowMs ?? 3_600_000;
    const windowLabel = stmt.windowLabel ?? '1h';
    const wanted = new Set(stmt.metrics.map((m) => m.metric));
    const all = wanted.has('ALL');
    const data: Record<string, unknown> = {};
    if (all || wanted.has('FLOW')) data.flow = this.flowData(svc, environment);
    if (all || wanted.has('HISTORY')) {
      const history = await this.store.listHistory(svc.path);
      data.history = history
        .filter((h) => !stmt.version || h.version === stmt.version)
        .map((h) => ({ ...h }));
    }
    if (all || wanted.has('THROUGHPUT') || wanted.has('LATENCY')) {
      const samples = this.telemetry.query(svc.path, environment, this.nowMs() - windowMs, stmt.version);
      if (all || wanted.has('THROUGHPUT')) {
        data.throughput = {
          window: windowLabel,
          requests_total: samples.length,
          rps_avg: samples.length / (windowMs / 1000),
          error_rate_pct: samples.length
            ? (samples.filter((s) => s.error).length / samples.length) * 100
            : 0,
        };
      }
      if (all || wanted.has('LATENCY')) {
        const latencies = samples.map((s) => s.latencyMs);
        const pcts = stmt.metrics.find((m) => m.metric === 'LATENCY')?.percentiles ?? ['p50', 'p95', 'p99'];
        const latency: Record<string, unknown> = { window: windowLabel };
        for (const p of pcts) latency[p] = percentile(latencies, p as 'p50' | 'p95' | 'p99');
        data.latency_ms = latency;
      }
    }
    // Effective bindings (docs/SDEP extensions.md): expose per-version binding facts.
    data.bindings = [...svc.versions.values()].map((v) => ({
      version: v.version,
      runtime: v.runtime,
      signature: v.signature,
      shape: v.shape,
      affinity: v.affinity,
      source: v.source,
      ...(v.digest ? { digest: v.digest } : {}),
      environments: [...v.environments],
      bound: !!v.binding,
    }));
    return this.result(stmt, data, { environment, etag: this.etag(svc, svc.envs[environment]) });
  }

  private execSubscribe(stmt: SubscribeStatement, actor: SdepActor): SdepResult {
    let url: URL;
    try {
      url = new URL(stmt.webhookUrl);
    } catch {
      throw new SdepError('ARTIFACT_INVALID', `webhook URL ${JSON.stringify(stmt.webhookUrl)} is not a valid URL`);
    }
    if (url.username || url.password) {
      throw new SdepError(
        'ARTIFACT_INVALID',
        'webhook URL must not embed credentials; use SECRET_REF',
      );
    }
    const localHttp =
      url.protocol === 'http:' && (url.hostname === 'localhost' || url.hostname === '127.0.0.1');
    if (url.protocol !== 'https:' && !localHttp) {
      throw new SdepError(
        'ARTIFACT_INVALID',
        `webhook URL must be https (http allowed only on localhost), got ${stmt.webhookUrl}`,
      );
    }
    const allowed = this.policy.webhook.allowedHosts;
    if (allowed.length > 0 && !allowed.includes(url.hostname)) {
      throw new SdepError(
        'ARTIFACT_INVALID',
        `webhook host ${url.hostname} is not in policy webhook.allowedHosts`,
      );
    }
    const sub: SdepSubscription = {
      id: nextId('sub'),
      channel: stmt.channel,
      events: stmt.events,
      service: stmt.service,
      environment: stmt.environment,
      webhookUrl: stmt.webhookUrl,
      secretRef: stmt.secretRef,
      intervalMs: stmt.intervalMs,
      metrics: stmt.metrics,
      owner: actor.subject,
      lastHeartbeatMs: this.nowMs(),
    };
    this.subscriptions.set(sub.id, sub);
    return this.result(stmt, {
      subscription_id: sub.id,
      channel: sub.channel,
      events: [...sub.events],
      actor: actor.subject,
    });
  }

  listSubscriptions(): SdepSubscription[] {
    return [...this.subscriptions.values()];
  }

  // -------------------------------------------------------------------------
  // Data plane: envelope routing + flow-selected dispatch
  // -------------------------------------------------------------------------

  /**
   * Resolve a request path to a registered service: exact match, then
   * lifecycle hook (`/chat/$message`), then nearest parent wildcard
   * (`/chat/*`) — Unified Event Model §3 resolution order.
   */
  resolveServicePath(pathname: string, kind: SdepEventKind = 'http.request'): string | undefined {
    const path = pathname.replace(/\/+$/, '') || '/';
    if (this.services.has(path)) return path;
    const hook =
      kind === 'conn.open' ? '$connect' : kind === 'conn.close' ? '$disconnect' : '$message';
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (parent && this.services.has(`${parent}/${hook}`)) return `${parent}/${hook}`;
    let prefix = path;
    while (prefix.includes('/')) {
      prefix = prefix.slice(0, prefix.lastIndexOf('/'));
      if (this.services.has(`${prefix}/*`)) return `${prefix}/*`;
      if (!prefix) break;
    }
    return undefined;
  }

  private selectVersion(
    svc: ServiceState,
    environment: SdepEnvironment,
    actor: SdepActor,
    headers: Headers,
  ): string | undefined {
    const env = svc.envs[environment];
    if (env.routes.length === 0) return undefined;
    if (env.routes.length === 1) return env.routes[0].version;
    let bucket: number;
    if (env.splitBy.kind === 'REQUESTOR') bucket = hashBucket(actor.subject);
    else if (env.splitBy.kind === 'HEADER') bucket = hashBucket(headers.get(env.splitBy.header) ?? '');
    else bucket = Math.floor((this.opts.random ? this.opts.random() : Math.random()) * 100);
    let acc = 0;
    for (const route of env.routes) {
      acc += route.weight;
      if (bucket < acc) return route.version;
    }
    return env.routes[env.routes.length - 1].version;
  }

  private makeContext(
    svc: ServiceState,
    environment: SdepEnvironment,
    version: string,
    actor: SdepActor,
    traceId: string,
    opts: { connId?: string; sessionId?: string } = {},
  ): SdepServerContext {
    const sessionId = opts.sessionId ?? actor.subject;
    if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, new Map());
    const sessionStore = this.sessions.get(sessionId)!;
    const connId = opts.connId ?? traceId;
    if (!this.conns.has(connId)) this.conns.set(connId, new Map());
    const connStore = this.conns.get(connId)!;
    const now = () => this.nowMs();
    const cacheStore = this.cacheStore;
    const kvStore = this.kvStore;
    const log = (level: string, msg: string, fields?: Record<string, unknown>) => {
      this.opts.logger?.info(`[sdep ${svc.path}${version} ${environment}] ${level}: ${msg}`, fields ?? {});
    };
    const ctx: SdepServerContext = {
      conn: {
        id: () => connId,
        get: (k) => connStore.get(k),
        set: (k, v) => void connStore.set(k, v),
        del: (k) => void connStore.delete(k),
      },
      session: { id: () => sessionId, get: (k) => sessionStore.get(k) },
      cache: {
        get: (k) => {
          const e = cacheStore.get(k);
          if (!e || (e.expiresMs !== undefined && e.expiresMs <= now())) return undefined;
          return e.value;
        },
        set: (k, v, ttlMs, tags) =>
          void cacheStore.set(k, {
            value: v,
            expiresMs: ttlMs ? now() + ttlMs : undefined,
            tags: new Set(tags ?? []),
          }),
        del: (k) => void cacheStore.delete(k),
        invalidate: (tag) => {
          for (const [k, e] of cacheStore) if (e.tags.has(tag)) cacheStore.delete(k);
        },
      },
      sideChannel: {
        publish: (topic, msg) =>
          this.emit('lifecycle', 'SIDE_CHANNEL', svc.path, environment, version, { topic, msg }),
        send: (target, msg) =>
          this.emit('lifecycle', 'SIDE_CHANNEL', svc.path, environment, version, {
            target,
            msg,
          }),
        rpc: async (target, req) => this.invokeInternal(target, req, actor, environment),
      },
      kv: {
        get: (k) => {
          const e = kvStore.get(`${environment}:${k}`);
          if (!e || (e.expiresMs !== undefined && e.expiresMs <= now())) return undefined;
          return e.value;
        },
        set: (k, v, ttlMs) =>
          void kvStore.set(`${environment}:${k}`, { value: v, expiresMs: ttlMs ? now() + ttlMs : undefined }),
        del: (k) => void kvStore.delete(`${environment}:${k}`),
      },
      secrets: { get: (key) => this.opts.secrets?.[key] },
      invoke: (routeKey, payload, opts) =>
        this.invokeInternal(routeKey, payload, actor, opts?.environment ?? environment),
      telemetry: { log, version: () => version, env: () => environment, traceId: () => traceId },
      log,
      version: () => version,
      env: () => environment,
      traceId: () => traceId,
    };
    return ctx;
  }

  private async invokeInternal(
    routeKey: string,
    payload: unknown,
    actor: SdepActor,
    environment: SdepEnvironment,
  ): Promise<unknown> {
    const body =
      payload instanceof Uint8Array
        ? payload
        : new TextEncoder().encode(typeof payload === 'string' ? payload : JSON.stringify(payload ?? null));
    const res = await this.dispatch(
      new Request(`https://sdep.internal${routeKey}`, { method: 'POST', body: body as BodyInit }),
      { actor, environment, transport: 'internal' },
    );
    const text = await res.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  /**
   * Dispatch one data-plane request through the flow controller to the
   * selected version's handler, invoking it per its SIGNATURE.
   * ACTOR_EVT_SRV traffic shifts apply per-event (BY REQUESTOR pins a
   * requestor to one revision); ACTOR_STREAM_BIDI is stream-pinned by
   * construction here (one dispatch = one stream).
   */
  async dispatch(
    request: Request,
    opts: {
      actor?: SdepActor;
      environment?: SdepEnvironment;
      kind?: SdepEventKind;
      transport?: SdepTransport;
      connId?: string;
      sessionId?: string;
    } = {},
  ): Promise<Response> {
    await this.tick();
    const url = new URL(request.url);
    const actor: SdepActor = opts.actor ?? { subject: 'anonymous', scopes: [] };
    const stageHeader = this.policy.dispatch.stageHeader;
    const headerStage =
      request.headers.get('x-sdep-environment')?.toUpperCase() === 'STAGE' &&
      (stageHeader === 'allow' ||
        (stageHeader === 'authenticated' && actor.scopes.length > 0));
    const environment = opts.environment ?? (headerStage ? 'STAGE' : 'LIVE');
    const servicePath = this.resolveServicePath(url.pathname, opts.kind ?? 'http.request');
    const fail = (code: SdepErrorCode, message: string) =>
      sdepErrorResponse(new SdepError(code, message), undefined, servicePath ?? url.pathname, environment, this.nowIso());
    if (!servicePath) return fail('VERSION_NOT_FOUND', `no SDEP service routes ${url.pathname}`);
    const svc = this.services.get(servicePath)!;
    const version = this.selectVersion(svc, environment, actor, request.headers);
    if (!version) return fail('VERSION_NOT_FOUND', `${servicePath} has no active version in ${environment}`);
    const record = svc.versions.get(version);
    if (!record?.binding) {
      return fail('BACKEND_UNAVAILABLE', `${servicePath}${version} has no bound handler`);
    }
    const started = this.nowMs();
    const traceId = nextId('trace');
    const ctx = this.makeContext(svc, environment, version, actor, traceId, opts);
    let out: Response;
    try {
      const response = await this.invokeHandler(record, svc, environment, actor, request, ctx, opts);
      if (!(response instanceof Response)) {
        throw new Error(`handler for ${servicePath}${version} did not return a Response`);
      }
      out = new Response(response.body, response);
    } catch (err) {
      this.opts.logger?.error(`[sdep] handler error ${servicePath}${version}`, err);
      out = fail('INTERNAL_ERROR', err instanceof Error ? err.message : 'handler error');
    }
    out.headers.set('x-sdep-version', version);
    out.headers.set('x-sdep-environment', environment);
    out.headers.set('x-sdep-service', servicePath);
    if (!opts.connId) this.conns.delete(traceId);
    this.telemetry.record({
      service: servicePath,
      environment,
      version,
      atMs: this.nowMs(),
      latencyMs: Math.max(0, this.nowMs() - started),
      error: out.status >= 500,
    });
    return out;
  }

  private async invokeHandler(
    record: VersionRecord,
    svc: ServiceState,
    environment: SdepEnvironment,
    actor: SdepActor,
    request: Request,
    ctx: SdepServerContext,
    opts: { kind?: SdepEventKind; transport?: SdepTransport; connId?: string; sessionId?: string },
  ): Promise<Response> {
    const handler = record.binding!.handler as (...args: unknown[]) => unknown;
    const payload = new Uint8Array(await request.clone().arrayBuffer());
    switch (record.signature) {
      case 'REQ_RES':
        return (await handler(request)) as Response;
      case 'REQ_CTX_RES':
        return (await handler(request, ctx)) as Response;
      case 'ACTOR_PAY_SRV': {
        const out = await handler(actor, payload, ctx);
        return valueToResponse(out);
      }
      case 'ACTOR_EVT_SRV': {
        const url = new URL(request.url);
        const extracted = extractRouteKey(
          record.shape as EnvelopeShape,
          payload,
          url.pathname,
        );
        const event: SdepUnifiedEvent = {
          id: extracted.id ?? ctx.traceId(),
          kind: opts.kind ?? 'http.request',
          transport: opts.transport ?? 'http1',
          shape: record.shape,
          routeKey: extracted.routeKey,
          servicePath: svc.path,
          method: request.method,
          params: {},
          query: Object.fromEntries(url.searchParams.entries()),
          headers: [...request.headers.entries()] as [string, string][],
          payload,
          input: extracted.input,
          signal: request.signal,
          rawRequest: request,
        };
        const out = await handler(actor, event, ctx);
        const effects = normalizeEffects(out as Effect | readonly Effect[] | void);
        return this.executeEffects([...effects], svc, environment, actor, record.version, opts.sessionId);
      }
      case 'ACTOR_STREAM_BIDI': {
        const input = new ReadableStream<StreamMessage>({
          start(controller) {
            controller.enqueue({ routeKey: svc.path, payload });
            controller.close();
          },
        });
        const out = (await handler(actor, input, ctx)) as
          | ReadableStream<StreamMessage>
          | AsyncIterable<StreamMessage>;
        // Stream output payloads back; never fully buffer a bidi stream.
        return new Response(streamMessagesToBytes(out), { status: 200 });
      }
    }
  }

  private async executeEffects(
    effects: Effect[],
    svc: ServiceState,
    environment: SdepEnvironment,
    actor: SdepActor,
    version: string,
    sessionId?: string,
  ): Promise<Response> {
    const execution = await executeCoreEffects(effects, {
      emit: (target, payload) => {
        this.emit('lifecycle', 'EMIT', svc.path, environment, version, {
          target,
          payload,
        });
      },
      setSession: (patch) => {
        const id = sessionId ?? actor.subject;
        if (!this.sessions.has(id)) this.sessions.set(id, new Map());
        const store = this.sessions.get(id)!;
        for (const [k, v] of Object.entries(patch)) store.set(k, v);
      },
    });
    if (execution.reply) {
      return valueToResponse(
        execution.reply.payload,
        execution.reply.status,
        execution.reply.headers as Record<string, string> | undefined,
      );
    }
    if (execution.close) {
      return new Response(execution.close.reason ?? '', {
        status: 200,
        headers: { 'x-sdep-close-code': String(execution.close.code) },
      });
    }
    return new Response(null, { status: 204 });
  }
}

function percentile(values: number[], p: 'p50' | 'p95' | 'p99'): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = { p50: 0.5, p95: 0.95, p99: 0.99 }[p];
  const idx = Math.min(sorted.length - 1, Math.ceil(rank * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function valueToResponse(value: unknown, status = 200, headers?: Record<string, string>): Response {
  if (value instanceof Response) return value;
  if (value instanceof Uint8Array) return new Response(value as BodyInit, { status, headers });
  if (typeof value === 'string') return new Response(value, { status, headers });
  if (value === undefined || value === null) return new Response(null, { status: status === 200 ? 204 : status, headers });
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

/** Scope rules, enforced in plane.execute and by the auth middleware. */
export function checkSdepScopes(actor: SdepActor, stmt: SdepStatement): void {
  if (!Array.isArray(actor.scopes) || actor.scopes.some((x) => typeof x !== 'string')) {
    // A string scopes value would substring-match 'sdep:admin'.
    throw new SdepError('FORBIDDEN', 'actor scopes must be an array of strings');
  }
  if (actor.scopes.length === 0) return; // unrestricted actor (host chose not to scope)
  const has = (...scopes: string[]) => scopes.some((x) => actor.scopes.includes(x));
  if (stmt.command === 'META') {
    if (!has('sdep:read', 'sdep:write', 'sdep:admin')) {
      throw new SdepError('FORBIDDEN', 'META requires sdep:read scope');
    }
    return;
  }
  if (!has('sdep:write', 'sdep:admin')) {
    throw new SdepError('FORBIDDEN', `${stmt.command} requires sdep:write scope`);
  }
  // PROMOTE's environment is always LIVE, so it is covered here.
  const touchesLive =
    stmt.environment === 'LIVE' ||
    // No-environment DROP deletes LIVE; no-environment SUBSCRIBE
    // receives LIVE events. Both need the live scope.
    ((stmt.command === 'DROP' || stmt.command === 'SUBSCRIBE') && !stmt.environment);
  if (touchesLive && !has('sdep:live', 'sdep:admin')) {
    throw new SdepError('FORBIDDEN', `${stmt.command} in LIVE requires sdep:live scope`);
  }
}

export function sdepErrorResponse(
  err: SdepError,
  command: SdepCommand | undefined,
  service: string | undefined,
  environment: SdepEnvironment | undefined,
  timestamp: string,
): Response {
  return new Response(
    JSON.stringify({
      status: 'ERROR',
      ...(command ? { command } : {}),
      ...(service ? { service } : {}),
      ...(environment ? { environment } : {}),
      timestamp,
      error: { code: err.code, message: err.message, retryable: err.retryable, details: err.details },
    }),
    { status: err.httpStatus, headers: { 'content-type': 'application/json' } },
  );
}

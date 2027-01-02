/**
 * endGO Cloud Management core (`endgo/cloud-management`).
 *
 * A provider seam plus a policy-gated, ledgered manager for operating
 * cloud services from a local endGO instance. Design:
 * docs/cloud-management.design.md. Vocabulary follows the SDEP
 * deployment ceremony where honest: stage (upload a version, no
 * traffic) -> practice (rehearsal gate) -> promote (version takes
 * traffic), big-hook (restore the previous deployment).
 *
 * Invariants (unconfigurable, design §4): credentials live only in a
 * provider closure and are sent only to that provider's pinned API
 * origin; they never enter manager state, results, errors, or the
 * audit ledger (redaction is defence in depth on top of field-picked
 * provider results). Every mutation verb funnels through the manager,
 * so policy cannot be bypassed by choosing a different surface.
 *
 * cloudC LEGO usage: Dag models the stage->practice->promote workflow
 * gate, LruTable caches provider-state reads, Scheduler orders
 * confirmation expiry. Zero dependencies; Web Crypto for hashing.
 */
import { Dag } from '../structures/dag.js';
import { LruTable } from '../structures/lru.js';
import { Scheduler } from '../structures/scheduler.js';

// ---------------------------------------------------------------------------
// Errors
// ---------------------------------------------------------------------------

export class CloudManagementError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  constructor(code: string, message: string, httpStatus = 400) {
    super(message);
    this.name = 'CloudManagementError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

function fail(code: string, message: string, httpStatus = 400): never {
  throw new CloudManagementError(code, message, httpStatus);
}

// ---------------------------------------------------------------------------
// Provider seam
// ---------------------------------------------------------------------------

export type CloudAction =
  | 'status'
  | 'list-services'
  | 'list-versions'
  | 'stage'
  | 'practice'
  | 'promote'
  | 'big-hook';

export const CLOUD_ACTIONS: readonly CloudAction[] = [
  'status', 'list-services', 'list-versions', 'stage', 'practice', 'promote', 'big-hook',
];

/** Actions that change provider state (practice records gate state). */
export const MUTATING_ACTIONS: readonly CloudAction[] = ['stage', 'practice', 'promote', 'big-hook'];
/** Actions that move traffic or upload code: confirmation-gated by default. */
export const CONFIRMABLE_ACTIONS: readonly CloudAction[] = ['stage', 'promote', 'big-hook'];

export interface ServiceSummary {
  name: string;
  createdOn?: string;
  modifiedOn?: string;
  /** Version ids currently serving traffic, when the provider knows. */
  liveVersionIds?: string[];
  demo?: boolean;
}

export interface VersionSummary {
  id: string;
  number?: number;
  createdOn?: string;
  message?: string;
  tag?: string;
  /** Traffic percentage from the latest deployment, when known. */
  livePercentage?: number;
  demo?: boolean;
}

export interface DeploymentSummary {
  id: string;
  createdOn?: string;
  source?: string;
  versions: { versionId: string; percentage: number }[];
  message?: string;
  demo?: boolean;
}

export interface UploadVersionInput {
  /** Entry module part name, e.g. "index.js". No path separators. */
  mainModule: string;
  /** Module source. Never ledgered, never echoed back. */
  code: string;
  /** Explicit, required: YYYY-MM-DD. No silent platform default. */
  compatibilityDate: string;
  compatibilityFlags?: readonly string[];
  /**
   * Provider bindings passthrough for embedders. Can carry secret
   * values, so it is hashed for confirmation binding and never
   * ledgered or returned. The dashboard does not accept bindings.
   */
  bindings?: readonly unknown[];
  message?: string;
}

export interface PracticeCheckResult {
  name: string;
  passed: boolean;
  detail?: string;
}

export interface PracticeReport {
  provider: string;
  service: string;
  versionId: string;
  passed: boolean;
  checks: PracticeCheckResult[];
  at: string;
  demo: boolean;
  note?: string;
}

export interface ProviderHealth {
  provider: string;
  ok: boolean;
  demo: boolean;
  detail?: string;
}

/**
 * A cloud provider behind the seam. Implementations must return
 * field-picked records only — never raw provider payloads, which can
 * carry binding secret values — and must keep credentials inside the
 * closure, sent only to the provider's own API origin.
 */
export interface CloudProvider {
  readonly id: string;
  readonly label: string;
  readonly demo: boolean;
  health(): Promise<ProviderHealth>;
  listServices(): Promise<ServiceSummary[]>;
  listVersions(service: string): Promise<VersionSummary[]>;
  listDeployments(service: string): Promise<DeploymentSummary[]>;
  uploadVersion(service: string, upload: UploadVersionInput): Promise<VersionSummary>;
  practice(service: string, versionId: string): Promise<PracticeReport>;
  deployVersion(
    service: string,
    versionId: string,
    opts?: { message?: string },
  ): Promise<DeploymentSummary>;
  rollback(
    service: string,
    opts?: { versionId?: string; reason?: string },
  ): Promise<DeploymentSummary>;
}

/** Structural fetch seam: the subset of fetch providers need. */
export interface CloudFetchResponse {
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}
export type CloudFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: unknown; signal?: unknown },
) => Promise<CloudFetchResponse>;

export function defaultCloudFetch(): CloudFetch {
  const f = (globalThis as { fetch?: unknown }).fetch;
  if (typeof f !== 'function') {
    fail('FETCH_UNAVAILABLE', 'no global fetch; inject a fetch seam', 500);
  }
  return f as CloudFetch;
}

// ---------------------------------------------------------------------------
// Policy — configuration over codification. Shipped defaults awaiting
// ratification, not decisions (design §5).
// ---------------------------------------------------------------------------

export interface CloudManagementPolicy {
  readonly readOnly: boolean;
  readonly allowedActions: readonly CloudAction[];
  readonly confirmBeforeDeploy: boolean;
  readonly confirmTtlMs: number;
  readonly requirePractice: boolean;
  readonly maxPracticeAgeMs: number;
  readonly cacheTtlSeconds: number;
  readonly cacheCapacity: number;
  readonly ledgerCapacity: number;
  readonly maxUploadBytes: number;
}

export type CloudManagementPolicyInput = Partial<CloudManagementPolicy>;

export const DEFAULT_CLOUD_MANAGEMENT_POLICY: CloudManagementPolicy = {
  readOnly: false,
  allowedActions: [...CLOUD_ACTIONS],
  confirmBeforeDeploy: true,
  confirmTtlMs: 300_000,
  requirePractice: true,
  maxPracticeAgeMs: 900_000,
  cacheTtlSeconds: 15,
  cacheCapacity: 128,
  ledgerCapacity: 1000,
  maxUploadBytes: 10 * 1024 * 1024,
};

const POLICY_KEYS = new Set(Object.keys(DEFAULT_CLOUD_MANAGEMENT_POLICY));

function resolvePolicy(input: CloudManagementPolicyInput = {}): CloudManagementPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    fail('POLICY_INVALID', 'policy must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!POLICY_KEYS.has(key)) {
      fail('POLICY_INVALID', `unknown policy key '${key}' (typos fail closed, never silently ignored)`);
    }
  }
  const policy: CloudManagementPolicy = { ...DEFAULT_CLOUD_MANAGEMENT_POLICY, ...input };
  const bad = (msg: string): never => fail('POLICY_INVALID', msg);
  if (typeof policy.readOnly !== 'boolean') bad('policy.readOnly must be a boolean');
  if (typeof policy.confirmBeforeDeploy !== 'boolean') bad('policy.confirmBeforeDeploy must be a boolean');
  if (typeof policy.requirePractice !== 'boolean') bad('policy.requirePractice must be a boolean');
  if (!Array.isArray(policy.allowedActions) || policy.allowedActions.length === 0) {
    bad('policy.allowedActions must be a non-empty array of action names');
  }
  for (const action of policy.allowedActions) {
    if (!CLOUD_ACTIONS.includes(action)) bad(`policy.allowedActions contains unknown action '${String(action)}'`);
  }
  const num = (name: keyof CloudManagementPolicy, min: number, max: number) => {
    const v = policy[name] as number;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      bad(`policy.${name} must be a finite number within ${min}..${max}`);
    }
  };
  num('confirmTtlMs', 1_000, 3_600_000);
  num('maxPracticeAgeMs', 0, 86_400_000);
  num('cacheTtlSeconds', 0, 3_600);
  num('cacheCapacity', 1, 10_000);
  num('ledgerCapacity', 10, 100_000);
  // Code ceiling: configuration narrows within it, never widens past.
  num('maxUploadBytes', 1, 64 * 1024 * 1024);
  return Object.freeze({ ...policy, allowedActions: Object.freeze([...policy.allowedActions]) });
}

// ---------------------------------------------------------------------------
// Redaction + hashing helpers
// ---------------------------------------------------------------------------

const BEARER_RE = /Bearer\s+[A-Za-z0-9._~+/=-]+/g;
const KV_SECRET_RE = /\b(api[_-]?key|access[_-]?token|auth[_-]?token|token|secret|password)\b(\s*[:=]\s*)\S+/gi;

export function redactSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const secret of secrets) {
    if (secret && secret.length >= 4) out = out.split(secret).join('[redacted]');
  }
  return out.replace(BEARER_RE, 'Bearer [redacted]').replace(KV_SECRET_RE, '$1$2[redacted]');
}

function deepRedact<T>(value: T, secrets: readonly string[]): T {
  if (typeof value === 'string') return redactSecrets(value, secrets) as T;
  if (Array.isArray(value)) return value.map((v) => deepRedact(v, secrets)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[redactSecrets(k, secrets)] = deepRedact(v, secrets);
    }
    return out as T;
  }
  return value;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : 1));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function randomId(prefix: string): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `${prefix}-${[...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')}`;
}

function clone<T>(value: T): T {
  return value === undefined ? value : (JSON.parse(JSON.stringify(value)) as T);
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export interface ActionParams {
  provider: string;
  service?: string;
  versionId?: string;
  upload?: UploadVersionInput;
  message?: string;
  reason?: string;
}

export interface ExecuteOptions {
  confirmId?: string;
  /** Client idempotency key: same id + same params replays the result. */
  actionId?: string;
}

export interface Confirmation {
  confirmId: string;
  action: CloudAction;
  summary: string;
  expiresAt: string;
  demo: boolean;
}

export interface LedgerEntry {
  seq: number;
  at: string;
  action: CloudAction;
  provider: string;
  service?: string;
  versionId?: string;
  outcome: 'ok' | 'refused' | 'error';
  detail: string;
  demo: boolean;
  prevHash: string;
  hash: string;
}

export interface CloudManagerOptions {
  providers: readonly CloudProvider[];
  policy?: CloudManagementPolicyInput;
  /**
   * Secret values to scrub from every emitted string (defence in
   * depth; providers already keep credentials in their closure).
   * Values are used only for redaction, never stored in results.
   */
  secretsToRedact?: readonly string[];
  now?: () => number;
}

const SERVICE_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const PARAM_KEYS = new Set(['provider', 'service', 'versionId', 'upload', 'message', 'reason']);
const UPLOAD_KEYS = new Set([
  'mainModule', 'code', 'compatibilityDate', 'compatibilityFlags', 'bindings', 'message',
]);

interface PracticeRecord {
  report: PracticeReport;
  atMs: number;
  dag: Dag;
}

export class CloudManager {
  readonly policy: CloudManagementPolicy;
  private readonly providers = new Map<string, CloudProvider>();
  private readonly secrets: readonly string[];
  private readonly nowFn: () => number;
  private readonly cache: LruTable<unknown>;
  private readonly confirmations = new Map<
    string,
    { hash: string; action: CloudAction; expiresAtMs: number; consumed: boolean }
  >();
  private readonly confirmationExpiry = new Scheduler();
  private readonly practiceRecords = new Map<string, PracticeRecord>();
  private readonly idempotent = new Map<string, { hash: string; result: unknown }>();
  private ledgerEntries: LedgerEntry[] = [];
  private ledgerDropped = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: CloudManagerOptions) {
    this.policy = resolvePolicy(options.policy);
    this.secrets = options.secretsToRedact ?? [];
    this.nowFn = options.now ?? Date.now;
    this.cache = new LruTable({
      capacity: this.policy.cacheCapacity,
      ttlSeconds: this.policy.cacheTtlSeconds === 0 ? undefined : this.policy.cacheTtlSeconds,
      now: this.nowFn,
    });
    for (const provider of options.providers ?? []) {
      if (!provider || typeof provider.id !== 'string' || !provider.id) {
        fail('PROVIDER_INVALID', 'each provider needs a non-empty string id');
      }
      if (this.providers.has(provider.id)) {
        fail('PROVIDER_INVALID', `duplicate provider id '${provider.id}'`);
      }
      this.providers.set(provider.id, provider);
    }
  }

  // -- introspection -------------------------------------------------------

  providerIds(): string[] {
    return [...this.providers.keys()];
  }

  /** Provider connection status for display. Never carries credentials. */
  describeProviders(): { id: string; label: string; demo: boolean }[] {
    return [...this.providers.values()].map((p) => ({ id: p.id, label: p.label, demo: p.demo }));
  }

  ledger(): LedgerEntry[] {
    return clone(this.ledgerEntries);
  }

  ledgerInfo(): { retained: number; dropped: number; capacity: number } {
    return {
      retained: this.ledgerEntries.length,
      dropped: this.ledgerDropped,
      capacity: this.policy.ledgerCapacity,
    };
  }

  /** Recompute the hash chain over retained entries. */
  async verifyLedger(): Promise<boolean> {
    let prevSeq: number | undefined;
    for (const entry of this.ledgerEntries) {
      const { hash, ...base } = entry;
      if ((await sha256Hex(stableStringify(base))) !== hash) return false;
      if (prevSeq !== undefined && entry.seq !== prevSeq + 1) return false;
      prevSeq = entry.seq;
    }
    // Chain linkage within the retained window (first retained entry
    // anchors to a possibly-dropped predecessor).
    for (let i = 1; i < this.ledgerEntries.length; i++) {
      if (this.ledgerEntries[i].prevHash !== this.ledgerEntries[i - 1].hash) return false;
    }
    return true;
  }

  // -- confirmation --------------------------------------------------------

  async requestConfirmation(action: CloudAction, params: ActionParams): Promise<Confirmation> {
    const provider = this.validateAction(action, params);
    if (!CONFIRMABLE_ACTIONS.includes(action)) {
      fail('CONFIRMATION_NOT_APPLICABLE', `action '${action}' does not take a confirmation`);
    }
    this.assertMutationAllowed(action);
    const hash = await this.paramsHash(action, params);
    this.sweepConfirmations();
    if (this.confirmations.size >= 256) {
      fail('CONFIRMATION_LIMIT', 'too many outstanding confirmations; execute or let them expire', 429);
    }
    const confirmId = randomId('confirm');
    const expiresAtMs = this.nowFn() + this.policy.confirmTtlMs;
    this.confirmations.set(confirmId, { hash, action, expiresAtMs, consumed: false });
    this.confirmationExpiry.schedule(confirmId, { dueAt: expiresAtMs });
    return {
      confirmId,
      action,
      summary: this.summarize(action, params, provider),
      expiresAt: new Date(expiresAtMs).toISOString(),
      demo: provider.demo,
    };
  }

  private sweepConfirmations(): void {
    for (const due of this.confirmationExpiry.due(this.nowFn())) {
      const entry = this.confirmations.get(due.id);
      if (entry && !entry.consumed) this.confirmations.delete(due.id);
    }
  }

  private summarize(action: CloudAction, params: ActionParams, provider: CloudProvider): string {
    const demo = provider.demo ? ' [DEMO - no real cloud account]' : '';
    switch (action) {
      case 'stage':
        return `stage a new version of ${params.service} on ${provider.id} ` +
          `(module ${params.upload?.mainModule}, compatibility ${params.upload?.compatibilityDate}); ` +
          `no traffic moves${demo}`;
      case 'promote':
        return `promote ${params.service} version ${params.versionId} on ${provider.id} to 100% of traffic${demo}`;
      case 'big-hook':
        return params.versionId
          ? `big hook: roll ${params.service} on ${provider.id} back to version ${params.versionId} at 100%${demo}`
          : `big hook: roll ${params.service} on ${provider.id} back to its previous deployment${demo}`;
      default:
        return `${action} on ${provider.id}${demo}`;
    }
  }

  // -- validation ----------------------------------------------------------

  private validateAction(action: CloudAction, params: ActionParams): CloudProvider {
    if (!CLOUD_ACTIONS.includes(action)) {
      fail('UNKNOWN_ACTION', `unknown action '${String(action)}'`, 404);
    }
    if (!params || typeof params !== 'object' || Array.isArray(params)) {
      fail('INVALID_PARAMS', 'action params must be an object');
    }
    for (const key of Object.keys(params)) {
      if (!PARAM_KEYS.has(key)) fail('INVALID_PARAMS', `unknown param '${key}'`);
    }
    if (typeof params.provider !== 'string' || !params.provider) {
      fail('INVALID_PARAMS', 'params.provider is required');
    }
    const provider = this.providers.get(params.provider);
    if (!provider) {
      fail(
        'UNKNOWN_PROVIDER',
        `unknown provider '${params.provider}' (configured: ${this.providerIds().join(', ') || 'none'})`,
        404,
      );
    }
    const needsService: CloudAction[] = ['list-versions', 'stage', 'practice', 'promote', 'big-hook'];
    if (needsService.includes(action)) {
      if (typeof params.service !== 'string' || !SERVICE_RE.test(params.service) || params.service.includes('..')) {
        fail('INVALID_PARAMS', `params.service must match ${SERVICE_RE} for action '${action}'`);
      }
    }
    if (action === 'practice' || action === 'promote') {
      if (typeof params.versionId !== 'string' || !VERSION_RE.test(params.versionId)) {
        fail('INVALID_PARAMS', `params.versionId is required and must match ${VERSION_RE} for '${action}'`);
      }
    }
    if (params.versionId !== undefined && !VERSION_RE.test(params.versionId)) {
      fail('INVALID_PARAMS', `params.versionId must match ${VERSION_RE}`);
    }
    if (action === 'stage') this.validateUpload(params.upload);
    for (const field of ['message', 'reason'] as const) {
      const v = params[field];
      if (v !== undefined && (typeof v !== 'string' || v.length > 1000)) {
        fail('INVALID_PARAMS', `params.${field} must be a string of at most 1000 chars`);
      }
    }
    return provider;
  }

  private validateUpload(upload: UploadVersionInput | undefined): void {
    if (!upload || typeof upload !== 'object' || Array.isArray(upload)) {
      fail('INVALID_PARAMS', 'stage requires params.upload {mainModule, code, compatibilityDate}');
    }
    for (const key of Object.keys(upload)) {
      if (!UPLOAD_KEYS.has(key)) fail('INVALID_PARAMS', `unknown upload field '${key}'`);
    }
    if (
      typeof upload.mainModule !== 'string' ||
      !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(upload.mainModule) ||
      upload.mainModule.includes('..')
    ) {
      fail('INVALID_PARAMS', 'upload.mainModule must be a bare module name (no path separators)');
    }
    if (typeof upload.code !== 'string' || upload.code.length === 0) {
      fail('INVALID_PARAMS', 'upload.code must be a non-empty string');
    }
    const bytes = new TextEncoder().encode(upload.code).length;
    if (bytes > this.policy.maxUploadBytes) {
      fail('UPLOAD_TOO_LARGE', `upload.code is ${bytes} bytes; policy maxUploadBytes is ${this.policy.maxUploadBytes}`, 413);
    }
    if (
      typeof upload.compatibilityDate !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}$/.test(upload.compatibilityDate) ||
      Number.isNaN(Date.parse(`${upload.compatibilityDate}T00:00:00Z`)) ||
      // Roundtrip check: Date.parse rolls 2026-02-30 over to March.
      new Date(Date.parse(`${upload.compatibilityDate}T00:00:00Z`)).toISOString().slice(0, 10) !==
        upload.compatibilityDate
    ) {
      fail('INVALID_PARAMS', 'upload.compatibilityDate is required explicitly as YYYY-MM-DD (no silent platform default)');
    }
    if (upload.compatibilityFlags !== undefined) {
      if (!Array.isArray(upload.compatibilityFlags) ||
          upload.compatibilityFlags.some((f) => typeof f !== 'string' || !/^[a-z0-9_]+$/i.test(f))) {
        fail('INVALID_PARAMS', 'upload.compatibilityFlags must be an array of flag names');
      }
    }
    if (upload.bindings !== undefined && !Array.isArray(upload.bindings)) {
      fail('INVALID_PARAMS', 'upload.bindings must be an array when present');
    }
  }

  private assertMutationAllowed(action: CloudAction): void {
    if (!this.policy.allowedActions.includes(action)) {
      fail('ACTION_NOT_ALLOWED', `action '${action}' is not in policy.allowedActions`, 403);
    }
    if (this.policy.readOnly && MUTATING_ACTIONS.includes(action)) {
      fail('READ_ONLY', `policy.readOnly refuses mutation '${action}'`, 403);
    }
  }

  private async paramsHash(action: CloudAction, params: ActionParams): Promise<string> {
    const upload = params.upload
      ? {
          mainModule: params.upload.mainModule,
          codeSha256: await sha256Hex(params.upload.code),
          compatibilityDate: params.upload.compatibilityDate,
          compatibilityFlags: params.upload.compatibilityFlags ?? [],
          bindingsSha256: params.upload.bindings
            ? await sha256Hex(stableStringify(params.upload.bindings))
            : null,
          message: params.upload.message ?? null,
        }
      : null;
    return sha256Hex(stableStringify({
      action,
      provider: params.provider,
      service: params.service ?? null,
      versionId: params.versionId ?? null,
      upload,
      message: params.message ?? null,
      reason: params.reason ?? null,
    }));
  }

  // -- ledger --------------------------------------------------------------

  private async appendLedger(
    action: CloudAction,
    params: ActionParams,
    provider: CloudProvider | undefined,
    outcome: LedgerEntry['outcome'],
    detail: string,
  ): Promise<void> {
    const prev = this.ledgerEntries[this.ledgerEntries.length - 1];
    const base = {
      seq: (prev?.seq ?? this.ledgerDropped) + 1,
      at: new Date(this.nowFn()).toISOString(),
      action,
      provider: params.provider,
      ...(params.service ? { service: params.service } : {}),
      ...(params.versionId ? { versionId: params.versionId } : {}),
      outcome,
      detail: redactSecrets(detail, this.secrets).slice(0, 500),
      demo: provider?.demo ?? false,
      prevHash: prev?.hash ?? 'genesis',
    };
    const hash = await sha256Hex(stableStringify(base));
    this.ledgerEntries.push({ ...base, hash });
    while (this.ledgerEntries.length > this.policy.ledgerCapacity) {
      this.ledgerEntries.shift();
      this.ledgerDropped++;
    }
  }

  // -- execution -----------------------------------------------------------

  /** Serialize mutations + ledger appends; reads run concurrently. */
  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(() => undefined, () => undefined);
    return run;
  }

  async execute<T = unknown>(action: CloudAction, params: ActionParams, opts: ExecuteOptions = {}): Promise<T> {
    if (MUTATING_ACTIONS.includes(action)) {
      return this.enqueue(() => this.executeInternal(action, params, opts)) as Promise<T>;
    }
    return this.executeInternal(action, params, opts) as Promise<T>;
  }

  private async executeInternal(action: CloudAction, params: ActionParams, opts: ExecuteOptions): Promise<unknown> {
    let provider: CloudProvider | undefined;
    try {
      provider = this.validateAction(action, params);
      if (!this.policy.allowedActions.includes(action)) {
        fail('ACTION_NOT_ALLOWED', `action '${action}' is not in policy.allowedActions`, 403);
      }
      if (MUTATING_ACTIONS.includes(action)) this.assertMutationAllowed(action);

      // Idempotency: a replayed actionId returns the recorded result
      // without re-executing (and without needing a fresh confirmation).
      let hash: string | undefined;
      if (opts.actionId !== undefined) {
        if (typeof opts.actionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(opts.actionId)) {
          fail('INVALID_PARAMS', 'actionId must be a short identifier string');
        }
        hash = await this.paramsHash(action, params);
        const prior = this.idempotent.get(opts.actionId);
        if (prior) {
          if (prior.hash !== hash) {
            fail('ACTION_REPLAY_MISMATCH', `actionId '${opts.actionId}' was already used for different params`, 409);
          }
          return clone(prior.result);
        }
      }

      // Practice gate is checked before a confirmation is consumed,
      // so a refused promote does not burn the operator's confirmation.
      if (action === 'promote') this.assertPracticeGate(params);

      if (this.policy.confirmBeforeDeploy && CONFIRMABLE_ACTIONS.includes(action)) {
        hash ??= await this.paramsHash(action, params);
        this.consumeConfirmation(action, opts.confirmId, hash);
      } else if (opts.confirmId !== undefined && CONFIRMABLE_ACTIONS.includes(action)) {
        // A confirmation was presented even though policy does not
        // require one: it must still be valid and is consumed, so a
        // stale/forged id cannot ride along unnoticed.
        hash ??= await this.paramsHash(action, params);
        this.consumeConfirmation(action, opts.confirmId, hash);
      }

      const result = await this.dispatch(action, params, provider);
      const clean = deepRedact(clone(result), this.secrets);
      if (MUTATING_ACTIONS.includes(action)) {
        this.invalidateCache(params.provider, params.service);
        await this.appendLedger(action, params, provider, 'ok', this.summarize(action, params, provider));
        if (opts.actionId !== undefined && hash) {
          if (this.idempotent.size >= 256) {
            const oldest = this.idempotent.keys().next().value as string;
            this.idempotent.delete(oldest);
          }
          this.idempotent.set(opts.actionId, { hash, result: clone(clean) });
        }
      }
      return clean;
    } catch (err) {
      const coded = this.normalizeError(err);
      if (MUTATING_ACTIONS.includes(action) && params && typeof params === 'object') {
        // Refusals and provider errors are ledgered too: the audit
        // trail shows attempts, not only successes. Best-effort: a
        // ledger failure must not mask the original error.
        try {
          await this.appendLedger(
            action,
            { provider: String((params as ActionParams).provider ?? 'unknown'),
              service: (params as ActionParams).service,
              versionId: (params as ActionParams).versionId },
            provider,
            coded.httpStatus >= 500 ? 'error' : 'refused',
            `${coded.code}: ${coded.message}`,
          );
        } catch { /* original error wins */ }
      }
      throw coded;
    }
  }

  private consumeConfirmation(action: CloudAction, confirmId: string | undefined, hash: string): void {
    if (!confirmId) {
      fail(
        'CONFIRMATION_REQUIRED',
        `action '${action}' requires confirmation: request one, review the summary, then execute with confirmId`,
        409,
      );
    }
    const entry = this.confirmations.get(confirmId);
    if (!entry || entry.consumed) {
      fail('CONFIRMATION_INVALID', 'confirmation is unknown or already consumed (single-use)', 409);
    }
    if (entry.expiresAtMs <= this.nowFn()) {
      this.confirmations.delete(confirmId);
      fail('CONFIRMATION_EXPIRED', 'confirmation has expired; request a fresh one', 409);
    }
    if (entry.action !== action || entry.hash !== hash) {
      fail('CONFIRMATION_MISMATCH', 'confirmation was issued for different action/params', 409);
    }
    entry.consumed = true;
    this.confirmations.delete(confirmId);
  }

  private normalizeError(err: unknown): CloudManagementError {
    if (err instanceof CloudManagementError) {
      return new CloudManagementError(
        // A provider-supplied code is untrusted text too.
        /^[A-Z][A-Z0-9_]*$/.test(err.code) ? err.code : 'PROVIDER_ERROR',
        redactSecrets(err.message, this.secrets).slice(0, 500),
        err.httpStatus,
      );
    }
    const message = err instanceof Error ? err.message : String(err);
    return new CloudManagementError(
      'PROVIDER_ERROR',
      redactSecrets(message, this.secrets).slice(0, 500),
      502,
    );
  }

  private cacheKey(action: CloudAction, params: ActionParams): string {
    return `${params.provider}:${action}:${params.service ?? ''}`;
  }

  private invalidateCache(providerId: string, service?: string): void {
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${providerId}:`) && (!service || key.endsWith(`:${service}`) || key.endsWith(':'))) {
        this.cache.delete(key);
      }
    }
  }

  private async dispatch(action: CloudAction, params: ActionParams, provider: CloudProvider): Promise<unknown> {
    const demo = provider.demo;
    switch (action) {
      case 'status': {
        const cached = this.readCache(action, params);
        if (cached) return cached;
        const health = await provider.health();
        const result = { ...health, provider: provider.id, label: provider.label, demo, policy: this.publicPolicy() };
        this.writeCache(action, params, result);
        return result;
      }
      case 'list-services': {
        const cached = this.readCache(action, params);
        if (cached) return cached;
        const services = await provider.listServices();
        const result = { provider: provider.id, demo, services };
        this.writeCache(action, params, result);
        return result;
      }
      case 'list-versions': {
        const cached = this.readCache(action, params);
        if (cached) return cached;
        const [versions, deployments] = await Promise.all([
          provider.listVersions(params.service!),
          provider.listDeployments(params.service!),
        ]);
        const live = deployments[0];
        const annotated = versions.map((v) => {
          const split = live?.versions.find((s) => s.versionId === v.id);
          return split ? { ...v, livePercentage: split.percentage } : v;
        });
        const result = { provider: provider.id, service: params.service, demo, versions: annotated, deployments };
        this.writeCache(action, params, result);
        return result;
      }
      case 'stage': {
        const version = await provider.uploadVersion(params.service!, params.upload!);
        this.recordStage(params, version.id);
        return { provider: provider.id, service: params.service, demo, version };
      }
      case 'practice': {
        const report = await provider.practice(params.service!, params.versionId!);
        this.recordPractice(params, report);
        return report;
      }
      case 'promote': {
        this.assertPracticeGate(params);
        const deployment = await provider.deployVersion(params.service!, params.versionId!, {
          message: params.message,
        });
        return { provider: provider.id, service: params.service, versionId: params.versionId, demo, deployment };
      }
      case 'big-hook': {
        const deployment = await provider.rollback(params.service!, {
          versionId: params.versionId,
          reason: params.reason,
        });
        return {
          provider: provider.id,
          service: params.service,
          demo,
          deployment,
          restoredVersionIds: deployment.versions.map((v) => v.versionId),
        };
      }
      default:
        return fail('UNKNOWN_ACTION', `unknown action '${String(action)}'`, 404);
    }
  }

  private publicPolicy(): Record<string, unknown> {
    const { readOnly, allowedActions, confirmBeforeDeploy, requirePractice } = this.policy;
    return { readOnly, allowedActions: [...allowedActions], confirmBeforeDeploy, requirePractice };
  }

  private readCache(action: CloudAction, params: ActionParams): unknown {
    if (this.policy.cacheTtlSeconds === 0) return undefined;
    const hit = this.cache.get(this.cacheKey(action, params));
    return hit === undefined ? undefined : clone(hit);
  }

  private writeCache(action: CloudAction, params: ActionParams, result: unknown): void {
    if (this.policy.cacheTtlSeconds === 0) return;
    this.cache.set(this.cacheKey(action, params), clone(result));
  }

  // -- ceremony gate (Dag) ---------------------------------------------------

  private ceremonyKey(params: ActionParams, versionId: string): string {
    return `${params.provider}|${params.service}|${versionId}`;
  }

  private ceremonyDag(): Dag {
    const dag = new Dag();
    dag.addNode('stage');
    dag.addNode('practice');
    dag.addNode('promote');
    dag.addEdge('stage', 'practice');
    dag.addEdge('practice', 'promote');
    return dag;
  }

  private recordStage(params: ActionParams, versionId: string): void {
    const key = this.ceremonyKey(params, versionId);
    if (!this.practiceRecords.has(key) && this.practiceRecords.size >= 1024) {
      const oldest = this.practiceRecords.keys().next().value as string;
      this.practiceRecords.delete(oldest);
    }
    const dag = this.ceremonyDag();
    dag.applyState('stage', 'done');
    this.practiceRecords.set(key, {
      report: {
        provider: params.provider, service: params.service!, versionId,
        passed: false, checks: [], at: new Date(this.nowFn()).toISOString(), demo: false,
        note: 'staged; practice not run yet',
      },
      atMs: 0,
      dag,
    });
  }

  private recordPractice(params: ActionParams, report: PracticeReport): void {
    const key = this.ceremonyKey(params, params.versionId!);
    // Bounded state: evict oldest ceremony records past the cap.
    if (!this.practiceRecords.has(key) && this.practiceRecords.size >= 1024) {
      const oldest = this.practiceRecords.keys().next().value as string;
      this.practiceRecords.delete(oldest);
    }
    let record = this.practiceRecords.get(key);
    // A failed practice is terminal in the Dag; a re-practice (e.g.
    // after a transient provider error) starts a fresh graph with the
    // version's existence (stage) already established.
    if (!record || record.dag.node('practice')?.state === 'failed' ||
        record.dag.node('practice')?.state === 'done') {
      const dag = this.ceremonyDag();
      dag.applyState('stage', 'done');
      record = { report, atMs: this.nowFn(), dag };
      this.practiceRecords.set(key, record);
    }
    record.dag.applyState('practice', report.passed ? 'done' : 'failed');
    record.report = report;
    record.atMs = this.nowFn();
  }

  private assertPracticeGate(params: ActionParams): void {
    if (!this.policy.requirePractice) return;
    const record = this.practiceRecords.get(this.ceremonyKey(params, params.versionId!));
    if (!record || record.atMs === 0 || !record.dag.ready().includes('promote')) {
      if (record && record.atMs !== 0 && !record.report.passed) {
        fail('PRACTICE_FAILED', `practice for ${params.service} version ${params.versionId} did not pass; promote refused`, 409);
      }
      fail(
        'PRACTICE_REQUIRED',
        `promote of ${params.service} version ${params.versionId} requires a passing practice first (stage -> practice -> promote)`,
        409,
      );
    }
    if (this.nowFn() - record.atMs > this.policy.maxPracticeAgeMs) {
      fail(
        'PRACTICE_STALE',
        `practice for ${params.service} version ${params.versionId} is older than policy.maxPracticeAgeMs (${this.policy.maxPracticeAgeMs}ms); re-run practice`,
        409,
      );
    }
  }

  // -- convenience verbs (all funnel through execute) ------------------------

  status(provider: string): Promise<unknown> {
    return this.execute('status', { provider });
  }
  listServices(provider: string): Promise<unknown> {
    return this.execute('list-services', { provider });
  }
  listVersions(provider: string, service: string): Promise<unknown> {
    return this.execute('list-versions', { provider, service });
  }
  stage(provider: string, service: string, upload: UploadVersionInput, opts?: ExecuteOptions): Promise<unknown> {
    return this.execute('stage', { provider, service, upload }, opts);
  }
  practice(provider: string, service: string, versionId: string): Promise<PracticeReport> {
    return this.execute<PracticeReport>('practice', { provider, service, versionId });
  }
  promote(provider: string, service: string, versionId: string, opts?: ExecuteOptions): Promise<unknown> {
    return this.execute('promote', { provider, service, versionId }, opts);
  }
  bigHook(
    provider: string,
    service: string,
    opts?: ExecuteOptions & { versionId?: string; reason?: string },
  ): Promise<unknown> {
    const { versionId, reason, ...execOpts } = opts ?? {};
    return this.execute('big-hook', { provider, service, versionId, reason }, execOpts);
  }
}

export function createCloudManager(options: CloudManagerOptions): CloudManager {
  return new CloudManager(options);
}

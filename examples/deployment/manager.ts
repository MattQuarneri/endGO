/**
 * Deployment manager for the endGO deployment example
 * (docs/deployment.design.md).
 *
 * SDEP (src/sdep.ts) is the control plane underneath — DEPLOY to
 * STAGE, PROMOTE to LIVE, ROLLBACK to PREVIOUS — but SDEP itself has
 * no upload, no practice gate, and no precondition on PROMOTE. This
 * manager is the example-level deployment system built above those
 * seams:
 *
 *   uploadPackage  verify hashes/entry/completeness, diff changed
 *                  files, load the package, DEPLOY it to STAGE
 *   practice       rehearsal requests against STAGE, evaluated
 *                  against success criteria set in advance
 *   promote        REFUSES without a passing, non-stale practice
 *                  report for the exact package digest, then PROMOTEs
 *   bigHook        ROLLBACK to PREVIOUS — drag the failing act off
 *                  stage, restore the previous working one
 *
 * The manager wires its gate into the plane itself
 * (options.promoteGuard + policy deploy.allowToLive=false +
 * dispatch.stageHeader='deny'), so a direct PROMOTE/DEPLOY-TO-LIVE
 * through the manager's plane is refused by the same rules — the
 * gate is configured into the protocol seam, not just a convention
 * (docs/sdep-canonical.design.md #5-#7).
 *
 * Honest limits (pending truths, pending-tests/deployment.pending.ts):
 * everything is in-memory (restart loses packages/reports/ledger/
 * PREVIOUS) and uploads are unsigned (uploaded code is trusted code
 * execution — see README).
 */
import { defineEndpoint, endGO } from '../../src/index.js';
import {
  createSdep,
  defineSdepControlEndpoint,
  parseSdepStatement,
  type SdepActor,
} from '../../src/sdep.js';

// ---------------------------------------------------------------------------
// Policy — configuration over codification. Thresholds are data with
// shipped defaults, never constants in control logic. The default
// values are defaults awaiting ratification, not decisions.
// ---------------------------------------------------------------------------

export interface PracticeCriteria {
  /** Minimum rehearsal requests before a report can pass. */
  readonly minRequests?: number;
  /** Maximum fraction of rehearsal responses with status >= 500 (0..1). */
  readonly maxErrorRate?: number;
  /** Maximum p95 rehearsal latency in milliseconds. */
  readonly maxP95Ms?: number;
  /** Named checks that must run and pass. */
  readonly requiredChecks?: readonly string[];
}

export interface DeploymentPolicy {
  readonly practice: {
    readonly minRequests: number;
    readonly maxErrorRate: number;
    readonly maxP95Ms: number;
    readonly requiredChecks: readonly string[];
    /** A passing report older than this no longer promotes. */
    readonly maxPracticeAgeMs: number;
  };
  readonly retention: {
    /** Packages retained (stage/live/previous are never pruned). */
    readonly keepVersions: number;
  };
  readonly autoRollback: {
    readonly enabled: boolean;
    /** Live outcomes considered, most recent first. */
    readonly windowRequests: number;
    /** Error rate (status >= 500) strictly above this pulls the hook. */
    readonly maxErrorRate: number;
  };
}

export interface DeploymentPolicyInput {
  readonly practice?: Partial<DeploymentPolicy['practice']>;
  readonly retention?: Partial<DeploymentPolicy['retention']>;
  readonly autoRollback?: Partial<DeploymentPolicy['autoRollback']>;
}

/** Shipped defaults — defaults awaiting ratification, not decisions. */
export const DEFAULT_DEPLOYMENT_POLICY: DeploymentPolicy = {
  practice: {
    minRequests: 6,
    maxErrorRate: 0,
    maxP95Ms: 1000,
    requiredChecks: ['health', 'list-notes', 'create-note'],
    maxPracticeAgeMs: 15 * 60_000,
  },
  retention: { keepVersions: 5 },
  autoRollback: { enabled: true, windowRequests: 20, maxErrorRate: 0.5 },
};

function resolvePolicy(input: DeploymentPolicyInput = {}): DeploymentPolicy {
  const policy: DeploymentPolicy = {
    practice: { ...DEFAULT_DEPLOYMENT_POLICY.practice, ...input.practice },
    retention: { ...DEFAULT_DEPLOYMENT_POLICY.retention, ...input.retention },
    autoRollback: { ...DEFAULT_DEPLOYMENT_POLICY.autoRollback, ...input.autoRollback },
  };
  const bad = (msg: string) => {
    throw new DeploymentError('POLICY_INVALID', msg, 400);
  };
  if (!Number.isFinite(policy.practice.minRequests) || policy.practice.minRequests < 1)
    bad('practice.minRequests must be >= 1');
  if (!(policy.practice.maxErrorRate >= 0 && policy.practice.maxErrorRate <= 1))
    bad('practice.maxErrorRate must be within 0..1');
  if (!Number.isFinite(policy.practice.maxP95Ms) || policy.practice.maxP95Ms <= 0)
    bad('practice.maxP95Ms must be > 0');
  if (!Number.isFinite(policy.practice.maxPracticeAgeMs) || policy.practice.maxPracticeAgeMs < 0)
    bad('practice.maxPracticeAgeMs must be >= 0');
  if (!Number.isFinite(policy.retention.keepVersions) || policy.retention.keepVersions < 1)
    bad('retention.keepVersions must be >= 1');
  if (!Number.isFinite(policy.autoRollback.windowRequests) || policy.autoRollback.windowRequests < 1)
    bad('autoRollback.windowRequests must be >= 1');
  if (!(policy.autoRollback.maxErrorRate >= 0 && policy.autoRollback.maxErrorRate <= 1))
    bad('autoRollback.maxErrorRate must be within 0..1');
  return policy;
}

// ---------------------------------------------------------------------------
// Packages
// ---------------------------------------------------------------------------

export interface PackageManifest {
  readonly name: string;
  readonly versionLabel: string;
  /** Entry module path within `files`; exports createHandler(host). */
  readonly entry: string;
  /** path -> sha256 hex of the file's UTF-8 contents. */
  readonly files: Readonly<Record<string, string>>;
  /** Success criteria declared with the package (see practice()). */
  readonly criteria?: PracticeCriteria;
}

export interface DeploymentPackage {
  readonly manifest: PackageManifest;
  /** path -> file contents (UTF-8). */
  readonly files: Readonly<Record<string, string>>;
}

export interface ChangedFiles {
  readonly added: string[];
  readonly changed: string[];
  readonly removed: string[];
  readonly unchanged: string[];
}

export interface PackageSummary {
  readonly name: string;
  readonly versionLabel: string;
  readonly entry: string;
  /** sha256 of the canonical manifest (criteria included). */
  readonly digest: string;
  /** SDEP SOURCE reference the handler is registered under. */
  readonly source: string;
  /** SDEP @timestamp version currently staged for this package. */
  readonly sdepVersion: string;
  readonly changedFiles: ChangedFiles;
  readonly uploadedAt: string;
}

export interface PracticeCheck {
  readonly name: string;
  readonly method?: string;
  readonly path: string;
  readonly body?: unknown;
  /** Extra request headers (e.g. content-type/authorization for a rawBody check). */
  readonly headers?: Readonly<Record<string, string>>;
  /** Raw request body, sent verbatim instead of JSON-encoding `body`. */
  readonly rawBody?: string;
  readonly expectStatus?: number;
}

export interface PracticeCheckResult {
  readonly name: string;
  requests: number;
  failures: number;
  passed: boolean;
}

export interface EffectiveCriteria {
  readonly minRequests: number;
  readonly maxErrorRate: number;
  readonly maxP95Ms: number;
  readonly requiredChecks: string[];
}

export interface PracticeReport {
  readonly id: string;
  readonly versionLabel: string;
  readonly digest: string;
  readonly sdepVersion: string;
  /** Effective criteria snapshot the performance was judged against. */
  readonly criteria: EffectiveCriteria;
  readonly criteriaHash: string;
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly requests: number;
  readonly errors: number;
  readonly errorRate: number;
  readonly p95Ms: number;
  readonly checks: PracticeCheckResult[];
  readonly passed: boolean;
  readonly reasons: string[];
}

export interface LedgerEntry {
  readonly seq: number;
  readonly at: string;
  readonly type:
    | 'upload'
    | 'upload_refused'
    | 'stage'
    | 'practice'
    | 'promote'
    | 'promote_refused'
    | 'big_hook'
    | 'big_hook_refused'
    | 'auto_rollback'
    | 'pruned';
  readonly versionLabel?: string;
  readonly digest?: string;
  readonly sdepVersion?: string;
  readonly detail: string;
  readonly prevHash: string;
  readonly hash: string;
}

export class DeploymentError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  constructor(code: string, message: string, httpStatus = 409) {
    super(message);
    this.name = 'DeploymentError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

// ---------------------------------------------------------------------------
// Hashing / canonical JSON (WebCrypto — Bun, Node, Workers, Deno)
// ---------------------------------------------------------------------------

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Packaging step: hash every file and build the manifest a client
 * uploads. The manager re-verifies every hash on upload, so a
 * manifest built elsewhere (CI, another language) works the same.
 */
export async function buildPackage(input: {
  name: string;
  versionLabel: string;
  entry: string;
  files: Record<string, string>;
  criteria?: PracticeCriteria;
}): Promise<DeploymentPackage> {
  const hashes: Record<string, string> = {};
  for (const [path, contents] of Object.entries(input.files)) {
    hashes[path] = await sha256Hex(contents);
  }
  return {
    manifest: {
      name: input.name,
      versionLabel: input.versionLabel,
      entry: input.entry,
      files: hashes,
      ...(input.criteria ? { criteria: input.criteria } : {}),
    },
    files: { ...input.files },
  };
}

// ---------------------------------------------------------------------------
// Package module loading: uploaded file contents -> handler.
//
// Files are self-contained JS ESM. Relative imports are rewritten to
// data: URLs of the sibling files (acyclic graphs only; bare
// specifiers are not resolved — the host injects `endGO` instead).
// Data-URL dynamic import is verified on Bun and Node.
// ---------------------------------------------------------------------------

export type PackageHandler = (request: Request) => Response | Promise<Response>;

/**
 * Package loader seam (docs/dynamic-worker-loader.design.md §4):
 * verified package in, separate STAGE/LIVE fetch handlers out.
 * `digest` is the sha256 of the canonical manifest (criteria
 * included) so loaders can key caches/IDs on exact package identity.
 * Default: the data-URL loader below (Bun/Node). On Cloudflare
 * Workers, inject `createDynamicWorkerLoader` from
 * `endgo/sdep/cloudflare` — Workers forbids dynamic code evaluation,
 * so the default loader cannot run there. Each loader documents the
 * entry-module contract it loads; packages are not reinterpreted
 * across loaders.
 */
export interface LoadedPackage {
  readonly stage: PackageHandler;
  readonly live: PackageHandler;
}

export interface PackageLoader {
  load(pkg: DeploymentPackage, digest: string): Promise<LoadedPackage>;
}

function resolveRelative(fromFile: string, specifier: string): string {
  const parts = fromFile.split('/').slice(0, -1);
  for (const segment of specifier.split('/')) {
    if (segment === '.' || segment === '') continue;
    else if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return parts.join('/');
}

function moduleDataUrl(
  path: string,
  files: Readonly<Record<string, string>>,
  memo: Map<string, string>,
  stack: string[],
): string {
  const cached = memo.get(path);
  if (cached) return cached;
  if (stack.includes(path)) {
    throw new DeploymentError(
      'PACKAGE_INVALID',
      `circular package imports: ${[...stack, path].join(' -> ')}`,
      422,
    );
  }
  const source = files[path];
  if (source === undefined) {
    throw new DeploymentError('PACKAGE_INVALID', `package import of missing file ${path}`, 422);
  }
  const rewritten = source.replace(
    /(\bfrom\s*|\bimport\s*\(\s*|\bimport\s+)(['"])(\.\.?\/[^'"]+)\2/g,
    (_match, prefix: string, quote: string, specifier: string) => {
      const target = resolveRelative(path, specifier);
      const url = moduleDataUrl(target, files, memo, [...stack, path]);
      return `${prefix}${quote}${url}${quote}`;
    },
  );
  // Base64, not percent-encoding: Bun's loader treats some
  // percent-encoded data:text/javascript URLs as text modules
  // (default string export) instead of executable JS. Base64 data
  // URLs import as modules on both Bun and Node (verified).
  const bytes = new TextEncoder().encode(rewritten);
  let binary = '';
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  const url = `data:text/javascript;base64,${btoa(binary)}`;
  memo.set(path, url);
  return url;
}

async function loadPackageHandlers(pkg: DeploymentPackage): Promise<LoadedPackage> {
  const entryUrl = moduleDataUrl(pkg.manifest.entry, pkg.files, new Map(), []);
  let mod: Record<string, unknown>;
  try {
    mod = (await import(entryUrl)) as Record<string, unknown>;
  } catch (err) {
    throw new DeploymentError(
      'PACKAGE_INVALID',
      `package entry ${pkg.manifest.entry} failed to load: ${err instanceof Error ? err.message : String(err)}`,
      422,
    );
  }
  const createHandler = mod.createHandler;
  if (typeof createHandler !== 'function') {
    throw new DeploymentError(
      'PACKAGE_INVALID',
      `package entry ${pkg.manifest.entry} must export createHandler(host)`,
      422,
    );
  }
  // The host seam: package code builds real endGO endpoints +
  // middleware without resolving a bare `endgo` specifier from a
  // data: URL. Separate instances for STAGE and LIVE so practice
  // traffic cannot pollute live state. The sdep slice lets a package
  // mount its own SDEP control plane (SDEP deploying SDEP).
  const host = {
    endGO,
    defineEndpoint,
    sdep: { createSdep, defineSdepControlEndpoint, parseSdepStatement },
  };
  const stage = (createHandler as (h: typeof host) => unknown)(host);
  const live = (createHandler as (h: typeof host) => unknown)(host);
  if (typeof stage !== 'function' || typeof live !== 'function') {
    throw new DeploymentError(
      'PACKAGE_INVALID',
      'createHandler(host) must return a (Request) => Response handler',
      422,
    );
  }
  return { stage: stage as PackageHandler, live: live as PackageHandler };
}

// ---------------------------------------------------------------------------
// Manager
// ---------------------------------------------------------------------------

export interface DeploymentManagerOptions {
  readonly policy?: DeploymentPolicyInput;
  /** Bearer token for the /deploy/* HTTP surface (app.ts). */
  readonly authToken?: string;
  /** Explicitly run without deploy auth (tests/smoke only). */
  readonly allowUnauthenticated?: boolean;
  readonly now?: () => number;
  readonly random?: () => number;
  /** SDEP service path. Default '/api/*' (wildcard routes subpaths). */
  readonly servicePath?: string;
  /**
   * How uploaded packages become handlers. Default: data-URL dynamic
   * import (Bun/Node, entry exports createHandler(host)). Inject the
   * Dynamic Worker Loader adapter on Cloudflare Workers.
   */
  readonly packageLoader?: PackageLoader;
}

interface PackageRecord extends PackageSummary {
  readonly manifest: PackageManifest;
  readonly fileHashes: Record<string, string>;
  readonly seq: number;
}

const DEFAULT_CHECKS: readonly PracticeCheck[] = [
  { name: 'health', method: 'GET', path: '/api/health', expectStatus: 200 },
  { name: 'list-notes', method: 'GET', path: '/api/notes', expectStatus: 200 },
  {
    name: 'create-note',
    method: 'POST',
    path: '/api/notes',
    body: { title: '[practice] rehearsal note' },
    expectStatus: 201,
  },
];

const ACTOR: SdepActor = { subject: 'deployment-manager', scopes: ['sdep:admin'] };
const ENV_HEADER = 'x-endgo-deployment-env';

export class DeploymentManager {
  readonly policy: DeploymentPolicy;
  readonly servicePath: string;
  /**
   * The SDEP plane underneath, with the manager's practice gate and
   * policy wired in: every LIVE-entry verb through this plane
   * (PROMOTE, ROUTE IN LIVE, ROLLBACK IN LIVE, DEPLOY TO LIVE) is
   * refused without practice by the same rules the manager enforces.
   */
  readonly plane: ReturnType<typeof createSdep>['plane'];

  private readonly sdep: ReturnType<typeof createSdep>;
  private readonly packageLoader: PackageLoader;
  private readonly nowFn: () => number;
  private readonly packages = new Map<string, PackageRecord>(); // digest -> record
  private readonly reports: PracticeReport[] = [];
  private readonly ledgerEntries: LedgerEntry[] = [];
  private stageDigest: string | null = null;
  private liveDigest: string | null = null;
  private previousLiveDigest: string | null = null;
  /** Digests pulled by the big hook: quarantined until a fresh practice. */
  private readonly quarantinedAt = new Map<string, number>();
  private lastUploadDigest: string | null = null;
  private liveOutcomes: Array<{ digest: string; error: boolean }> = [];
  private seq = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: DeploymentManagerOptions = {}) {
    if (!options.authToken && !options.allowUnauthenticated) {
      throw new DeploymentError(
        'AUTH_NOT_CONFIGURED',
        'deployment manager fails closed: pass authToken, or explicitly ' +
          'allowUnauthenticated: true for tests/smoke',
        500,
      );
    }
    this.policy = resolvePolicy(options.policy);
    this.packageLoader = options.packageLoader ?? {
      load: (pkg) => loadPackageHandlers(pkg),
    };
    this.servicePath = options.servicePath ?? '/api/*';
    this.nowFn = options.now ?? (() => Date.now());
    this.sdep = createSdep({
      now: this.nowFn,
      ...(options.random ? { random: options.random } : {}),
      ...(options.authToken
        ? { authToken: options.authToken }
        : { allowUnauthenticated: true }),
      policy: {
        // STAGE first, always: packages reach LIVE only via PROMOTE.
        deploy: { allowToLive: false },
        // STAGE is reachable only through the manager, never by a
        // data-plane caller asking for it with a header.
        dispatch: { stageHeader: 'deny' },
      },
      // The plane consults this on every LIVE-entry path (PROMOTE,
      // ROUTE IN LIVE, ROLLBACK IN LIVE, DEPLOY TO LIVE), so no verb
      // can route around the practice gate.
      promoteGuard: ({ version, statement }) => {
        const record = [...this.packages.values()].find((r) => r.sdepVersion === version);
        if (!record) {
          return `${statement.command} refused: ${version} is not a package this manager staged`;
        }
        const refusal =
          statement.command === 'ROLLBACK'
            ? this.rollbackGateRefusal(record)
            : this.practiceGateRefusal(record);
        return refusal ? `${refusal.code}: ${refusal.message}` : true;
      },
    });
    this.plane = this.sdep.plane;
  }

  // -- serialization -----------------------------------------------------
  // Upload/practice/promote/big-hook/evaluate run one at a time, FIFO,
  // so concurrent calls cannot interleave into a corrupt state.

  private enqueue<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private nowIso(): string {
    return new Date(this.nowFn()).toISOString();
  }

  private async appendLedger(
    type: LedgerEntry['type'],
    detail: string,
    record?: PackageRecord,
  ): Promise<LedgerEntry> {
    const prevHash = this.ledgerEntries[this.ledgerEntries.length - 1]?.hash ?? 'genesis';
    const base = {
      seq: this.ledgerEntries.length + 1,
      at: this.nowIso(),
      type,
      ...(record
        ? {
            versionLabel: record.versionLabel,
            digest: record.digest,
            sdepVersion: record.sdepVersion,
          }
        : {}),
      detail,
      prevHash,
    };
    const hash = await sha256Hex(stableStringify(base));
    const entry: LedgerEntry = { ...base, hash };
    this.ledgerEntries.push(entry);
    return entry;
  }

  private resolvePackage(version: string): PackageRecord {
    const byDigest = this.packages.get(version);
    if (byDigest) return byDigest;
    let latest: PackageRecord | undefined;
    for (const record of this.packages.values()) {
      if (record.versionLabel === version || record.sdepVersion === version) {
        if (!latest || record.seq > latest.seq) latest = record;
      }
    }
    if (!latest) {
      throw new DeploymentError('VERSION_NOT_FOUND', `no uploaded package matches ${version}`, 404);
    }
    return latest;
  }

  private summary(record: PackageRecord): PackageSummary {
    const { manifest: _m, fileHashes: _h, seq: _s, ...summary } = record;
    return summary;
  }

  // -- upload ------------------------------------------------------------

  uploadPackage(pkg: DeploymentPackage): Promise<PackageSummary> {
    return this.enqueue(() => this.uploadInternal(pkg));
  }

  private async uploadInternal(pkg: DeploymentPackage): Promise<PackageSummary> {
    const { manifest, files } = pkg ?? ({} as DeploymentPackage);
    try {
      if (!manifest?.name || !manifest.versionLabel || !manifest.entry || !manifest.files || !files) {
        throw new DeploymentError(
          'PACKAGE_INVALID',
          'package must carry manifest {name, versionLabel, entry, files} and file contents',
          422,
        );
      }
      const manifestPaths = Object.keys(manifest.files).sort();
      const filePaths = Object.keys(files).sort();
      const missing = manifestPaths.filter((p) => !(p in files));
      const extra = filePaths.filter((p) => !(p in manifest.files));
      if (missing.length > 0 || extra.length > 0) {
        throw new DeploymentError(
          'PACKAGE_INCOMPLETE',
          `package files do not match manifest (missing: ${missing.join(', ') || 'none'}; extra: ${extra.join(', ') || 'none'})`,
          422,
        );
      }
      if (!(manifest.entry in manifest.files)) {
        throw new DeploymentError(
          'PACKAGE_INCOMPLETE',
          `entry ${manifest.entry} is not in the manifest files`,
          422,
        );
      }
      const fileHashes: Record<string, string> = {};
      for (const path of manifestPaths) {
        const actual = await sha256Hex(files[path]);
        const declared = String(manifest.files[path]).replace(/^sha256:/, '').toLowerCase();
        if (actual !== declared) {
          throw new DeploymentError(
            'HASH_MISMATCH',
            `hash mismatch for ${path}: manifest declares ${declared}, contents hash to ${actual}`,
            422,
          );
        }
        fileHashes[path] = actual;
      }

      // Digest covers the whole manifest, criteria included: the same
      // code re-uploaded with weaker criteria is a different package,
      // and an old practice report cannot carry over to it.
      const digest = await sha256Hex(stableStringify(manifest));
      const source = `sha256:${digest}`;

      const previous = this.lastUploadDigest
        ? this.packages.get(this.lastUploadDigest)
        : undefined;
      const changedFiles: ChangedFiles = { added: [], changed: [], removed: [], unchanged: [] };
      for (const path of manifestPaths) {
        if (!previous || !(path in previous.fileHashes)) changedFiles.added.push(path);
        else if (previous.fileHashes[path] !== fileHashes[path]) changedFiles.changed.push(path);
        else changedFiles.unchanged.push(path);
      }
      if (previous) {
        for (const path of Object.keys(previous.fileHashes)) {
          if (!(path in fileHashes)) changedFiles.removed.push(path);
        }
      }
      changedFiles.removed.sort();

      const handlers = await this.packageLoader.load(pkg, digest);
      this.plane.registerHandler(source, {
        signature: 'REQ_RES',
        handler: (request: Request) =>
          request.headers.get(ENV_HEADER) === 'STAGE'
            ? handlers.stage(request)
            : handlers.live(request),
      });

      const deployed = await this.plane.execute(
        parseSdepStatement(
          `DEPLOY ${this.servicePath} RUNTIME node22 SIGNATURE REQ_RES SOURCE ${source} TO STAGE FLOW IMMEDIATE;`,
        ),
        ACTOR,
      );
      if (!deployed.version) {
        throw new DeploymentError('DEPLOY_FAILED', 'SDEP DEPLOY returned no version', 502);
      }

      const record: PackageRecord = {
        name: manifest.name,
        versionLabel: manifest.versionLabel,
        entry: manifest.entry,
        digest,
        source,
        sdepVersion: deployed.version,
        changedFiles,
        uploadedAt: this.nowIso(),
        manifest,
        fileHashes,
        seq: ++this.seq,
      };
      this.packages.set(digest, record);
      this.stageDigest = digest;
      this.lastUploadDigest = digest;
      await this.appendLedger(
        'upload',
        `uploaded ${manifest.name}@${manifest.versionLabel} to STAGE ` +
          `(added ${changedFiles.added.length}, changed ${changedFiles.changed.length}, ` +
          `removed ${changedFiles.removed.length}, unchanged ${changedFiles.unchanged.length})`,
        record,
      );
      await this.pruneRetention();
      return this.summary(record);
    } catch (err) {
      // Loader refusals (e.g. DynamicWorkerLoaderError) carry a code
      // too: every refused upload is ledgered, whoever refused it.
      const code =
        err instanceof DeploymentError
          ? err.code
          : err && typeof err === 'object' && 'code' in err && typeof err.code === 'string'
            ? err.code
            : null;
      if (code) {
        await this.appendLedger(
          'upload_refused',
          `${code}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      throw err;
    }
  }

  private async pruneRetention(): Promise<void> {
    const keep = this.policy.retention.keepVersions;
    while (this.packages.size > keep) {
      const protectedDigests = new Set(
        [this.stageDigest, this.liveDigest, this.previousLiveDigest].filter(Boolean),
      );
      const oldest = [...this.packages.values()]
        .filter((r) => !protectedDigests.has(r.digest))
        .sort((a, b) => a.seq - b.seq)[0];
      if (!oldest) break;
      this.packages.delete(oldest.digest);
      await this.appendLedger(
        'pruned',
        `retention keepVersions=${keep}: pruned ${oldest.versionLabel} (${oldest.digest.slice(0, 12)}…)`,
        oldest,
      );
    }
  }

  // -- practice ----------------------------------------------------------

  practice(
    version: string,
    options: { criteria?: PracticeCriteria; checks?: readonly PracticeCheck[] } = {},
  ): Promise<PracticeReport> {
    return this.enqueue(() => this.practiceInternal(version, options));
  }

  /**
   * Effective criteria: explicit criteria (practice call, else
   * manifest) merged with policy — and only ever tightening it.
   * Config narrows, never widens: asking for a looser rehearsal than
   * policy allows changes nothing.
   */
  private effectiveCriteria(explicit: PracticeCriteria | undefined): EffectiveCriteria {
    const p = this.policy.practice;
    return {
      minRequests: Math.max(p.minRequests, explicit?.minRequests ?? 0),
      maxErrorRate: Math.min(p.maxErrorRate, explicit?.maxErrorRate ?? 1),
      maxP95Ms: Math.min(p.maxP95Ms, explicit?.maxP95Ms ?? Number.POSITIVE_INFINITY),
      requiredChecks: [...new Set([...p.requiredChecks, ...(explicit?.requiredChecks ?? [])])],
    };
  }

  private async practiceInternal(
    version: string,
    options: { criteria?: PracticeCriteria; checks?: readonly PracticeCheck[] },
  ): Promise<PracticeReport> {
    let record = this.resolvePackage(version);

    // Re-stage if a newer upload took STAGE: the rehearsal must run
    // against this package, not whatever is currently staged.
    if (this.stageDigest !== record.digest) {
      const deployed = await this.plane.execute(
        parseSdepStatement(
          `DEPLOY ${this.servicePath} RUNTIME node22 SIGNATURE REQ_RES SOURCE ${record.source} TO STAGE FLOW IMMEDIATE;`,
        ),
        ACTOR,
      );
      record = { ...record, sdepVersion: deployed.version ?? record.sdepVersion };
      this.packages.set(record.digest, record);
      this.stageDigest = record.digest;
      await this.appendLedger('stage', `re-staged ${record.versionLabel} for practice`, record);
    }

    const explicitCriteria = options.criteria ?? record.manifest.criteria;
    const criteria = this.effectiveCriteria(explicitCriteria);
    const checks = options.checks ?? DEFAULT_CHECKS;
    const startedAt = this.nowIso();

    const results = new Map<string, PracticeCheckResult>(
      checks.map((c) => [c.name, { name: c.name, requests: 0, failures: 0, passed: true }]),
    );
    const latencies: number[] = [];
    let requests = 0;
    let errors = 0;
    while (requests < criteria.minRequests) {
      for (const check of checks) {
        const result = results.get(check.name)!;
        const started = performance.now();
        const response = await this.dispatchStage(check);
        latencies.push(Math.max(0, performance.now() - started));
        requests++;
        result.requests++;
        if (response.status >= 500) errors++;
        const expected = check.expectStatus ?? 200;
        if (response.status !== expected) result.failures++;
        // Drain the body so handlers/streams settle between checks.
        await response.text().catch(() => '');
        if (requests >= criteria.minRequests) break;
      }
      if (checks.length === 0) break;
    }
    for (const result of results.values()) result.passed = result.failures === 0;

    latencies.sort((a, b) => a - b);
    const p95Ms = latencies.length
      ? latencies[Math.min(latencies.length - 1, Math.ceil(0.95 * latencies.length) - 1)]
      : 0;
    const errorRate = requests === 0 ? 1 : errors / requests;

    const reasons: string[] = [];
    if (!explicitCriteria) {
      reasons.push(
        'no success criteria set: declare criteria in the manifest or the practice call — ' +
          'a practice performance without criteria set in advance cannot pass',
      );
    }
    if (requests < criteria.minRequests)
      reasons.push(`only ${requests} rehearsal requests, criteria require ${criteria.minRequests}`);
    if (errorRate > criteria.maxErrorRate)
      reasons.push(`error rate ${errorRate} exceeds maxErrorRate ${criteria.maxErrorRate}`);
    if (p95Ms > criteria.maxP95Ms)
      reasons.push(`p95 ${p95Ms.toFixed(1)}ms exceeds maxP95Ms ${criteria.maxP95Ms}`);
    for (const name of criteria.requiredChecks) {
      const result = results.get(name);
      if (!result) reasons.push(`required check ${name} did not run`);
      else if (!result.passed) reasons.push(`required check ${name} failed`);
    }
    for (const result of results.values()) {
      if (!result.passed && !criteria.requiredChecks.includes(result.name)) {
        reasons.push(`check ${result.name} failed`);
      }
    }

    const report: PracticeReport = {
      id: `practice_${this.reports.length + 1}`,
      versionLabel: record.versionLabel,
      digest: record.digest,
      sdepVersion: record.sdepVersion,
      criteria,
      criteriaHash: await sha256Hex(stableStringify(criteria)),
      startedAt,
      finishedAt: this.nowIso(),
      requests,
      errors,
      errorRate,
      p95Ms,
      checks: [...results.values()],
      passed: reasons.length === 0,
      reasons,
    };
    this.reports.push(report);
    await this.appendLedger(
      'practice',
      `practice ${report.passed ? 'PASSED' : 'FAILED'} for ${record.versionLabel}: ` +
        `${requests} requests, errorRate ${errorRate}, p95 ${p95Ms.toFixed(1)}ms` +
        (reasons.length ? ` — ${reasons.join('; ')}` : ''),
      record,
    );
    return report;
  }

  private dispatchStage(check: PracticeCheck): Promise<Response> {
    const headers = new Headers({ [ENV_HEADER]: 'STAGE', ...(check.headers ?? {}) });
    let body: string | undefined;
    if (check.rawBody !== undefined) {
      body = check.rawBody;
    } else if (check.body !== undefined) {
      if (!headers.has('content-type')) headers.set('content-type', 'application/json');
      body = JSON.stringify(check.body);
    }
    return this.plane.dispatch(
      new Request(`https://stage.internal${check.path}`, {
        method: check.method ?? 'GET',
        headers,
        ...(body !== undefined ? { body } : {}),
      }),
      { environment: 'STAGE', actor: ACTOR },
    );
  }

  // -- promote -----------------------------------------------------------

  promote(version: string): Promise<PackageSummary> {
    return this.enqueue(() => this.promoteInternal(version));
  }

  /**
   * The practice gate as a pure check, shared by promote() and the
   * plane's promoteGuard so both paths enforce identical rules.
   */
  private practiceGateRefusal(
    record: PackageRecord,
  ): { code: string; message: string } | null {
    const report = [...this.reports].reverse().find((r) => r.digest === record.digest);
    if (!report) {
      return {
        code: 'PRACTICE_REQUIRED',
        message:
          `no practice performance for ${record.versionLabel} (${record.digest.slice(0, 12)}…): ` +
          'promotion requires a passing practice report for the exact package digest',
      };
    }
    if (!report.passed) {
      return {
        code: 'PRACTICE_FAILED',
        message: `latest practice for ${record.versionLabel} failed: ${report.reasons.join('; ')}`,
      };
    }
    const hookedAt = this.quarantinedAt.get(record.digest);
    if (hookedAt !== undefined && Date.parse(report.finishedAt) <= hookedAt) {
      return {
        code: 'PRACTICE_REQUIRED',
        message:
          `${record.versionLabel} was pulled by the big hook and is quarantined: ` +
          'a fresh practice performance after the hook is required before it can return to LIVE',
      };
    }
    const ageMs = this.nowFn() - Date.parse(report.finishedAt);
    if (ageMs > this.policy.practice.maxPracticeAgeMs) {
      return {
        code: 'PRACTICE_STALE',
        message:
          `practice report for ${record.versionLabel} is ${ageMs}ms old, ` +
          `policy maxPracticeAgeMs is ${this.policy.practice.maxPracticeAgeMs}`,
      };
    }
    return null;
  }

  /**
   * Rollback gate: restoring a version that once passed practice is
   * always allowed (staleness must not block an emergency restore),
   * but a quarantined version needs a fresh passing practice after
   * the hook, and a never-practiced version cannot enter LIVE via
   * ROLLBACK either.
   */
  private rollbackGateRefusal(
    record: PackageRecord,
  ): { code: string; message: string } | null {
    const report = [...this.reports].reverse().find((r) => r.digest === record.digest);
    if (!report || !report.passed) {
      return {
        code: 'PRACTICE_REQUIRED',
        message:
          `no passing practice performance for ${record.versionLabel}: ` +
          'ROLLBACK cannot bring an unpracticed package to LIVE',
      };
    }
    const hookedAt = this.quarantinedAt.get(record.digest);
    if (hookedAt !== undefined && Date.parse(report.finishedAt) <= hookedAt) {
      return {
        code: 'PRACTICE_REQUIRED',
        message:
          `${record.versionLabel} was pulled by the big hook and is quarantined: ` +
          'a fresh practice performance after the hook is required before it can return to LIVE',
      };
    }
    return null;
  }

  private async promoteInternal(version: string): Promise<PackageSummary> {
    const record = this.resolvePackage(version);
    const refuse = async (code: string, message: string): Promise<never> => {
      await this.appendLedger('promote_refused', `${code}: ${message}`, record);
      throw new DeploymentError(code, message);
    };
    if (this.liveDigest === record.digest) {
      return refuse('ALREADY_LIVE', `${record.versionLabel} is already LIVE`);
    }
    const gateRefusal = this.practiceGateRefusal(record);
    if (gateRefusal) return refuse(gateRefusal.code, gateRefusal.message);
    const report = [...this.reports].reverse().find((r) => r.digest === record.digest)!;
    await this.plane.execute(
      parseSdepStatement(
        `PROMOTE ${this.servicePath}${record.sdepVersion} TO LIVE FLOW IMMEDIATE;`,
      ),
      ACTOR,
    );
    this.previousLiveDigest = this.liveDigest;
    this.liveDigest = record.digest;
    this.liveOutcomes = [];
    await this.appendLedger(
      'promote',
      `promoted ${record.versionLabel} to LIVE on practice report ${report.id}`,
      record,
    );
    return this.summary(record);
  }

  // -- big hook ----------------------------------------------------------

  bigHook(reason = 'manual big hook'): Promise<{ live: PackageSummary; reason: string }> {
    return this.enqueue(() => this.bigHookInternal(reason, 'big_hook'));
  }

  private async bigHookInternal(
    reason: string,
    type: 'big_hook' | 'auto_rollback',
  ): Promise<{ live: PackageSummary; reason: string }> {
    if (!this.liveDigest || !this.previousLiveDigest) {
      await this.appendLedger(
        'big_hook_refused',
        'NO_PREVIOUS: no previous live version to roll back to',
      );
      throw new DeploymentError(
        'NO_PREVIOUS',
        'big hook refused: there is no previous live version to restore',
      );
    }
    const pulled = this.packages.get(this.liveDigest);
    const restoredDigest = this.previousLiveDigest;
    const restoredRecord = this.packages.get(restoredDigest)!;
    // Explicit target, not PREVIOUS: SDEP's PREVIOUS toggles, so a
    // second hook would drag the bad act back on stage.
    await this.plane.execute(
      parseSdepStatement(
        `ROLLBACK ${this.servicePath} IN LIVE TO ${restoredRecord.sdepVersion} FLOW IMMEDIATE;`,
      ),
      ACTOR,
    );
    this.quarantinedAt.set(this.liveDigest, this.nowFn());
    this.previousLiveDigest = null; // consumed: no toggling back
    this.liveDigest = restoredDigest;
    this.liveOutcomes = [];
    const restored = this.packages.get(restoredDigest)!;
    await this.appendLedger(
      type,
      `big hook (${reason}): pulled ${pulled?.versionLabel ?? '?'} off LIVE, ` +
        `restored ${restored.versionLabel}`,
      restored,
    );
    return { live: this.summary(restored), reason };
  }

  // -- live data plane + auto-rollback ------------------------------------

  /**
   * Dispatch a request to LIVE. The plane's policy
   * dispatch.stageHeader='deny' makes any incoming
   * x-sdep-environment header inert: STAGE is reachable only through
   * the manager, never by a data-plane caller asking for it.
   */
  async dispatchLive(request: Request): Promise<Response> {
    const headers = new Headers(request.headers);
    headers.set(ENV_HEADER, 'LIVE');
    // Rebuild rather than mutate: Request headers are immutable, and
    // buffering the body keeps this portable across Bun/Node.
    const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
    const liveRequest = new Request(request.url, {
      method: request.method,
      headers,
      ...(hasBody ? { body: await request.arrayBuffer() } : {}),
    });
    const response = await this.plane.dispatch(liveRequest, {
      environment: 'LIVE',
      actor: { subject: 'anonymous', scopes: [] },
    });
    this.recordOutcome(response.status);
    // Evaluate after serving: a breach pulls the hook for the next
    // request, never retroactively for this one.
    await this.evaluateLive().catch(() => undefined);
    return response;
  }

  recordOutcome(status: number): void {
    if (!this.liveDigest) return;
    this.liveOutcomes.push({ digest: this.liveDigest, error: status >= 500 });
    const cap = Math.max(this.policy.autoRollback.windowRequests * 4, 100);
    if (this.liveOutcomes.length > cap) {
      this.liveOutcomes = this.liveOutcomes.slice(-cap);
    }
  }

  evaluateLive(): Promise<{ hooked: boolean; reason?: string }> {
    return this.enqueue(async () => {
      const { enabled, windowRequests, maxErrorRate } = this.policy.autoRollback;
      if (!enabled || !this.liveDigest || !this.previousLiveDigest) return { hooked: false };
      const window = this.liveOutcomes
        .filter((o) => o.digest === this.liveDigest)
        .slice(-windowRequests);
      if (window.length < windowRequests) return { hooked: false };
      const errorRate = window.filter((o) => o.error).length / window.length;
      if (errorRate <= maxErrorRate) return { hooked: false };
      const reason =
        `auto-rollback: live error rate ${errorRate} over last ${window.length} ` +
        `requests exceeds policy maxErrorRate ${maxErrorRate}`;
      await this.bigHookInternal(reason, 'auto_rollback');
      return { hooked: true, reason };
    });
  }

  // -- introspection -------------------------------------------------------

  ledger(): LedgerEntry[] {
    return [...this.ledgerEntries];
  }

  status(): {
    service: string;
    stage: PackageSummary | null;
    live: PackageSummary | null;
    previousLive: PackageSummary | null;
    packages: PackageSummary[];
    practiceReports: PracticeReport[];
    liveWindow: { requests: number; errors: number; errorRate: number };
    policy: DeploymentPolicy;
  } {
    const byDigest = (digest: string | null) =>
      digest && this.packages.get(digest) ? this.summary(this.packages.get(digest)!) : null;
    const window = this.liveOutcomes
      .filter((o) => o.digest === this.liveDigest)
      .slice(-this.policy.autoRollback.windowRequests);
    const errors = window.filter((o) => o.error).length;
    return {
      service: this.servicePath,
      stage: byDigest(this.stageDigest),
      live: byDigest(this.liveDigest),
      previousLive: byDigest(this.previousLiveDigest),
      packages: [...this.packages.values()]
        .sort((a, b) => a.seq - b.seq)
        .map((r) => this.summary(r)),
      practiceReports: [...this.reports],
      liveWindow: {
        requests: window.length,
        errors,
        errorRate: window.length ? errors / window.length : 0,
      },
      policy: this.policy,
    };
  }
}

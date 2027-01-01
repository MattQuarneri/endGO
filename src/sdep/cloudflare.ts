/**
 * endGO SDEP packages on Cloudflare Dynamic Workers
 * (`endgo/sdep/cloudflare`). Design: docs/dynamic-worker-loader.design.md.
 *
 * The deployment manager's default package loader uses data-URL
 * dynamic import, which cannot run inside a Worker (no dynamic code
 * evaluation). This adapter implements the same loader seam over the
 * Dynamic Worker Loader binding: each uploaded package becomes a
 * sandboxed Dynamic Worker, STAGE and LIVE in separate isolates,
 * reached only through the manager's practice gate / big hook.
 *
 * Package contract (Workers shape, no host injection): the entry
 * module default-exports `{ fetch(request, env, ctx) }` (or a
 * WorkerEntrypoint class); middleware lives inside the package; a
 * package may bundle endGO itself. Modules are precompiled plain JS;
 * relative imports resolve natively; bare specifiers do not resolve.
 *
 * Structural binding types only (the pattern of
 * src/commerce/cloudflare.ts): a Worker passes its real `env.LOADER`
 * binding; core keeps no `@cloudflare/workers-types` dependency.
 * Assignability of the real binding is pinned in
 * type-tests/platform-workers.ts.
 *
 * Security posture: the host's env/secrets are never passed by
 * default, network access defaults to fully cut off
 * (`globalOutbound: null`), and widening either is an explicit host
 * choice — package contents cannot widen anything. Uploads are still
 * trusted code behind the deployment bearer token; signed uploads
 * remain a pending truth. Shipped defaults below are defaults
 * awaiting ratification, not decisions.
 */

// ---------------------------------------------------------------------------
// Structural binding types (real WorkerLoader binding is assignable)
// ---------------------------------------------------------------------------

export interface DynamicWorkerEntrypointLike {
  fetch(request: Request): Promise<Response>;
}

export interface DynamicWorkerStubLike {
  getEntrypoint(): DynamicWorkerEntrypointLike;
}

export interface DynamicWorkerModuleLike {
  js?: string;
  cjs?: string;
  text?: string;
  data?: ArrayBuffer;
  json?: unknown;
  py?: string;
  wasm?: ArrayBuffer | ArrayBufferView;
}

export interface DynamicWorkerSocketLike {
  readonly readable: ReadableStream;
  readonly writable: WritableStream;
  readonly closed: Promise<void>;
  readonly opened: Promise<{
    remoteAddress?: string;
    localAddress?: string;
    tls?: { sni?: string };
  }>;
  readonly upgraded: boolean;
  readonly secureTransport: 'on' | 'off' | 'starttls';
  readonly protocol: 'tcp' | 'udp';
  close(): Promise<void>;
  startTls(options?: unknown): DynamicWorkerSocketLike;
}

export interface DynamicWorkerServiceStubLike {
  fetch(request: Request): Promise<Response>;
  connect(
    address: string | { hostname: string; port: number },
    options?: unknown,
  ): DynamicWorkerSocketLike;
}

export interface DynamicWorkerCodeLike {
  compatibilityDate: string;
  compatibilityFlags?: string[];
  allowExperimental?: boolean;
  limits?: { cpuMs?: number; subRequests?: number };
  mainModule: string;
  modules: Record<string, string | DynamicWorkerModuleLike>;
  env?: Record<string, unknown>;
  globalOutbound?: DynamicWorkerServiceStubLike | null;
  tails?: DynamicWorkerServiceStubLike[];
}

export interface WorkerLoaderLike {
  get(
    id: string,
    getCode: () => DynamicWorkerCodeLike | Promise<DynamicWorkerCodeLike>,
  ): DynamicWorkerStubLike;
  load(code: DynamicWorkerCodeLike): DynamicWorkerStubLike;
}

// ---------------------------------------------------------------------------
// Loader seam (structurally identical to the deployment manager's
// PackageLoader; core must not import from examples/)
// ---------------------------------------------------------------------------

export interface DynamicWorkerPackage {
  readonly manifest: {
    readonly name: string;
    readonly versionLabel: string;
    readonly entry: string;
    readonly files: Readonly<Record<string, string>>;
  };
  readonly files: Readonly<Record<string, string>>;
}

export type DynamicWorkerPackageHandler = (
  request: Request,
) => Response | Promise<Response>;

export interface DynamicWorkerLoadedPackage {
  readonly stage: DynamicWorkerPackageHandler;
  readonly live: DynamicWorkerPackageHandler;
}

export interface DynamicWorkerPackageLoader {
  load(
    pkg: DynamicWorkerPackage,
    digest: string,
  ): Promise<DynamicWorkerLoadedPackage>;
}

// ---------------------------------------------------------------------------
// Policy — configuration over codification, shipped defaults labelled
// ---------------------------------------------------------------------------

export interface DynamicWorkerPolicy {
  /**
   * Network access for packages. 'none' (shipped default):
   * globalOutbound null, fetch/connect throw. 'inherit': omit the
   * field — Cloudflare's default, full internet. 'binding': use the
   * host-supplied globalOutbound service stub (refused if absent).
   */
  readonly outbound: 'none' | 'inherit' | 'binding';
  readonly compatibilityFlags: readonly string[];
  /** Resource limits; unset = platform defaults. No invented numbers. */
  readonly limits: { readonly cpuMs?: number; readonly subRequests?: number };
  /** Sum of module UTF-8 bytes. Shipped default: 10 MiB. */
  readonly maxPackageBytes: number;
  /** Shipped default: 256. */
  readonly maxModules: number;
}

export interface DynamicWorkerPolicyInput {
  readonly outbound?: DynamicWorkerPolicy['outbound'];
  readonly compatibilityFlags?: readonly string[];
  readonly limits?: DynamicWorkerPolicy['limits'];
  readonly maxPackageBytes?: number;
  readonly maxModules?: number;
}

/** Shipped defaults — defaults awaiting ratification, not decisions. */
export const DEFAULT_DYNAMIC_WORKER_POLICY: DynamicWorkerPolicy = {
  outbound: 'none',
  compatibilityFlags: [],
  limits: {},
  maxPackageBytes: 10 * 1024 * 1024,
  maxModules: 256,
};

export class DynamicWorkerLoaderError extends Error {
  readonly code: string;
  readonly httpStatus: number;
  constructor(code: string, message: string, httpStatus = 422) {
    super(message);
    this.name = 'DynamicWorkerLoaderError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface DynamicWorkerLoaderOptions {
  /** The `env.LOADER` worker_loaders binding. Required. */
  readonly loader?: WorkerLoaderLike;
  /**
   * Compatibility date for loaded packages, `YYYY-MM-DD`. Required
   * with no default: a silent default silently changes runtime
   * semantics under a package (same shape as the explicit Paddle
   * environment).
   */
  readonly compatibilityDate?: string;
  readonly policy?: DynamicWorkerPolicyInput;
  /**
   * Bindings/values exposed to packages as `env`. Default: empty —
   * the host's env and secrets are never passed implicitly.
   */
  readonly env?: Readonly<Record<string, unknown>>;
  /** Service stub used only when policy.outbound is 'binding'. */
  readonly globalOutbound?: DynamicWorkerServiceStubLike;
  /** Tail service stubs observing package execution. Default: none. */
  readonly tails?: readonly DynamicWorkerServiceStubLike[];
}

function resolvePolicy(input: DynamicWorkerPolicyInput = {}): DynamicWorkerPolicy {
  const bad = (msg: string): never => {
    throw new DynamicWorkerLoaderError('POLICY_INVALID', msg, 500);
  };
  const known = new Set(['outbound', 'compatibilityFlags', 'limits', 'maxPackageBytes', 'maxModules']);
  for (const key of Object.keys(input)) {
    if (!known.has(key)) bad(`unknown dynamic worker policy key: ${key}`);
  }
  const policy: DynamicWorkerPolicy = {
    outbound: input.outbound ?? DEFAULT_DYNAMIC_WORKER_POLICY.outbound,
    compatibilityFlags: input.compatibilityFlags ?? DEFAULT_DYNAMIC_WORKER_POLICY.compatibilityFlags,
    limits: input.limits ?? DEFAULT_DYNAMIC_WORKER_POLICY.limits,
    maxPackageBytes: input.maxPackageBytes ?? DEFAULT_DYNAMIC_WORKER_POLICY.maxPackageBytes,
    maxModules: input.maxModules ?? DEFAULT_DYNAMIC_WORKER_POLICY.maxModules,
  };
  if (!['none', 'inherit', 'binding'].includes(policy.outbound)) {
    bad(`outbound must be 'none' | 'inherit' | 'binding', got ${String(policy.outbound)}`);
  }
  if (
    !Array.isArray(policy.compatibilityFlags) ||
    policy.compatibilityFlags.some((f) => typeof f !== 'string' || f.length === 0)
  ) {
    bad('compatibilityFlags must be an array of non-empty strings');
  }
  for (const key of Object.keys(policy.limits)) {
    if (key !== 'cpuMs' && key !== 'subRequests') bad(`unknown limits key: ${key}`);
  }
  for (const [name, value] of Object.entries(policy.limits)) {
    if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
      bad(`limits.${name} must be a positive finite number`);
    }
  }
  if (!Number.isFinite(policy.maxPackageBytes) || policy.maxPackageBytes <= 0) {
    bad('maxPackageBytes must be a positive finite number');
  }
  if (!Number.isInteger(policy.maxModules) || policy.maxModules < 1) {
    bad('maxModules must be a positive integer');
  }
  return Object.freeze({
    ...policy,
    compatibilityFlags: Object.freeze([...policy.compatibilityFlags]),
    limits: Object.freeze({ ...policy.limits }),
  });
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const COMPATIBILITY_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function validateModuleName(name: string): void {
  const bad = (why: string): never => {
    throw new DynamicWorkerLoaderError(
      'PACKAGE_INVALID',
      `unsafe package module name ${JSON.stringify(name)}: ${why}`,
    );
  };
  if (typeof name !== 'string' || name.length === 0) bad('empty');
  if (name.startsWith('/')) bad('absolute paths are refused');
  if (name.includes('\\')) bad('backslashes are refused');
  if (name.includes('\0')) bad('NUL bytes are refused');
  for (const segment of name.split('/')) {
    if (segment === '') bad('empty path segment');
    if (segment === '.' || segment === '..') bad('dot segments are refused');
  }
  if (!name.endsWith('.js')) {
    bad('only .js modules load (precompiled plain JavaScript)');
  }
}

/**
 * Create the Dynamic Worker Loader package loader. Fails closed at
 * construction on a missing binding or compatibility date, and at
 * load time on unsafe/oversized packages — before anything is staged.
 */
export function createDynamicWorkerLoader(
  options: DynamicWorkerLoaderOptions,
): DynamicWorkerPackageLoader {
  const loader = options?.loader;
  if (!loader || typeof loader.get !== 'function') {
    throw new DynamicWorkerLoaderError(
      'LOADER_NOT_CONFIGURED',
      'dynamic worker loader fails closed: pass the env.LOADER worker_loaders binding',
      500,
    );
  }
  const compatibilityDate = options.compatibilityDate;
  if (!compatibilityDate || !COMPATIBILITY_DATE_RE.test(compatibilityDate)) {
    throw new DynamicWorkerLoaderError(
      'COMPATIBILITY_DATE_INVALID',
      'compatibilityDate is required explicitly as YYYY-MM-DD (no default: ' +
        'a silent default silently changes runtime semantics under a package)',
      500,
    );
  }
  const policy = resolvePolicy(options.policy);
  if (policy.outbound === 'binding' && options.globalOutbound === undefined) {
    throw new DynamicWorkerLoaderError(
      'POLICY_INVALID',
      "policy.outbound 'binding' requires a host-supplied globalOutbound service stub",
      500,
    );
  }
  const env = options.env ?? {};
  const tails = options.tails ?? [];

  // Config fingerprint for isolate IDs. Env *keys* only: values may be
  // bindings/secrets and are never hashed or logged. Changing an env
  // value under the same keys reuses a warm isolate until it recycles
  // (documented in the example README).
  const configFingerprint = stableStringify({
    compatibilityDate,
    compatibilityFlags: policy.compatibilityFlags,
    outbound: policy.outbound,
    limits: policy.limits,
    envKeys: Object.keys(env).sort(),
    tails: tails.length,
  });

  return {
    async load(pkg, digest) {
      if (!pkg?.manifest?.entry || !pkg.files || typeof digest !== 'string' || !digest) {
        throw new DynamicWorkerLoaderError(
          'PACKAGE_INVALID',
          'package must carry manifest.entry, file contents, and a digest',
        );
      }
      const names = Object.keys(pkg.files);
      if (names.length > policy.maxModules) {
        throw new DynamicWorkerLoaderError(
          'PACKAGE_TOO_LARGE',
          `package has ${names.length} modules, policy maxModules is ${policy.maxModules}`,
        );
      }
      let totalBytes = 0;
      const encoder = new TextEncoder();
      for (const name of names) {
        validateModuleName(name);
        const contents = pkg.files[name];
        if (typeof contents !== 'string') {
          throw new DynamicWorkerLoaderError(
            'PACKAGE_INVALID',
            `module ${name} contents must be a string`,
          );
        }
        totalBytes += encoder.encode(contents).length;
        if (totalBytes > policy.maxPackageBytes) {
          throw new DynamicWorkerLoaderError(
            'PACKAGE_TOO_LARGE',
            `package exceeds policy maxPackageBytes ${policy.maxPackageBytes}`,
          );
        }
      }
      validateModuleName(pkg.manifest.entry);
      if (!(pkg.manifest.entry in pkg.files)) {
        throw new DynamicWorkerLoaderError(
          'PACKAGE_INVALID',
          `entry ${pkg.manifest.entry} is not among the package modules`,
        );
      }

      // Snapshot modules so later mutation of the caller's object
      // cannot change what an ID resolves to (Cloudflare requires the
      // callback to return identical content for an ID).
      const modules: Record<string, string> = {};
      for (const name of names) modules[name] = pkg.files[name];
      const entry = pkg.manifest.entry;

      const buildCode = (): DynamicWorkerCodeLike => ({
        compatibilityDate,
        ...(policy.compatibilityFlags.length
          ? { compatibilityFlags: [...policy.compatibilityFlags] }
          : {}),
        ...(policy.limits.cpuMs !== undefined || policy.limits.subRequests !== undefined
          ? { limits: { ...policy.limits } }
          : {}),
        mainModule: entry,
        modules: { ...modules },
        env: { ...env },
        ...(policy.outbound === 'none'
          ? { globalOutbound: null }
          : policy.outbound === 'binding'
            ? { globalOutbound: options.globalOutbound }
            : {}),
        ...(tails.length ? { tails: [...tails] } : {}),
      });

      const handlerFor = async (
        environment: 'STAGE' | 'LIVE',
      ): Promise<DynamicWorkerPackageHandler> => {
        // Digest + config + environment: identical package+config
        // stays warm; any change, and STAGE vs LIVE, is a new isolate.
        const id = `endgo:${environment.toLowerCase()}:${await sha256Hex(
          `${digest}\n${configFingerprint}`,
        )}`;
        return async (request: Request) => {
          const stub = loader.get(id, buildCode);
          return stub.getEntrypoint().fetch(request);
        };
      };

      return { stage: await handlerFor('STAGE'), live: await handlerFor('LIVE') };
    },
  };
}

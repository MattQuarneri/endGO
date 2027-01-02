/**
 * Cloudflare provider for endGO Cloud Management.
 *
 * Stable Workers Scripts / Versions / Deployments API:
 *   GET  /accounts/{id}/workers/scripts
 *   GET  /accounts/{id}/workers/scripts/{name}/versions
 *   POST /accounts/{id}/workers/scripts/{name}/versions   (multipart stage)
 *   GET  /accounts/{id}/workers/scripts/{name}/deployments
 *   POST /accounts/{id}/workers/scripts/{name}/deployments (promote / big hook)
 *   GET  /user/tokens/verify                              (health)
 *
 * Endpoint shapes checked against Cloudflare's published API docs
 * 2027-01-01; NO live call has been made — live verification is
 * pending truth 31 (docs/cloud-management.design.md §2). The newer
 * beta Workers/Versions resource API is deliberately not used.
 *
 * Credential invariants: the API token lives only in this closure,
 * is sent only as `Authorization: Bearer …` to the pinned origin
 * https://api.cloudflare.com (any other base URL is refused at
 * construction, so config cannot redirect the token), and results
 * are field-picked — raw payloads (which can carry binding secret
 * values) never pass through.
 */
import {
  CloudManagementError,
  defaultCloudFetch,
  redactSecrets,
  type CloudFetch,
  type CloudProvider,
  type DeploymentSummary,
  type PracticeReport,
  type ProviderHealth,
  type ServiceSummary,
  type UploadVersionInput,
  type VersionSummary,
} from './core.js';

export const CLOUDFLARE_API_BASE = 'https://api.cloudflare.com/client/v4';

const ACCOUNT_ID_RE = /^[a-f0-9]{32}$/i;
// Documented script_name pattern (Cloudflare API reference).
const SCRIPT_NAME_RE = /^[a-z0-9_][a-z0-9-_]*$/;
const VERSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface CloudflareProviderOptions {
  accountId: string;
  apiToken: string;
  fetch?: CloudFetch;
  /**
   * Must be exactly the pinned Cloudflare API base when present.
   * Anything else is refused: the token must never be redirectable
   * by configuration (SSRF / credential exfiltration guard).
   */
  baseUrl?: string;
  /** Shipped default 15s, awaiting ratification. Bounds 1s..120s. */
  timeoutMs?: number;
}

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const num = (v: unknown): number | undefined =>
  typeof v === 'number' && Number.isFinite(v) ? v : undefined;

function fail(code: string, message: string, httpStatus = 400): never {
  throw new CloudManagementError(code, message, httpStatus);
}

export function createCloudflareProvider(options: CloudflareProviderOptions): CloudProvider {
  if (!options || typeof options !== 'object') {
    fail('PROVIDER_NOT_CONFIGURED', 'Cloudflare provider requires {accountId, apiToken}');
  }
  const { accountId, apiToken } = options;
  if (typeof accountId !== 'string' || !ACCOUNT_ID_RE.test(accountId)) {
    fail('PROVIDER_NOT_CONFIGURED', 'Cloudflare accountId must be a 32-char hex account id (fail closed)');
  }
  if (typeof apiToken !== 'string' || !apiToken || /[\s\x00-\x1f\x7f]/.test(apiToken)) {
    fail('PROVIDER_NOT_CONFIGURED', 'Cloudflare apiToken is missing or malformed (fail closed)');
  }
  if (options.baseUrl !== undefined && options.baseUrl.replace(/\/$/, '') !== CLOUDFLARE_API_BASE) {
    fail(
      'PROVIDER_BASE_URL_REFUSED',
      `Cloudflare baseUrl is pinned to ${CLOUDFLARE_API_BASE}; refusing a different origin so the token cannot be redirected`,
    );
  }
  const timeoutMs = options.timeoutMs ?? 15_000;
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1_000 || timeoutMs > 120_000) {
    fail('PROVIDER_NOT_CONFIGURED', 'timeoutMs must be within 1000..120000');
  }
  const fetchSeam = options.fetch ?? defaultCloudFetch();
  const accountBase = `${CLOUDFLARE_API_BASE}/accounts/${accountId}/workers`;

  const scriptPath = (service: string): string => {
    if (!SCRIPT_NAME_RE.test(service)) {
      fail('INVALID_PARAMS', `Cloudflare script name '${service}' must match ${SCRIPT_NAME_RE}`);
    }
    return `${accountBase}/scripts/${encodeURIComponent(service)}`;
  };
  const versionId = (id: string): string => {
    if (!VERSION_ID_RE.test(id)) {
      fail('INVALID_PARAMS', `Cloudflare version id must be a UUID, got '${id}'`);
    }
    return id;
  };

  async function call(
    method: string,
    url: string,
    body?: unknown,
    contentType?: string,
  ): Promise<unknown> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiToken}`,
      Accept: 'application/json',
    };
    if (contentType) headers['Content-Type'] = contentType;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(
        () => reject(new CloudManagementError('PROVIDER_TIMEOUT', `Cloudflare API ${method} timed out after ${timeoutMs}ms`, 504)),
        timeoutMs,
      );
    });
    let res;
    try {
      res = await Promise.race([
        fetchSeam(url, { method, headers, ...(body !== undefined ? { body } : {}) }),
        timeout,
      ]);
    } catch (err) {
      if (err instanceof CloudManagementError) throw err;
      // Network error text can embed the URL; never the token (it is
      // a header, not part of the URL), but scrub anyway.
      fail('PROVIDER_ERROR', redactSecrets(`Cloudflare API ${method} request failed: ${err instanceof Error ? err.message : String(err)}`, [apiToken]).slice(0, 300), 502);
    } finally {
      if (timer) clearTimeout(timer);
    }
    let json: unknown;
    try {
      json = await res!.json();
    } catch {
      fail('PROVIDER_RESPONSE_INVALID', `Cloudflare API ${method} returned non-JSON (status ${res!.status})`, 502);
    }
    const envelope = obj(json);
    if (!res!.ok || envelope.success === false) {
      const errors = Array.isArray(envelope.errors) ? envelope.errors : [];
      const first = obj(errors[0]);
      const code = num(first.code);
      const message = str(first.message) ?? 'request failed';
      // Status + provider code/message only, scrubbed and truncated:
      // the raw body is never surfaced (it could echo input).
      fail(
        'PROVIDER_ERROR',
        redactSecrets(`Cloudflare API ${method} failed with ${res!.status}${code ? ` (code ${code})` : ''}: ${message}`, [apiToken]).slice(0, 300),
        res!.status >= 400 && res!.status < 500 ? res!.status : 502,
      );
    }
    if (!('result' in envelope)) {
      fail('PROVIDER_RESPONSE_INVALID', `Cloudflare API ${method} response has no result field`, 502);
    }
    return envelope.result;
  }

  const mapVersion = (raw: unknown): VersionSummary => {
    const v = obj(raw);
    const metadata = obj(v.metadata);
    const annotations = obj(metadata.annotations);
    const id = str(v.id);
    if (!id) fail('PROVIDER_RESPONSE_INVALID', 'Cloudflare version entry has no id', 502);
    return {
      id: id!,
      ...(num(v.number) !== undefined ? { number: num(v.number) } : {}),
      ...(str(metadata.created_on) ? { createdOn: str(metadata.created_on) } : {}),
      ...(str(annotations['workers/message']) ? { message: str(annotations['workers/message']) } : {}),
      ...(str(annotations['workers/tag']) ? { tag: str(annotations['workers/tag']) } : {}),
      // author_email and bindings deliberately dropped (PII / secrets).
    };
  };

  const mapDeployment = (raw: unknown): DeploymentSummary => {
    const d = obj(raw);
    const annotations = obj(d.annotations);
    const id = str(d.id);
    if (!id) fail('PROVIDER_RESPONSE_INVALID', 'Cloudflare deployment entry has no id', 502);
    const versions = (Array.isArray(d.versions) ? d.versions : []).map((entry) => {
      const e = obj(entry);
      const vid = str(e.version_id);
      const percentage = num(e.percentage);
      if (!vid || percentage === undefined) {
        fail('PROVIDER_RESPONSE_INVALID', 'Cloudflare deployment version split is malformed', 502);
      }
      return { versionId: vid!, percentage: percentage! };
    });
    return {
      id: id!,
      ...(str(d.created_on) ? { createdOn: str(d.created_on) } : {}),
      ...(str(d.source) ? { source: str(d.source) } : {}),
      versions,
      ...(str(annotations['workers/message']) ? { message: str(annotations['workers/message']) } : {}),
    };
  };

  async function listDeployments(service: string): Promise<DeploymentSummary[]> {
    const result = obj(await call('GET', `${scriptPath(service)}/deployments?per_page=10`));
    const deployments = result.deployments;
    if (!Array.isArray(deployments)) {
      fail('PROVIDER_RESPONSE_INVALID', 'Cloudflare deployments result has no deployments array', 502);
    }
    return deployments!.map(mapDeployment);
  }

  async function createDeployment(
    service: string,
    versions: { versionId: string; percentage: number }[],
    message?: string,
  ): Promise<DeploymentSummary> {
    const total = versions.reduce((sum, v) => sum + v.percentage, 0);
    if (!versions.length || Math.abs(total - 100) > 0.001) {
      fail('INVALID_PARAMS', `deployment version percentages must total 100, got ${total}`);
    }
    const result = await call(
      'POST',
      `${scriptPath(service)}/deployments`,
      JSON.stringify({
        strategy: 'percentage',
        versions: versions.map((v) => ({ version_id: versionId(v.versionId), percentage: v.percentage })),
        ...(message ? { annotations: { 'workers/message': message.slice(0, 1000) } } : {}),
      }),
      'application/json',
    );
    return mapDeployment(result);
  }

  const provider: CloudProvider = {
    id: 'cloudflare',
    label: 'Cloudflare Workers',
    demo: false,

    async health(): Promise<ProviderHealth> {
      const result = obj(await call('GET', `${CLOUDFLARE_API_BASE}/user/tokens/verify`));
      const status = str(result.status);
      return {
        provider: 'cloudflare',
        ok: status === 'active',
        demo: false,
        detail: status ? `API token status: ${status}` : 'API token verify returned no status',
      };
    },

    async listServices(): Promise<ServiceSummary[]> {
      const result = await call('GET', `${accountBase}/scripts`);
      if (!Array.isArray(result)) {
        fail('PROVIDER_RESPONSE_INVALID', 'Cloudflare scripts result is not an array', 502);
      }
      return result!.map((raw) => {
        const s = obj(raw);
        const name = str(s.id);
        if (!name) fail('PROVIDER_RESPONSE_INVALID', 'Cloudflare script entry has no id', 502);
        return {
          name: name!,
          ...(str(s.created_on) ? { createdOn: str(s.created_on) } : {}),
          ...(str(s.modified_on) ? { modifiedOn: str(s.modified_on) } : {}),
          // usage_model / bindings / etag etc. deliberately dropped.
        };
      });
    },

    async listVersions(service: string): Promise<VersionSummary[]> {
      const result = await call('GET', `${scriptPath(service)}/versions?per_page=100`);
      const items = Array.isArray(result)
        ? result
        : Array.isArray(obj(result).items)
          ? (obj(result).items as unknown[])
          : null;
      if (!items) {
        fail('PROVIDER_RESPONSE_INVALID', 'Cloudflare versions result is not an array', 502);
      }
      return items!.map(mapVersion);
    },

    listDeployments,

    async uploadVersion(service: string, upload: UploadVersionInput): Promise<VersionSummary> {
      const metadata: Obj = {
        main_module: upload.mainModule,
        compatibility_date: upload.compatibilityDate,
        ...(upload.compatibilityFlags?.length
          ? { compatibility_flags: [...upload.compatibilityFlags] }
          : {}),
        ...(upload.bindings ? { bindings: upload.bindings } : {}),
        ...(upload.message ? { annotations: { 'workers/message': upload.message.slice(0, 1000) } } : {}),
      };
      const form = new FormData();
      form.append('metadata', new Blob([JSON.stringify(metadata)], { type: 'application/json' }));
      form.append(
        upload.mainModule,
        new Blob([upload.code], { type: 'application/javascript+module' }),
        upload.mainModule,
      );
      // No explicit Content-Type: fetch sets the multipart boundary.
      const result = await call('POST', `${scriptPath(service)}/versions`, form);
      return mapVersion(result);
    },

    async practice(service: string, id: string): Promise<PracticeReport> {
      // Honest limit (design §6): the stable API surface used here
      // does not hand back a preview URL, so practice verifies the
      // version exists in the deployable list. Preview-URL rehearsal
      // requests are future work, not claimed here.
      versionId(id);
      const versions = await provider.listVersions(service);
      const found = versions.some((v) => v.id === id);
      return {
        provider: 'cloudflare',
        service,
        versionId: id,
        passed: found,
        checks: [
          {
            name: 'version-exists',
            passed: found,
            detail: found
              ? 'version is present in the deployable versions list'
              : 'version not found in the deployable versions list',
          },
        ],
        at: new Date().toISOString(),
        demo: false,
        note: 'existence/deployability check only; no preview-URL rehearsal on this API surface (design §6)',
      };
    },

    async deployVersion(service, id, opts) {
      return createDeployment(service, [{ versionId: versionId(id), percentage: 100 }], opts?.message);
    },

    async rollback(service, opts) {
      if (opts?.versionId) {
        return createDeployment(
          service,
          [{ versionId: versionId(opts.versionId), percentage: 100 }],
          opts.reason ? `big hook: ${opts.reason}` : 'big hook',
        );
      }
      const deployments = await listDeployments(service);
      const current = deployments[0];
      if (!current) {
        fail('NO_PREVIOUS_DEPLOYMENT', `service '${service}' has no deployments to roll back from`, 409);
      }
      const splitKey = (d: DeploymentSummary) =>
        d.versions.map((v) => `${v.versionId}@${v.percentage}`).sort().join(',');
      const previous = deployments.slice(1).find((d) => splitKey(d) !== splitKey(current!));
      if (!previous) {
        fail('NO_PREVIOUS_DEPLOYMENT', `service '${service}' has no previous distinct deployment for the big hook`, 409);
      }
      return createDeployment(
        service,
        previous!.versions,
        opts?.reason ? `big hook: ${opts.reason}` : 'big hook: restore previous deployment',
      );
    },
  };
  return Object.freeze(provider);
}

/**
 * Env path (dashboard): credentials from environment variables only.
 * Missing variables fail closed, naming the variable, never a value.
 */
export function cloudflareProviderFromEnv(
  env: Record<string, string | undefined>,
  opts: { fetch?: CloudFetch; timeoutMs?: number } = {},
): CloudProvider {
  const missing: string[] = [];
  if (!env.CLOUDFLARE_API_TOKEN) missing.push('CLOUDFLARE_API_TOKEN');
  if (!env.CLOUDFLARE_ACCOUNT_ID) missing.push('CLOUDFLARE_ACCOUNT_ID');
  if (missing.length) {
    fail(
      'PROVIDER_NOT_CONFIGURED',
      `Cloudflare provider not configured: set ${missing.join(' and ')} in the environment (fail closed)`,
      503,
    );
  }
  return createCloudflareProvider({
    accountId: env.CLOUDFLARE_ACCOUNT_ID!,
    apiToken: env.CLOUDFLARE_API_TOKEN!,
    fetch: opts.fetch,
    timeoutMs: opts.timeoutMs,
  });
}

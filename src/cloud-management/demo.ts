/**
 * Demo provider for endGO Cloud Management: in-memory services,
 * versions, and deployments so the dashboard is demonstrable with no
 * keys. Every record carries `demo: true`, the provider id is `demo`,
 * and the manager/dashboard label it in every surface — demo data
 * must never be confusable with a real account (design §4.5).
 * Uploaded code is stored only to decide practice outcomes and is
 * never returned.
 */
import {
  CloudManagementError,
  type CloudProvider,
  type DeploymentSummary,
  type PracticeReport,
  type ServiceSummary,
  type UploadVersionInput,
  type VersionSummary,
} from './core.js';

interface DemoVersion extends VersionSummary {
  code: string;
}
interface DemoService {
  name: string;
  createdOn: string;
  versions: DemoVersion[];
  deployments: DeploymentSummary[];
}

function fail(code: string, message: string, httpStatus = 400): never {
  throw new CloudManagementError(code, message, httpStatus);
}

export function createDemoProvider(): CloudProvider {
  let versionSeq = 0;
  let deploymentSeq = 0;
  const now = () => new Date().toISOString();
  const nextVersionId = () => `demo-ver-${++versionSeq}`;
  const nextDeploymentId = () => `demo-dep-${++deploymentSeq}`;

  const seedService = (name: string, labels: string[], liveIndex: number): DemoService => {
    const versions: DemoVersion[] = labels.map((label, i) => ({
      id: nextVersionId(),
      number: i + 1,
      createdOn: now(),
      message: label,
      demo: true,
      code: `// demo ${name} ${label}\nexport default { fetch: () => new Response("demo") };`,
    }));
    return {
      name,
      createdOn: now(),
      versions,
      deployments: [{
        id: nextDeploymentId(),
        createdOn: now(),
        source: 'demo-seed',
        versions: [{ versionId: versions[liveIndex].id, percentage: 100 }],
        message: 'demo seed deployment',
        demo: true,
      }],
    };
  };

  const services = new Map<string, DemoService>([
    ['demo-api', seedService('demo-api', ['demo api v1', 'demo api v2 (staged, not live)'], 0)],
    ['demo-site', seedService('demo-site', ['demo site v1'], 0)],
  ]);

  const requireService = (name: string): DemoService => {
    const service = services.get(name);
    if (!service) fail('SERVICE_NOT_FOUND', `demo service '${name}' does not exist`, 404);
    return service!;
  };
  const publicVersion = (v: DemoVersion): VersionSummary => {
    const { code: _code, ...rest } = v;
    return { ...rest };
  };
  const deploy = (service: DemoService, versionId: string, message?: string): DeploymentSummary => {
    const deployment: DeploymentSummary = {
      id: nextDeploymentId(),
      createdOn: now(),
      source: 'demo',
      versions: [{ versionId, percentage: 100 }],
      ...(message ? { message } : {}),
      demo: true,
    };
    service.deployments.unshift(deployment);
    return { ...deployment, versions: deployment.versions.map((v) => ({ ...v })) };
  };

  const provider: CloudProvider = {
    id: 'demo',
    label: 'Demo provider (in-memory, no real cloud account)',
    demo: true,

    async health() {
      return {
        provider: 'demo',
        ok: true,
        demo: true,
        detail: 'DEMO provider: in-memory data, no real cloud account connected',
      };
    },

    async listServices(): Promise<ServiceSummary[]> {
      return [...services.values()].map((s) => ({
        name: s.name,
        createdOn: s.createdOn,
        liveVersionIds: s.deployments[0]?.versions.map((v) => v.versionId) ?? [],
        demo: true,
      }));
    },

    async listVersions(service: string): Promise<VersionSummary[]> {
      // Newest first, matching the Cloudflare list convention.
      return [...requireService(service).versions].reverse().map(publicVersion);
    },

    async listDeployments(service: string): Promise<DeploymentSummary[]> {
      return requireService(service).deployments.map((d) => ({
        ...d,
        versions: d.versions.map((v) => ({ ...v })),
      }));
    },

    async uploadVersion(service: string, upload: UploadVersionInput): Promise<VersionSummary> {
      const existing = services.get(service);
      const target = existing ?? {
        name: service, createdOn: now(), versions: [], deployments: [],
      };
      if (!existing) services.set(service, target);
      const version: DemoVersion = {
        id: nextVersionId(),
        number: target.versions.length + 1,
        createdOn: now(),
        ...(upload.message ? { message: upload.message } : {}),
        demo: true,
        code: upload.code,
      };
      target.versions.push(version);
      return publicVersion(version);
    },

    async practice(service: string, versionId: string): Promise<PracticeReport> {
      const target = requireService(service);
      const version = target.versions.find((v) => v.id === versionId);
      if (!version) fail('VERSION_NOT_FOUND', `demo version '${versionId}' does not exist on '${service}'`, 404);
      // Deterministic demo rehearsal: code containing PRACTICE_FAIL
      // fails the health check, so the gate is demonstrable.
      const healthy = !version!.code.includes('PRACTICE_FAIL');
      const checks = [
        { name: 'health', passed: healthy, detail: healthy ? 'demo health check 200' : 'demo health check 500 (PRACTICE_FAIL marker)' },
        { name: 'list', passed: true, detail: 'demo list check 200' },
        { name: 'create', passed: healthy, detail: healthy ? 'demo create check 201' : 'demo create check skipped after health failure' },
      ];
      return {
        provider: 'demo',
        service,
        versionId,
        passed: checks.every((c) => c.passed),
        checks,
        at: now(),
        demo: true,
        note: 'simulated rehearsal checks (demo provider)',
      };
    },

    async deployVersion(service: string, versionId: string, opts) {
      const target = requireService(service);
      if (!target.versions.some((v) => v.id === versionId)) {
        fail('VERSION_NOT_FOUND', `demo version '${versionId}' does not exist on '${service}'`, 404);
      }
      return deploy(target, versionId, opts?.message);
    },

    async rollback(service: string, opts) {
      const target = requireService(service);
      if (opts?.versionId) {
        if (!target.versions.some((v) => v.id === opts.versionId)) {
          fail('VERSION_NOT_FOUND', `demo version '${opts.versionId}' does not exist on '${service}'`, 404);
        }
        return deploy(target, opts.versionId, opts.reason ? `big hook: ${opts.reason}` : 'big hook');
      }
      const current = target.deployments[0];
      const previous = target.deployments.slice(1).find(
        (d) => d.versions[0]?.versionId !== current?.versions[0]?.versionId,
      );
      if (!previous) {
        fail('NO_PREVIOUS_DEPLOYMENT', `demo service '${service}' has no previous distinct deployment for the big hook`, 409);
      }
      return deploy(
        target,
        previous!.versions[0].versionId,
        opts?.reason ? `big hook: ${opts.reason}` : 'big hook: restore previous deployment',
      );
    },
  };
  return Object.freeze(provider);
}

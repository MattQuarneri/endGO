/**
 * endGO deployment example — app factory + HTTP surface.
 *
 *   POST /deploy/packages   upload a package (manifest + files) to STAGE
 *   POST /deploy/practice   run the practice performance against STAGE
 *   POST /deploy/promote    promote to LIVE (refused without practice)
 *   POST /deploy/big-hook   roll LIVE back to the previous working act
 *   GET  /deploy/status     stage / live / previous / packages / policy
 *   GET  /deploy/ledger     hash-chained audit ledger
 *   /api/*                  data plane, dispatched LIVE via SDEP
 *
 * /deploy/* requires `Authorization: Bearer <authToken>` from explicit
 * configuration and fails closed when unset (allowUnauthenticated is
 * an explicit opt-in for tests/smoke). STAGE is never exposed here:
 * data-plane requests always dispatch LIVE, whatever headers say.
 *
 * Design: docs/deployment.design.md. Guide: README.md in this folder.
 */
import {
  DeploymentError,
  DeploymentManager,
  type DeploymentManagerOptions,
} from './manager.js';

export {
  buildPackage,
  sha256Hex,
  DeploymentError,
  DeploymentManager,
  DEFAULT_DEPLOYMENT_POLICY,
  type ChangedFiles,
  type DeploymentManagerOptions,
  type DeploymentPackage,
  type DeploymentPolicy,
  type DeploymentPolicyInput,
  type LedgerEntry,
  type LoadedPackage,
  type PackageHandler,
  type PackageLoader,
  type PackageManifest,
  type PackageSummary,
  type PracticeCheck,
  type PracticeCriteria,
  type PracticeReport,
} from './manager.js';
export { samplePackage } from './packages.js';

export interface DeploymentApp {
  readonly fetch: (request: Request) => Promise<Response>;
  readonly manager: DeploymentManager;
  /** SDEP plane underneath, practice gate + policy wired in (see manager.ts). */
  readonly plane: DeploymentManager['plane'];
}

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function errorJson(err: unknown): Response {
  if (err instanceof DeploymentError) {
    return json(err.httpStatus, { error: { code: err.code, message: err.message } });
  }
  // Loader refusals carry the same code/httpStatus shape.
  if (
    err &&
    typeof err === 'object' &&
    'code' in err &&
    typeof err.code === 'string' &&
    'httpStatus' in err &&
    typeof err.httpStatus === 'number'
  ) {
    return json(err.httpStatus, {
      error: { code: err.code, message: err instanceof Error ? err.message : String(err) },
    });
  }
  return json(500, {
    error: { code: 'INTERNAL_ERROR', message: err instanceof Error ? err.message : String(err) },
  });
}

async function readJson(request: Request): Promise<Record<string, unknown>> {
  const text = await request.text();
  if (!text) return {};
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new DeploymentError('BAD_JSON', 'request body must be a JSON object', 400);
    }
    return parsed as Record<string, unknown>;
  } catch (err) {
    if (err instanceof DeploymentError) throw err;
    throw new DeploymentError('BAD_JSON', 'request body is not valid JSON', 400);
  }
}

export function createDeploymentApp(options: DeploymentManagerOptions = {}): DeploymentApp {
  const manager = new DeploymentManager(options);
  const authToken = options.authToken;

  const authorized = (request: Request): boolean => {
    if (!authToken) return options.allowUnauthenticated === true;
    const header = request.headers.get('authorization') ?? '';
    const presented = header.startsWith('Bearer ') ? header.slice('Bearer '.length) : '';
    // Length-checked constant-work comparison; this is an example,
    // production wiring should use its platform's secret comparison.
    if (presented.length !== authToken.length) return false;
    let diff = 0;
    for (let i = 0; i < authToken.length; i++) {
      diff |= presented.charCodeAt(i) ^ authToken.charCodeAt(i);
    }
    return diff === 0;
  };

  const fetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const path = url.pathname;

    if (path === '/' && request.method === 'GET') {
      return json(200, {
        name: 'endGO deployment example',
        deploy: [
          'POST /deploy/packages',
          'POST /deploy/practice',
          'POST /deploy/promote',
          'POST /deploy/big-hook',
          'GET /deploy/status',
          'GET /deploy/ledger',
        ],
        dataPlane: '/api/* (LIVE via SDEP)',
      });
    }

    if (path === '/api' || path.startsWith('/api/')) {
      return manager.dispatchLive(request);
    }

    if (path.startsWith('/deploy/')) {
      if (!authorized(request)) {
        return json(401, {
          error: { code: 'UNAUTHORIZED', message: 'deploy endpoints require a bearer token' },
        });
      }
      try {
        if (path === '/deploy/packages' && request.method === 'POST') {
          const body = await readJson(request);
          const summary = await manager.uploadPackage(body as never);
          return json(201, summary);
        }
        if (path === '/deploy/practice' && request.method === 'POST') {
          const body = await readJson(request);
          const report = await manager.practice(String(body.version ?? ''), {
            ...(body.criteria ? { criteria: body.criteria as never } : {}),
            ...(body.checks ? { checks: body.checks as never } : {}),
          });
          return json(200, report);
        }
        if (path === '/deploy/promote' && request.method === 'POST') {
          const body = await readJson(request);
          return json(200, await manager.promote(String(body.version ?? '')));
        }
        if (path === '/deploy/big-hook' && request.method === 'POST') {
          const body = await readJson(request);
          return json(200, await manager.bigHook(String(body.reason ?? 'manual big hook')));
        }
        if (path === '/deploy/status' && request.method === 'GET') {
          return json(200, manager.status());
        }
        if (path === '/deploy/ledger' && request.method === 'GET') {
          return json(200, { entries: manager.ledger() });
        }
        return json(404, {
          error: { code: 'NOT_FOUND', message: `no deploy route ${request.method} ${path}` },
        });
      } catch (err) {
        return errorJson(err);
      }
    }

    return json(404, { error: { code: 'NOT_FOUND', message: `no route ${path}` } });
  };

  return { fetch, manager, plane: manager.plane };
}

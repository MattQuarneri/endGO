/**
 * endGO deployment host Worker — SDEP packages on Dynamic Workers.
 * Design: docs/dynamic-worker-loader.design.md. Runbook: ../README.md.
 *
 * The host runs endGO's deployment manager + SDEP control plane;
 * uploaded packages run as sandboxed Dynamic Workers (separate STAGE
 * and LIVE isolates), promoted only through the practice gate.
 *
 * Fail closed: without a real deploy token, loader binding, and
 * explicit compatibility date, every request gets 503 config_error
 * naming what is missing (never values).
 *
 * Honest limit: manager state (packages, practice reports, ledger,
 * PREVIOUS) is isolate-local memory. An isolate restart loses it;
 * durable deployment store is pending truth 12/16. Packages already
 * promoted keep serving only while this isolate remembers them.
 */
import { createDeploymentApp, type DeploymentApp } from '../../deployment/app.js';
import {
  createDynamicWorkerLoader,
  type WorkerLoaderLike,
} from '../../../src/sdep/cloudflare.js';

export interface DeploymentCloudflareEnv {
  readonly LOADER?: WorkerLoaderLike;
  /** Secret: bearer token for /deploy/*. Set via `wrangler secret put`. */
  readonly ENDGO_DEPLOY_TOKEN?: string;
  /** Explicit compatibility date for packages, YYYY-MM-DD. No default. */
  readonly ENDGO_COMPATIBILITY_DATE?: string;
}

const PLACEHOLDER = /placeholder|replace[_-]?me|changeme/i;

function configProblems(env: DeploymentCloudflareEnv): string[] {
  const problems: string[] = [];
  if (!env.LOADER || typeof env.LOADER.get !== 'function') {
    problems.push('LOADER worker_loaders binding missing');
  }
  if (
    !env.ENDGO_DEPLOY_TOKEN ||
    env.ENDGO_DEPLOY_TOKEN.length < 16 ||
    PLACEHOLDER.test(env.ENDGO_DEPLOY_TOKEN)
  ) {
    problems.push('ENDGO_DEPLOY_TOKEN secret missing, placeholder, or under 16 chars');
  }
  if (!env.ENDGO_COMPATIBILITY_DATE || !/^\d{4}-\d{2}-\d{2}$/.test(env.ENDGO_COMPATIBILITY_DATE)) {
    problems.push('ENDGO_COMPATIBILITY_DATE var missing or not YYYY-MM-DD');
  }
  return problems;
}

// Composition cached in a single slot keyed on token+date so the
// manager (mutex, ledger, gate state) survives across requests
// within one isolate; a config change rebuilds it.
let cached: { token: string; date: string; app: DeploymentApp } | null = null;

function appFor(env: DeploymentCloudflareEnv): DeploymentApp {
  const token = env.ENDGO_DEPLOY_TOKEN!;
  const date = env.ENDGO_COMPATIBILITY_DATE!;
  if (cached && cached.token === token && cached.date === date) return cached.app;
  const app = createDeploymentApp({
    authToken: token,
    packageLoader: createDynamicWorkerLoader({
      loader: env.LOADER,
      compatibilityDate: date,
      // Shipped defaults: outbound 'none' (packages cut off from the
      // network), env {} (host secrets never passed). Widen here, in
      // host code, deliberately — never from package contents.
    }),
  });
  cached = { token, date, app };
  return app;
}

export default {
  async fetch(request: Request, env: DeploymentCloudflareEnv): Promise<Response> {
    const problems = configProblems(env);
    if (problems.length > 0) {
      return new Response(
        JSON.stringify({ error: { code: 'config_error', problems } }, null, 2),
        { status: 503, headers: { 'content-type': 'application/json' } },
      );
    }
    return appFor(env).fetch(request);
  },
};

import {
  materializeModule,
  materializeRoute,
  seedPutVersion,
  type StagedModule,
  type StagedRoute,
} from "./pipeline";
import type { StateStore } from "./store";

type PersistedModuleRecord = Omit<StagedModule, "localFilePath">;
type PersistedRouteRecord = Omit<StagedRoute, "localArtifactPath">;

interface PersistedManifest {
  schema: "endgo.state/v1";
  updatedAt: string;
  modules: Record<string, PersistedModuleRecord>;
  routes: Record<string, PersistedRouteRecord>;
}

export interface ManifestDelta {
  etag: string;
  updatedModules: StagedModule[];
  updatedRoutes: StagedRoute[];
  deletedRouteIds: string[];
}

export interface PollOptions {
  intervalMs?: number;
  jitterMs?: number;
  onDelta: (delta: ManifestDelta) => Promise<void>;
  onError?: (err: unknown) => void;
}

const MANIFEST_KEY = "state/manifest.json";

export class StateManifest {
  private modules = new Map<string, PersistedModuleRecord>();
  private routes = new Map<string, PersistedRouteRecord>();
  private currentEtag: string | null = null;
  private ioQueue: Promise<void> = Promise.resolve();

  constructor(private readonly store: StateStore) {}

  async load(): Promise<{
    modules: StagedModule[];
    routes: StagedRoute[];
    maxVersion: number;
  }> {
    const meta = await this.store.stat(MANIFEST_KEY);
    if (!meta) {
      this.currentEtag = null;
      return { modules: [], routes: [], maxVersion: 0 };
    }

    const rawText = await this.store.getText(MANIFEST_KEY);
    if (!rawText) {
      return { modules: [], routes: [], maxVersion: 0 };
    }

    const raw = JSON.parse(rawText) as PersistedManifest;
    let maxVersion = 0;
    const hydratedModules: StagedModule[] = [];
    const hydratedRoutes: StagedRoute[] = [];

    for (const [specifier, mod] of Object.entries(raw.modules ?? {})) {
      const materialized = await materializeModule(mod, this.store);
      if (materialized) {
        this.modules.set(specifier, mod);
        hydratedModules.push(materialized);
        maxVersion = Math.max(maxVersion, Number(mod.version) || 0);
      } else {
        console.warn(`[endGO] Missing module in ${this.store.kind} store: ${mod.storeKey}`);
      }
    }

    for (const [id, route] of Object.entries(raw.routes ?? {})) {
      const materialized = await materializeRoute(route, this.store);
      if (materialized) {
        this.routes.set(id, route);
        hydratedRoutes.push(materialized);
        maxVersion = Math.max(maxVersion, Number(route.version) || 0);
      } else {
        console.warn(`[endGO] Missing route source in ${this.store.kind} store: ${route.sourceKey}`);
      }
    }

    this.currentEtag = meta.etag;
    return { modules: hydratedModules, routes: hydratedRoutes, maxVersion };
  }

  recordModule(mod: StagedModule): Promise<void> {
    const { localFilePath: _, ...persisted } = mod;
    this.modules.set(mod.specifier, persisted);
    return this.flush();
  }

  recordRoute(route: StagedRoute): Promise<void> {
    const { localArtifactPath: _, ...persisted } = route;
    this.routes.set(route.id, persisted);
    return this.flush();
  }

  removeRoute(routeId: string): Promise<void> {
    this.routes.delete(routeId);
    return this.flush();
  }

  listModules(): PersistedModuleRecord[] {
    return Array.from(this.modules.values());
  }

  private flush(): Promise<void> {
    const next = this.ioQueue.then(async () => {
      const snapshot: PersistedManifest = {
        schema: "endgo.state/v1",
        updatedAt: new Date().toISOString(),
        modules: Object.fromEntries(this.modules),
        routes: Object.fromEntries(this.routes),
      };

      await this.store.put(MANIFEST_KEY, JSON.stringify(snapshot, null, 2), {
        atomic: true,
        contentType: "application/json",
      });

      // Record our own write's ETag so the next poll tick does not re-download it
      const meta = await this.store.stat(MANIFEST_KEY);
      if (meta) this.currentEtag = meta.etag;
    });

    this.ioQueue = next.catch(() => {});
    return next;
  }

  /** Checks ETag and materializes only changed or deleted entries */
  sync(): Promise<ManifestDelta | null> {
    let delta: ManifestDelta | null = null;

    const next = this.ioQueue.then(async () => {
      const meta = await this.store.stat(MANIFEST_KEY);
      if (!meta || meta.etag === this.currentEtag) {
        return; // Fast-path: nothing changed
      }

      const rawText = await this.store.getText(MANIFEST_KEY);
      if (!rawText) return;

      const postMeta = await this.store.stat(MANIFEST_KEY);
      const remote = JSON.parse(rawText) as PersistedManifest;

      const updatedModules: StagedModule[] = [];
      const updatedRoutes: StagedRoute[] = [];
      const deletedRouteIds: string[] = [];
      let maxVersion = 0;

      // 1. Diff @end/* modules
      const remoteModules = remote.modules ?? {};
      for (const [specifier, rMod] of Object.entries(remoteModules)) {
        maxVersion = Math.max(maxVersion, Number(rMod.version) || 0);
        const lMod = this.modules.get(specifier);
        if (!lMod || lMod.version !== rMod.version || lMod.storeKey !== rMod.storeKey) {
          const materialized = await materializeModule(rMod, this.store);
          if (materialized) {
            this.modules.set(specifier, rMod);
            updatedModules.push(materialized);
          }
        }
      }
      for (const specifier of this.modules.keys()) {
        if (!(specifier in remoteModules)) {
          this.modules.delete(specifier);
        }
      }

      // 2. Diff routes (version, source hash, or route metadata changes)
      const remoteRoutes = remote.routes ?? {};
      for (const [id, rRoute] of Object.entries(remoteRoutes)) {
        maxVersion = Math.max(maxVersion, Number(rRoute.version) || 0);
        const lRoute = this.routes.get(id);
        const changed =
          !lRoute ||
          lRoute.version !== rRoute.version ||
          lRoute.srcHash !== rRoute.srcHash ||
          lRoute.meta.method !== rRoute.meta.method ||
          lRoute.meta.path !== rRoute.meta.path ||
          lRoute.meta.auth !== rRoute.meta.auth;

        if (changed) {
          const materialized = await materializeRoute(rRoute, this.store);
          if (materialized) {
            this.routes.set(id, rRoute);
            updatedRoutes.push(materialized);
          }
        }
      }

      // 3. Detect dropped routes
      for (const id of this.routes.keys()) {
        if (!(id in remoteRoutes)) {
          this.routes.delete(id);
          deletedRouteIds.push(id);
        }
      }

      seedPutVersion(maxVersion);
      this.currentEtag = postMeta?.etag ?? meta.etag;

      if (updatedModules.length > 0 || updatedRoutes.length > 0 || deletedRouteIds.length > 0) {
        delta = {
          etag: this.currentEtag,
          updatedModules,
          updatedRoutes,
          deletedRouteIds,
        };
      }
    });

    this.ioQueue = next.catch(() => {});
    return next.then(() => delta);
  }

  /** Starts a non-overlapping, jittered background polling loop */
  startPolling(opts: PollOptions): () => void {
    const intervalMs = opts.intervalMs ?? 2000;
    const jitterMs = opts.jitterMs ?? Math.min(400, Math.floor(intervalMs * 0.2));
    let stopped = false;
    let timer: Timer | null = null;

    const scheduleNext = () => {
      if (stopped) return;
      const delay = intervalMs + Math.floor(Math.random() * jitterMs);
      timer = setTimeout(tick, delay);
    };

    const tick = async () => {
      if (stopped) return;
      try {
        const delta = await this.sync();
        if (delta) {
          await opts.onDelta(delta);
        }
      } catch (err) {
        if (opts.onError) opts.onError(err);
        else console.error("[endGO] Manifest poll error:", err);
      } finally {
        scheduleNext();
      }
    };

    scheduleNext();

    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }
}
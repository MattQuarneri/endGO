import { StateManifest } from "./manifest";
import {
  seedPutVersion,
  stageModuleUpload,
  stageRouteUpload,
  type StagedModule,
  type StagedRoute,
} from "./pipeline";
import { TrieRouter } from "./router";
import { createStateStoreFromEnv } from "./store";

const store = createStateStoreFromEnv();
const manifest = new StateManifest(store);
const router = new TrieRouter();

const POOL_SIZE = Math.max(2, navigator.hardwareConcurrency || 4);
const workers: Worker[] = [];
const pending = new Map<string, (data: any) => void>();
let rrIndex = 0;

for (let i = 0; i < POOL_SIZE; i++) {
  const w = new Worker(new URL("./worker.ts", import.meta.url).href);
  w.onmessage = (e) => {
    const { reqId } = e.data;
    if (reqId && pending.has(reqId)) {
      pending.get(reqId)!(e.data);
      pending.delete(reqId);
    }
  };
  workers.push(w);
}

function broadcastModule(mod: StagedModule): void {
  for (const w of workers) {
    w.postMessage({ type: "UPDATE_MODULE", ...mod });
  }
}

function broadcastRoute(route: StagedRoute): Promise<void[]> {
  return Promise.all(
    workers.map(
      (w, idx) =>
        new Promise<void>((resolve) => {
          const reqId = `up_${route.id}_${route.version}_${idx}`;
          pending.set(reqId, () => resolve());
          w.postMessage({ type: "UPSERT_ROUTE", reqId, route });
        })
    )
  );
}

function broadcastDrop(routeId: string): void {
  for (const w of workers) {
    w.postMessage({ type: "DROP_ROUTE", routeId });
  }
}

async function hydrateFromStore(): Promise<void> {
  const { modules, routes, maxVersion } = await manifest.load();
  seedPutVersion(maxVersion);

  for (const mod of modules) broadcastModule(mod);
  for (const route of routes) {
    await broadcastRoute(route);
    router.upsert(route);
  }

  console.log(
    `[endGO] Hydrated ${modules.length} module(s) and ${routes.length} route(s) from ${store.kind} store`
  );
}

await hydrateFromStore();

// Start background ETag polling for horizontal replica sync
const pollIntervalMs = Number(Bun.env.ENDGO_POLL_INTERVAL_MS ?? 2000);
const stopPolling = manifest.startPolling({
  intervalMs: pollIntervalMs,
  async onDelta(delta) {
    for (const mod of delta.updatedModules) {
      broadcastModule(mod);
    }
    for (const route of delta.updatedRoutes) {
      await broadcastRoute(route);
      router.upsert(route);
    }
    for (const routeId of delta.deletedRouteIds) {
      router.delete(routeId);
      broadcastDrop(routeId);
    }
    console.log(
      `[endGO] Synced manifest ${delta.etag} (+${delta.updatedModules.length} mods, +${delta.updatedRoutes.length} routes, -${delta.deletedRouteIds.length} drops)`
    );
  },
});

const server = Bun.serve({
  port: Number(Bun.env.PORT ?? 3000),
  async fetch(req) {
    const url = new URL(req.url);

    if (url.pathname === "/_end/v1/modules" && req.method === "GET") {
      return Response.json({ modules: manifest.listModules() });
    }

    if (url.pathname.startsWith("/_end/v1/modules/") && req.method === "PUT") {
      const modRel = url.pathname.slice("/_end/v1/modules/".length);
      const bytes = new Uint8Array(await req.arrayBuffer());
      const staged = await stageModuleUpload(modRel, bytes, store);

      broadcastModule(staged);
      await manifest.recordModule(staged);

      return Response.json(staged, {
        headers: { "X-End-Version": staged.version },
      });
    }

    if (url.pathname.startsWith("/_end/v1/routes/")) {
      const routeId = url.pathname.slice("/_end/v1/routes/".length);

      if (req.method === "GET") {
        const current = router.get(routeId);
        if (!current) return new Response("Not Found", { status: 404 });
        return Response.json(current, {
          headers: { "X-End-Version": current.version },
        });
      }

      if (req.method === "DELETE") {
        if (!router.delete(routeId)) return new Response("Not Found", { status: 404 });
        broadcastDrop(routeId);
        await manifest.removeRoute(routeId);
        return new Response(null, { status: 204 });
      }

      if (req.method === "PUT") {
        try {
          const bytes = new Uint8Array(await req.arrayBuffer());
          const staged = await stageRouteUpload(
            routeId,
            req.headers.get("content-type") ?? "text/typescript",
            bytes,
            store
          );
          await broadcastRoute(staged);
          router.upsert(staged);
          await manifest.recordRoute(staged);

          return Response.json(
            {
              ok: true,
              id: staged.id,
              version: staged.version,
              lang: staged.lang,
              route: staged.meta,
            },
            { status: 200, headers: { "X-End-Version": staged.version } }
          );
        } catch (err: any) {
          return Response.json({ ok: false, error: err.message }, { status: 422 });
        }
      }
    }

    const hit = router.match(req.method, url.pathname);
    if (!hit) return new Response("Route Not Found", { status: 404 });

    const worker = workers[rrIndex++ % workers.length];
    const reqId = crypto.randomUUID();
    const bodyBuf = req.body ? await req.arrayBuffer() : new ArrayBuffer(0);

    const result = await new Promise<any>((resolve) => {
      pending.set(reqId, resolve);
      worker.postMessage(
        {
          type: "EXEC",
          reqId,
          routeId: hit.route.id,
          url: req.url,
          method: req.method,
          headers: Object.fromEntries(req.headers.entries()),
          params: hit.params,
          requestor: { id: "user_123", roles: ["admin"], ip: "127.0.0.1" },
          body: bodyBuf,
        },
        [bodyBuf]
      );
    });

    return new Response(result.body.byteLength > 0 ? result.body : null, {
      status: result.status,
      headers: {
        ...result.headers,
        "X-End-Version": hit.route.version,
      },
    });
  },
});

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    stopPolling();
    server.stop();
    for (const w of workers) w.terminate();
    process.exit(0);
  });
}

console.log(
  `endGO listening on :${server.port} (${POOL_SIZE} workers, ${store.kind} store, poll=${pollIntervalMs}ms)`
);
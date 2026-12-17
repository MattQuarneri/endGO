# endGO Service DDL — Architecture Design & Reference Implementation

> **Status note (2026-12-17):** SDEP is implemented and checked in (`endgo/sdep`: control plane, wire handler, data-plane dispatch; see `docs/sdep.implementation.md`), and the SDEP **Unified Event Model** is canonical — `ACTOR_EVT_SRV` is the default handler signature, with the tripartite contract below as the `REQ_CTX_RES` HTTP binding. How SDDL, SDP, and SDEP converge, and where SDEP sits against SDP, remain Matthew's call. This note is the only update; the design body below is unchanged.

## 1. Design Document

### 1.1 Overview & Core Mental Model

**endGO Service DDL** is a lightweight, zero-dependency HTTP control plane that applies database DDL semantics to live web services. Where a standard API acts as **DML** (querying and mutating application data), the control plane (`/_end/v1/*`) acts as **DDL**—letting authorized deploy keys push, mutate, and drop stateless executable endpoint files directly onto a live domain without restarting servers or managing container orchestration YAML.

Every uploaded source file is **self-describing** (embedding its own route pattern and auth requirement) and implements a single **tripartite stateless contract**:

* **`Request` (Payload):** HTTP method, URL, headers, extracted `:params`, and lazy request body access.
* **`Requestor` (User):** Immutable authenticated identity (`id`, `roles`, `claims`, `ip`).
* **`Server` (Context):** Scoped runtime bindings (`kv`, `db`, `queues`, `env`) injected by the host.

### 1.2 Control Plane Wire Protocol

All control-plane routes live under `/_end/v1/`. Single-file deployments stream raw source bytes directly via `PUT` (no multipart overhead), while multi-route atomic batches use `POST /_end/v1/migrations` with `multipart/form-data`.

| Method | Path | SQL DDL Equivalent | Behavior |
| --- | --- | --- | --- |
| **`PUT`** | `/_end/v1/routes/:id` | `CREATE OR REPLACE` | Stages source, compiles if native, hot-swaps into workers and `TrieRouter`. Returns `X-End-Version`. |
| **`GET`** | `/_end/v1/routes/:id` | `DESCRIBE` | Returns active route metadata, language, source hash, and `PUT` timestamp version. |
| **`DELETE`** | `/_end/v1/routes/:id` | `DROP` | Removes route from `TrieRouter`, evicts worker handler, and flushes manifest. |
| **`PUT`** | `/_end/v1/modules/*path` | `CREATE OR REPLACE MODULE` | Uploads shared subsystem code addressable as `@end/{namespace}/{name}`. |
| **`GET`** | `/_end/v1/modules` | `SHOW MODULES` | Lists all active shared subsystem modules and their version timestamps. |
| **`POST`** | `/_end/v1/migrations` | `BEGIN ... COMMIT` | Optional multipart bundle (`manifest.json` + module parts) applied atomically via shadow-router swap. |

### 1.3 Polyglot Execution & Versioning Strategy

* **Monotonic `PUT` Timestamps:** Every `PUT` generates a strictly increasing millisecond timestamp returned in `X-End-Version`. The caller tracks deployment timestamps; the runtime uses `?v={timestamp}` query specifiers to bust Bun's immutable ESM Module Map on every upload without renaming canonical files.
* **Embedded Route Declarations:** The staging pipeline parses route metadata before compilation or evaluation:
* **TypeScript / JavaScript:** `export const route = { method: "POST", path: "/v1/invoices/:id", auth: "required" } as const;`
* **C / Rust / Go:** `//endgo:route POST /v1/invoices/:id auth=required`
* **Python:** `#endgo:route POST /v1/invoices/:id auth=required`


* **Multi-File Subsystems:** `Bun.plugin` resolves `@end/*` imports to timestamp-busted local copies and pre-cached `https://` imports to SHA-256 cached files fetched strictly at `PUT` time (never on live request paths).
* **Unified C-ABI for Native Languages:** C (`clang`), Rust (`rustc`), and Go (`go build -buildmode=c-shared`) compile to `.so` or `.dylib` libraries invoked via `bun:ffi` inside a `Worker` pool. All output buffers are **host-allocated** through a static `alloc_out(ctx_id, len)` trampoline so guests never return language-heap pointers across FFI boundaries.

### 1.4 Cloud Storage, Local Scratch & Horizontal Sync

Because cloud containers run on ephemeral root filesystems while `import()`, `dlopen()`, and native compilers require local POSIX paths, state is split into two tiers:

| Tier | Backing Mechanism | Role |
| --- | --- | --- |
| **Durable `StateStore**` | Mounted POSIX volume (`node:fs`) or S3/R2 bucket (`Bun.S3Client`) | Source of truth for `state/manifest.json`, uploaded sources, `@end/*` modules, cached URL imports, and OS/arch-keyed native binaries (`builds/{platform}-{arch}-{sha256}.{ext}`). |
| **Local Scratch Cache** | Container `/tmp/endgo` (`ENDGO_LOCAL_CACHE`) | Ephemeral POSIX directory populated on boot (`hydrateFromStore`) and on delta syncs so workers can `import()` and `dlopen()` locally. |

Horizontally scaled replicas run a jittered background `stat()` (`HEAD` on S3/R2, inode/mtime `stat` on POSIX) against `state/manifest.json`. When the ETag changes, only modified modules, changed routes, and dropped route IDs are materialized and hot-swapped into the `Worker` pool—with `@end/*` modules always updated before dependent routes re-import.

### 1.5 Security Model (BYOK Ed25519)

All `PUT` and `DELETE` control-plane mutations require a Web Crypto Ed25519 signature (`X-End-Signature`) and millisecond timestamp (`X-End-Timestamp`, checked against a configurable clock-skew window) over a deterministic 4-line canonical envelope:

```text
{UPPERCASE_METHOD}
{PATHNAME}
{TIMESTAMP_MS}
{SHA256_HEX_OF_RAW_BODY}

```

Multiple named public keys can be configured via `ENDGO_DEPLOY_PUBKEYS` (`laptop:key1,ci:key2`) for zero-downtime key rotation.

---

## 2. Complete Reference Implementation

### Project Layout

| File | Responsibility |
| --- | --- |
| `include/endgo_abi.h` | Canonical C-ABI struct layout and `static inline` cgo helpers for C, Rust, and Go handlers. |
| `store.ts` | Zero-dependency `StateStore` abstraction (`FsStateStore` and `S3StateStore`) with ETag `stat()`. |
| `auth.ts` | Web Crypto Ed25519 BYOK signature verifier and replay-window guard. |
| `pipeline.ts` | Route directive parser, URL import prefetcher, polyglot compiler, and store materializer. |
| `loader.ts` | `Bun.plugin` resolver for `@end/*` timestamp cache-busting and cached `https://` imports. |
| `ffi_bridge.ts` | `bun:ffi` bridge packing `EndContext`, hosting static `JSCallback`s, and decoding `EndResponse`. |
| `router.ts` | Zero-dependency $O(k)$ `TrieRouter` supporting static, `:param`, and `*wildcard` segments. |
| `manifest.ts` | Serialized `state/manifest.json` persistence, startup hydration, and background ETag polling. |
| `worker.ts` | Isolated `Worker` runtime executing TS/JS and native FFI handlers with immutable `req.params`. |
| `server.ts` | Main Bun HTTP server wiring control plane, worker pool, `TrieRouter`, and replica sync. |
| `endgo-sign.ts` | Standalone zero-dependency CLI for Ed25519 key generation and signed `PUT`/`DELETE` deploys. |

---

### `include/endgo_abi.h`

```c
#ifndef ENDGO_ABI_H
#define ENDGO_ABI_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define ENDGO_ABI_VERSION 1u

typedef struct {
    const uint8_t* ptr;
    size_t len;
} EndSlice;

typedef struct {
    uint8_t* ptr;
    size_t len;
} EndBuf;

typedef uint8_t* (*EndAllocFn)(uint64_t ctx_id, size_t len);
typedef int32_t  (*EndReadBodyFn)(uint64_t ctx_id, EndBuf* out_body);
typedef int32_t  (*EndServerCallFn)(uint64_t ctx_id, EndSlice op, EndSlice payload, EndBuf* out_res);

typedef struct {
    uint32_t abi_version;
    uint32_t flags;
    uint64_t ctx_id;

    // 1. Request (eager metadata; lazy body via read_body)
    EndSlice method;
    EndSlice path;
    EndSlice query;
    EndSlice params_json;
    EndSlice headers_json;

    // 2. Requestor (immutable identity)
    EndSlice user_id;
    EndSlice roles_json;
    EndSlice claims_json;
    EndSlice client_ip;

    // 3. Server & host trampolines
    EndAllocFn      alloc_out;
    EndReadBodyFn   read_body;
    EndServerCallFn server_call;
} EndContext;

typedef struct {
    uint16_t status;
    uint16_t _pad;
    EndBuf   headers_json;
    EndBuf   body;
} EndResponse;

typedef int32_t (*EndHandleFn)(const EndContext* ctx, EndResponse* out_res);

// Static inline wrappers for languages (like Go cgo) that cannot invoke C fn pointers directly
static inline uint8_t* endgo_alloc(const EndContext* ctx, size_t len) {
    return ctx->alloc_out(ctx->ctx_id, len);
}
static inline int32_t endgo_read_body(const EndContext* ctx, EndBuf* out) {
    return ctx->read_body(ctx->ctx_id, out);
}
static inline int32_t endgo_server_call(const EndContext* ctx, EndSlice op, EndSlice payload, EndBuf* out) {
    return ctx->server_call(ctx->ctx_id, op, payload, out);
}

#ifdef __cplusplus
}
#endif
#endif // ENDGO_ABI_H

```

---

### `store.ts`

```ts
import { S3Client } from "bun";
import { mkdir, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface StoreObjectMeta {
  etag: string;
  size: number;
}

export interface StateStore {
  readonly kind: "fs" | "s3";
  stat(key: string): Promise<StoreObjectMeta | null>;
  getBytes(key: string): Promise<Uint8Array | null>;
  getText(key: string): Promise<string | null>;
  put(
    key: string,
    data: Uint8Array | string,
    options?: { atomic?: boolean; contentType?: string }
  ): Promise<void>;
  delete(key: string): Promise<void>;
  exists(key: string): Promise<boolean>;
}

export class FsStateStore implements StateStore {
  readonly kind = "fs" as const;

  constructor(private readonly rootDir: string) {}

  private resolve(key: string): string {
    return join(this.rootDir, key.replace(/^\/+/, ""));
  }

  async stat(key: string): Promise<StoreObjectMeta | null> {
    try {
      const st = await stat(this.resolve(key), { bigint: true });
      return {
        etag: `W/"${st.ino}-${st.mtimeNs}-${st.size}"`,
        size: Number(st.size),
      };
    } catch (err: any) {
      if (err?.code === "ENOENT") return null;
      throw err;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(key)) !== null;
  }

  async getBytes(key: string): Promise<Uint8Array | null> {
    const file = Bun.file(this.resolve(key));
    if (!(await file.exists())) return null;
    return file.bytes();
  }

  async getText(key: string): Promise<string | null> {
    const file = Bun.file(this.resolve(key));
    if (!(await file.exists())) return null;
    return file.text();
  }

  async put(
    key: string,
    data: Uint8Array | string,
    options?: { atomic?: boolean }
  ): Promise<void> {
    const fullPath = this.resolve(key);
    await mkdir(dirname(fullPath), { recursive: true });

    if (options?.atomic) {
      const tmpPath = `${fullPath}.${crypto.randomUUID()}.tmp`;
      await Bun.write(tmpPath, data);
      await rename(tmpPath, fullPath);
    } else {
      await Bun.write(fullPath, data);
    }
  }

  async delete(key: string): Promise<void> {
    try {
      await unlink(this.resolve(key));
    } catch (err: any) {
      if (err?.code !== "ENOENT") throw err;
    }
  }
}

export class S3StateStore implements StateStore {
  readonly kind = "s3" as const;
  private readonly client: S3Client;
  private readonly prefix: string;

  constructor(opts: {
    bucket: string;
    endpoint?: string;
    region?: string;
    accessKeyId: string;
    secretAccessKey: string;
    prefix?: string;
  }) {
    this.prefix = (opts.prefix ?? "endgo").replace(/^\/+|\/+$/g, "");
    this.client = new S3Client({
      bucket: opts.bucket,
      endpoint: opts.endpoint,
      region: opts.region ?? "auto",
      accessKeyId: opts.accessKeyId,
      secretAccessKey: opts.secretAccessKey,
    });
  }

  private resolve(key: string): string {
    const clean = key.replace(/^\/+/, "");
    return this.prefix ? `${this.prefix}/${clean}` : clean;
  }

  async stat(key: string): Promise<StoreObjectMeta | null> {
    try {
      const info = await this.client.stat(this.resolve(key));
      const etag = info.etag || `"${info.lastModified?.getTime() ?? 0}-${info.size}"`;
      return { etag, size: info.size };
    } catch {
      return null;
    }
  }

  async exists(key: string): Promise<boolean> {
    return (await this.stat(key)) !== null;
  }

  async getBytes(key: string): Promise<Uint8Array | null> {
    const file = this.client.file(this.resolve(key));
    if (!(await file.exists())) return null;
    return file.bytes();
  }

  async getText(key: string): Promise<string | null> {
    const file = this.client.file(this.resolve(key));
    if (!(await file.exists())) return null;
    return file.text();
  }

  async put(
    key: string,
    data: Uint8Array | string,
    options?: { contentType?: string }
  ): Promise<void> {
    await this.client.write(this.resolve(key), data, {
      type: options?.contentType,
    });
  }

  async delete(key: string): Promise<void> {
    await this.client.delete(this.resolve(key));
  }
}

export function createStateStoreFromEnv(env = Bun.env): StateStore {
  const mode = (env.ENDGO_STORE ?? "fs").toLowerCase();

  if (mode === "s3" || mode === "r2") {
    const bucket = env.ENDGO_S3_BUCKET;
    const accessKeyId = env.ENDGO_S3_ACCESS_KEY_ID;
    const secretAccessKey = env.ENDGO_S3_SECRET_ACCESS_KEY;

    if (!bucket || !accessKeyId || !secretAccessKey) {
      throw new Error(
        "ENDGO_STORE=s3 requires ENDGO_S3_BUCKET, ENDGO_S3_ACCESS_KEY_ID, and ENDGO_S3_SECRET_ACCESS_KEY"
      );
    }

    return new S3StateStore({
      bucket,
      endpoint: env.ENDGO_S3_ENDPOINT,
      region: env.ENDGO_S3_REGION ?? "auto",
      accessKeyId,
      secretAccessKey,
      prefix: env.ENDGO_S3_PREFIX ?? "endgo",
    });
  }

  return new FsStateStore(env.ENDGO_STATE_DIR ?? "/var/endgo");
}

```

---

### `auth.ts`

```ts
export interface VerifiedBody {
  bytes: Uint8Array;
  keyId: string;
}

export class AuthError extends Error {
  constructor(
    message: string,
    public readonly status: 401 | 403 = 401
  ) {
    super(message);
  }
}

const ED25519_SPKI_PREFIX = new Uint8Array([
  0x30, 0x2a, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x70, 0x03, 0x21, 0x00,
]);

function decodeKeyBytes(raw: string): Uint8Array {
  const cleaned = raw
    .replace(/-----BEGIN PUBLIC KEY-----/g, "")
    .replace(/-----END PUBLIC KEY-----/g, "")
    .replace(/\s+/g, "");

  if (/^[0-9a-fA-F]{64}$/.test(cleaned) || /^[0-9a-fA-F]{88}$/.test(cleaned)) {
    const out = new Uint8Array(cleaned.length / 2);
    for (let i = 0; i < out.length; i++) {
      out[i] = parseInt(cleaned.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  const b64 = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

async function importEd25519PublicKey(encodedKey: string): Promise<CryptoKey> {
  const bytes = decodeKeyBytes(encodedKey);
  let spki: Uint8Array;

  if (bytes.byteLength === 32) {
    spki = new Uint8Array(ED25519_SPKI_PREFIX.length + 32);
    spki.set(ED25519_SPKI_PREFIX, 0);
    spki.set(bytes, ED25519_SPKI_PREFIX.length);
  } else if (bytes.byteLength === 44) {
    spki = bytes;
  } else {
    throw new Error(`Invalid Ed25519 public key length (${bytes.byteLength} bytes; expected 32 or 44)`);
  }

  return crypto.subtle.importKey("spki", spki, { name: "Ed25519" }, false, ["verify"]);
}

export class DeployKeyVerifier {
  private readonly keys: Map<string, CryptoKey>;
  private readonly maxSkewMs: number;

  private constructor(keys: Map<string, CryptoKey>, maxSkewMs: number) {
    this.keys = keys;
    this.maxSkewMs = maxSkewMs;
  }

  static async fromEnv(env = Bun.env): Promise<DeployKeyVerifier> {
    const raw = env.ENDGO_DEPLOY_PUBKEYS?.trim();
    if (!raw) {
      throw new Error("ENDGO_DEPLOY_PUBKEYS is required to verify control-plane mutations");
    }

    const keys = new Map<string, CryptoKey>();
    const entries = raw.split(",").map((s) => s.trim()).filter(Boolean);

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      const colonIdx = entry.indexOf(":");
      const hasLabel = colonIdx > 0 && !entry.startsWith("-----");
      const id = hasLabel ? entry.slice(0, colonIdx).trim() : `key_${i}`;
      const material = hasLabel ? entry.slice(colonIdx + 1).trim() : entry;

      keys.set(id, await importEd25519PublicKey(material));
    }

    const maxSkewMs = Number(env.ENDGO_AUTH_MAX_SKEW_MS ?? 60_000);
    return new DeployKeyVerifier(keys, maxSkewMs);
  }

  async verifyMutation(req: Request, pathname: string): Promise<VerifiedBody> {
    const sigHeader = req.headers.get("x-end-signature");
    const tsHeader = req.headers.get("x-end-timestamp");

    if (!sigHeader || !tsHeader) {
      throw new AuthError("Missing X-End-Signature or X-End-Timestamp header", 401);
    }

    const ts = Number(tsHeader);
    if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > this.maxSkewMs) {
      throw new AuthError("Request timestamp expired or outside allowed clock skew", 401);
    }

    const bytes = req.body ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0);
    const bodyHash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");

    const canonical = `${req.method.toUpperCase()}\n${pathname}\n${tsHeader}\n${bodyHash}`;
    const messageBytes = new TextEncoder().encode(canonical);
    const sigBytes = decodeKeyBytes(sigHeader);

    if (sigBytes.byteLength !== 64) {
      throw new AuthError("Invalid Ed25519 signature length", 401);
    }

    const requestedKeyId = req.headers.get("x-end-key-id")?.trim();
    if (requestedKeyId) {
      const key = this.keys.get(requestedKeyId);
      if (!key) throw new AuthError(`Unknown deploy key ID: ${requestedKeyId}`, 403);
      const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, sigBytes, messageBytes);
      if (!ok) throw new AuthError("Ed25519 signature verification failed", 403);
      return { bytes, keyId: requestedKeyId };
    }

    for (const [keyId, key] of this.keys.entries()) {
      const ok = await crypto.subtle.verify({ name: "Ed25519" }, key, sigBytes, messageBytes);
      if (ok) return { bytes, keyId };
    }

    throw new AuthError("Ed25519 signature verification failed", 403);
  }
}

```

---

### `pipeline.ts`

```ts
import { mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import type { StateStore } from "./store";

export type Lang = "ts" | "js" | "c" | "rust" | "go" | "python";

export interface RouteMeta {
  method: string;
  path: string;
  auth: "public" | "optional" | "required";
}

export interface StagedRoute {
  id: string;
  version: string;
  lang: Lang;
  meta: RouteMeta;
  srcHash: string;
  sourceKey: string;
  localArtifactPath: string;
}

export interface StagedModule {
  specifier: string;
  version: string;
  storeKey: string;
  localFilePath: string;
}

export const LOCAL_CACHE_DIR = Bun.env.ENDGO_LOCAL_CACHE ?? "/tmp/endgo";
const LOCAL_ROUTES = join(LOCAL_CACHE_DIR, "routes");
const LOCAL_MODULES = join(LOCAL_CACHE_DIR, "modules");
const LOCAL_BUILDS = join(LOCAL_CACHE_DIR, "builds");
const LOCAL_URLS = join(LOCAL_CACHE_DIR, "url-cache");
const ABI_INCLUDE_DIR = resolve(Bun.env.ENDGO_ABI_INCLUDE_DIR ?? join(process.cwd(), "include"));
const EXT = process.platform === "darwin" ? "dylib" : "so";

await Promise.all([
  mkdir(LOCAL_ROUTES, { recursive: true }),
  mkdir(LOCAL_MODULES, { recursive: true }),
  mkdir(LOCAL_BUILDS, { recursive: true }),
  mkdir(LOCAL_URLS, { recursive: true }),
]);

let lastPutTs = 0;

export function nextPutVersion(): string {
  const now = Date.now();
  lastPutTs = now > lastPutTs ? now : lastPutTs + 1;
  return String(lastPutTs);
}

export function seedPutVersion(minTimestamp: number): void {
  if (Number.isFinite(minTimestamp) && minTimestamp > lastPutTs) {
    lastPutTs = minTimestamp;
  }
}

export function detectLang(contentType: string, filename = ""): Lang {
  const ct = contentType.toLowerCase();
  if (ct.includes("typescript") || filename.endsWith(".ts")) return "ts";
  if (ct.includes("javascript") || filename.endsWith(".js")) return "js";
  if (ct.includes("x-rust") || filename.endsWith(".rs")) return "rust";
  if (ct.includes("x-go") || filename.endsWith(".go")) return "go";
  if (ct.includes("x-c") || filename.endsWith(".c")) return "c";
  if (ct.includes("python") || filename.endsWith(".py")) return "python";
  return "ts";
}

export function extractRouteMeta(code: string, lang: Lang): RouteMeta {
  if (lang === "ts" || lang === "js") {
    const method = code.match(/method\s*:\s*["'`]([A-Z]+)["'`]/)?.[1] ?? "POST";
    const path = code.match(/path\s*:\s*["'`]([^"'`]+)["'`]/)?.[1];
    const auth = (code.match(/auth\s*:\s*["'`](public|optional|required)["'`]/)?.[1] ??
      "required") as RouteMeta["auth"];
    if (!path) throw new Error("Missing `export const route = { path: ... }` in JS/TS file");
    return { method, path, auth };
  }

  const directive = code.match(
    /(?:\/\/|#)\s*endgo:route\s+([A-Z]+)\s+(\S+)(?:\s+auth=(public|optional|required))?/
  );
  if (!directive) {
    throw new Error("Missing embedded route directive (e.g. `//endgo:route POST /v1/pay auth=required`)");
  }
  return {
    method: directive[1],
    path: directive[2],
    auth: (directive[3] as RouteMeta["auth"]) ?? "required",
  };
}

async function prefetchUrlImports(code: string, store: StateStore): Promise<void> {
  const transpiler = new Bun.Transpiler({ loader: "ts" });
  for (const imp of transpiler.scanImports(code)) {
    if (!imp.path.startsWith("https://")) continue;
    const urlHash = new Bun.CryptoHasher("sha256").update(imp.path).digest("hex");
    const storeKey = `url-cache/${urlHash}.js`;
    const localFile = join(LOCAL_URLS, `${urlHash}.js`);

    if (await Bun.file(localFile).exists()) continue;

    const fromStore = await store.getBytes(storeKey);
    if (fromStore) {
      await Bun.write(localFile, fromStore);
      continue;
    }

    const res = await fetch(imp.path);
    if (!res.ok) throw new Error(`Failed to fetch dependency ${imp.path}: ${res.status}`);
    const bytes = await res.bytes();
    await Bun.write(localFile, bytes);
    await store.put(storeKey, bytes, { contentType: "application/javascript" });
  }
}

async function runCompiler(
  cmd: string[],
  cwd: string,
  extraEnv: Record<string, string> = {}
): Promise<void> {
  const proc = Bun.spawn(cmd, {
    cwd,
    env: { ...process.env, ...extraEnv },
    stdout: "pipe",
    stderr: "pipe",
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    const err = await new Response(proc.stderr).text();
    throw new Error(`Compilation failed (${cmd[0]}):\n${err}`);
  }
}

async function compileNative(
  lang: "c" | "rust" | "go",
  rawBytes: Uint8Array,
  outBinaryPath: string,
  workTag: string
): Promise<void> {
  const workDir = join(LOCAL_BUILDS, `work_${workTag}`);
  await mkdir(workDir, { recursive: true });

  if (lang === "c") {
    const src = join(workDir, "handler.c");
    await Bun.write(src, rawBytes);
    await runCompiler(
      ["clang", "-O2", "-shared", "-fPIC", `-I${ABI_INCLUDE_DIR}`, src, "-o", outBinaryPath],
      workDir
    );
  } else if (lang === "rust") {
    const src = join(workDir, "handler.rs");
    await Bun.write(src, rawBytes);
    await runCompiler(["rustc", "-O", "--crate-type", "cdylib", src, "-o", outBinaryPath], workDir);
  } else if (lang === "go") {
    const src = join(workDir, "handler.go");
    await Bun.write(src, rawBytes);
    await Bun.write(join(workDir, "go.mod"), "module endgo_handler\n\ngo 1.23\n");
    await runCompiler(
      ["go", "build", "-buildmode=c-shared", "-o", outBinaryPath, src],
      workDir,
      { CGO_CFLAGS: `-I${ABI_INCLUDE_DIR}` }
    );
  }
}

export async function stageRouteUpload(
  routeId: string,
  contentType: string,
  rawBytes: Uint8Array,
  store: StateStore
): Promise<StagedRoute> {
  const version = nextPutVersion();
  const lang = detectLang(contentType);
  const code = new TextDecoder().decode(rawBytes);
  const meta = extractRouteMeta(code, lang);
  const srcHash = new Bun.CryptoHasher("sha256").update(rawBytes).digest("hex");
  const sourceKey = `routes/${routeId}.${lang}`;

  await store.put(sourceKey, rawBytes, { contentType });

  if (lang === "ts" || lang === "js") {
    await prefetchUrlImports(code, store);
    const localArtifactPath = join(LOCAL_ROUTES, `${routeId}.${lang}`);
    await Bun.write(localArtifactPath, rawBytes);
    return { id: routeId, version, lang, meta, srcHash, sourceKey, localArtifactPath };
  }

  if (lang === "python") {
    const localArtifactPath = join(LOCAL_ROUTES, `${routeId}.py`);
    await Bun.write(localArtifactPath, rawBytes);
    return { id: routeId, version, lang, meta, srcHash, sourceKey, localArtifactPath };
  }

  const binName = `${process.platform}-${process.arch}-${srcHash}.${EXT}`;
  const buildKey = `builds/${binName}`;
  const localArtifactPath = join(LOCAL_BUILDS, binName);

  if (!(await Bun.file(localArtifactPath).exists())) {
    const cachedBin = await store.getBytes(buildKey);
    if (cachedBin) {
      await Bun.write(localArtifactPath, cachedBin);
    } else {
      await compileNative(lang, rawBytes, localArtifactPath, `${routeId}_${version}`);
      await store.put(buildKey, await Bun.file(localArtifactPath).bytes(), {
        contentType: "application/octet-stream",
      });
    }
  }

  return { id: routeId, version, lang, meta, srcHash, sourceKey, localArtifactPath };
}

export async function materializeRoute(
  saved: Omit<StagedRoute, "localArtifactPath">,
  store: StateStore
): Promise<StagedRoute | null> {
  const srcBytes = await store.getBytes(saved.sourceKey);
  if (!srcBytes) return null;

  if (saved.lang === "ts" || saved.lang === "js") {
    const code = new TextDecoder().decode(srcBytes);
    await prefetchUrlImports(code, store);
    const localArtifactPath = join(LOCAL_ROUTES, `${saved.id}.${saved.lang}`);
    await Bun.write(localArtifactPath, srcBytes);
    return { ...saved, localArtifactPath };
  }

  if (saved.lang === "python") {
    const localArtifactPath = join(LOCAL_ROUTES, `${saved.id}.py`);
    await Bun.write(localArtifactPath, srcBytes);
    return { ...saved, localArtifactPath };
  }

  const binName = `${process.platform}-${process.arch}-${saved.srcHash}.${EXT}`;
  const buildKey = `builds/${binName}`;
  const localArtifactPath = join(LOCAL_BUILDS, binName);

  if (!(await Bun.file(localArtifactPath).exists())) {
    const cachedBin = await store.getBytes(buildKey);
    if (cachedBin) {
      await Bun.write(localArtifactPath, cachedBin);
    } else {
      await compileNative(saved.lang, srcBytes, localArtifactPath, `${saved.id}_${saved.version}`);
      await store.put(buildKey, await Bun.file(localArtifactPath).bytes(), {
        contentType: "application/octet-stream",
      });
    }
  }

  return { ...saved, localArtifactPath };
}

export async function stageModuleUpload(
  modulePath: string,
  rawBytes: Uint8Array,
  store: StateStore
): Promise<StagedModule> {
  const version = nextPutVersion();
  const cleanRel = modulePath.replace(/^\/+/, "");
  const storeKey = `modules/${cleanRel}`;
  const localFilePath = join(LOCAL_MODULES, cleanRel);

  await store.put(storeKey, rawBytes, { contentType: "text/typescript" });
  await mkdir(dirname(localFilePath), { recursive: true });
  await Bun.write(localFilePath, rawBytes);

  const specifier = `@end/${cleanRel.replace(/\.(ts|js)$/, "")}`;
  return { specifier, version, storeKey, localFilePath };
}

export async function materializeModule(
  saved: Omit<StagedModule, "localFilePath">,
  store: StateStore
): Promise<StagedModule | null> {
  const bytes = await store.getBytes(saved.storeKey);
  if (!bytes) return null;

  const cleanRel = saved.storeKey.replace(/^modules\//, "");
  const localFilePath = join(LOCAL_MODULES, cleanRel);
  await mkdir(dirname(localFilePath), { recursive: true });
  await Bun.write(localFilePath, bytes);

  return { ...saved, localFilePath };
}

```

---

### `loader.ts`

```ts
import { join } from "node:path";

const LOCAL_CACHE_DIR = Bun.env.ENDGO_LOCAL_CACHE ?? "/tmp/endgo";
const MODULES_DIR = join(LOCAL_CACHE_DIR, "modules");
const URL_CACHE_DIR = join(LOCAL_CACHE_DIR, "url-cache");

const moduleRegistry = new Map<string, { localFilePath: string; version: string }>();

export function setModuleVersion(specifier: string, localFilePath: string, version: string): void {
  moduleRegistry.set(specifier, { localFilePath, version });
}

export function registerEndGoLoader(): void {
  Bun.plugin({
    name: "endgo-timestamp-loader",
    setup(build) {
      build.onResolve({ filter: /^@end\// }, async (args) => {
        const entry = moduleRegistry.get(args.path);
        if (entry) {
          return { path: `${entry.localFilePath}?v=${entry.version}` };
        }

        const rel = args.path.slice("@end/".length);
        for (const ext of [".ts", ".js"]) {
          const candidate = join(MODULES_DIR, `${rel}${ext}`);
          const file = Bun.file(candidate);
          if (await file.exists()) {
            const st = await file.stat();
            return { path: `${candidate}?v=${Math.floor(st.mtimeMs)}` };
          }
        }
        throw new Error(`Unresolved @end subsystem module: ${args.path}`);
      });

      build.onResolve({ filter: /^https:\/\// }, (args) => {
        const urlHash = new Bun.CryptoHasher("sha256").update(args.path).digest("hex");
        return { path: join(URL_CACHE_DIR, `${urlHash}.js`) };
      });
    },
  });
}

```

---

### `ffi_bridge.ts`

```ts
import { dlopen, FFIType, JSCallback, ptr, toArrayBuffer } from "bun:ffi";

interface ActiveCall {
  bodyCache: Uint8Array;
  server: Record<string, (payload: Uint8Array) => Uint8Array>;
  pins: Uint8Array[];
}

const enc = new TextEncoder();
const dec = new TextDecoder();
const calls = new Map<bigint, ActiveCall>();
let nextId = 1n;

function pinBytes(call: ActiveCall, bytes: Uint8Array): [number, number] {
  if (bytes.byteLength === 0) return [0, 0];
  call.pins.push(bytes);
  return [ptr(bytes), bytes.byteLength];
}

const allocCb = new JSCallback(
  (ctxId: bigint, len: number) => {
    const call = calls.get(ctxId);
    if (!call || len === 0) return 0;
    const buf = new Uint8Array(len);
    call.pins.push(buf);
    return ptr(buf);
  },
  { args: [FFIType.u64, FFIType.usize], returns: FFIType.ptr }
);

const readBodyCb = new JSCallback(
  (ctxId: bigint, outBufPtr: number) => {
    const call = calls.get(ctxId);
    if (!call) return -1;
    const [p, len] = pinBytes(call, call.bodyCache);
    const view = new DataView(toArrayBuffer(outBufPtr, 0, 16));
    view.setBigUint64(0, BigInt(p), true);
    view.setBigUint64(8, BigInt(len), true);
    return 0;
  },
  { args: [FFIType.u64, FFIType.ptr], returns: FFIType.i32 }
);

const serverCallCb = new JSCallback(
  (ctxId: bigint, opPtr: number, opLen: number, inPtr: number, inLen: number, outBufPtr: number) => {
    const call = calls.get(ctxId);
    if (!call) return -1;
    const op = dec.decode(new Uint8Array(toArrayBuffer(opPtr, 0, opLen)));
    const payload = inLen > 0 ? new Uint8Array(toArrayBuffer(inPtr, 0, inLen)) : new Uint8Array(0);
    const fn = call.server[op];
    if (!fn) return -2;

    const result = fn(payload);
    const [p, len] = pinBytes(call, result);
    const view = new DataView(toArrayBuffer(outBufPtr, 0, 16));
    view.setBigUint64(0, BigInt(p), true);
    view.setBigUint64(8, BigInt(len), true);
    return 0;
  },
  {
    args: [FFIType.u64, FFIType.ptr, FFIType.usize, FFIType.ptr, FFIType.usize, FFIType.ptr],
    returns: FFIType.i32,
  }
);

export function mountNativeHandler(soPath: string) {
  const lib = dlopen(soPath, {
    endgo_handle: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  });

  return async function invoke(
    req: Request,
    requestor: { id: string; roles: string[]; claims?: Record<string, unknown>; ip: string },
    server: Record<string, (payload: Uint8Array) => Uint8Array>,
    params: Record<string, string> = {}
  ): Promise<Response> {
    const ctxId = nextId++;
    const url = new URL(req.url);
    const call: ActiveCall = {
      bodyCache: req.body ? new Uint8Array(await req.arrayBuffer()) : new Uint8Array(0),
      server,
      pins: [],
    };
    calls.set(ctxId, call);

    try {
      // 64-bit LP64 EndContext: 16B header + 9*16B slices + 3*8B fn ptrs = 184 bytes
      const ctxBuf = new Uint8Array(184);
      const view = new DataView(ctxBuf.buffer);

      view.setUint32(0, 1, true);
      view.setBigUint64(8, ctxId, true);

      const slices = [
        enc.encode(req.method),
        enc.encode(url.pathname),
        enc.encode(url.search),
        enc.encode(JSON.stringify(params)),
        enc.encode(JSON.stringify(Object.fromEntries(req.headers))),
        enc.encode(requestor.id),
        enc.encode(JSON.stringify(requestor.roles)),
        enc.encode(JSON.stringify(requestor.claims ?? {})),
        enc.encode(requestor.ip),
      ];

      let offset = 16;
      for (const s of slices) {
        const [p, len] = pinBytes(call, s);
        view.setBigUint64(offset, BigInt(p), true);
        view.setBigUint64(offset + 8, BigInt(len), true);
        offset += 16;
      }

      view.setBigUint64(160, BigInt(allocCb.ptr!), true);
      view.setBigUint64(168, BigInt(readBodyCb.ptr!), true);
      view.setBigUint64(176, BigInt(serverCallCb.ptr!), true);

      // EndResponse: u16 status + u16 pad + 4B align + 16B headers_json + 16B body = 40 bytes
      const outBuf = new Uint8Array(40);
      const rc = lib.symbols.endgo_handle(ptr(ctxBuf), ptr(outBuf));
      if (rc !== 0) return new Response(`Native handler error: ${rc}`, { status: 500 });

      const outView = new DataView(outBuf.buffer);
      const status = outView.getUint16(0, true) || 200;

      const hdrPtr = Number(outView.getBigUint64(8, true));
      const hdrLen = Number(outView.getBigUint64(16, true));
      let headers: Record<string, string> = { "content-type": "application/json" };
      if (hdrPtr && hdrLen > 0) {
        headers = JSON.parse(dec.decode(new Uint8Array(toArrayBuffer(hdrPtr, 0, hdrLen))));
      }

      const bodyPtr = Number(outView.getBigUint64(24, true));
      const bodyLen = Number(outView.getBigUint64(32, true));
      const bodyCopy =
        bodyPtr && bodyLen > 0
          ? new Uint8Array(toArrayBuffer(bodyPtr, 0, bodyLen)).slice()
          : null;

      return new Response(bodyCopy, { status, headers });
    } finally {
      calls.delete(ctxId);
    }
  };
}

```

---

### `router.ts`

```ts
import type { StagedRoute } from "./pipeline";

class TrieNode {
  staticChildren = new Map<string, TrieNode>();
  paramChild: { name: string; node: TrieNode } | null = null;
  wildcardChild: { name: string; node: TrieNode } | null = null;
  handlers = new Map<string, StagedRoute>();

  get isEmpty(): boolean {
    return (
      this.handlers.size === 0 &&
      this.staticChildren.size === 0 &&
      this.paramChild === null &&
      this.wildcardChild === null
    );
  }
}

export interface RouteMatch {
  route: StagedRoute;
  params: Record<string, string>;
}

export class TrieRouter {
  private root = new TrieNode();
  private byId = new Map<string, { method: string; path: string; route: StagedRoute }>();

  private splitPath(pathname: string): string[] {
    if (pathname === "/" || pathname === "") return [];
    const trimmed = pathname.endsWith("/") ? pathname.slice(0, -1) : pathname;
    return trimmed.slice(1).split("/");
  }

  private safeDecode(segment: string): string {
    try {
      return decodeURIComponent(segment);
    } catch {
      return segment;
    }
  }

  upsert(route: StagedRoute): void {
    const existing = this.byId.get(route.id);
    if (existing && (existing.method !== route.meta.method || existing.path !== route.meta.path)) {
      this.removePath(existing.method, existing.path);
    }

    const segments = this.splitPath(route.meta.path);
    let node = this.root;

    for (const seg of segments) {
      if (seg.startsWith(":")) {
        const paramName = seg.slice(1);
        if (!node.paramChild) {
          node.paramChild = { name: paramName, node: new TrieNode() };
        } else {
          node.paramChild.name = paramName;
        }
        node = node.paramChild.node;
      } else if (seg.startsWith("*")) {
        const wildName = seg.slice(1) || "wildcard";
        if (!node.wildcardChild) {
          node.wildcardChild = { name: wildName, node: new TrieNode() };
        }
        node = node.wildcardChild.node;
        break;
      } else {
        let next = node.staticChildren.get(seg);
        if (!next) {
          next = new TrieNode();
          node.staticChildren.set(seg, next);
        }
        node = next;
      }
    }

    const upperMethod = route.meta.method.toUpperCase();
    node.handlers.set(upperMethod, route);
    this.byId.set(route.id, { method: upperMethod, path: route.meta.path, route });
  }

  delete(routeId: string): boolean {
    const existing = this.byId.get(routeId);
    if (!existing) return false;
    this.removePath(existing.method, existing.path);
    this.byId.delete(routeId);
    return true;
  }

  get(routeId: string): StagedRoute | undefined {
    return this.byId.get(routeId)?.route;
  }

  private removePath(method: string, pathname: string): void {
    const segments = this.splitPath(pathname);

    const prune = (node: TrieNode, depth: number): boolean => {
      if (depth === segments.length) {
        node.handlers.delete(method);
        return node.isEmpty;
      }

      const seg = segments[depth];
      if (seg.startsWith(":") && node.paramChild) {
        if (prune(node.paramChild.node, depth + 1)) node.paramChild = null;
      } else if (seg.startsWith("*") && node.wildcardChild) {
        node.wildcardChild.node.handlers.delete(method);
        if (node.wildcardChild.node.isEmpty) node.wildcardChild = null;
      } else {
        const child = node.staticChildren.get(seg);
        if (child && prune(child, depth + 1)) {
          node.staticChildren.delete(seg);
        }
      }
      return node.isEmpty;
    };

    prune(this.root, 0);
  }

  match(method: string, pathname: string): RouteMatch | null {
    const upperMethod = method.toUpperCase();
    const segments = this.splitPath(pathname);
    const params: Record<string, string> = {};

    const search = (node: TrieNode, depth: number): StagedRoute | null => {
      if (depth === segments.length) {
        return node.handlers.get(upperMethod) ?? null;
      }

      const seg = segments[depth];

      const staticNext = node.staticChildren.get(seg);
      if (staticNext) {
        const hit = search(staticNext, depth + 1);
        if (hit) return hit;
      }

      if (node.paramChild) {
        const { name, node: paramNext } = node.paramChild;
        const prev = params[name];
        params[name] = this.safeDecode(seg);

        const hit = search(paramNext, depth + 1);
        if (hit) return hit;

        if (prev === undefined) delete params[name];
        else params[name] = prev;
      }

      if (node.wildcardChild) {
        const { name, node: wildNext } = node.wildcardChild;
        const hit = wildNext.handlers.get(upperMethod);
        if (hit) {
          params[name] = segments.slice(depth).map((s) => this.safeDecode(s)).join("/");
          return hit;
        }
      }

      return null;
    };

    const route = search(this.root, 0);
    return route ? { route, params } : null;
  }
}

```

---

### `manifest.ts`

```ts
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

      const meta = await this.store.stat(MANIFEST_KEY);
      if (meta) this.currentEtag = meta.etag;
    });

    this.ioQueue = next.catch(() => {});
    return next;
  }

  sync(): Promise<ManifestDelta | null> {
    let delta: ManifestDelta | null = null;

    const next = this.ioQueue.then(async () => {
      const meta = await this.store.stat(MANIFEST_KEY);
      if (!meta || meta.etag === this.currentEtag) return;

      const rawText = await this.store.getText(MANIFEST_KEY);
      if (!rawText) return;

      const postMeta = await this.store.stat(MANIFEST_KEY);
      const remote = JSON.parse(rawText) as PersistedManifest;

      const updatedModules: StagedModule[] = [];
      const updatedRoutes: StagedRoute[] = [];
      const deletedRouteIds: string[] = [];
      let maxVersion = 0;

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
        if (!(specifier in remoteModules)) this.modules.delete(specifier);
      }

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

      for (const id of this.routes.keys()) {
        if (!(id in remoteRoutes)) {
          this.routes.delete(id);
          deletedRouteIds.push(id);
        }
      }

      seedPutVersion(maxVersion);
      this.currentEtag = postMeta?.etag ?? meta.etag;

      if (updatedModules.length > 0 || updatedRoutes.length > 0 || deletedRouteIds.length > 0) {
        delta = { etag: this.currentEtag, updatedModules, updatedRoutes, deletedRouteIds };
      }
    });

    this.ioQueue = next.catch(() => {});
    return next.then(() => delta);
  }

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
        if (delta) await opts.onDelta(delta);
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

```

---

### `worker.ts`

```ts
/// <reference lib="webworker" />
import { mountNativeHandler } from "./ffi_bridge";
import { registerEndGoLoader, setModuleVersion } from "./loader";
import type { StagedRoute } from "./pipeline";

registerEndGoLoader();

type EndRequest = Request & { readonly params: Readonly<Record<string, string>> };

type CompiledFn = (
  req: EndRequest,
  requestor: { id: string; roles: string[]; claims?: Record<string, unknown>; ip: string },
  server: Record<string, any>,
  params: Record<string, string>
) => Promise<Response>;

const handlers = new Map<string, { route: StagedRoute; invoke: CompiledFn }>();

// Default in-worker Server bindings (extend with DB/R2/Queue adapters as needed)
const kvStore = new Map<string, Uint8Array>();
const serverBindings = {
  "kv.get": (keyBytes: Uint8Array) =>
    kvStore.get(new TextDecoder().decode(keyBytes)) ?? new Uint8Array(0),
  "kv.set": (payload: Uint8Array) => {
    const { k, v } = JSON.parse(new TextDecoder().decode(payload));
    kvStore.set(k, new TextEncoder().encode(String(v)));
    return new Uint8Array([1]);
  },
};

self.onmessage = async (event: MessageEvent) => {
  const msg = event.data;

  if (msg.type === "UPDATE_MODULE") {
    setModuleVersion(msg.specifier, msg.localFilePath, msg.version);
    return;
  }

  if (msg.type === "DROP_ROUTE") {
    handlers.delete(msg.routeId);
    return;
  }

  if (msg.type === "UPSERT_ROUTE") {
    const route: StagedRoute = msg.route;
    try {
      let invoke: CompiledFn;

      if (route.lang === "ts" || route.lang === "js") {
        const mod = await import(`${route.localArtifactPath}?v=${route.version}`);
        if (typeof mod.default !== "function") {
          throw new Error(`Route ${route.id} missing default export function`);
        }
        invoke = mod.default;
      } else if (route.lang === "c" || route.lang === "rust" || route.lang === "go") {
        invoke = mountNativeHandler(route.localArtifactPath);
      } else {
        throw new Error(`Unsupported worker language: ${route.lang}`);
      }

      handlers.set(route.id, { route, invoke });
      self.postMessage({ type: "READY", reqId: msg.reqId, ok: true, version: route.version });
    } catch (err: any) {
      self.postMessage({
        type: "READY",
        reqId: msg.reqId,
        ok: false,
        error: err?.message ?? "Failed to load route module",
      });
    }
    return;
  }

  if (msg.type === "EXEC") {
    const entry = handlers.get(msg.routeId);
    if (!entry) {
      self.postMessage({
        type: "RES",
        reqId: msg.reqId,
        status: 404,
        headers: {},
        body: new ArrayBuffer(0),
      });
      return;
    }

    try {
      const req = new Request(msg.url, {
        method: msg.method,
        headers: msg.headers,
        body: msg.body.byteLength > 0 ? msg.body : undefined,
      }) as EndRequest;

      Object.defineProperty(req, "params", {
        value: Object.freeze(msg.params ?? {}),
        enumerable: true,
      });

      const res = await entry.invoke(req, msg.requestor, serverBindings, msg.params ?? {});
      const bodyBuf = await res.arrayBuffer();
      const headers = Object.fromEntries(res.headers.entries());

      self.postMessage(
        { type: "RES", reqId: msg.reqId, status: res.status, headers, body: bodyBuf },
        [bodyBuf]
      );
    } catch (err: any) {
      const errBuf = new TextEncoder().encode(
        JSON.stringify({ error: err?.message ?? "Execution error" })
      ).buffer;
      self.postMessage(
        {
          type: "RES",
          reqId: msg.reqId,
          status: 500,
          headers: { "content-type": "application/json" },
          body: errBuf,
        },
        [errBuf]
      );
    }
  }
};

```

---

### `server.ts`

```ts
import { AuthError, DeployKeyVerifier } from "./auth";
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

const verifier = await DeployKeyVerifier.fromEnv();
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
        new Promise<void>((resolve, reject) => {
          const reqId = `up_${route.id}_${route.version}_${idx}`;
          pending.set(reqId, (msg) => {
            if (msg.ok) resolve();
            else reject(new Error(msg.error ?? "Worker failed to mount route"));
          });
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

const pollIntervalMs = Number(Bun.env.ENDGO_POLL_INTERVAL_MS ?? 2000);
const stopPolling = manifest.startPolling({
  intervalMs: pollIntervalMs,
  async onDelta(delta) {
    for (const mod of delta.updatedModules) broadcastModule(mod);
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

    // 1. Control Plane (Service DDL)
    if (url.pathname.startsWith("/_end/v1/")) {
      const isMutation = req.method === "PUT" || req.method === "DELETE";
      let verifiedBody: Uint8Array | null = null;

      if (isMutation) {
        try {
          const verified = await verifier.verifyMutation(req, url.pathname);
          verifiedBody = verified.bytes;
        } catch (err) {
          if (err instanceof AuthError) {
            return Response.json({ ok: false, error: err.message }, { status: err.status });
          }
          return Response.json({ ok: false, error: "Unauthorized" }, { status: 401 });
        }
      }

      if (url.pathname === "/_end/v1/modules" && req.method === "GET") {
        return Response.json({ modules: manifest.listModules() });
      }

      if (url.pathname.startsWith("/_end/v1/modules/") && req.method === "PUT") {
        const modRel = url.pathname.slice("/_end/v1/modules/".length);
        const staged = await stageModuleUpload(modRel, verifiedBody!, store);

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
            const staged = await stageRouteUpload(
              routeId,
              req.headers.get("content-type") ?? "text/typescript",
              verifiedBody!,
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

      return new Response("Control Plane Route Not Found", { status: 404 });
    }

    // 2. Data Plane (Live Traffic Dispatch)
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
          requestor: { id: "user_123", roles: ["admin"], claims: {}, ip: "127.0.0.1" },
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

```

---

### `endgo-sign.ts` (BYOK Deploy CLI)

```ts
const toB64Url = (buf: ArrayBuffer | Uint8Array) =>
  Buffer.from(buf instanceof Uint8Array ? buf : new Uint8Array(buf)).toString("base64url");

function inferContentType(filePath?: string): string {
  if (!filePath) return "application/octet-stream";
  if (filePath.endsWith(".ts")) return "text/typescript";
  if (filePath.endsWith(".js")) return "application/javascript";
  if (filePath.endsWith(".rs")) return "text/x-rust";
  if (filePath.endsWith(".go")) return "text/x-go";
  if (filePath.endsWith(".c")) return "text/x-csrc";
  if (filePath.endsWith(".py")) return "text/x-python";
  return "text/typescript";
}

const [cmd, arg1, arg2] = Bun.argv.slice(2);

if (cmd === "keygen") {
  const pair = await crypto.subtle.generateKey({ name: "Ed25519" }, true, ["sign", "verify"]);
  const pub = await crypto.subtle.exportKey("spki", pair.publicKey);
  const priv = await crypto.subtle.exportKey("pkcs8", pair.privateKey);

  console.log(`ENDGO_DEPLOY_PUBKEYS=primary:${toB64Url(pub)}`);
  console.log(`ENDGO_PRIVKEY=${toB64Url(priv)}`);
  process.exit(0);
}

if (cmd === "PUT" || cmd === "DELETE") {
  const privB64 = Bun.env.ENDGO_PRIVKEY;
  if (!privB64) throw new Error("Set ENDGO_PRIVKEY");

  const targetUrl = new URL(arg1);
  const body = cmd === "PUT" && arg2 ? await Bun.file(arg2).bytes() : new Uint8Array(0);
  const bodyHash = new Bun.CryptoHasher("sha256").update(body).digest("hex");
  const timestamp = String(Date.now());

  const canonical = `${cmd}\n${targetUrl.pathname}\n${timestamp}\n${bodyHash}`;
  const pkcs8 = Buffer.from(privB64.replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const key = await crypto.subtle.importKey("pkcs8", pkcs8, { name: "Ed25519" }, false, ["sign"]);
  const sig = await crypto.subtle.sign({ name: "Ed25519" }, key, new TextEncoder().encode(canonical));

  const res = await fetch(targetUrl, {
    method: cmd,
    headers: {
      "Content-Type": inferContentType(arg2),
      "X-End-Key-Id": Bun.env.ENDGO_KEY_ID ?? "primary",
      "X-End-Timestamp": timestamp,
      "X-End-Signature": toB64Url(sig),
    },
    body: cmd === "PUT" ? body : undefined,
  });

  console.log(res.status, res.headers.get("x-end-version") ?? "", await res.text());
}

```

---

## 3. Configuration & Deployment Quickstart

### Environment Variables

| Variable | Default | Purpose |
| --- | --- | --- |
| `ENDGO_DEPLOY_PUBKEYS` | *(required)* | Comma-separated `id:key` Ed25519 public keys authorizing `PUT`/`DELETE`. |
| `ENDGO_STORE` | `fs` | Durable state backend: `fs` (mounted volume) or `s3` / `r2`. |
| `ENDGO_STATE_DIR` | `/var/endgo` | Mounted POSIX root directory when `ENDGO_STORE=fs`. |
| `ENDGO_S3_BUCKET` | — | Bucket name when `ENDGO_STORE=s3`. |
| `ENDGO_S3_ENDPOINT` | — | Custom S3 endpoint (e.g., Cloudflare R2 URL). |
| `ENDGO_S3_ACCESS_KEY_ID` | — | S3/R2 access key. |
| `ENDGO_S3_SECRET_ACCESS_KEY` | — | S3/R2 secret key. |
| `ENDGO_LOCAL_CACHE` | `/tmp/endgo` | Ephemeral container scratch directory for imports and `.so`/`.dylib` builds. |
| `ENDGO_POLL_INTERVAL_MS` | `2000` | Replica ETag poll interval in milliseconds. |
| `ENDGO_AUTH_MAX_SKEW_MS` | `60000` | Maximum allowed signature timestamp drift in milliseconds. |

### Run & Deploy Example

1. **Generate a BYOK Ed25519 keypair:**
```bash
bun run endgo-sign.ts keygen

```


2. **Start the server (mounted volume or S3/R2):**
```bash
ENDGO_DEPLOY_PUBKEYS="primary:MCowBQYDK2VwAyEA..." \
ENDGO_STORE=fs \
ENDGO_STATE_DIR=/mnt/endgo-state \
bun run server.ts

```


3. **Push a shared subsystem module and an endpoint file:**
```bash
# Upload @end/billing/tax
ENDGO_PRIVKEY="..." bun run endgo-sign.ts PUT \
  http://localhost:3000/_end/v1/modules/billing/tax.ts ./examples/tax.ts

# Upload a self-describing endpoint (TS, JS, C, Rust, or Go)
ENDGO_PRIVKEY="..." bun run endgo-sign.ts PUT \
  http://localhost:3000/_end/v1/routes/invoice-get ./examples/invoice-get.ts

```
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

/** 1. Mounted Volume / Local Disk Store (node:fs) */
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

/** 2. Object Storage Bucket Store (Cloudflare R2, AWS S3, Tigris, MinIO) */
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
      // Issues an S3/R2 HEAD Object request without downloading the body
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
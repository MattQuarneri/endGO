/**
 * SDEP store seam (docs/sdep-canonical.design.md §1 #21): the records
 * that are naturally key/value — idempotency records and per-service
 * audit history — behind an interface with an in-memory default.
 *
 * This is deliberately NOT full state persistence: versions, flow
 * state, subscriptions, and PREVIOUS still live in the plane, and
 * restart survival remains a pending truth. The seam is where a
 * durable binding (D1/KV/R2) plugs in for the two record kinds that
 * already have a clean shape; methods may be sync or async.
 */
import type { SdepAffinity, SdepEnvironment, SdepSignature } from './parser.js';

export interface SdepHistoryEntry {
  readonly version?: string;
  readonly action: string;
  readonly actor: string;
  readonly runtime?: string;
  readonly signature?: SdepSignature;
  readonly shape?: string;
  readonly affinity?: SdepAffinity;
  readonly source?: string;
  readonly environment?: SdepEnvironment;
  /** Error code for `<VERB>_REFUSED` audit entries. */
  readonly errorCode?: string;
  readonly timestamp: string;
}

export interface SdepIdempotencyRecord {
  readonly fingerprint: string;
  readonly expiresMs: number;
  /** In-flight execution (in-process only; durable stores ignore it). */
  readonly pending?: Promise<{ status: number; body: string; etag?: string }>;
  readonly done?: { status: number; body: string; etag?: string };
}

export interface SdepStore {
  getIdempotency(
    key: string,
  ): SdepIdempotencyRecord | undefined | Promise<SdepIdempotencyRecord | undefined>;
  putIdempotency(key: string, record: SdepIdempotencyRecord): void | Promise<void>;
  deleteIdempotency(key: string): void | Promise<void>;
  appendHistory(service: string, entry: SdepHistoryEntry): void | Promise<void>;
  listHistory(service: string): SdepHistoryEntry[] | Promise<SdepHistoryEntry[]>;
  /** Drop oldest entries beyond `maxEntries` (retention policy). */
  pruneHistory?(service: string, maxEntries: number): void | Promise<void>;
}

export class InMemorySdepStore implements SdepStore {
  private readonly idempotency = new Map<string, SdepIdempotencyRecord>();
  private readonly history = new Map<string, SdepHistoryEntry[]>();

  getIdempotency(key: string): SdepIdempotencyRecord | undefined {
    return this.idempotency.get(key);
  }
  putIdempotency(key: string, record: SdepIdempotencyRecord): void {
    this.idempotency.set(key, record);
  }
  deleteIdempotency(key: string): void {
    this.idempotency.delete(key);
  }
  appendHistory(service: string, entry: SdepHistoryEntry): void {
    const entries = this.history.get(service) ?? [];
    entries.push(entry);
    this.history.set(service, entries);
  }
  listHistory(service: string): SdepHistoryEntry[] {
    return [...(this.history.get(service) ?? [])];
  }
  pruneHistory(service: string, maxEntries: number): void {
    const entries = this.history.get(service);
    if (entries && entries.length > maxEntries) {
      entries.splice(0, entries.length - maxEntries);
    }
  }
}

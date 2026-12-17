/**
 * Typed RPC types (`endgo/rpc`, Unified Event Model Phase 3).
 *
 * One operation definition serves HTTP, WebSocket frames, internal invoke,
 * and (via the MCP seam) MCP tools. The manifest is the compile-time
 * contract: `createRpcClient<typeof routes>()` infers params/input/output
 * per route key with zero runtime dependencies.
 */
import type { StandardSchemaV1 } from '../builtins/validate.js';
import type { EventHandler, StreamPolicy } from '../types.js';

/** One typed RPC route definition. */
export interface RpcRouteDefinition<
  TInput = unknown,
  TOutput = unknown,
  TParams = Record<string, string>,
> {
  /** Route key, e.g. `/reports/get`. */
  readonly path: string;
  readonly input?: StandardSchemaV1<unknown, TInput>;
  readonly output?: StandardSchemaV1<unknown, TOutput>;
  readonly streamPolicy?: StreamPolicy;
  readonly handler: EventHandler<any, TInput, TOutput, TParams, any, any>;
}

/** Route manifest: route key → definition. The client's type contract. */
export type RpcManifest = Record<string, RpcRouteDefinition<any, any, any>>;

/** Infers the manifest type from a routes object literal. */
export type InferRpcManifest<T extends RpcManifest> = T;

/** Per-call options carried over every transport. */
export interface RpcCallOptions {
  readonly params?: Readonly<Record<string, string>>;
  readonly headers?: Readonly<Record<string, string>>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/** Typed client surface inferred from a manifest. */
export type RpcClient<TManifest extends RpcManifest> = {
  [K in keyof TManifest]: (
    input: TManifest[K] extends RpcRouteDefinition<infer TInput, any, any>
      ? TInput
      : unknown,
    opts?: RpcCallOptions
  ) => Promise<
    TManifest[K] extends RpcRouteDefinition<any, infer TOutput, any>
      ? TOutput
      : unknown
  >;
};

/** Structured RPC error with a stable machine-readable code. */
export class RpcError extends Error {
  readonly code: string;
  readonly details?: unknown;
  constructor(code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'RpcError';
    this.code = code;
    this.details = details;
  }
}

/** Wire envelope for unary RPC (HTTP body / WS frame input). */
export interface RpcEnvelope {
  readonly id: string;
  readonly routeKey: string;
  readonly input?: unknown;
  readonly params?: Readonly<Record<string, string>>;
}

/** Wire response envelope. */
export interface RpcResponseEnvelope {
  readonly id: string;
  readonly result?: unknown;
  readonly error?: { readonly code: string; readonly message: string };
}

/** Transport seam: one unary call, correlation handled by the transport. */
export interface RpcTransport {
  call(envelope: RpcEnvelope, opts?: RpcCallOptions): Promise<unknown>;
  close?(): void;
}

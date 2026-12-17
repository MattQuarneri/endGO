/**
 * MCP catalog seam (`endgo/mcp`) — Unified Event Model Phase 4 gate.
 *
 * What is implemented now: the operation-descriptor projection, provider
 * and transform interfaces, hidden-means-uncallable enforcement, and the
 * ACTOR_EVT_SRV event binding (a tool call is a unified event invoked
 * through the same dispatcher/policy as HTTP/WS/RPC).
 *
 * What is deliberately NOT implemented yet, because meta-MCP decisions
 * D1–D9 are Matthew's parked calls (docs/meta-mcp.implementation.plan.md
 * §4): the `createMcp()` entry point (D1/D2), SDK facade timing (D3),
 * naming/collision policy (D4), JSON Schema validator choice (D5), CLI
 * home (D6), BetaBug fixture vendoring (D7), legacy protocol scope (D8),
 * and SDDL/SDEP-deployed-route MCP visibility (D9). The provider interface
 * is live-capable (optional change subscription) so D9 can be decided
 * either way without retrofitting; no wire server is faked here.
 */
import {
  evaluateMcpAccess,
  type AccessControlPolicy,
  type AccessSubject,
  type McpOperationKind,
} from '../builtins/accessControl.js';
import type { StandardSchemaV1 } from '../builtins/validate.js';
import type { Requestor } from '../types.js';
import { createEvent, UnifiedDispatcher } from '../unified.js';

/** MCP declaration on an endpoint/operation (meta-MCP `mcp: true | {…}`). */
export interface McpDeclaration {
  readonly name?: string;
  readonly description?: string;
  readonly kind?: McpOperationKind;
  readonly policy?: string;
  /** Hidden operations are uncallable, not merely unlisted. */
  readonly expose?: boolean;
  readonly tags?: readonly string[];
}

/** Catalog descriptor: metadata-only, discovery never loads handlers. */
export interface McpOperationDescriptor {
  readonly name: string;
  readonly kind: McpOperationKind;
  readonly description?: string;
  readonly routeKey: string;
  readonly policy?: string;
  readonly expose: boolean;
  readonly tags: readonly string[];
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
}

/** Source operation that can project into the MCP catalog. */
export interface McpSourceOperation {
  readonly id: string;
  readonly path: string;
  readonly mcp?: boolean | McpDeclaration;
  readonly input?: StandardSchemaV1;
  readonly output?: StandardSchemaV1;
  /** Serializable JSON Schema alongside the runtime validator, when known. */
  readonly inputSchema?: Readonly<Record<string, unknown>>;
  readonly outputSchema?: Readonly<Record<string, unknown>>;
}

/**
 * Projects a source operation into a catalog descriptor, or undefined when
 * the operation declares no MCP exposure. Name defaults to the operation
 * id verbatim — normalization policy is D4, not decided here.
 */
export function toMcpDescriptor(
  operation: McpSourceOperation
): McpOperationDescriptor | undefined {
  if (!operation.mcp) return undefined;
  const declaration: McpDeclaration =
    operation.mcp === true ? {} : operation.mcp;
  return {
    name: declaration.name ?? operation.id,
    kind: declaration.kind ?? 'tool',
    description: declaration.description,
    routeKey: operation.path,
    policy: declaration.policy,
    expose: declaration.expose ?? true,
    tags: declaration.tags ?? [],
    inputSchema: operation.inputSchema,
    outputSchema: operation.outputSchema,
  };
}

/**
 * McpProvider interface (meta-MCP Phase 3): metadata-only `list()`, lazy
 * `resolve()`, optional change subscription so a live provider (D9) can be
 * added without changing the interface.
 */
export interface McpProvider {
  list(): Promise<readonly McpOperationDescriptor[]>;
  resolve(name: string): Promise<McpOperationDescriptor | undefined>;
  subscribe?(onChange: () => void): () => void;
}

/** In-memory provider over declared operations (inline/endpoint sources). */
export function inlineMcpProvider(
  operations: readonly McpSourceOperation[]
): McpProvider {
  const descriptors = operations
    .map(toMcpDescriptor)
    .filter((d): d is McpOperationDescriptor => d !== undefined);
  return {
    list: async () => descriptors,
    resolve: async (name) => descriptors.find((d) => d.name === name),
  };
}

/** Catalog transform (rename/describe/tag/hide/bind) — applied pre-freeze. */
export type McpTransform = (
  descriptor: McpOperationDescriptor
) => McpOperationDescriptor | null;

/** Applies transforms; `null` removes the operation from the catalog. */
export function applyMcpTransforms(
  descriptors: readonly McpOperationDescriptor[],
  transforms: readonly McpTransform[]
): McpOperationDescriptor[] {
  let current = [...descriptors];
  for (const transform of transforms) {
    current = current
      .map((d) => transform(d))
      .filter((d): d is McpOperationDescriptor => d !== null);
  }
  return current;
}

/**
 * Builds an immutable, deterministically ordered catalog snapshot.
 * Collision detection runs on final names and fails closed; the naming
 * policy itself (snake_case etc.) is D4.
 */
export function buildMcpCatalog(
  descriptors: readonly McpOperationDescriptor[]
): readonly McpOperationDescriptor[] {
  const seen = new Set<string>();
  for (const descriptor of descriptors) {
    if (seen.has(descriptor.name)) {
      throw new Error(`MCP catalog name collision: "${descriptor.name}"`);
    }
    seen.add(descriptor.name);
  }
  return Object.freeze(
    [...descriptors].sort((a, b) => a.name.localeCompare(b.name))
  );
}

/** Converts a core Requestor to an accessControl subject. */
export function requestorToAccessSubject(actor: Requestor): AccessSubject {
  return { requestor: actor };
}

/**
 * Per-caller discovery filtering + call enforcement, one evaluator:
 * hidden (`expose: false`) operations are uncallable and unlisted, and
 * `evaluateMcpAccess` re-checks every call (never discovery-only).
 */
export function mcpAccessAllowed(
  policy: AccessControlPolicy | undefined,
  descriptor: McpOperationDescriptor,
  actor: Requestor
): boolean {
  if (!descriptor.expose) return false;
  if (!policy) return true;
  const decision = evaluateMcpAccess(
    policy,
    {
      kind: descriptor.kind,
      name: descriptor.name,
      policy: descriptor.policy,
      httpBinding: { method: 'POST', path: descriptor.routeKey },
    },
    requestorToAccessSubject(actor)
  );
  return decision.allowed;
}

/** Filters a catalog to what a caller may discover. */
export function filterMcpCatalogForCaller(
  catalog: readonly McpOperationDescriptor[],
  policy: AccessControlPolicy | undefined,
  actor: Requestor
): McpOperationDescriptor[] {
  return catalog.filter((d) => mcpAccessAllowed(policy, d, actor));
}

/**
 * Event binding: executes one MCP operation call as a unified event through
 * the shared dispatcher (actor = requestor), after access enforcement.
 * This is the seam the future wire layer (D1/D8) will call from
 * `tools/call`; it is not itself an MCP server.
 */
export async function invokeMcpOperation(opts: {
  readonly dispatcher: UnifiedDispatcher;
  readonly catalog: readonly McpOperationDescriptor[];
  readonly policy?: AccessControlPolicy;
  readonly actor: Requestor;
  readonly name: string;
  readonly input?: unknown;
  readonly signal?: AbortSignal;
}): Promise<unknown> {
  const descriptor = opts.catalog.find((d) => d.name === opts.name);
  // Hidden and unknown are externally indistinguishable.
  if (!descriptor || !mcpAccessAllowed(opts.policy, descriptor, opts.actor)) {
    throw new Error(`Unknown MCP operation "${opts.name}"`);
  }
  const event = createEvent({
    kind: 'msg.received',
    transport: 'internal',
    shape: 'std:json-rpc',
    routeKey: descriptor.routeKey,
    payload: new TextEncoder().encode(JSON.stringify(opts.input ?? null)),
    input: opts.input,
    signal: opts.signal,
  });
  const result = await opts.dispatcher.dispatch(opts.actor, event);
  if (!result.matched || result.denied) {
    throw new Error(`Unknown MCP operation "${opts.name}"`);
  }
  const replyEffect = result.effects.find((e) => e.kind === 'reply');
  return replyEffect && replyEffect.kind === 'reply'
    ? replyEffect.payload
    : null;
}

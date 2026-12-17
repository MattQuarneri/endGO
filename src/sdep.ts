/**
 * SDEP — Service Deployment & Execution Protocol (endGO implementation).
 *
 * Implements SDEP v0.1 (`docs/SDEP RCF.md`, `docs/SDEP Spec.md`) as extended
 * by the Unified Event Model v0.2 (`docs/SDEP_Unified_Event_model_implemented_by_endGO.md`,
 * `docs/unified-sdep-event-plan.md`, `docs/SDEP extensions.md`):
 * a declarative control plane (`POST /v1/sdep`, `application/sdep`) over
 * immutable `@timestamp` service versions in STAGE/LIVE, a flow controller
 * (IMMEDIATE / ROLLED / DELAYED / weighted ROUTE splits / ROLLBACK), META
 * observability, lifecycle/heartbeat/alert subscriptions, and data-plane
 * dispatch to handlers bound per SOURCE under one of five signatures
 * (REQ_RES, REQ_CTX_RES, ACTOR_PAY_SRV, ACTOR_EVT_SRV, ACTOR_STREAM_BIDI).
 *
 * Zero runtime dependencies; Web Standard Request/Response only. State is
 * in-memory behind the control-plane object (persistence is a later slice);
 * clock, randomness, auth, telemetry, artifact resolution, and event sink
 * are all injectable for deterministic tests. See
 * `docs/sdep.implementation.md` for the spec-to-code map and deferred items,
 * and `docs/sdep.openAPI.json` for the wire contract.
 *
 * The Unified Event Model types/effects are the shared core types from
 * `src/types.ts` / `src/effects.ts` (re-exported here for compatibility);
 * SDEP is the deployment control plane over that core, not a parallel copy.
 */
import { executeEffects as executeCoreEffects, normalizeEffects } from './effects.js';
import { extractRouteKey } from './routers/envelope.js';
import type {
  AffinityMode,
  Effect as CoreEffect,
  EmitTarget as CoreEmitTarget,
  EnvelopeShape,
  EventKind,
  HandlerSignature,
  StreamMessage as CoreStreamMessage,
  TransportKind,
} from './types.js';
import { streamMessagesToBytes } from './unified.js';
import { capabilitySummary, type ReconciledCapabilities } from './capabilities.js';

export { reply, emit, setSession, close } from './effects.js';

// ---------------------------------------------------------------------------
// Core types
// ---------------------------------------------------------------------------

export type SdepEnvironment = 'STAGE' | 'LIVE';

export type SdepSignature = HandlerSignature;

export type SdepAffinity = AffinityMode;

export type SdepCommand =
  | 'DEPLOY'
  | 'PROMOTE'
  | 'ROUTE'
  | 'ROLLBACK'
  | 'DROP'
  | 'META'
  | 'SUBSCRIBE'
  | 'UNSUBSCRIBE';

export type SdepErrorCode =
  | 'SYNTAX_ERROR'
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'VERSION_NOT_FOUND'
  | 'CONFLICT_ACTIVE_ROLLOUT'
  | 'REQUEST_IN_FLIGHT'
  | 'STALE_FLOW_STATE'
  | 'UNSUPPORTED_CAPABILITY'
  | 'IDEMPOTENCY_MISMATCH'
  | 'ARTIFACT_INVALID'
  | 'RATE_LIMITED'
  | 'INTERNAL_ERROR'
  | 'BACKEND_UNAVAILABLE';

export const SDEP_ERROR_HTTP_STATUS: Readonly<Record<SdepErrorCode, number>> = {
  SYNTAX_ERROR: 400,
  UNAUTHORIZED: 401,
  FORBIDDEN: 403,
  VERSION_NOT_FOUND: 404,
  CONFLICT_ACTIVE_ROLLOUT: 409,
  REQUEST_IN_FLIGHT: 409,
  STALE_FLOW_STATE: 412,
  UNSUPPORTED_CAPABILITY: 422,
  IDEMPOTENCY_MISMATCH: 422,
  ARTIFACT_INVALID: 422,
  RATE_LIMITED: 429,
  INTERNAL_ERROR: 500,
  BACKEND_UNAVAILABLE: 503,
};

const RETRYABLE: ReadonlySet<SdepErrorCode> = new Set([
  'REQUEST_IN_FLIGHT',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
  'BACKEND_UNAVAILABLE',
]);

export class SdepError extends Error {
  readonly code: SdepErrorCode;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly details: Record<string, unknown>;
  constructor(code: SdepErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message);
    this.name = 'SdepError';
    this.code = code;
    this.httpStatus = SDEP_ERROR_HTTP_STATUS[code];
    this.retryable = RETRYABLE.has(code);
    this.details = details;
  }
}

/** Verified caller identity; kept outside caller-controlled payload data. */
export interface SdepActor {
  readonly subject: string;
  readonly tenant?: string;
  readonly scopes: readonly string[];
  readonly claims?: Readonly<Record<string, string>>;
}

export type FlowStrategy =
  | { readonly kind: 'IMMEDIATE' }
  | { readonly kind: 'ROLLED'; readonly stepPct: number; readonly intervalMs: number }
  | { readonly kind: 'DELAYED'; readonly delayMs?: number; readonly activateAt?: string };

export interface HealthClause {
  readonly intervalMs: number;
  readonly timeoutMs: number;
  readonly failures: number;
}

export type GuardRule =
  | { readonly metric: 'ERROR_RATE'; readonly thresholdPct: number }
  | { readonly metric: 'LATENCY'; readonly percentile: 'p50' | 'p95' | 'p99'; readonly thresholdMs: number };

export interface GuardClause {
  readonly rules: readonly GuardRule[];
  readonly onBreach: 'ROLLBACK' | 'PAUSE' | 'NOTIFY';
}

export type SplitKey =
  | { readonly kind: 'REQUESTOR' }
  | { readonly kind: 'HEADER'; readonly header: string }
  | { readonly kind: 'RANDOM' };

// ---------------------------------------------------------------------------
// Unified Event Model (v0.2): Event envelope, Effects, enriched context
// ---------------------------------------------------------------------------

export type SdepEventKind = EventKind;
export type SdepTransport = TransportKind;

export interface SdepUnifiedEvent {
  readonly id: string;
  readonly kind: SdepEventKind;
  readonly transport: SdepTransport;
  readonly shape: string;
  /** Original routing key (shape-extracted), preserved across hook/wildcard resolution. */
  readonly routeKey: string;
  /** Resolved service path that matched (fine/lifecycle/wildcard). */
  readonly servicePath?: string;
  readonly method?: string;
  readonly params: Readonly<Record<string, string>>;
  readonly query: Readonly<Record<string, string>>;
  readonly headers: readonly (readonly [string, string])[];
  readonly payload: Uint8Array;
  readonly input?: unknown;
  readonly signal: AbortSignal;
  readonly rawRequest?: Request;
}

export type EmitTarget = CoreEmitTarget;

export type Effect = CoreEffect;

export type StreamMessage<T = unknown> = CoreStreamMessage<T>;

/**
 * Enriched ServerContext (Unified Event Model §4): logical state scopes and
 * host capabilities; physical sockets/affinity/store URIs stay opaque.
 */
export interface SdepServerContext {
  readonly conn: {
    id(): string;
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    del(key: string): void;
  };
  readonly session: { id(): string; get(key: string): unknown };
  readonly cache: {
    get(key: string): unknown;
    set(key: string, value: unknown, ttlMs?: number, tags?: readonly string[]): void;
    del(key: string): void;
    invalidate(tag: string): void;
  };
  readonly sideChannel: {
    publish(topic: string, msg: unknown): void;
    send(target: EmitTarget, msg: unknown): void;
    rpc(target: string, req: unknown): Promise<unknown>;
  };
  readonly kv: {
    get(key: string): unknown;
    set(key: string, value: unknown, ttlMs?: number): void;
    del(key: string): void;
  };
  readonly secrets: { get(key: string): string | undefined };
  invoke(routeKey: string, payload: unknown, opts?: { environment?: SdepEnvironment }): Promise<unknown>;
  readonly telemetry: {
    log(level: string, msg: string, fields?: Record<string, unknown>): void;
    version(): string;
    env(): SdepEnvironment;
    traceId(): string;
  };
  /** Convenience aliases mirroring the v0.1 Server table. */
  log(level: string, msg: string, fields?: Record<string, unknown>): void;
  version(): string;
  env(): SdepEnvironment;
  traceId(): string;
}

export type SdepHandler =
  | ((request: Request) => Response | Promise<Response>) // REQ_RES
  | ((request: Request, ctx: SdepServerContext) => Response | Promise<Response>) // REQ_CTX_RES
  | ((actor: SdepActor, payload: Uint8Array, server: SdepServerContext) => unknown) // ACTOR_PAY_SRV
  | ((
      actor: SdepActor,
      event: SdepUnifiedEvent,
      ctx: SdepServerContext,
    ) => Effect | readonly Effect[] | void | Promise<Effect | readonly Effect[] | void>) // ACTOR_EVT_SRV
  | ((
      actor: SdepActor,
      input: ReadableStream<StreamMessage>,
      ctx: SdepServerContext,
    ) =>
      | ReadableStream<StreamMessage>
      | AsyncIterable<StreamMessage>
      | Promise<ReadableStream<StreamMessage> | AsyncIterable<StreamMessage>>); // ACTOR_STREAM_BIDI

export interface SdepHandlerBinding {
  readonly handler: SdepHandler;
  readonly signature?: SdepSignature;
  /** Optional readiness/liveness probe used by HEALTH clauses. */
  readonly health?: () => boolean | Response | Promise<boolean | Response>;
}

// ---------------------------------------------------------------------------
// Statements (parser output)
// ---------------------------------------------------------------------------

interface StmtBase {
  readonly command: SdepCommand;
  readonly service?: string;
  readonly environment?: SdepEnvironment;
}

export interface DeployStatement extends StmtBase {
  readonly command: 'DEPLOY';
  readonly service: string;
  readonly runtime: string;
  readonly signature: SdepSignature;
  readonly shape?: string;
  readonly affinity?: SdepAffinity;
  readonly source: string;
  readonly environment: SdepEnvironment;
  readonly flow: FlowStrategy;
  readonly version?: string;
  readonly health?: HealthClause;
  readonly guard?: GuardClause;
  readonly force: boolean;
}
export interface PromoteStatement extends StmtBase {
  readonly command: 'PROMOTE';
  readonly service: string;
  readonly version: string;
  readonly environment: 'LIVE';
  readonly flow: FlowStrategy;
  readonly health?: HealthClause;
  readonly guard?: GuardClause;
  readonly force: boolean;
}
export interface RouteStatement extends StmtBase {
  readonly command: 'ROUTE';
  readonly service: string;
  readonly environment: SdepEnvironment;
  readonly split: readonly { readonly version: string; readonly weight: number }[];
  readonly by: SplitKey;
}
export interface RollbackStatement extends StmtBase {
  readonly command: 'ROLLBACK';
  readonly service: string;
  readonly environment: SdepEnvironment;
  readonly to: string | 'PREVIOUS';
  readonly flow: FlowStrategy;
}
export interface DropStatement extends StmtBase {
  readonly command: 'DROP';
  readonly service: string;
  readonly version?: string;
  readonly environment?: SdepEnvironment;
}
export type MetaMetric = 'HISTORY' | 'THROUGHPUT' | 'LATENCY' | 'FLOW' | 'ALL';
export interface MetaStatement extends StmtBase {
  readonly command: 'META';
  readonly capabilities: boolean;
  readonly metrics: readonly { readonly metric: MetaMetric; readonly percentiles?: readonly string[] }[];
  readonly service?: string;
  readonly version?: string;
  readonly environment?: SdepEnvironment;
  readonly windowMs?: number;
  readonly windowLabel?: string;
}
export type SdepChannel = 'lifecycle' | 'heartbeat' | 'alert';
export interface SubscribeStatement extends StmtBase {
  readonly command: 'SUBSCRIBE';
  readonly channel: SdepChannel;
  readonly events: readonly string[]; // ['ALL'] allowed
  readonly service: string; // path, /prefix/*, or *
  readonly environment?: SdepEnvironment;
  readonly webhookUrl: string;
  readonly secretRef?: string;
  readonly intervalMs?: number;
  readonly metrics?: readonly { readonly metric: MetaMetric; readonly percentiles?: readonly string[] }[];
}
export interface UnsubscribeStatement extends StmtBase {
  readonly command: 'UNSUBSCRIBE';
  readonly subscriptionId: string;
}
export type SdepStatement =
  | DeployStatement
  | PromoteStatement
  | RouteStatement
  | RollbackStatement
  | DropStatement
  | MetaStatement
  | SubscribeStatement
  | UnsubscribeStatement;

export const MUTATING_COMMANDS: ReadonlySet<SdepCommand> = new Set([
  'DEPLOY',
  'PROMOTE',
  'ROUTE',
  'ROLLBACK',
  'DROP',
  'SUBSCRIBE',
  'UNSUBSCRIBE',
]);

// ---------------------------------------------------------------------------
// Parser: consolidated RCF §4 grammar + v0.2 signatures/AFFINITY.
// Keywords are case-insensitive; values preserve case. `--` line comments.
// ---------------------------------------------------------------------------

interface Token {
  readonly kind: 'word' | 'path' | 'string' | 'atVersion' | 'timestamp' | 'percent' | 'duration' | 'number' | 'punct' | 'star';
  readonly value: string;
  readonly offset: number;
}

const TOKEN_RE =
  /(?<ws>\s+)|(?<comment>--[^\n]*)|(?<string>"(?:[^"\\]|\\.)*")|(?<atVersion>@\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)|(?<timestamp>\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z)|(?<path>\/[A-Za-z0-9_$\-./*]*)|(?<percent>\d+(?:\.\d+)?%)|(?<duration>\d+(?:ms|s|m|h|d))|(?<number>\d+)|(?<word>[A-Za-z][A-Za-z0-9_.\-]*(?::\/\/[^\s;,()]+|:[A-Za-z0-9_.\-/]+)?)|(?<punct>[(),;<])|(?<star>\*)/y;

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let pos = 0;
  while (pos < input.length) {
    TOKEN_RE.lastIndex = pos;
    const m = TOKEN_RE.exec(input);
    if (!m || m.index !== pos) {
      throw syntaxError(input, pos, `unexpected character ${JSON.stringify(input[pos])}`);
    }
    pos = TOKEN_RE.lastIndex;
    const g = m.groups ?? {};
    if (g.ws || g.comment) continue;
    const kind = (Object.keys(g).find((k) => g[k] !== undefined) ?? 'word') as Token['kind'];
    let value = m[0];
    if (kind === 'string') {
      try {
        value = JSON.parse(value) as string;
      } catch {
        throw syntaxError(input, m.index, 'malformed string literal');
      }
    }
    if (kind === 'path') value = value.replace(/\/+$/, '') || '/';
    tokens.push({ kind, value, offset: m.index });
  }
  return tokens;
}

function syntaxError(input: string, offset: number, message: string): SdepError {
  const before = input.slice(0, offset);
  const line = before.split('\n').length;
  const column = offset - before.lastIndexOf('\n');
  return new SdepError('SYNTAX_ERROR', `${message} (line ${line}, column ${column})`, {
    offset,
    line,
    column,
  });
}

const SIGNATURES: readonly string[] = [
  'REQ_RES',
  'REQ_CTX_RES',
  'ACTOR_PAY_SRV',
  'ACTOR_EVT_SRV',
  'ACTOR_STREAM_BIDI',
];
const LIFECYCLE_EVENTS: readonly string[] = [
  'DEPLOYED',
  'PROMOTED',
  'ROUTED',
  'ROLLED_BACK',
  'GUARD_BREACHED',
  'DROPPED',
];
const ALERT_EVENTS: readonly string[] = [
  'POLICY_VIOLATION',
  'GUARD_THREAT',
  'GUARD_TRIGGERED',
  'HEALTH_DEGRADED',
];

export function parseDurationMs(value: string): number {
  const m = /^(\d+)(ms|s|m|h|d)$/.exec(value);
  if (!m) throw new SdepError('SYNTAX_ERROR', `invalid duration ${JSON.stringify(value)}`);
  const n = Number(m[1]);
  return n * { ms: 1, s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 }[m[2] as 'ms' | 's' | 'm' | 'h' | 'd'];
}

class Parser {
  private i = 0;
  constructor(
    private readonly input: string,
    private readonly tokens: Token[],
  ) {}

  private peek(): Token | undefined {
    return this.tokens[this.i];
  }
  private next(): Token {
    const t = this.tokens[this.i++];
    if (!t) throw syntaxError(this.input, this.input.length, 'unexpected end of statement');
    return t;
  }
  private fail(message: string, token?: Token): never {
    throw syntaxError(this.input, token?.offset ?? this.peek()?.offset ?? this.input.length, message);
  }
  private isKeyword(word: string): boolean {
    const t = this.peek();
    return !!t && t.kind === 'word' && t.value.toUpperCase() === word;
  }
  private acceptKeyword(word: string): boolean {
    if (this.isKeyword(word)) {
      this.i++;
      return true;
    }
    return false;
  }
  private expectKeyword(word: string): void {
    if (!this.acceptKeyword(word)) {
      this.fail(`expected ${word}, found ${this.peek() ? JSON.stringify(this.peek()!.value) : 'end of statement'}`);
    }
  }
  private acceptPunct(p: string): boolean {
    const t = this.peek();
    if (t && t.kind === 'punct' && t.value === p) {
      this.i++;
      return true;
    }
    return false;
  }
  private expectPunct(p: string): void {
    if (!this.acceptPunct(p)) this.fail(`expected ${JSON.stringify(p)}`);
  }
  private expectWord(what: string): string {
    const t = this.next();
    if (t.kind !== 'word' && t.kind !== 'number') this.fail(`expected ${what}`, t);
    return t.value;
  }
  private expectPath(): string {
    const t = this.next();
    if (t.kind === 'star') return '*';
    if (t.kind !== 'path' || t.value === '/') this.fail('expected service path', t);
    return t.value;
  }
  private expectEnv(): SdepEnvironment {
    const v = this.expectWord('STAGE or LIVE').toUpperCase();
    if (v !== 'STAGE' && v !== 'LIVE') this.fail(`expected STAGE or LIVE, found ${v}`);
    return v;
  }
  private expectVersion(): string {
    const t = this.next();
    if (t.kind !== 'atVersion') this.fail('expected @timestamp version', t);
    return t.value;
  }
  private expectPercent(): number {
    const t = this.next();
    if (t.kind !== 'percent') this.fail('expected percentage', t);
    const n = Number(t.value.slice(0, -1));
    if (n < 0 || n > 100) this.fail(`percentage out of range: ${t.value}`, t);
    return n;
  }
  private expectDurationMs(): number {
    const t = this.next();
    if (t.kind !== 'duration') this.fail('expected duration (e.g. 30s, 5m, 1h)', t);
    return parseDurationMs(t.value);
  }

  parseStatement(): SdepStatement {
    const head = this.peek();
    if (!head || head.kind !== 'word') this.fail('expected SDEP verb');
    const verb = head.value.toUpperCase();
    let stmt: SdepStatement;
    switch (verb) {
      case 'DEPLOY':
        stmt = this.parseDeploy();
        break;
      case 'PROMOTE':
        stmt = this.parsePromote();
        break;
      case 'ROUTE':
        stmt = this.parseRoute();
        break;
      case 'ROLLBACK':
        stmt = this.parseRollback();
        break;
      case 'DROP':
        stmt = this.parseDrop();
        break;
      case 'META':
        stmt = this.parseMeta();
        break;
      case 'SUBSCRIBE':
        stmt = this.parseSubscribe();
        break;
      case 'UNSUBSCRIBE':
        stmt = this.parseUnsubscribe();
        break;
      default:
        this.fail(`unknown SDEP verb ${JSON.stringify(head.value)}`, head);
    }
    this.acceptPunct(';');
    if (this.peek()) this.fail(`unexpected trailing token ${JSON.stringify(this.peek()!.value)}`);
    return stmt;
  }

  private parseFlow(): FlowStrategy {
    this.expectKeyword('FLOW');
    if (this.acceptKeyword('IMMEDIATE')) return { kind: 'IMMEDIATE' };
    if (this.acceptKeyword('ROLLED')) {
      this.expectPunct('(');
      this.expectKeyword('STEP');
      const stepPct = this.expectPercent();
      this.expectPunct(',');
      this.expectKeyword('INTERVAL');
      const intervalMs = this.expectDurationMs();
      this.expectPunct(')');
      if (stepPct <= 0) this.fail('ROLLED STEP must be > 0%');
      return { kind: 'ROLLED', stepPct, intervalMs };
    }
    if (this.acceptKeyword('DELAYED')) {
      this.expectPunct('(');
      const t = this.next();
      this.expectPunct(')');
      if (t.kind === 'duration') return { kind: 'DELAYED', delayMs: parseDurationMs(t.value) };
      if (t.kind === 'timestamp') return { kind: 'DELAYED', activateAt: t.value };
      this.fail('DELAYED expects a duration or UTC timestamp', t);
    }
    this.fail('expected flow strategy IMMEDIATE, ROLLED(...), or DELAYED(...)');
  }

  private parseHealth(): HealthClause | undefined {
    if (!this.acceptKeyword('HEALTH')) return undefined;
    this.expectPunct('(');
    this.expectKeyword('INTERVAL');
    const intervalMs = this.expectDurationMs();
    this.expectPunct(',');
    this.expectKeyword('TIMEOUT');
    const timeoutMs = this.expectDurationMs();
    this.expectPunct(',');
    this.expectKeyword('FAILURES');
    const failures = Number(this.expectWord('failure count'));
    this.expectPunct(')');
    return { intervalMs, timeoutMs, failures };
  }

  private parseGuard(): GuardClause | undefined {
    if (!this.acceptKeyword('GUARD')) return undefined;
    this.expectPunct('(');
    const rules: GuardRule[] = [];
    do {
      if (this.acceptKeyword('ERROR_RATE')) {
        this.expectPunct('<');
        rules.push({ metric: 'ERROR_RATE', thresholdPct: this.expectPercent() });
      } else if (this.acceptKeyword('LATENCY')) {
        this.expectPunct('(');
        const p = this.expectWord('percentile').toLowerCase();
        if (p !== 'p50' && p !== 'p95' && p !== 'p99') this.fail(`unknown percentile ${p}`);
        this.expectPunct(')');
        this.expectPunct('<');
        rules.push({
          metric: 'LATENCY',
          percentile: p as 'p50' | 'p95' | 'p99',
          thresholdMs: this.expectDurationMs(),
        });
      } else {
        this.fail('expected ERROR_RATE or LATENCY guard rule');
      }
    } while (this.acceptPunct(','));
    this.expectPunct(')');
    this.expectKeyword('ON_BREACH');
    const action = this.expectWord('breach action').toUpperCase();
    if (action !== 'ROLLBACK' && action !== 'PAUSE' && action !== 'NOTIFY') {
      this.fail(`unknown ON_BREACH action ${action}`);
    }
    return { rules, onBreach: action };
  }

  private parseDeploy(): DeployStatement {
    this.expectKeyword('DEPLOY');
    const service = this.expectPath();
    this.expectKeyword('RUNTIME');
    const runtime = this.expectWord('runtime id');
    this.expectKeyword('SIGNATURE');
    const signature = this.expectWord('handler signature').toUpperCase();
    if (!SIGNATURES.includes(signature)) this.fail(`unknown SIGNATURE ${signature}`);
    let shape: string | undefined;
    if (this.acceptKeyword('SHAPE')) shape = this.expectWord('shape id');
    let affinity: SdepAffinity | undefined;
    if (this.acceptKeyword('AFFINITY')) {
      const a = this.expectWord('affinity mode').toUpperCase();
      if (a !== 'NONE' && a !== 'SESSION' && a !== 'REQUESTOR') this.fail(`unknown AFFINITY ${a}`);
      affinity = a;
    }
    this.expectKeyword('SOURCE');
    const source = this.expectWord('artifact reference');
    this.expectKeyword('TO');
    const environment = this.expectEnv();
    const flow = this.parseFlow();
    let version: string | undefined;
    if (this.acceptKeyword('VERSION')) {
      const t = this.next();
      if (t.kind !== 'timestamp') this.fail('VERSION expects a UTC timestamp', t);
      version = `@${t.value}`;
    }
    const health = this.parseHealth();
    const guard = this.parseGuard();
    const force = this.acceptKeyword('FORCE');
    return {
      command: 'DEPLOY',
      service,
      runtime,
      signature: signature as SdepSignature,
      shape,
      affinity,
      source,
      environment,
      flow,
      version,
      health,
      guard,
      force,
    };
  }

  private parsePromote(): PromoteStatement {
    this.expectKeyword('PROMOTE');
    const service = this.expectPath();
    const version = this.expectVersion();
    this.expectKeyword('TO');
    this.expectKeyword('LIVE');
    const flow = this.parseFlow();
    const health = this.parseHealth();
    const guard = this.parseGuard();
    const force = this.acceptKeyword('FORCE');
    return { command: 'PROMOTE', service, version, environment: 'LIVE', flow, health, guard, force };
  }

  private parseRoute(): RouteStatement {
    this.expectKeyword('ROUTE');
    const service = this.expectPath();
    this.expectKeyword('IN');
    const environment = this.expectEnv();
    this.expectKeyword('SPLIT');
    const split: { version: string; weight: number }[] = [];
    do {
      const version = this.expectVersion();
      this.expectKeyword('WEIGHT');
      split.push({ version, weight: this.expectPercent() });
    } while (this.acceptPunct(','));
    let by: SplitKey = { kind: 'RANDOM' };
    if (this.acceptKeyword('BY')) {
      if (this.acceptKeyword('REQUESTOR')) by = { kind: 'REQUESTOR' };
      else if (this.acceptKeyword('RANDOM')) by = { kind: 'RANDOM' };
      else if (this.acceptKeyword('HEADER')) {
        this.expectPunct('(');
        const t = this.next();
        if (t.kind !== 'string' && t.kind !== 'word') this.fail('HEADER expects a header name', t);
        by = { kind: 'HEADER', header: t.value };
        this.expectPunct(')');
      } else this.fail('expected REQUESTOR, HEADER("name"), or RANDOM after BY');
    }
    return { command: 'ROUTE', service, environment, split, by };
  }

  private parseRollback(): RollbackStatement {
    this.expectKeyword('ROLLBACK');
    const service = this.expectPath();
    this.expectKeyword('IN');
    const environment = this.expectEnv();
    this.expectKeyword('TO');
    const to = this.acceptKeyword('PREVIOUS') ? 'PREVIOUS' : this.expectVersion();
    const flow = this.parseFlow();
    return { command: 'ROLLBACK', service, environment, to, flow };
  }

  private parseDrop(): DropStatement {
    this.expectKeyword('DROP');
    const service = this.expectPath();
    let version: string | undefined;
    if (this.peek()?.kind === 'atVersion') version = this.expectVersion();
    let environment: SdepEnvironment | undefined;
    if (this.acceptKeyword('IN')) environment = this.expectEnv();
    return { command: 'DROP', service, version, environment };
  }

  private parseMetrics(): { metric: MetaMetric; percentiles?: string[] }[] {
    const metrics: { metric: MetaMetric; percentiles?: string[] }[] = [];
    do {
      const name = this.expectWord('META metric').toUpperCase();
      if (name === 'LATENCY') {
        let percentiles: string[] | undefined;
        if (this.acceptPunct('(')) {
          percentiles = [];
          do {
            const p = this.expectWord('percentile').toLowerCase();
            if (p !== 'p50' && p !== 'p95' && p !== 'p99') this.fail(`unknown percentile ${p}`);
            percentiles.push(p);
          } while (this.acceptPunct(','));
          this.expectPunct(')');
        }
        metrics.push({ metric: 'LATENCY', percentiles });
      } else if (name === 'HISTORY' || name === 'THROUGHPUT' || name === 'FLOW' || name === 'ALL') {
        metrics.push({ metric: name });
      } else {
        this.fail(`unknown META metric ${name}`);
      }
    } while (this.acceptPunct(','));
    return metrics;
  }

  private parseMeta(): MetaStatement {
    this.expectKeyword('META');
    if (this.acceptKeyword('CAPABILITIES')) {
      return { command: 'META', capabilities: true, metrics: [] };
    }
    const metrics = this.parseMetrics();
    this.expectKeyword('FOR');
    const service = this.expectPath();
    let version: string | undefined;
    if (this.peek()?.kind === 'atVersion') version = this.expectVersion();
    let environment: SdepEnvironment | undefined;
    if (this.acceptKeyword('IN')) environment = this.expectEnv();
    let windowMs: number | undefined;
    let windowLabel: string | undefined;
    if (this.acceptKeyword('WINDOW')) {
      const t = this.next();
      if (t.kind !== 'duration') this.fail('WINDOW expects a duration', t);
      windowMs = parseDurationMs(t.value);
      windowLabel = t.value;
    }
    return { command: 'META', capabilities: false, metrics, service, version, environment, windowMs, windowLabel };
  }

  private parseSubscribe(): SubscribeStatement {
    this.expectKeyword('SUBSCRIBE');
    let channel: SdepChannel = 'lifecycle';
    let events: string[] = [];
    let intervalMs: number | undefined;
    let metrics: SubscribeStatement['metrics'];
    if (this.acceptKeyword('HEARTBEAT')) {
      channel = 'heartbeat';
      this.expectKeyword('INTERVAL');
      intervalMs = this.expectDurationMs();
      if (this.acceptKeyword('METRICS')) metrics = this.parseMetrics();
      events = ['HEARTBEAT'];
    } else if (this.acceptKeyword('ALERT')) {
      channel = 'alert';
      if (this.acceptPunct('(')) {
        events = [];
        do {
          const e = this.expectWord('alert event').toUpperCase();
          if (e !== 'ALL' && !ALERT_EVENTS.includes(e)) this.fail(`unknown alert event ${e}`);
          events.push(e);
        } while (this.acceptPunct(','));
        this.expectPunct(')');
      } else events = ['ALL'];
    } else {
      do {
        const e = this.expectWord('lifecycle event').toUpperCase();
        if (e !== 'ALL' && !LIFECYCLE_EVENTS.includes(e)) this.fail(`unknown lifecycle event ${e}`);
        events.push(e);
      } while (this.acceptPunct(','));
    }
    this.expectKeyword('FOR');
    const service = this.expectPath();
    let environment: SdepEnvironment | undefined;
    if (this.acceptKeyword('IN')) environment = this.expectEnv();
    this.expectKeyword('TO');
    const urlToken = this.next();
    if (urlToken.kind !== 'string' && urlToken.kind !== 'word') this.fail('expected webhook URL', urlToken);
    let secretRef: string | undefined;
    if (this.acceptKeyword('SECRET')) secretRef = this.expectWord('secret reference');
    return {
      command: 'SUBSCRIBE',
      channel,
      events,
      service,
      environment,
      webhookUrl: urlToken.value,
      secretRef,
      intervalMs,
      metrics,
    };
  }

  private parseUnsubscribe(): UnsubscribeStatement {
    this.expectKeyword('UNSUBSCRIBE');
    return { command: 'UNSUBSCRIBE', subscriptionId: this.expectWord('subscription id') };
  }
}

export function parseSdepStatement(input: string): SdepStatement {
  if (!input.trim()) throw syntaxError(input, 0, 'empty SDEP statement');
  return new Parser(input, tokenize(input)).parseStatement();
}

// ---------------------------------------------------------------------------
// Telemetry, events, subscriptions
// ---------------------------------------------------------------------------

export interface TelemetrySample {
  readonly service: string;
  readonly environment: SdepEnvironment;
  readonly version: string;
  readonly atMs: number;
  readonly latencyMs: number;
  readonly error: boolean;
}

export interface SdepTelemetryStore {
  record(sample: TelemetrySample): void;
  query(service: string, environment: SdepEnvironment, sinceMs: number, version?: string): TelemetrySample[];
}

export class InMemoryTelemetryStore implements SdepTelemetryStore {
  private readonly samples: TelemetrySample[] = [];
  record(sample: TelemetrySample): void {
    this.samples.push(sample);
    if (this.samples.length > 100_000) this.samples.splice(0, this.samples.length - 100_000);
  }
  query(service: string, environment: SdepEnvironment, sinceMs: number, version?: string): TelemetrySample[] {
    return this.samples.filter(
      (s) =>
        s.service === service &&
        s.environment === environment &&
        s.atMs >= sinceMs &&
        (version === undefined || s.version === version),
    );
  }
}

export interface SdepEvent {
  readonly event_id: string;
  readonly event_type: string;
  readonly channel: SdepChannel;
  readonly occurred_at: string;
  readonly service?: string;
  readonly environment?: SdepEnvironment;
  readonly version?: string;
  readonly details: Record<string, unknown>;
}

export interface SdepSubscription {
  readonly id: string;
  readonly channel: SdepChannel;
  readonly events: readonly string[];
  readonly service: string;
  readonly environment?: SdepEnvironment;
  readonly webhookUrl: string;
  readonly secretRef?: string;
  readonly intervalMs?: number;
  readonly metrics?: SubscribeStatement['metrics'];
  lastHeartbeatMs: number;
}

export type SdepEventSink = (
  event: SdepEvent,
  subscription: SdepSubscription | undefined,
) => void | Promise<void>;

// ---------------------------------------------------------------------------
// Control plane
// ---------------------------------------------------------------------------

export interface SdepOptions {
  readonly vendor?: string;
  readonly runtimes?: readonly string[];
  readonly signatures?: readonly SdepSignature[];
  readonly shapes?: { readonly default: string; readonly supported: readonly string[] };
  readonly contextExtensions?: readonly string[];
  readonly actorPolicies?: readonly string[];
  readonly payloadEncodings?: readonly string[];
  readonly hostInterfaceVersions?: readonly string[];
  /** Injectable clock (ms since epoch). Rolled/delayed progression is lazy + tick(). */
  readonly now?: () => number;
  /** Injectable [0,1) randomness for ROUTE BY RANDOM. */
  readonly random?: () => number;
  readonly telemetry?: SdepTelemetryStore;
  /** Resolve a SOURCE artifact to a handler binding; undefined = unbound. */
  readonly artifactResolver?: (
    source: string,
    stmt: DeployStatement,
  ) => SdepHandlerBinding | SdepHandler | undefined | Promise<SdepHandlerBinding | SdepHandler | undefined>;
  /** Allow DEPLOY of sources with no bound handler (dispatch then 503s). Default false: ARTIFACT_INVALID. */
  readonly allowUnboundArtifacts?: boolean;
  /** Bearer verifier: return the actor, or null/false for UNAUTHORIZED. */
  readonly authorize?: (token: string | null, stmt: SdepStatement) => SdepActor | null | false | Promise<SdepActor | null | false>;
  /** Shared-secret shortcut when no authorize() is supplied. */
  readonly authToken?: string;
  /** Explicitly run the control plane without auth (local dev/tests). */
  readonly allowUnauthenticated?: boolean;
  readonly secrets?: Readonly<Record<string, string>>;
  readonly eventSink?: SdepEventSink;
  readonly logger?: { info(msg: string, ...meta: unknown[]): void; error(msg: string, ...meta: unknown[]): void };
  /** Reconciled deployment capabilities; surfaced by META CAPABILITIES. */
  readonly deployment?: ReconciledCapabilities;
}

interface VersionRecord {
  version: string;
  runtime: string;
  signature: SdepSignature;
  shape: string;
  affinity: SdepAffinity;
  source: string;
  binding?: SdepHandlerBinding;
  environments: Set<SdepEnvironment>;
  health?: HealthClause;
  guard?: GuardClause;
}

interface RouteWeight {
  version: string;
  weight: number;
}

interface ActiveTransition {
  kind: 'ROLLED' | 'DELAYED';
  toVersion: string;
  fromRoutes: RouteWeight[];
  stepPct: number;
  intervalMs: number;
  progressPct: number;
  startedMs: number;
  nextStepMs: number;
  activateMs?: number;
  health?: HealthClause;
  guard?: GuardClause;
  healthFailures: number;
  paused: boolean;
  action: string;
}

interface EnvState {
  routes: RouteWeight[];
  splitBy: SplitKey;
  strategy: 'IMMEDIATE' | 'ROLLED' | 'DELAYED' | 'SPLIT';
  generation: number;
  previousVersion?: string;
  transition?: ActiveTransition;
}

interface HistoryEntry {
  version?: string;
  action: string;
  actor: string;
  runtime?: string;
  signature?: SdepSignature;
  shape?: string;
  affinity?: SdepAffinity;
  source?: string;
  environment?: SdepEnvironment;
  timestamp: string;
}

interface ServiceState {
  path: string;
  versions: Map<string, VersionRecord>;
  envs: Record<SdepEnvironment, EnvState>;
  history: HistoryEntry[];
}

export interface SdepResult {
  readonly status: 'OK';
  readonly command: SdepCommand;
  readonly service?: string;
  readonly environment?: SdepEnvironment;
  readonly version?: string;
  readonly timestamp: string;
  readonly etag?: string;
  readonly data: Record<string, unknown>;
}

const emptyEnv = (): EnvState => ({
  routes: [],
  splitBy: { kind: 'RANDOM' },
  strategy: 'IMMEDIATE',
  generation: 0,
});

function hashBucket(key: string): number {
  // FNV-1a; deterministic split selection for REQUESTOR / HEADER keys.
  let h = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h % 100;
}

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter = (idCounter + 1) % Number.MAX_SAFE_INTEGER;
  return `${prefix}_${Date.now().toString(36)}${idCounter.toString(36)}`;
}

export class SdepControlPlane {
  private readonly services = new Map<string, ServiceState>();
  private readonly bindingsBySource = new Map<string, SdepHandlerBinding>();
  private readonly subscriptions = new Map<string, SdepSubscription>();
  private readonly sessions = new Map<string, Map<string, unknown>>();
  private readonly conns = new Map<string, Map<string, unknown>>();
  private readonly cacheStore = new Map<string, { value: unknown; expiresMs?: number; tags: Set<string> }>();
  private readonly kvStore = new Map<string, { value: unknown; expiresMs?: number }>();
  /** Every emitted event, in order (the in-memory outbox; delivery is a later slice). */
  readonly events: SdepEvent[] = [];
  readonly telemetry: SdepTelemetryStore;
  private readonly opts: SdepOptions;

  constructor(opts: SdepOptions = {}) {
    this.opts = opts;
    this.telemetry = opts.telemetry ?? new InMemoryTelemetryStore();
  }

  private nowMs(): number {
    return this.opts.now ? this.opts.now() : Date.now();
  }
  private nowIso(): string {
    return new Date(this.nowMs()).toISOString().replace(/\.\d{3}Z$/, 'Z');
  }
  private versionAt(ms: number): string {
    return `@${new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z')}`;
  }

  /** Bind a JS handler to a SOURCE artifact reference before DEPLOY. */
  registerHandler(source: string, binding: SdepHandlerBinding | SdepHandler): this {
    this.bindingsBySource.set(
      source,
      typeof binding === 'function' ? { handler: binding } : binding,
    );
    return this;
  }

  capabilities(): Record<string, unknown> {
    return {
      status: 'OK',
      command: 'META',
      sdep_version: '0.2',
      vendor: this.opts.vendor ?? 'endgo',
      runtimes: this.opts.runtimes ?? ['wasm', 'go1.23', 'node22', 'python3.12'],
      signatures: this.opts.signatures ?? [...SIGNATURES],
      context_extensions: this.opts.contextExtensions ?? ['conn', 'session', 'cache', 'side_channel', 'kv', 'secrets', 'invoke', 'telemetry'],
      actor_policies: this.opts.actorPolicies ?? ['verified-profile', 'service', 'public'],
      payload_encodings: this.opts.payloadEncodings ?? ['application/json', 'application/octet-stream'],
      host_interface_versions: this.opts.hostInterfaceVersions ?? ['sdep-host-v1'],
      shapes: this.opts.shapes ?? {
        default: 'vendor:endgo-v1',
        supported: ['vendor:endgo-v1', 'std:http-v1', 'std:json-rpc', 'std:cloudevents'],
      },
      ...(this.opts.deployment ? { deployment: capabilitySummary(this.opts.deployment) } : {}),
    };
  }

  private service(path: string, create = false): ServiceState | undefined {
    let svc = this.services.get(path);
    if (!svc && create) {
      svc = { path, versions: new Map(), envs: { STAGE: emptyEnv(), LIVE: emptyEnv() }, history: [] };
      this.services.set(path, svc);
    }
    return svc;
  }

  private requireService(path: string): ServiceState {
    const svc = this.service(path);
    if (!svc) throw new SdepError('VERSION_NOT_FOUND', `service ${path} does not exist`, { service: path });
    return svc;
  }

  private emit(
    channel: SdepChannel,
    eventType: string,
    service: string | undefined,
    environment: SdepEnvironment | undefined,
    version: string | undefined,
    details: Record<string, unknown> = {},
  ): SdepEvent {
    const event: SdepEvent = {
      event_id: nextId('evt'),
      event_type: eventType,
      channel,
      occurred_at: this.nowIso(),
      service,
      environment,
      version,
      details,
    };
    this.events.push(event);
    const sink = this.opts.eventSink;
    if (sink) {
      const matched = [...this.subscriptions.values()].filter((sub) =>
        this.subscriptionMatches(sub, event),
      );
      if (matched.length === 0) void sink(event, undefined);
      for (const sub of matched) void sink(event, sub);
    }
    return event;
  }

  private subscriptionMatches(sub: SdepSubscription, event: SdepEvent): boolean {
    if (sub.channel !== event.channel) return false;
    if (!sub.events.includes('ALL') && !sub.events.includes(event.event_type)) return false;
    if (sub.environment && event.environment && sub.environment !== event.environment) return false;
    if (sub.service === '*') return true;
    if (!event.service) return false;
    if (sub.service.endsWith('/*')) return event.service.startsWith(sub.service.slice(0, -1));
    return sub.service === event.service;
  }

  private recordHistory(svc: ServiceState, entry: Omit<HistoryEntry, 'timestamp'>): void {
    svc.history.push({ ...entry, timestamp: this.nowIso() });
  }

  private etag(env: EnvState): string {
    return `"${env.generation}"`;
  }

  private flowData(svc: ServiceState, environment: SdepEnvironment): Record<string, unknown> {
    const env = svc.envs[environment];
    return {
      strategy: env.strategy,
      state: env.transition ? (env.transition.paused ? 'PAUSED' : env.transition.kind === 'DELAYED' ? 'SCHEDULED' : 'IN_PROGRESS') : 'STABLE',
      split_by: env.splitBy.kind,
      ...(env.transition ? { progress_pct: env.transition.progressPct } : {}),
      routes: env.routes.map((r) => ({ version: r.version, weight: r.weight })),
    };
  }

  private result(
    stmt: SdepStatement,
    data: Record<string, unknown>,
    extra: Partial<SdepResult> = {},
  ): SdepResult {
    return {
      status: 'OK',
      command: stmt.command,
      service: stmt.service,
      environment: stmt.environment,
      timestamp: this.nowIso(),
      data,
      ...extra,
    };
  }

  /**
   * Advance ROLLED/DELAYED transitions and heartbeat subscriptions to the
   * injected clock. Called lazily before reads/dispatch; call explicitly
   * (or from a timer) in long-lived servers. Returns events emitted.
   */
  async tick(): Promise<SdepEvent[]> {
    const before = this.events.length;
    for (const svc of this.services.values()) {
      for (const environment of ['STAGE', 'LIVE'] as const) {
        await this.advance(svc, environment);
      }
    }
    for (const sub of this.subscriptions.values()) {
      if (sub.channel !== 'heartbeat' || !sub.intervalMs) continue;
      if (this.nowMs() - sub.lastHeartbeatMs >= sub.intervalMs) {
        sub.lastHeartbeatMs = this.nowMs();
        const svc = sub.service !== '*' && !sub.service.endsWith('/*') ? this.service(sub.service) : undefined;
        this.emit('heartbeat', 'HEARTBEAT', svc?.path ?? sub.service, sub.environment, undefined, {
          subscription_id: sub.id,
          ...(svc ? { flow: this.flowData(svc, sub.environment ?? 'LIVE') } : {}),
        });
      }
    }
    return this.events.slice(before);
  }

  private async advance(svc: ServiceState, environment: SdepEnvironment): Promise<void> {
    const env = svc.envs[environment];
    const tr = env.transition;
    if (!tr || tr.paused) return;
    const now = this.nowMs();
    if (tr.kind === 'DELAYED') {
      if (tr.activateMs !== undefined && now >= tr.activateMs) {
        env.previousVersion = env.routes[0]?.version;
        env.routes = [{ version: tr.toVersion, weight: 100 }];
        env.strategy = 'IMMEDIATE';
        env.transition = undefined;
        env.generation++;
        this.recordHistory(svc, { version: tr.toVersion, action: tr.action, actor: 'sdep', environment });
      }
      return;
    }
    // ROLLED: evaluate health/guard at each step boundary, then progress.
    while (env.transition === tr && !tr.paused && now >= tr.nextStepMs && tr.progressPct < 100) {
      const breach = await this.evaluateGuards(svc, environment, tr);
      if (breach) {
        this.handleBreach(svc, environment, tr, breach);
        if (env.transition !== tr || tr.paused) return;
      }
      tr.progressPct = Math.min(100, tr.progressPct + tr.stepPct);
      tr.nextStepMs += tr.intervalMs;
      env.routes = this.rolledRoutes(tr);
      env.generation++;
      if (tr.progressPct >= 100) {
        env.previousVersion = tr.fromRoutes[0]?.version;
        env.strategy = 'IMMEDIATE';
        env.transition = undefined;
        this.recordHistory(svc, { version: tr.toVersion, action: tr.action, actor: 'sdep', environment });
      }
    }
  }

  private rolledRoutes(tr: ActiveTransition): RouteWeight[] {
    if (tr.progressPct >= 100 || tr.fromRoutes.length === 0) {
      return [{ version: tr.toVersion, weight: 100 }];
    }
    const remaining = 100 - tr.progressPct;
    const routes = tr.fromRoutes.map((r) => ({
      version: r.version,
      weight: Math.round((r.weight * remaining) / 100),
    }));
    const used = routes.reduce((a, r) => a + r.weight, 0);
    routes.push({ version: tr.toVersion, weight: 100 - used });
    return routes.filter((r) => r.weight > 0);
  }

  private async evaluateGuards(
    svc: ServiceState,
    environment: SdepEnvironment,
    tr: ActiveTransition,
  ): Promise<string | undefined> {
    if (tr.health) {
      const binding = svc.versions.get(tr.toVersion)?.binding;
      if (binding?.health) {
        let ok = false;
        try {
          const res = await binding.health();
          ok = res === true || (res instanceof Response && res.ok);
        } catch {
          ok = false;
        }
        tr.healthFailures = ok ? 0 : tr.healthFailures + 1;
        if (tr.healthFailures >= tr.health.failures) {
          this.emit('alert', 'HEALTH_DEGRADED', svc.path, environment, tr.toVersion, {
            failures: tr.healthFailures,
          });
          return `HEALTH failures ${tr.healthFailures} >= ${tr.health.failures}`;
        }
      }
    }
    if (!tr.guard) return undefined;
    const samples = this.telemetry.query(svc.path, environment, tr.startedMs, tr.toVersion);
    if (samples.length === 0) return undefined;
    for (const rule of tr.guard.rules) {
      if (rule.metric === 'ERROR_RATE') {
        const rate = (samples.filter((s) => s.error).length / samples.length) * 100;
        if (rate >= rule.thresholdPct) {
          return `ERROR_RATE ${rate.toFixed(2)}% >= ${rule.thresholdPct}%`;
        }
        if (rate >= rule.thresholdPct * 0.8) {
          this.emit('alert', 'GUARD_THREAT', svc.path, environment, tr.toVersion, {
            rule: `ERROR_RATE < ${rule.thresholdPct}%`,
            observed: `${rate.toFixed(2)}%`,
          });
        }
      } else {
        const value = percentile(samples.map((s) => s.latencyMs), rule.percentile);
        if (value >= rule.thresholdMs) {
          return `LATENCY(${rule.percentile}) ${value}ms >= ${rule.thresholdMs}ms`;
        }
      }
    }
    return undefined;
  }

  private handleBreach(
    svc: ServiceState,
    environment: SdepEnvironment,
    tr: ActiveTransition,
    breach: string,
  ): void {
    const action = tr.guard?.onBreach ?? 'ROLLBACK';
    const revertedTo = tr.fromRoutes[0]?.version;
    const details = { rule: breach, action_taken: action, reverted_to: revertedTo };
    // Spec §3 lifecycle name and RCF §6 alert name for the same breach.
    this.emit('lifecycle', 'GUARD_BREACHED', svc.path, environment, tr.toVersion, details);
    this.emit('alert', 'GUARD_TRIGGERED', svc.path, environment, tr.toVersion, details);
    const env = svc.envs[environment];
    if (action === 'ROLLBACK') {
      env.routes = tr.fromRoutes.length ? tr.fromRoutes : env.routes;
      env.strategy = 'IMMEDIATE';
      env.transition = undefined;
      env.generation++;
      this.recordHistory(svc, { version: revertedTo, action: 'ROLLBACK', actor: 'sdep-guard', environment });
      this.emit('lifecycle', 'ROLLED_BACK', svc.path, environment, revertedTo, details);
    } else if (action === 'PAUSE') {
      tr.paused = true;
    }
    // NOTIFY: events above are the notification; traffic unchanged.
  }

  private applyFlow(
    svc: ServiceState,
    environment: SdepEnvironment,
    version: string,
    flow: FlowStrategy,
    opts: { force?: boolean; health?: HealthClause; guard?: GuardClause; action: string; preempt?: boolean },
  ): void {
    const env = svc.envs[environment];
    if (env.transition && !opts.force && !opts.preempt) {
      throw new SdepError(
        'CONFLICT_ACTIVE_ROLLOUT',
        `A ${env.transition.kind} deployment is already IN_PROGRESS for ${svc.path} in ${environment}.`,
        { active_version: env.transition.toVersion, progress_pct: env.transition.progressPct },
      );
    }
    const fromRoutes = env.routes.map((r) => ({ ...r }));
    // The version being displaced (an in-flight rollout's target counts, so
    // ROLLBACK TO PREVIOUS after preempting a rollout returns to that target).
    const displaced = env.transition?.toVersion ?? fromRoutes[0]?.version;
    if (flow.kind === 'IMMEDIATE' || fromRoutes.length === 0) {
      if (displaced && displaced !== version) env.previousVersion = displaced;
      env.routes = [{ version, weight: 100 }];
      env.strategy = 'IMMEDIATE';
      env.transition = undefined;
    } else if (flow.kind === 'ROLLED') {
      const tr: ActiveTransition = {
        kind: 'ROLLED',
        toVersion: version,
        fromRoutes,
        stepPct: flow.stepPct,
        intervalMs: flow.intervalMs,
        progressPct: Math.min(100, flow.stepPct),
        startedMs: this.nowMs(),
        nextStepMs: this.nowMs() + flow.intervalMs,
        health: opts.health,
        guard: opts.guard,
        healthFailures: 0,
        paused: false,
        action: opts.action,
      };
      env.transition = tr;
      env.strategy = 'ROLLED';
      env.routes = this.rolledRoutes(tr);
      if (tr.progressPct >= 100) {
        env.previousVersion = fromRoutes[0]?.version;
        env.strategy = 'IMMEDIATE';
        env.transition = undefined;
      }
    } else {
      const activateMs =
        flow.activateAt !== undefined ? Date.parse(flow.activateAt) : this.nowMs() + (flow.delayMs ?? 0);
      env.transition = {
        kind: 'DELAYED',
        toVersion: version,
        fromRoutes,
        stepPct: 100,
        intervalMs: 0,
        progressPct: 0,
        startedMs: this.nowMs(),
        nextStepMs: activateMs,
        activateMs,
        health: opts.health,
        guard: opts.guard,
        healthFailures: 0,
        paused: false,
        action: opts.action,
      };
      env.strategy = 'DELAYED';
    }
    env.generation++;
  }

  /** Execute one parsed statement as `actor`. Throws SdepError on failure. */
  async execute(
    stmt: SdepStatement,
    actor: SdepActor,
    opts: { ifMatch?: string } = {},
  ): Promise<SdepResult> {
    await this.tick();
    switch (stmt.command) {
      case 'DEPLOY':
        return this.execDeploy(stmt, actor);
      case 'PROMOTE':
        return this.execPromote(stmt, actor);
      case 'ROUTE':
        return this.execRoute(stmt, actor, opts.ifMatch);
      case 'ROLLBACK':
        return this.execRollback(stmt, actor);
      case 'DROP':
        return this.execDrop(stmt, actor);
      case 'META':
        return this.execMeta(stmt);
      case 'SUBSCRIBE':
        return this.execSubscribe(stmt, actor);
      case 'UNSUBSCRIBE': {
        if (!this.subscriptions.delete(stmt.subscriptionId)) {
          throw new SdepError('VERSION_NOT_FOUND', `subscription ${stmt.subscriptionId} does not exist`);
        }
        return this.result(stmt, { subscription_id: stmt.subscriptionId, removed: true });
      }
    }
  }

  private checkIfMatch(svc: ServiceState, environment: SdepEnvironment, ifMatch?: string): void {
    if (ifMatch === undefined) return;
    const current = this.etag(svc.envs[environment]);
    if (ifMatch !== current && ifMatch !== current.replaceAll('"', '')) {
      throw new SdepError('STALE_FLOW_STATE', `If-Match ${ifMatch} does not match current flow state ${current}`, {
        current_etag: current,
      });
    }
  }

  private async execDeploy(stmt: DeployStatement, actor: SdepActor): Promise<SdepResult> {
    const caps = this.capabilities();
    if (!(caps.runtimes as string[]).includes(stmt.runtime)) {
      throw new SdepError('UNSUPPORTED_CAPABILITY', `RUNTIME ${stmt.runtime} is unsupported`, { runtime: stmt.runtime });
    }
    if (!(caps.signatures as string[]).includes(stmt.signature)) {
      throw new SdepError('UNSUPPORTED_CAPABILITY', `SIGNATURE ${stmt.signature} is unsupported`);
    }
    const shape = stmt.shape ?? (caps.shapes as { default: string }).default;
    if (!(caps.shapes as { supported: string[] }).supported.includes(shape)) {
      throw new SdepError('UNSUPPORTED_CAPABILITY', `SHAPE ${shape} is unsupported`, { shape });
    }
    let binding = this.bindingsBySource.get(stmt.source);
    if (!binding && this.opts.artifactResolver) {
      const resolved = await this.opts.artifactResolver(stmt.source, stmt);
      if (resolved) binding = typeof resolved === 'function' ? { handler: resolved } : resolved;
    }
    if (!binding && !this.opts.allowUnboundArtifacts) {
      throw new SdepError(
        'ARTIFACT_INVALID',
        `SOURCE ${stmt.source} has no registered handler and no artifact resolver bound it`,
        { source: stmt.source },
      );
    }
    if (binding?.signature && binding.signature !== stmt.signature) {
      throw new SdepError(
        'ARTIFACT_INVALID',
        `handler for ${stmt.source} is bound as ${binding.signature}, not ${stmt.signature}`,
      );
    }
    const svc = this.service(stmt.service, true)!;
    // Authoritative timestamp version; bump by 1s until unique (immutable revisions).
    let version = stmt.version ?? this.versionAt(this.nowMs());
    if (svc.versions.has(version)) {
      if (stmt.version) {
        throw new SdepError('ARTIFACT_INVALID', `version ${version} already exists for ${stmt.service} (versions are immutable)`);
      }
      let ms = this.nowMs();
      while (svc.versions.has(version)) version = this.versionAt((ms += 1000));
    }
    const record: VersionRecord = {
      version,
      runtime: stmt.runtime,
      signature: stmt.signature,
      shape,
      affinity: stmt.affinity ?? 'NONE',
      source: stmt.source,
      binding,
      environments: new Set([stmt.environment]),
      health: stmt.health,
      guard: stmt.guard,
    };
    svc.versions.set(version, record);
    try {
      this.applyFlow(svc, stmt.environment, version, stmt.flow, {
        force: stmt.force,
        health: stmt.health,
        guard: stmt.guard,
        action: 'DEPLOY',
      });
    } catch (err) {
      svc.versions.delete(version);
      throw err;
    }
    this.recordHistory(svc, {
      version,
      action: 'DEPLOY',
      actor: actor.subject,
      runtime: stmt.runtime,
      signature: stmt.signature,
      shape,
      affinity: record.affinity,
      source: stmt.source,
      environment: stmt.environment,
    });
    this.emit('lifecycle', 'DEPLOYED', stmt.service, stmt.environment, version, { source: stmt.source });
    return this.result(
      stmt,
      { flow: this.flowData(svc, stmt.environment) },
      { version, etag: this.etag(svc.envs[stmt.environment]) },
    );
  }

  private execPromote(stmt: PromoteStatement, actor: SdepActor): SdepResult {
    const svc = this.requireService(stmt.service);
    const record = svc.versions.get(stmt.version);
    if (!record) {
      throw new SdepError('VERSION_NOT_FOUND', `${stmt.service}${stmt.version} does not exist`);
    }
    this.applyFlow(svc, 'LIVE', stmt.version, stmt.flow, {
      force: stmt.force,
      health: stmt.health,
      guard: stmt.guard,
      action: 'PROMOTE',
    });
    record.environments.add('LIVE');
    this.recordHistory(svc, {
      version: stmt.version,
      action: 'PROMOTE',
      actor: actor.subject,
      runtime: record.runtime,
      signature: record.signature,
      shape: record.shape,
      affinity: record.affinity,
      source: record.source,
      environment: 'LIVE',
    });
    this.emit('lifecycle', 'PROMOTED', stmt.service, 'LIVE', stmt.version, {});
    return this.result(stmt, { flow: this.flowData(svc, 'LIVE') }, { version: stmt.version, etag: this.etag(svc.envs.LIVE) });
  }

  private execRoute(stmt: RouteStatement, actor: SdepActor, ifMatch?: string): SdepResult {
    const svc = this.requireService(stmt.service);
    this.checkIfMatch(svc, stmt.environment, ifMatch);
    const total = stmt.split.reduce((a, r) => a + r.weight, 0);
    if (total !== 100) {
      throw new SdepError('ARTIFACT_INVALID', `ROUTE weights must sum to 100%, got ${total}%`, { total });
    }
    for (const rule of stmt.split) {
      if (!svc.versions.has(rule.version)) {
        throw new SdepError('VERSION_NOT_FOUND', `${stmt.service}${rule.version} does not exist`);
      }
    }
    const env = svc.envs[stmt.environment];
    if (env.transition) {
      throw new SdepError(
        'CONFLICT_ACTIVE_ROLLOUT',
        `A ${env.transition.kind} deployment is already IN_PROGRESS for ${stmt.service} in ${stmt.environment}; ROLLBACK preempts it.`,
        { active_version: env.transition.toVersion, progress_pct: env.transition.progressPct },
      );
    }
    env.previousVersion = env.routes[0]?.version;
    env.routes = stmt.split.map((r) => ({ ...r }));
    env.splitBy = stmt.by;
    env.strategy = 'SPLIT';
    env.generation++;
    for (const rule of stmt.split) svc.versions.get(rule.version)!.environments.add(stmt.environment);
    this.recordHistory(svc, { action: 'ROUTE', actor: actor.subject, environment: stmt.environment });
    this.emit('lifecycle', 'ROUTED', stmt.service, stmt.environment, undefined, {
      split: stmt.split,
      by: stmt.by.kind,
    });
    return this.result(stmt, { flow: this.flowData(svc, stmt.environment) }, { etag: this.etag(env) });
  }

  private execRollback(stmt: RollbackStatement, actor: SdepActor): SdepResult {
    const svc = this.requireService(stmt.service);
    const env = svc.envs[stmt.environment];
    const target = stmt.to === 'PREVIOUS' ? env.previousVersion : stmt.to;
    if (!target || !svc.versions.has(target)) {
      throw new SdepError(
        'VERSION_NOT_FOUND',
        stmt.to === 'PREVIOUS'
          ? `no PREVIOUS version recorded for ${stmt.service} in ${stmt.environment}`
          : `${stmt.service}${stmt.to} does not exist`,
      );
    }
    // ROLLBACK always preempts active rollouts (RCF §7); no FORCE/If-Match needed.
    this.applyFlow(svc, stmt.environment, target, stmt.flow, { preempt: true, action: 'ROLLBACK' });
    svc.versions.get(target)!.environments.add(stmt.environment);
    this.recordHistory(svc, { version: target, action: 'ROLLBACK', actor: actor.subject, environment: stmt.environment });
    this.emit('lifecycle', 'ROLLED_BACK', stmt.service, stmt.environment, target, {});
    return this.result(stmt, { flow: this.flowData(svc, stmt.environment) }, { version: target, etag: this.etag(env) });
  }

  private execDrop(stmt: DropStatement, actor: SdepActor): SdepResult {
    const svc = this.requireService(stmt.service);
    if (stmt.version && !svc.versions.has(stmt.version)) {
      throw new SdepError('VERSION_NOT_FOUND', `${stmt.service}${stmt.version} does not exist`);
    }
    const envs: SdepEnvironment[] = stmt.environment ? [stmt.environment] : ['STAGE', 'LIVE'];
    if (!stmt.version && !stmt.environment) {
      this.services.delete(stmt.service);
    } else {
      for (const environment of envs) {
        const env = svc.envs[environment];
        if (stmt.version) {
          env.routes = env.routes.filter((r) => r.version !== stmt.version);
          if (env.transition?.toVersion === stmt.version) env.transition = undefined;
          svc.versions.get(stmt.version)?.environments.delete(environment);
        } else {
          env.routes = [];
          env.transition = undefined;
          for (const record of svc.versions.values()) record.environments.delete(environment);
        }
        env.generation++;
      }
      if (stmt.version && !stmt.environment) svc.versions.delete(stmt.version);
    }
    this.recordHistory(svc, { version: stmt.version, action: 'DROP', actor: actor.subject, environment: stmt.environment });
    this.emit('lifecycle', 'DROPPED', stmt.service, stmt.environment, stmt.version, {});
    return this.result(stmt, { dropped: true }, { version: stmt.version });
  }

  private execMeta(stmt: MetaStatement): SdepResult {
    if (stmt.capabilities) {
      return {
        status: 'OK',
        command: 'META',
        timestamp: this.nowIso(),
        data: this.capabilities(),
      };
    }
    const svc = this.requireService(stmt.service!);
    const environment = stmt.environment ?? 'LIVE';
    const windowMs = stmt.windowMs ?? 3_600_000;
    const windowLabel = stmt.windowLabel ?? '1h';
    const wanted = new Set(stmt.metrics.map((m) => m.metric));
    const all = wanted.has('ALL');
    const data: Record<string, unknown> = {};
    if (all || wanted.has('FLOW')) data.flow = this.flowData(svc, environment);
    if (all || wanted.has('HISTORY')) {
      data.history = svc.history
        .filter((h) => !stmt.version || h.version === stmt.version)
        .map((h) => ({ ...h }));
    }
    if (all || wanted.has('THROUGHPUT') || wanted.has('LATENCY')) {
      const samples = this.telemetry.query(svc.path, environment, this.nowMs() - windowMs, stmt.version);
      if (all || wanted.has('THROUGHPUT')) {
        data.throughput = {
          window: windowLabel,
          requests_total: samples.length,
          rps_avg: samples.length / (windowMs / 1000),
          error_rate_pct: samples.length
            ? (samples.filter((s) => s.error).length / samples.length) * 100
            : 0,
        };
      }
      if (all || wanted.has('LATENCY')) {
        const latencies = samples.map((s) => s.latencyMs);
        const pcts = stmt.metrics.find((m) => m.metric === 'LATENCY')?.percentiles ?? ['p50', 'p95', 'p99'];
        const latency: Record<string, unknown> = { window: windowLabel };
        for (const p of pcts) latency[p] = percentile(latencies, p as 'p50' | 'p95' | 'p99');
        data.latency_ms = latency;
      }
    }
    // Effective bindings (docs/SDEP extensions.md): expose per-version binding facts.
    data.bindings = [...svc.versions.values()].map((v) => ({
      version: v.version,
      runtime: v.runtime,
      signature: v.signature,
      shape: v.shape,
      affinity: v.affinity,
      source: v.source,
      environments: [...v.environments],
      bound: !!v.binding,
    }));
    return this.result(stmt, data, { environment, etag: this.etag(svc.envs[environment]) });
  }

  private execSubscribe(stmt: SubscribeStatement, actor: SdepActor): SdepResult {
    const sub: SdepSubscription = {
      id: nextId('sub'),
      channel: stmt.channel,
      events: stmt.events,
      service: stmt.service,
      environment: stmt.environment,
      webhookUrl: stmt.webhookUrl,
      secretRef: stmt.secretRef,
      intervalMs: stmt.intervalMs,
      metrics: stmt.metrics,
      lastHeartbeatMs: this.nowMs(),
    };
    this.subscriptions.set(sub.id, sub);
    return this.result(stmt, {
      subscription_id: sub.id,
      channel: sub.channel,
      events: [...sub.events],
      actor: actor.subject,
    });
  }

  listSubscriptions(): SdepSubscription[] {
    return [...this.subscriptions.values()];
  }

  // -------------------------------------------------------------------------
  // Data plane: envelope routing + flow-selected dispatch
  // -------------------------------------------------------------------------

  /**
   * Resolve a request path to a registered service: exact match, then
   * lifecycle hook (`/chat/$message`), then nearest parent wildcard
   * (`/chat/*`) — Unified Event Model §3 resolution order.
   */
  resolveServicePath(pathname: string, kind: SdepEventKind = 'http.request'): string | undefined {
    const path = pathname.replace(/\/+$/, '') || '/';
    if (this.services.has(path)) return path;
    const hook =
      kind === 'conn.open' ? '$connect' : kind === 'conn.close' ? '$disconnect' : '$message';
    const parent = path.slice(0, path.lastIndexOf('/'));
    if (parent && this.services.has(`${parent}/${hook}`)) return `${parent}/${hook}`;
    let prefix = path;
    while (prefix.includes('/')) {
      prefix = prefix.slice(0, prefix.lastIndexOf('/'));
      if (this.services.has(`${prefix}/*`)) return `${prefix}/*`;
      if (!prefix) break;
    }
    return undefined;
  }

  private selectVersion(
    svc: ServiceState,
    environment: SdepEnvironment,
    actor: SdepActor,
    headers: Headers,
  ): string | undefined {
    const env = svc.envs[environment];
    if (env.routes.length === 0) return undefined;
    if (env.routes.length === 1) return env.routes[0].version;
    let bucket: number;
    if (env.splitBy.kind === 'REQUESTOR') bucket = hashBucket(actor.subject);
    else if (env.splitBy.kind === 'HEADER') bucket = hashBucket(headers.get(env.splitBy.header) ?? '');
    else bucket = Math.floor((this.opts.random ? this.opts.random() : Math.random()) * 100);
    let acc = 0;
    for (const route of env.routes) {
      acc += route.weight;
      if (bucket < acc) return route.version;
    }
    return env.routes[env.routes.length - 1].version;
  }

  private makeContext(
    svc: ServiceState,
    environment: SdepEnvironment,
    version: string,
    actor: SdepActor,
    traceId: string,
    opts: { connId?: string; sessionId?: string } = {},
  ): SdepServerContext {
    const sessionId = opts.sessionId ?? actor.subject;
    if (!this.sessions.has(sessionId)) this.sessions.set(sessionId, new Map());
    const sessionStore = this.sessions.get(sessionId)!;
    const connId = opts.connId ?? traceId;
    if (!this.conns.has(connId)) this.conns.set(connId, new Map());
    const connStore = this.conns.get(connId)!;
    const now = () => this.nowMs();
    const cacheStore = this.cacheStore;
    const kvStore = this.kvStore;
    const log = (level: string, msg: string, fields?: Record<string, unknown>) => {
      this.opts.logger?.info(`[sdep ${svc.path}${version} ${environment}] ${level}: ${msg}`, fields ?? {});
    };
    const ctx: SdepServerContext = {
      conn: {
        id: () => connId,
        get: (k) => connStore.get(k),
        set: (k, v) => void connStore.set(k, v),
        del: (k) => void connStore.delete(k),
      },
      session: { id: () => sessionId, get: (k) => sessionStore.get(k) },
      cache: {
        get: (k) => {
          const e = cacheStore.get(k);
          if (!e || (e.expiresMs !== undefined && e.expiresMs <= now())) return undefined;
          return e.value;
        },
        set: (k, v, ttlMs, tags) =>
          void cacheStore.set(k, {
            value: v,
            expiresMs: ttlMs ? now() + ttlMs : undefined,
            tags: new Set(tags ?? []),
          }),
        del: (k) => void cacheStore.delete(k),
        invalidate: (tag) => {
          for (const [k, e] of cacheStore) if (e.tags.has(tag)) cacheStore.delete(k);
        },
      },
      sideChannel: {
        publish: (topic, msg) =>
          this.emit('lifecycle', 'SIDE_CHANNEL', svc.path, environment, version, { topic, msg }),
        send: (target, msg) =>
          this.emit('lifecycle', 'SIDE_CHANNEL', svc.path, environment, version, {
            target,
            msg,
          }),
        rpc: async (target, req) => this.invokeInternal(target, req, actor, environment),
      },
      kv: {
        get: (k) => {
          const e = kvStore.get(`${environment}:${k}`);
          if (!e || (e.expiresMs !== undefined && e.expiresMs <= now())) return undefined;
          return e.value;
        },
        set: (k, v, ttlMs) =>
          void kvStore.set(`${environment}:${k}`, { value: v, expiresMs: ttlMs ? now() + ttlMs : undefined }),
        del: (k) => void kvStore.delete(`${environment}:${k}`),
      },
      secrets: { get: (key) => this.opts.secrets?.[key] },
      invoke: (routeKey, payload, opts) =>
        this.invokeInternal(routeKey, payload, actor, opts?.environment ?? environment),
      telemetry: { log, version: () => version, env: () => environment, traceId: () => traceId },
      log,
      version: () => version,
      env: () => environment,
      traceId: () => traceId,
    };
    return ctx;
  }

  private async invokeInternal(
    routeKey: string,
    payload: unknown,
    actor: SdepActor,
    environment: SdepEnvironment,
  ): Promise<unknown> {
    const body =
      payload instanceof Uint8Array
        ? payload
        : new TextEncoder().encode(typeof payload === 'string' ? payload : JSON.stringify(payload ?? null));
    const res = await this.dispatch(
      new Request(`https://sdep.internal${routeKey}`, { method: 'POST', body: body as BodyInit }),
      { actor, environment, transport: 'internal' },
    );
    const text = await res.text();
    try {
      return JSON.parse(text) as unknown;
    } catch {
      return text;
    }
  }

  /**
   * Dispatch one data-plane request through the flow controller to the
   * selected version's handler, invoking it per its SIGNATURE.
   * ACTOR_EVT_SRV traffic shifts apply per-event (BY REQUESTOR pins a
   * requestor to one revision); ACTOR_STREAM_BIDI is stream-pinned by
   * construction here (one dispatch = one stream).
   */
  async dispatch(
    request: Request,
    opts: {
      actor?: SdepActor;
      environment?: SdepEnvironment;
      kind?: SdepEventKind;
      transport?: SdepTransport;
      connId?: string;
      sessionId?: string;
    } = {},
  ): Promise<Response> {
    await this.tick();
    const url = new URL(request.url);
    const environment =
      opts.environment ??
      (request.headers.get('x-sdep-environment')?.toUpperCase() === 'STAGE' ? 'STAGE' : 'LIVE');
    const actor: SdepActor = opts.actor ?? { subject: 'anonymous', scopes: [] };
    const servicePath = this.resolveServicePath(url.pathname, opts.kind ?? 'http.request');
    const fail = (code: SdepErrorCode, message: string) =>
      errorResponse(new SdepError(code, message), undefined, servicePath ?? url.pathname, environment, this.nowIso());
    if (!servicePath) return fail('VERSION_NOT_FOUND', `no SDEP service routes ${url.pathname}`);
    const svc = this.services.get(servicePath)!;
    const version = this.selectVersion(svc, environment, actor, request.headers);
    if (!version) return fail('VERSION_NOT_FOUND', `${servicePath} has no active version in ${environment}`);
    const record = svc.versions.get(version);
    if (!record?.binding) {
      return fail('BACKEND_UNAVAILABLE', `${servicePath}${version} has no bound handler`);
    }
    const started = this.nowMs();
    const traceId = nextId('trace');
    const ctx = this.makeContext(svc, environment, version, actor, traceId, opts);
    let response: Response;
    try {
      response = await this.invokeHandler(record, svc, environment, actor, request, ctx, opts);
    } catch (err) {
      this.opts.logger?.error(`[sdep] handler error ${servicePath}${version}`, err);
      response = fail('INTERNAL_ERROR', err instanceof Error ? err.message : 'handler error');
    }
    const out = new Response(response.body, response);
    out.headers.set('x-sdep-version', version);
    out.headers.set('x-sdep-environment', environment);
    out.headers.set('x-sdep-service', servicePath);
    if (!opts.connId) this.conns.delete(traceId);
    this.telemetry.record({
      service: servicePath,
      environment,
      version,
      atMs: this.nowMs(),
      latencyMs: Math.max(0, this.nowMs() - started),
      error: out.status >= 500,
    });
    return out;
  }

  private async invokeHandler(
    record: VersionRecord,
    svc: ServiceState,
    environment: SdepEnvironment,
    actor: SdepActor,
    request: Request,
    ctx: SdepServerContext,
    opts: { kind?: SdepEventKind; transport?: SdepTransport; connId?: string; sessionId?: string },
  ): Promise<Response> {
    const handler = record.binding!.handler as (...args: unknown[]) => unknown;
    const payload = new Uint8Array(await request.clone().arrayBuffer());
    switch (record.signature) {
      case 'REQ_RES':
        return (await handler(request)) as Response;
      case 'REQ_CTX_RES':
        return (await handler(request, ctx)) as Response;
      case 'ACTOR_PAY_SRV': {
        const out = await handler(actor, payload, ctx);
        return valueToResponse(out);
      }
      case 'ACTOR_EVT_SRV': {
        const url = new URL(request.url);
        const extracted = extractRouteKey(
          record.shape as EnvelopeShape,
          payload,
          url.pathname,
        );
        const event: SdepUnifiedEvent = {
          id: extracted.id ?? ctx.traceId(),
          kind: opts.kind ?? 'http.request',
          transport: opts.transport ?? 'http1',
          shape: record.shape,
          routeKey: extracted.routeKey,
          servicePath: svc.path,
          method: request.method,
          params: {},
          query: Object.fromEntries(url.searchParams.entries()),
          headers: [...request.headers.entries()] as [string, string][],
          payload,
          input: extracted.input,
          signal: request.signal,
          rawRequest: request,
        };
        const out = await handler(actor, event, ctx);
        const effects = normalizeEffects(out as Effect | readonly Effect[] | void);
        return this.executeEffects([...effects], svc, environment, actor, record.version, opts.sessionId);
      }
      case 'ACTOR_STREAM_BIDI': {
        const input = new ReadableStream<StreamMessage>({
          start(controller) {
            controller.enqueue({ routeKey: svc.path, payload });
            controller.close();
          },
        });
        const out = (await handler(actor, input, ctx)) as
          | ReadableStream<StreamMessage>
          | AsyncIterable<StreamMessage>;
        // Stream output payloads back; never fully buffer a bidi stream.
        return new Response(streamMessagesToBytes(out), { status: 200 });
      }
    }
  }

  private async executeEffects(
    effects: Effect[],
    svc: ServiceState,
    environment: SdepEnvironment,
    actor: SdepActor,
    version: string,
    sessionId?: string,
  ): Promise<Response> {
    const execution = await executeCoreEffects(effects, {
      emit: (target, payload) => {
        this.emit('lifecycle', 'EMIT', svc.path, environment, version, {
          target,
          payload,
        });
      },
      setSession: (patch) => {
        const id = sessionId ?? actor.subject;
        if (!this.sessions.has(id)) this.sessions.set(id, new Map());
        const store = this.sessions.get(id)!;
        for (const [k, v] of Object.entries(patch)) store.set(k, v);
      },
    });
    if (execution.reply) {
      return valueToResponse(
        execution.reply.payload,
        execution.reply.status,
        execution.reply.headers as Record<string, string> | undefined,
      );
    }
    if (execution.close) {
      return new Response(execution.close.reason ?? '', {
        status: 200,
        headers: { 'x-sdep-close-code': String(execution.close.code) },
      });
    }
    return new Response(null, { status: 204 });
  }
}

function percentile(values: number[], p: 'p50' | 'p95' | 'p99'): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const rank = { p50: 0.5, p95: 0.95, p99: 0.99 }[p];
  const idx = Math.min(sorted.length - 1, Math.ceil(rank * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function valueToResponse(value: unknown, status = 200, headers?: Record<string, string>): Response {
  if (value instanceof Response) return value;
  if (value instanceof Uint8Array) return new Response(value as BodyInit, { status, headers });
  if (typeof value === 'string') return new Response(value, { status, headers });
  if (value === undefined || value === null) return new Response(null, { status: status === 200 ? 204 : status, headers });
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

function errorResponse(
  err: SdepError,
  command: SdepCommand | undefined,
  service: string | undefined,
  environment: SdepEnvironment | undefined,
  timestamp: string,
): Response {
  return new Response(
    JSON.stringify({
      status: 'ERROR',
      ...(command ? { command } : {}),
      ...(service ? { service } : {}),
      ...(environment ? { environment } : {}),
      timestamp,
      error: { code: err.code, message: err.message, retryable: err.retryable, details: err.details },
    }),
    { status: err.httpStatus, headers: { 'content-type': 'application/json' } },
  );
}

// ---------------------------------------------------------------------------
// Wire handler: POST /v1/sdep (auth, idempotency, envelope) + combined fetch
// ---------------------------------------------------------------------------

interface IdempotencyRecord {
  fingerprint: string;
  expiresMs: number;
  pending?: Promise<{ status: number; body: string; etag?: string }>;
  done?: { status: number; body: string; etag?: string };
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

function checkScopes(actor: SdepActor, stmt: SdepStatement): void {
  if (actor.scopes.length === 0) return; // unrestricted actor (host chose not to scope)
  const has = (...scopes: string[]) => scopes.some((s) => actor.scopes.includes(s));
  if (stmt.command === 'META') {
    if (!has('sdep:read', 'sdep:write', 'sdep:admin')) {
      throw new SdepError('FORBIDDEN', 'META requires sdep:read scope');
    }
    return;
  }
  if (!has('sdep:write', 'sdep:admin')) {
    throw new SdepError('FORBIDDEN', `${stmt.command} requires sdep:write scope`);
  }
  if (stmt.environment === 'LIVE' && !has('sdep:live', 'sdep:admin')) {
    throw new SdepError('FORBIDDEN', `${stmt.command} in LIVE requires sdep:live scope`);
  }
}

export interface SdepFetch {
  /** Combined handler: POST /v1/sdep control plane, everything else dispatch. */
  fetch: (request: Request) => Promise<Response>;
  /** Control plane only (mount at /v1/sdep). */
  control: (request: Request) => Promise<Response>;
  dispatch: SdepControlPlane['dispatch'];
  plane: SdepControlPlane;
}

export function createSdep(opts: SdepOptions = {}): SdepFetch {
  const plane = new SdepControlPlane(opts);
  const idempotency = new Map<string, IdempotencyRecord>();
  const nowIso = () =>
    new Date(opts.now ? opts.now() : Date.now()).toISOString().replace(/\.\d{3}Z$/, 'Z');

  async function authenticate(request: Request, stmt: SdepStatement): Promise<SdepActor> {
    const header = request.headers.get('authorization') ?? '';
    const token = /^Bearer\s+(.+)$/i.exec(header)?.[1] ?? null;
    let actor: SdepActor | null | false;
    if (opts.authorize) actor = await opts.authorize(token, stmt);
    else if (opts.authToken !== undefined) {
      actor = token === opts.authToken ? { subject: 'sdep-operator', scopes: [] } : null;
    } else if (opts.allowUnauthenticated) actor = { subject: 'anonymous', scopes: [] };
    else actor = null;
    if (!actor) throw new SdepError('UNAUTHORIZED', 'missing or invalid bearer token');
    checkScopes(actor, stmt);
    return actor;
  }

  async function control(request: Request): Promise<Response> {
    let stmt: SdepStatement | undefined;
    try {
      if (request.method !== 'POST') {
        throw new SdepError('SYNTAX_ERROR', 'SDEP control plane accepts POST /v1/sdep only');
      }
      const contentType = request.headers.get('content-type') ?? '';
      if (!contentType.toLowerCase().startsWith('application/sdep')) {
        throw new SdepError('SYNTAX_ERROR', `Content-Type must be application/sdep, got ${contentType || '(none)'}`);
      }
      const body = await request.text();
      stmt = parseSdepStatement(body);
      const actor = await authenticate(request, stmt);
      const ifMatch = request.headers.get('if-match') ?? undefined;

      const run = async (): Promise<{ status: number; body: string; etag?: string }> => {
        if (stmt!.command === 'META' && (stmt as MetaStatement).capabilities) {
          return { status: 200, body: JSON.stringify(plane.capabilities()) };
        }
        const result = await plane.execute(stmt!, actor, { ifMatch });
        const { etag, ...envelope } = result;
        return { status: 200, body: JSON.stringify(envelope), etag };
      };

      if (!MUTATING_COMMANDS.has(stmt.command)) {
        const out = await run();
        return jsonResponse(out);
      }
      const key = request.headers.get('idempotency-key');
      if (!key) {
        throw new SdepError('SYNTAX_ERROR', `Idempotency-Key header is required on mutating verb ${stmt.command}`);
      }
      const fingerprint = await sha256Hex(body.trim().replace(/\s+/g, ' '));
      const nowMs = opts.now ? opts.now() : Date.now();
      const existing = idempotency.get(key);
      if (existing && existing.expiresMs > nowMs) {
        if (existing.fingerprint !== fingerprint) {
          throw new SdepError('IDEMPOTENCY_MISMATCH', 'Idempotency-Key reused with a different statement body');
        }
        if (existing.done) return jsonResponse(existing.done, true);
        if (existing.pending) {
          throw new SdepError('REQUEST_IN_FLIGHT', 'a request with the same Idempotency-Key is still executing');
        }
      }
      const record: IdempotencyRecord = { fingerprint, expiresMs: nowMs + 24 * 3_600_000 };
      idempotency.set(key, record);
      record.pending = run();
      try {
        record.done = await record.pending;
      } catch (err) {
        idempotency.delete(key); // failed mutations may be retried with the same key
        throw err;
      } finally {
        record.pending = undefined;
      }
      return jsonResponse(record.done);
    } catch (err) {
      const sdepErr =
        err instanceof SdepError
          ? err
          : new SdepError('INTERNAL_ERROR', err instanceof Error ? err.message : 'internal error');
      return errorResponse(sdepErr, stmt?.command, stmt?.service, stmt?.environment, nowIso());
    }
  }

  function jsonResponse(
    out: { status: number; body: string; etag?: string },
    replay = false,
  ): Response {
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (out.etag) headers.etag = out.etag;
    if (replay) headers['x-sdep-idempotent-replay'] = 'true';
    return new Response(out.body, { status: out.status, headers });
  }

  async function fetchHandler(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === '/v1/sdep') return control(request);
    return plane.dispatch(request);
  }

  return { fetch: fetchHandler, control, dispatch: plane.dispatch.bind(plane), plane };
}

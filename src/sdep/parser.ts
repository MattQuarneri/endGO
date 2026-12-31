/**
 * SDEP core types, statement grammar, and parser
 * (docs/sdep-canonical.design.md §3). Keywords are case-insensitive;
 * values preserve case; `--` line comments. The Unified Event Model
 * types are the shared core types from `src/types.ts`, re-exported
 * through the `src/sdep.ts` facade for compatibility.
 */
import type {
  AffinityMode,
  Effect as CoreEffect,
  EmitTarget as CoreEmitTarget,
  EventKind,
  HandlerSignature,
  StreamMessage as CoreStreamMessage,
  TransportKind,
} from '../types.js';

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
  /**
   * Artifact digest (hex, optionally `sha256:`-prefixed). When the
   * DEPLOY SOURCE is `sha256:<64 hex>` and a digest is present, a
   * mismatch is ARTIFACT_INVALID.
   */
  readonly digest?: string;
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
    const ms = parseDurationMs(t.value);
    if (ms <= 0) this.fail(`duration must be > 0, got ${t.value}`, t);
    return ms;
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
      if (t.kind === 'duration') {
        const delayMs = parseDurationMs(t.value);
        if (delayMs <= 0) this.fail('DELAYED duration must be > 0', t);
        return { kind: 'DELAYED', delayMs };
      }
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
    if (!Number.isInteger(failures) || failures <= 0) {
      this.fail('HEALTH FAILURES must be a positive integer');
    }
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
      if (windowMs <= 0) this.fail('WINDOW duration must be > 0', t);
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
  constructor(private readonly maxSamples = 100_000) {}
  record(sample: TelemetrySample): void {
    this.samples.push(sample);
    if (this.samples.length > this.maxSamples) {
      this.samples.splice(0, this.samples.length - this.maxSamples);
    }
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
  /** Subject that created the subscription (UNSUBSCRIBE ownership). */
  readonly owner?: string;
  lastHeartbeatMs: number;
}

export type SdepEventSink = (
  event: SdepEvent,
  subscription: SdepSubscription | undefined,
) => void | Promise<void>;

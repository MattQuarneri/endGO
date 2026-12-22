/**
 * Guard — suspicious-auth-activity review (Matthew, 2026-12-22).
 *
 * Policy (Matthew's decisions, 2026-12-22):
 * - Victim-lockout rule: an account is suspended and put under review
 *   only when the questionable actions were done while authorized /
 *   authenticated as that principal. Unauthenticated hack attempts
 *   naming an account merely log it as possibly compromised
 *   (`suspect` flag, no suspension) — an attacker must not be able to
 *   lock out a victim by forging tokens in their name.
 * - Two flags, `suspect` and `suspended`, stay set until cleared or
 *   actively changed by the Guard executing its policies. There is no
 *   auto-clear timeout: a suspended account remains suspended until
 *   the security review completes.
 * - Explanation is required before clearing (it weeds out false
 *   positives and reveals patterns), unless a reviewer override is
 *   explicitly configured (`allowClearWithoutExplanation`). An
 *   explanation is bound to the incident count at submission: any new
 *   incident invalidates it, and a fresh explanation must be submitted
 *   before clearing. Explanation text is recorded in the audit.
 * - Sus visitors get extra guarding: activity tracking and a geo
 *   picture accumulated over incidents. If activity escalates or
 *   continues past the configured threshold, the Guard calls a "cop"
 *   via the Cop seam. The cop / honeypot process itself is defined
 *   later; this module only defines the interface and audits the call.
 *   Cop counting includes only authorized incidents plus visitor
 *   incidents where a valid visitor credential was presented
 *   (`credentialPresented`) — unauthenticated reports naming a victim
 *   (visitor or not) never count toward, call, or exhaust the cop:
 *   seeding a case as 'visitor' must not burn it. The cop re-arms on
 *   a fresh case after a clear, and on authorized kind escalation
 *   (e.g. visitor -> user), resetting the eligible count.
 * - Service-principal sus pages an operator (OperatorPager) instead
 *   of emailing a user. The case kind is updated by an authorized
 *   offense, so an unauthenticated seed cannot freeze the kind and
 *   misroute a later authorized service offense to email.
 * - Geo/ISP enrichment: skipped for unauthenticated reports (an
 *   attacker naming a victim must not head-of-line-block the victim's
 *   queue behind a slow locator); for sensitive authorized /
 *   credential-presented actions the Guard may resolve
 *   the connection origin through a GeoLocator seam (network service
 *   in deployment; no real network calls here) and stores the result
 *   on the incident and audit record. Geo is best-effort: the case is
 *   flagged and persisted first, and a throwing/slow locator (bounded
 *   by `geoTimeoutMs`) never prevents flagging.
 *
 * Fail-closed seam handling (adversarial review 2026-12-22): the case
 * is flagged/persisted before any suspend/notify/cop/hook seam runs.
 * Seam failures never unflag or unsuspend: they are recorded as
 * pending obligations on the case (`pendingSuspend`, `pendingNotify`,
 * `pendingCop`) with audit records, and are retryable via
 * `retryPending()` (and, for suspend/notify, on the next authorized
 * report). Hooks are observers: a throwing hook is isolated and never
 * blocks suspension, notification, or the cop. Evidence is cloned
 * defensively (circular/BigInt/function values cannot prevent
 * flagging).
 *
 * Concurrency: all mutating operations are serialized per principal
 * through an internal promise queue, so parallel reports cannot lose
 * incidents, defeat the threshold, or duplicate suspend/mail/cop.
 * (One Guard instance; a store shared across processes still needs
 * CAS in the GuardStore binding. Seam callbacks must not re-enter
 * Guard mutating methods for the same principal — that would wait on
 * the queue slot the current operation holds.)
 *
 * Bounded growth: unauthenticated incidents are retained individually
 * only up to `unauthIncidentCap`, authorized only up to
 * `authorizedIncidentCap`; beyond that they roll up into a count +
 * first/last + per-action counts + sampled evidence, with
 * sampled/rolled audit records. The geo picture is capped
 * (`geoPictureCap`, most recent kept). Counters always include
 * rolled-up incidents.
 *
 * Benign failures (expired token, wrong audience, malformed
 * credential) never flag: expiry is not an attack. Unknown actions
 * throw GuardError — silently classifying an unrecognized signal as
 * benign would fail open.
 *
 * Suspension integration: the `suspend` callback is where deployment
 * wires AuthAuthority.revokePrincipal(principalId, reason). Clearing
 * does not un-revoke old tokens (revocation is a timestamp); it lifts
 * the Guard gate so new credentials may be issued. checkAccess() is
 * the gate identity middleware / issuance consults.
 *
 * State follows the CloudC pattern (zero-trust §2): GuardStore is the
 * seam, MemoryGuardStore is tests/dev, production binds CloudC
 * subjects (auth:sus:<principalId>). Audit is state: every transition
 * is an auditable record searchable by principal.
 */

import type { Principal } from './types.js';

/** Signals that mean someone is actively attacking auth. */
export type ActiveHackAction =
  | 'forged-token'
  | 'kind-escalation'
  | 'alg-confusion'
  | 'claim-replay'
  | 'ceremony-abuse'
  | 'role-escalation'
  | 'revoked-token-reuse';

/** Failures that are not attacks and must never flag an account. */
export type BenignAction =
  | 'expired-token'
  | 'wrong-audience'
  | 'malformed-credential'
  | 'no-credential';

export type SuspiciousAction = ActiveHackAction | BenignAction;

const ACTIVE_HACK: ReadonlySet<string> = new Set([
  'forged-token', 'kind-escalation', 'alg-confusion', 'claim-replay',
  'ceremony-abuse', 'role-escalation', 'revoked-token-reuse',
]);

const BENIGN: ReadonlySet<string> = new Set([
  'expired-token', 'wrong-audience', 'malformed-credential', 'no-credential',
]);

export function classifySignal(action: SuspiciousAction): 'active-hack' | 'benign' {
  if (ACTIVE_HACK.has(action)) return 'active-hack';
  if (BENIGN.has(action)) return 'benign';
  throw new GuardError(
    `unknown suspicious action '${String(action)}'; refusing to classify it as benign ` +
    `(fail closed) — add it to the active-hack or benign signal lists explicitly`,
  );
}

export type SusState =
  | 'suspect'        // suspect flag set, not suspended (possibly compromised / visitor tracking)
  | 'flagged'        // suspended, awaiting notification
  | 'notified'       // suspended, user emailed / operator paged
  | 'under-review'   // review in progress; suspension (if any) holds
  | 'cleared'
  | 'confirmed';

/** The two account flags. They persist until Guard policy changes them. */
export interface SusFlags {
  suspect: boolean;
  suspended: boolean;
}

/** Geographic / network origin of a connection, from a GeoLocator. */
export interface GeoInfo {
  country?: string;
  region?: string;
  city?: string;
  isp?: string;
  asn?: string;
}

/**
 * Geo/ISP enrichment seam: deployment binds a network geolocation
 * service; the Guard itself makes no network calls.
 */
export interface GeoLocator {
  locate(ip: string): Promise<GeoInfo | null>;
}

/** Recording stub for tests/dev: canned answers, remembers lookups. */
export class RecordingGeoLocator implements GeoLocator {
  lookups: string[] = [];
  constructor(private answers: Record<string, GeoInfo> = {}) {}
  async locate(ip: string): Promise<GeoInfo | null> {
    this.lookups.push(ip);
    return this.answers[ip] ? { ...this.answers[ip] } : null;
  }
}

export interface SusIncident {
  action: ActiveHackAction;
  at: string; // ISO timestamp
  /** Was the actor authenticated as this principal when acting? */
  authorized: boolean;
  /** Was a valid credential for this principal presented (visitor tracking)? */
  credentialPresented?: boolean;
  ip?: string;
  geo?: GeoInfo;
  evidence?: Record<string, unknown>;
}

/**
 * A seam obligation that has not yet been discharged (suspend callback
 * threw, mailer/pager threw or was unbound, cop threw). The case stays
 * flagged/suspended regardless; retry via Guard.retryPending().
 */
export interface PendingObligation {
  action?: ActiveHackAction;
  reason?: string;
  /** e.g. 'mailer-error' | 'pager-error' | 'no-email' | 'no-pager' | 'notify-error' */
  kind?: string;
  since: string;
  attempts: number;
  lastError?: string;
  /** Auto-retry on the next authorized report (seam errors, not missing bindings). */
  retryable?: boolean;
}

/** Rolled-up incidents beyond a retention cap (unauth or authorized). */
export interface UnauthRollup {
  /** Incidents rolled up (not present individually in `incidents`). */
  count: number;
  firstAt: string;
  lastAt: string;
  actionCounts: Partial<Record<ActiveHackAction, number>>;
  sampledEvidence: Record<string, unknown>[];
  lastIp?: string;
}

/** Summary of a prior resolved case, preserved across re-offense. */
export interface PriorResolution {
  state: 'cleared' | 'confirmed';
  resolution?: string;
  reviewer?: string;
  resolvedAt?: string;
  explanation?: string;
  incidentCount: number;
  authorizedIncidentCount: number;
  copCalledAt?: string;
}

export interface SusCase {
  principal: Principal;
  state: SusState;
  flags: SusFlags;
  /** Unauthenticated attacks named this account: possibly compromised. */
  possiblyCompromised: boolean;
  incidents: SusIncident[];
  /** Accumulated geo picture (sus-visitor tracking; all kinds record it). Capped. */
  geoPicture: GeoInfo[];
  copCalledAt?: string;
  flaggedAt: string;
  notifiedAt?: string;
  explanation?: string;
  explanationAt?: string;
  /** Total incident count the explanation answers; stale if incidents grew since. */
  explanationIncidentCount?: number;
  reviewer?: string;
  resolution?: string;
  resolvedAt?: string;
  /** Counters include rolled-up incidents; `incidents` alone undercounts floods. */
  totalIncidents?: number;
  authorizedIncidentCount?: number;
  /** Authorized + visitor-tracked incidents: what counts toward the cop. */
  copEligibleCount?: number;
  unauthIncidentCount?: number;
  unauthRollup?: UnauthRollup;
  /** Rolled-up authorized incidents beyond authorizedIncidentCap. */
  authRollup?: UnauthRollup;
  lastAction?: ActiveHackAction;
  pendingSuspend?: PendingObligation;
  pendingNotify?: PendingObligation;
  pendingCop?: PendingObligation;
  priorResolutions?: PriorResolution[];
}

export interface GuardAuditRecord {
  type:
    | 'suspect-flagged' | 'possibly-compromised' | 'sus-flagged' | 'sus-notified'
    | 'operator-paged' | 'cop-called' | 'sus-explanation' | 'sus-review-started'
    | 'sus-cleared' | 'sus-confirmed' | 'sus-incident'
    | 'suspend-failed' | 'suspend-succeeded' | 'notify-failed' | 'paging-failed'
    | 'cop-failed' | 'explanation-invalidated';
  principalId: string;
  at: string;
  actor?: string;
  action?: string;
  reason?: string;
  ip?: string;
  geo?: GeoInfo;
  /** Explanation text on 'sus-explanation' (pattern-spotting). */
  explanation?: string;
  /** Rolled-up count on sampled unauth-flood audit records. */
  count?: number;
  error?: string;
}

/** Mail seam: deployment binds a real sender; default records only. */
export interface Mailer {
  send(msg: { to: string; subject: string; body: string }): Promise<void>;
}

export class RecordingMailer implements Mailer {
  sent: { to: string; subject: string; body: string }[] = [];
  async send(msg: { to: string; subject: string; body: string }): Promise<void> {
    this.sent.push({ ...msg });
  }
}

/** Operator paging seam for service-principal sus. */
export interface OperatorPager {
  page(msg: { principal: Principal; action: ActiveHackAction; reason: string }): Promise<void>;
}

export class RecordingPager implements OperatorPager {
  pages: { principal: Principal; action: ActiveHackAction; reason: string }[] = [];
  async page(msg: { principal: Principal; action: ActiveHackAction; reason: string }): Promise<void> {
    this.pages.push({ ...msg, principal: { ...msg.principal } });
  }
}

/**
 * Cop seam: when sus activity escalates/continues past policy, the
 * Guard calls a cop. The cop-and-catch process (honeypot etc.) is
 * defined later — interface + audit only here.
 */
export interface Cop {
  callCop(ctx: { principal: Principal; case: SusCase; incident: SusIncident }): Promise<void>;
}

export class RecordingCop implements Cop {
  calls: { principal: Principal; incidentCount: number }[] = [];
  async callCop(ctx: { principal: Principal; case: SusCase; incident: SusIncident }): Promise<void> {
    this.calls.push({ principal: { ...ctx.principal }, incidentCount: ctx.case.incidents.length });
  }
}

export interface GuardStore {
  getCase(principalId: string): Promise<SusCase | null>;
  putCase(c: SusCase): Promise<void>;
  recordAudit(rec: GuardAuditRecord): Promise<void>;
  auditFor(principalId: string): Promise<GuardAuditRecord[]>;
  /** Pre-flag incident counts, for threshold > 1. */
  countIncidents(principalId: string): Promise<number>;
  addIncident(principalId: string, inc: SusIncident): Promise<SusIncident[]>;
  clearIncidents(principalId: string): Promise<void>;
}

/**
 * Defensive deep clone: circular refs, BigInt, functions, symbols and
 * Dates can never make cloning (and therefore flagging) throw.
 */
function deepClone<T>(v: T, seen = new WeakMap<object, unknown>()): T {
  if (typeof v === 'bigint') return `${v}n` as T;
  if (v === null || typeof v !== 'object') {
    return (typeof v === 'function' || typeof v === 'symbol' ? undefined : v) as T;
  }
  if (v instanceof Date) return v.toISOString() as T;
  if (seen.has(v)) return '[circular]' as T;
  if (Array.isArray(v)) {
    const out: unknown[] = [];
    seen.set(v, out);
    for (const item of v) out.push(deepClone(item, seen));
    return out as T;
  }
  const out: Record<string, unknown> = {};
  seen.set(v, out);
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    if (val === undefined || typeof val === 'function' || typeof val === 'symbol') continue;
    out[k] = deepClone(val, seen);
  }
  return out as T;
}

const clone = <T>(v: T): T => deepClone(v);

/** Bounded, defensive evidence clone (depth/keys/string length capped). */
function sanitizeEvidence(
  v: unknown, depth = 0, seen = new WeakMap<object, unknown>(),
): Record<string, unknown> | undefined {
  if (v === undefined || v === null) return undefined;
  const walk = (val: unknown, d: number): unknown => {
    if (typeof val === 'bigint') return `${val}n`;
    if (typeof val === 'string') return val.length > 1000 ? `${val.slice(0, 1000)}…` : val;
    if (val === null || typeof val !== 'object') {
      return typeof val === 'function' || typeof val === 'symbol' ? `[${typeof val}]` : val;
    }
    if (val instanceof Date) return val.toISOString();
    if (val instanceof Error) return { name: val.name, message: val.message };
    if (seen.has(val)) return '[circular]';
    if (d >= 5) return '[truncated]';
    if (Array.isArray(val)) {
      const out: unknown[] = [];
      seen.set(val, out);
      for (const item of val.slice(0, 50)) out.push(walk(item, d + 1));
      return out;
    }
    const out: Record<string, unknown> = {};
    seen.set(val, out);
    for (const [k, item] of Object.entries(val as Record<string, unknown>).slice(0, 50)) {
      if (item === undefined) continue;
      out[k] = walk(item, d + 1);
    }
    return out;
  };
  const result = walk(v, depth);
  return (result && typeof result === 'object' && !Array.isArray(result))
    ? result as Record<string, unknown>
    : { value: result };
}

export class MemoryGuardStore implements GuardStore {
  private cases = new Map<string, SusCase>();
  private audit: GuardAuditRecord[] = [];
  private pending = new Map<string, SusIncident[]>();
  async getCase(id: string) { const c = this.cases.get(id); return c ? clone(c) : null; }
  async putCase(c: SusCase) { this.cases.set(c.principal.id as string, clone(c)); }
  async recordAudit(rec: GuardAuditRecord) { this.audit.push(clone(rec)); }
  async auditFor(id: string) { return clone(this.audit.filter((a) => a.principalId === id)); }
  async countIncidents(id: string) { return this.pending.get(id)?.length ?? 0; }
  async addIncident(id: string, inc: SusIncident) {
    const list = [...(this.pending.get(id) ?? []), clone(inc)];
    this.pending.set(id, list);
    return clone(list);
  }
  async clearIncidents(id: string) { this.pending.delete(id); }
}

export class GuardError extends Error {
  constructor(message: string) { super(message); this.name = 'GuardError'; }
}

export interface GuardHooks {
  onTransition?: (c: SusCase, rec: GuardAuditRecord) => void | Promise<void>;
  onFlag?: (c: SusCase) => void | Promise<void>;
}

export interface GuardOptions {
  store?: GuardStore;
  mailer?: Mailer;
  /** Registered email for a principal, if we have it. */
  emailFor?: (principal: Principal) => Promise<string | null>;
  /** Suspension integration point: wire AuthAuthority.revokePrincipal here. */
  suspend?: (principal: Principal, reason: string) => Promise<void>;
  /** Geo/ISP enrichment for sensitive actions. */
  geoLocator?: GeoLocator;
  /** Max wait for geo enrichment before proceeding without it. Default 500. */
  geoTimeoutMs?: number;
  /** Paged instead of email when a service principal goes sus. */
  operatorPager?: OperatorPager;
  /** Called when sus activity escalates/continues past copThreshold. */
  cop?: Cop;
  /** Authorized active-hack incidents required before suspending. Default 1. */
  threshold?: number;
  /** Cop-eligible incidents (authorized + visitor-tracked) at which the Guard calls a cop. Default 3. */
  copThreshold?: number;
  /** Email/page immediately on suspension. Default true. */
  autoNotify?: boolean;
  /**
   * Reviewer override: allow clearSus without a submitted explanation.
   * Default false — explanation is required (Matthew, 2026-12-22).
   */
  allowClearWithoutExplanation?: boolean;
  /** Unauthenticated incidents retained individually before rollup. Default 10. */
  unauthIncidentCap?: number;
  /** Authorized incidents retained individually before rollup. Default 50. */
  authorizedIncidentCap?: number;
  /** Geo picture entries retained (most recent). Default 50. */
  geoPictureCap?: number;
  messageTemplate?: (ctx: { principal: Principal; action: ActiveHackAction; flaggedAt: string }) => { subject: string; body: string };
  hooks?: GuardHooks;
  now?: () => number;
}

export interface ConfirmOptions {
  /**
   * Explicit reviewer override: confirm (suspend + notify) even with
   * no authorized incident on the case. Without it, confirmSus
   * requires >= 1 authorized incident, so unauthenticated reports
   * naming a victim cannot be turned into a lockout by a routine
   * confirm.
   */
  override?: boolean;
}

/** Context of the questionable action. `authorized` is load-bearing. */
export interface ReportContext {
  /**
   * True only if the actor was authenticated/authorized as this
   * principal when acting. Suspension requires it (victim-lockout
   * rule); anything else only logs possibly-compromised / suspect.
   */
  authorized: boolean;
  /** Connection origin IP, for geo/ISP enrichment. */
  ip?: string;
  /** Sensitive action: resolve geo/ISP via the GeoLocator seam. */
  sensitive?: boolean;
  /**
   * A valid credential for this principal was presented in the request
   * (e.g. a verified visitor SSC), even if the questionable action
   * itself was not authorized. Required (or `authorized`) for visitor
   * incidents to count toward the cop / geo tracking; merely naming a
   * visitor id unauthenticated never does.
   */
  credentialPresented?: boolean;
}

export interface ReportResult {
  /** Suspect flag is set on the account. */
  flagged: boolean;
  suspect: boolean;
  suspended: boolean;
  possiblyCompromised: boolean;
  copCalled: boolean;
  reason: 'benign' | 'anonymous' | 'below-threshold' | 'possibly-compromised' | 'suspect' | 'flagged' | 'already-sus';
  case?: SusCase;
}

const ACTION_DESCRIPTION: Record<ActiveHackAction, string> = {
  'forged-token': 'presenting a forged authentication token',
  'kind-escalation': 'attempting to escalate an identity kind (e.g. visitor to user)',
  'alg-confusion': 'presenting a token with a disallowed signing algorithm',
  'claim-replay': 'replaying a visitor-to-user claim',
  'ceremony-abuse': 'abusing the passkey ceremony (origin/challenge/userHandle mismatch)',
  'role-escalation': 'attempting to mint roles not held',
  'revoked-token-reuse': 'reusing a revoked credential',
};

function validatePositiveInt(name: string, value: number | undefined, fallback: number, consequence: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value) || value < 1) {
    throw new GuardError(
      `Guard misconfigured: ${name} must be a finite integer >= 1 (got ${String(value)}); ` +
      `refusing to start rather than silently ${consequence} — set ${name} to a positive integer ` +
      `in the Guard options / deployment manifest (fail closed, Call 9)`,
    );
  }
  return value;
}

const errText = (e: unknown): string => (e instanceof Error ? e.message : String(e));
/** Audit seam failures on first attempt, then sampled, so floods stay bounded. */
const shouldAuditFailure = (attempts: number): boolean => attempts === 1 || attempts % 100 === 0;

export class Guard {
  private store: GuardStore;
  private mailer: Mailer;
  private opts: GuardOptions;
  private now: () => number;
  private threshold: number;
  private copThreshold: number;
  private geoTimeoutMs: number;
  private unauthIncidentCap: number;
  private authorizedIncidentCap: number;
  private geoPictureCap: number;
  /** Per-principal serialization queues for mutating operations. */
  private queues = new Map<string, Promise<void>>();

  constructor(opts: GuardOptions = {}) {
    this.threshold = validatePositiveInt('threshold', opts.threshold, 1, 'never suspending anyone');
    this.copThreshold = validatePositiveInt('copThreshold', opts.copThreshold, 3, 'never calling the cop');
    this.unauthIncidentCap = validatePositiveInt('unauthIncidentCap', opts.unauthIncidentCap, 10, 'growing unauthenticated cases without bound');
    this.authorizedIncidentCap = validatePositiveInt('authorizedIncidentCap', opts.authorizedIncidentCap, 50, 'growing authorized cases without bound');
    this.geoPictureCap = validatePositiveInt('geoPictureCap', opts.geoPictureCap, 50, 'growing the geo picture without bound');
    if (opts.geoTimeoutMs !== undefined &&
        (typeof opts.geoTimeoutMs !== 'number' || !Number.isFinite(opts.geoTimeoutMs) || opts.geoTimeoutMs <= 0)) {
      throw new GuardError(
        `Guard misconfigured: geoTimeoutMs must be a finite number > 0 (got ${String(opts.geoTimeoutMs)}); ` +
        `refusing to start rather than letting geo enrichment block flagging indefinitely — ` +
        `set geoTimeoutMs to a positive number of milliseconds (fail closed, Call 9)`,
      );
    }
    this.geoTimeoutMs = opts.geoTimeoutMs ?? 500;
    this.opts = opts;
    this.store = opts.store ?? new MemoryGuardStore();
    this.mailer = opts.mailer ?? new RecordingMailer();
    this.now = opts.now ?? (() => Date.now());
  }

  private iso() { return new Date(this.now()).toISOString(); }

  /** Serialize mutating ops per principal; internal impls run unlocked. */
  private enqueue<T>(principalId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(principalId) ?? Promise.resolve();
    const result = prev.then(fn);
    const stored: Promise<void> = result.then(() => undefined, () => undefined);
    this.queues.set(principalId, stored);
    void stored.then(() => {
      if (this.queues.get(principalId) === stored) this.queues.delete(principalId);
    });
    return result;
  }

  /**
   * Persist case + audit + notify hooks. Hooks are observers: their
   * errors are isolated (swallowed) and never block policy seams.
   * Audit-write errors are likewise isolated so they cannot block
   * suspension; putCase errors propagate (nothing was flagged).
   */
  private async transition(c: SusCase, rec?: GuardAuditRecord): Promise<SusCase> {
    await this.store.putCase(clone(c));
    if (rec) {
      try { await this.store.recordAudit(clone(rec)); } catch { /* case already persisted */ }
      try { await this.opts.hooks?.onTransition?.(clone(c), clone(rec)); } catch { /* observer only */ }
    }
    return clone(c);
  }

  private ensureCounters(c: SusCase): void {
    if (c.totalIncidents === undefined) c.totalIncidents = c.incidents.length;
    if (c.authorizedIncidentCount === undefined) {
      c.authorizedIncidentCount = c.incidents.filter((i) => i.authorized).length;
    }
    if (c.copEligibleCount === undefined) {
      c.copEligibleCount = c.incidents.filter(
        (i) => i.authorized || i.credentialPresented === true,
      ).length;
    }
    if (c.unauthIncidentCount === undefined) {
      c.unauthIncidentCount = c.incidents.filter((i) => !i.authorized).length;
    }
  }

  private async locateWithTimeout(ip: string): Promise<GeoInfo | undefined> {
    const locator = this.opts.geoLocator;
    if (!locator) return undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const located = Promise.resolve()
        .then(() => locator.locate(ip))
        .then((g) => (g ? clone(g) : undefined), () => undefined);
      const timedOut = new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), this.geoTimeoutMs);
      });
      return await Promise.race([located, timedOut]);
    } catch {
      return undefined;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  /**
   * Report a suspicious auth action.
   *
   * Authorized (authenticated as this principal) active-hack activity
   * suspends the account and starts review, subject to threshold.
   * Unauthenticated attempts naming the account only flag it suspect /
   * possibly compromised — never suspended (victim-lockout rule).
   * Sus visitors are tracked with extra guarding and geo accumulation;
   * escalation past copThreshold calls a cop. Benign failures ignored
   * (result reflects current flags). Unknown actions throw GuardError.
   * Repeat offenses append evidence without re-suspending/re-mailing.
   */
  async reportSuspicious(
    principal: Principal,
    action: SuspiciousAction,
    evidence?: Record<string, unknown>,
    context: ReportContext = { authorized: false },
  ): Promise<ReportResult> {
    const kind = classifySignal(action); // throws on unknown: fail closed
    if (!principal.id) {
      return {
        flagged: false, suspect: false, suspended: false,
        possiblyCompromised: false, copCalled: false, reason: 'anonymous',
      };
    }
    return this.enqueue(principal.id, () =>
      this.reportUnlocked(principal, action, evidence, context, kind));
  }

  private async reportUnlocked(
    principal: Principal,
    action: SuspiciousAction,
    evidence: Record<string, unknown> | undefined,
    context: ReportContext,
    kind: 'active-hack' | 'benign',
  ): Promise<ReportResult> {
    const principalId = principal.id as string;
    if (kind === 'benign') {
      const existing = await this.store.getCase(principalId);
      if (!existing || existing.state === 'cleared') {
        return {
          flagged: false, suspect: false, suspended: false,
          possiblyCompromised: false, copCalled: false, reason: 'benign',
          ...(existing ? { case: existing } : {}),
        };
      }
      return {
        flagged: existing.flags.suspect,
        suspect: existing.flags.suspect,
        suspended: existing.flags.suspended,
        possiblyCompromised: existing.possiblyCompromised,
        copCalled: false,
        reason: 'benign',
        case: existing,
      };
    }

    const hack = action as ActiveHackAction;
    const authorized = context.authorized === true;
    const at = this.iso();

    let c = await this.store.getCase(principalId);
    if (!c || c.state === 'cleared') {
      const priorResolutions: PriorResolution[] = c
        ? [...(c.priorResolutions ?? []), {
            state: 'cleared' as const,
            resolution: c.resolution,
            reviewer: c.reviewer,
            resolvedAt: c.resolvedAt,
            explanation: c.explanation,
            incidentCount: c.totalIncidents ?? c.incidents.length,
            authorizedIncidentCount:
              c.authorizedIncidentCount ?? c.incidents.filter((i) => i.authorized).length,
            copCalledAt: c.copCalledAt,
          }]
        : [];
      c = {
        principal: clone(principal), state: 'suspect',
        flags: { suspect: true, suspended: false },
        possiblyCompromised: false,
        incidents: [], geoPicture: [], flaggedAt: at,
        totalIncidents: 0, authorizedIncidentCount: 0,
        copEligibleCount: 0, unauthIncidentCount: 0,
        ...(priorResolutions.length ? { priorResolutions } : {}),
      };
    }
    this.ensureCounters(c);

    // Kind confusion: an authorized offense is authoritative for kind;
    // an unauthenticated report never changes it.
    const previousKind = c.principal.kind;
    const kindEscalated = authorized && principal.kind !== 'anonymous' &&
      previousKind !== principal.kind && (c.totalIncidents ?? 0) > 0;
    if (authorized && principal.kind !== 'anonymous') {
      c.principal = clone(principal);
    }
    if (kindEscalated) {
      // Re-arm the cop: a cop call (or pending obligation) earned at the
      // old kind must not exhaust escalation response at the new kind.
      delete c.copCalledAt;
      delete c.pendingCop;
      c.copEligibleCount = 0;
    }
    const isVisitorCase = c.principal.kind === 'visitor';
    const credentialPresented = authorized || context.credentialPresented === true;

    // A new incident invalidates any explanation submitted before it.
    const explanationInvalidated = c.explanation !== undefined;
    if (explanationInvalidated) {
      delete c.explanation;
      delete c.explanationAt;
      delete c.explanationIncidentCount;
    }

    const incident: SusIncident = {
      action: hack, at, authorized,
      ...(credentialPresented ? { credentialPresented: true } : {}),
      ...(context.ip ? { ip: context.ip } : {}),
      ...(evidence !== undefined ? { evidence: sanitizeEvidence(evidence) } : {}),
    };

    c.totalIncidents = (c.totalIncidents ?? 0) + 1;
    if (authorized) c.authorizedIncidentCount = (c.authorizedIncidentCount ?? 0) + 1;
    // Visitor-seed cop burn: naming a visitor id unauthenticated (no
    // valid visitor credential presented) never counts toward the cop.
    const copEligible = authorized || (isVisitorCase && credentialPresented);
    if (copEligible) c.copEligibleCount = (c.copEligibleCount ?? 0) + 1;
    c.lastAction = hack;
    if (!authorized && !isVisitorCase) c.possiblyCompromised = true;

    // Retention: authorized retained up to authorizedIncidentCap,
    // unauthenticated up to unauthIncidentCap, then rolled up (bounded
    // growth under either flood; counters include rolled-up).
    let rolledUp = false;
    let rolledUpAuth = false;
    if (authorized) {
      const retainedAuth = c.incidents.filter((i) => i.authorized).length;
      if (retainedAuth < this.authorizedIncidentCap) {
        c.incidents.push(incident);
      } else {
        rolledUp = true;
        rolledUpAuth = true;
        const rollup: UnauthRollup = c.authRollup ?? {
          count: 0, firstAt: at, lastAt: at, actionCounts: {}, sampledEvidence: [],
        };
        rollup.count += 1;
        rollup.lastAt = at;
        rollup.actionCounts[hack] = (rollup.actionCounts[hack] ?? 0) + 1;
        if (incident.evidence && rollup.sampledEvidence.length < 3) {
          rollup.sampledEvidence.push(clone(incident.evidence));
        }
        if (context.ip) rollup.lastIp = context.ip;
        c.authRollup = rollup;
      }
    } else {
      c.unauthIncidentCount = (c.unauthIncidentCount ?? 0) + 1;
      const retainedUnauth = c.incidents.filter((i) => !i.authorized).length;
      if (retainedUnauth < this.unauthIncidentCap) {
        c.incidents.push(incident);
      } else {
        rolledUp = true;
        const rollup: UnauthRollup = c.unauthRollup ?? {
          count: 0, firstAt: at, lastAt: at, actionCounts: {}, sampledEvidence: [],
        };
        rollup.count += 1;
        rollup.lastAt = at;
        rollup.actionCounts[hack] = (rollup.actionCounts[hack] ?? 0) + 1;
        if (incident.evidence && rollup.sampledEvidence.length < 3) {
          rollup.sampledEvidence.push(clone(incident.evidence));
        }
        if (context.ip) rollup.lastIp = context.ip;
        c.unauthRollup = rollup;
      }
    }

    // Suspension decision: authorized + non-visitor + threshold met.
    // Visitors are tracked/guarded, not suspended, until cop/review.
    const wasSuspended = c.flags.suspended;
    const shouldSuspend =
      authorized && principal.kind !== 'visitor' &&
      !wasSuspended && c.state !== 'confirmed' &&
      (c.authorizedIncidentCount ?? 0) >= this.threshold;

    let auditType: GuardAuditRecord['type'];
    let reason: ReportResult['reason'];
    if (shouldSuspend) {
      c.flags = { suspect: true, suspended: true };
      c.state = 'flagged';
      if (this.opts.suspend && !c.pendingSuspend) {
        c.pendingSuspend = {
          action: hack, reason: `guard: sus flagged (${hack})`,
          since: at, attempts: 0, retryable: true,
        };
      }
      auditType = 'sus-flagged';
      reason = 'flagged';
    } else if (wasSuspended || c.state === 'confirmed') {
      auditType = 'sus-incident';
      reason = 'already-sus';
    } else if (!authorized && !isVisitorCase) {
      auditType = 'possibly-compromised';
      reason = 'possibly-compromised';
    } else if (isVisitorCase) {
      auditType = (c.totalIncidents ?? 0) === 1 ? 'suspect-flagged' : 'sus-incident';
      reason = 'suspect';
    } else {
      auditType = 'suspect-flagged';
      reason = 'below-threshold';
      if (c.state !== 'under-review') c.state = 'suspect';
    }
    if (!shouldSuspend && !wasSuspended && c.state !== 'confirmed' && c.state !== 'under-review') {
      c.state = 'suspect';
      c.flags = { suspect: true, suspended: false };
    }

    // Flag/persist BEFORE geo and every seam: a throwing/slow seam
    // can never leave the account unflagged.
    await this.store.putCase(clone(c));

    // Geo/ISP enrichment, best-effort with timeout. Skipped for
    // unauthenticated reports with no valid credential presented: a
    // slow locator must not head-of-line-block the named victim's
    // per-principal queue (authorized reports/suspension behind it),
    // and unauthenticated geo would only build a picture of whoever
    // named the victim. Credential-presented sus visitors are tracked.
    let geo: GeoInfo | undefined;
    if (context.ip && this.opts.geoLocator && credentialPresented &&
        (context.sensitive || principal.kind === 'visitor' || isVisitorCase)) {
      geo = await this.locateWithTimeout(context.ip);
      if (geo) {
        incident.geo = clone(geo);
        c.geoPicture.push(clone(geo));
        if (c.geoPicture.length > this.geoPictureCap) {
          c.geoPicture.splice(0, c.geoPicture.length - this.geoPictureCap);
        }
      }
    }

    // Audit: rolled-up unauth incidents get sampled/rolled records
    // only (first rollup, then every 100), never one per flood report.
    const rollupCount = (rolledUpAuth ? c.authRollup?.count : c.unauthRollup?.count) ?? 0;
    const auditSuppressed = rolledUp && !(rollupCount === 1 || rollupCount % 100 === 0);
    c = await this.transition(c, auditSuppressed ? undefined : {
      type: auditType, principalId, at: this.iso(), action: hack,
      reason: rolledUp
        ? `${rolledUpAuth ? 'authorized' : 'unauthenticated'} suspicious activity rolled up: ${rollupCount} incidents beyond retention cap`
        : `suspicious activity: ${hack}${authorized ? ' (authorized)' : ' (unauthenticated)'}`,
      ...(rolledUp ? { count: rollupCount } : {}),
      ...(context.ip ? { ip: context.ip } : {}),
      ...(geo ? { geo: clone(geo) } : {}),
    });

    if (explanationInvalidated) {
      c = await this.transition(c, {
        type: 'explanation-invalidated', principalId, at: this.iso(), action: hack,
        reason: 'new incident after explanation; fresh explanation required before clearing',
      });
    }

    // Seams, isolated: suspend, then notify, then cop. A failure in
    // one never blocks the next and never unflags/unsuspends.
    if (c.pendingSuspend && (shouldSuspend || authorized)) {
      c = await this.attemptSuspend(c);
    }
    if (shouldSuspend) {
      try { await this.opts.hooks?.onFlag?.(clone(c)); } catch { /* observer only */ }
    }
    if ((shouldSuspend && this.opts.autoNotify !== false) ||
        (c.pendingNotify?.retryable && authorized)) {
      c = (await this.attemptNotify(c)).case;
    }

    // Escalation: cop-eligible activity past copThreshold calls a cop.
    // Unauthenticated reports naming a non-visitor never count/call.
    let copCalled = false;
    if (this.opts.cop && !c.copCalledAt && copEligible &&
        (c.copEligibleCount ?? 0) >= this.copThreshold) {
      const attempt = await this.attemptCop(c, incident);
      c = attempt.case;
      copCalled = attempt.called;
    }

    return {
      flagged: c.flags.suspect,
      suspect: c.flags.suspect,
      suspended: c.flags.suspended,
      possiblyCompromised: c.possiblyCompromised,
      copCalled,
      reason,
      case: c,
    };
  }

  /** Attempt the suspend callback; failure leaves the obligation pending. */
  private async attemptSuspend(c: SusCase): Promise<SusCase> {
    if (!this.opts.suspend || !c.pendingSuspend) return c;
    const pending = c.pendingSuspend;
    const attempts = pending.attempts + 1;
    try {
      await this.opts.suspend(clone(c.principal), pending.reason ?? 'guard: sus flagged');
      delete c.pendingSuspend;
      if (attempts > 1) {
        return this.transition(c, {
          type: 'suspend-succeeded', principalId: c.principal.id as string, at: this.iso(),
          action: pending.action, reason: `suspend callback succeeded on attempt ${attempts}`,
        });
      }
      return this.transition(c);
    } catch (e) {
      c.pendingSuspend = { ...pending, attempts, lastError: errText(e), retryable: true };
      if (shouldAuditFailure(attempts)) {
        return this.transition(c, {
          type: 'suspend-failed', principalId: c.principal.id as string, at: this.iso(),
          action: pending.action, error: errText(e),
          reason: 'suspend callback threw; account stays suspended, obligation pending retry',
        });
      }
      return this.transition(c);
    }
  }

  /**
   * Attempt notification. Returns the updated case plus the seam error
   * (if any) instead of throwing, so report/confirm/retry paths can
   * continue to the cop; the public notify() rethrows seam errors.
   * Missing email/pager is recorded as a pending obligation + audit,
   * not an error.
   */
  private async attemptNotify(c: SusCase): Promise<{ case: SusCase; error?: unknown }> {
    const principalId = c.principal.id as string;
    const action = c.pendingNotify?.action ?? c.lastAction ??
      c.incidents[c.incidents.length - 1]?.action;
    if (!action) {
      return { case: c, error: new GuardError(`no incident to notify about for principal '${principalId}'`) };
    }
    const baseAttempts = c.pendingNotify?.attempts ?? 0;
    const since = c.pendingNotify?.since ?? this.iso();
    const fail = async (
      kind: string, auditType: 'notify-failed' | 'paging-failed',
      reason: string, error?: unknown,
    ): Promise<{ case: SusCase; error?: unknown }> => {
      const attempts = baseAttempts + 1;
      c.pendingNotify = {
        action, kind, since, attempts,
        retryable: error !== undefined,
        ...(error !== undefined ? { lastError: errText(error) } : {}),
      };
      const updated = shouldAuditFailure(attempts)
        ? await this.transition(c, {
            type: auditType, principalId, at: this.iso(), action, reason,
            ...(error !== undefined ? { error: errText(error) } : {}),
          })
        : await this.transition(c);
      return { case: updated, ...(error !== undefined ? { error } : {}) };
    };
    const succeed = async (auditType: 'sus-notified' | 'operator-paged'): Promise<{ case: SusCase }> => {
      delete c.pendingNotify;
      c.notifiedAt = this.iso();
      if (c.state === 'flagged') c.state = 'notified';
      return { case: await this.transition(c, { type: auditType, principalId, at: this.iso(), action }) };
    };

    if (c.principal.kind === 'service') {
      if (!this.opts.operatorPager) {
        return fail('no-pager', 'paging-failed',
          'service principal sus but no OperatorPager bound; paging failed, obligation pending');
      }
      try {
        await this.opts.operatorPager.page({
          principal: clone(c.principal), action,
          reason: `service principal sus: ${action} (${ACTION_DESCRIPTION[action]}); suspended pending review`,
        });
      } catch (e) {
        return fail('pager-error', 'paging-failed', 'operator pager threw; obligation pending retry', e);
      }
      return succeed('operator-paged');
    }

    let email: string | null | undefined;
    try {
      email = await this.opts.emailFor?.(clone(c.principal));
    } catch (e) {
      return fail('notify-error', 'notify-failed', 'email lookup threw; obligation pending retry', e);
    }
    if (!email) {
      return fail('no-email', 'notify-failed',
        'no registered email on file; notification pending, account stays suspended');
    }
    let msg: { subject: string; body: string };
    try {
      msg = this.opts.messageTemplate
        ? this.opts.messageTemplate({ principal: clone(c.principal), action, flaggedAt: c.flaggedAt })
        : {
            subject: 'Security review: suspicious activity on your account',
            body: [
              'We detected suspicious authentication activity on your account',
              `(${action}: ${ACTION_DESCRIPTION[action]}) and have suspended access`,
              'pending a security review.',
              '',
              'Please explain why you attempted this action. If this was not you,',
              'tell us that too — your reply starts the review that can restore access.',
            ].join('\n'),
          };
      await this.mailer.send({ to: email, ...msg });
    } catch (e) {
      return fail('mailer-error', 'notify-failed', 'mailer threw; obligation pending retry', e);
    }
    return succeed('sus-notified');
  }

  /** Attempt the cop call; failure leaves the obligation pending. */
  private async attemptCop(
    c: SusCase, incident?: SusIncident,
  ): Promise<{ case: SusCase; called: boolean }> {
    if (!this.opts.cop || c.copCalledAt) return { case: c, called: false };
    const inc = incident ?? c.incidents[c.incidents.length - 1] ?? {
      action: c.lastAction ?? 'forged-token', at: this.iso(), authorized: true,
    };
    const attempts = (c.pendingCop?.attempts ?? 0) + 1;
    try {
      await this.opts.cop.callCop({ principal: clone(c.principal), case: clone(c), incident: clone(inc) });
      delete c.pendingCop;
      c.copCalledAt = this.iso();
      const updated = await this.transition(c, {
        type: 'cop-called', principalId: c.principal.id as string, at: this.iso(),
        action: inc.action,
        reason: `sus activity reached cop threshold (${this.copThreshold} cop-eligible incidents)`,
        ...(inc.ip ? { ip: inc.ip } : {}),
        ...(inc.geo ? { geo: clone(inc.geo) } : {}),
      });
      return { case: updated, called: true };
    } catch (e) {
      c.pendingCop = {
        action: inc.action, since: c.pendingCop?.since ?? this.iso(),
        attempts, lastError: errText(e), retryable: true,
      };
      const updated = shouldAuditFailure(attempts)
        ? await this.transition(c, {
            type: 'cop-failed', principalId: c.principal.id as string, at: this.iso(),
            action: inc.action, error: errText(e),
            reason: 'cop call threw; obligation pending retry',
          })
        : await this.transition(c);
      return { case: updated, called: false };
    }
  }

  /**
   * Notify on suspension: email the user at their registered address
   * asking for an explanation; service principals page an operator
   * instead. No email/pager: stays flagged, still suspended, with the
   * obligation recorded. Mailer/pager seam errors are recorded as a
   * pending obligation and then rethrown to the direct caller.
   */
  async notify(principalId: string): Promise<SusCase> {
    return this.enqueue(principalId, async () => {
      const c = await this.requireCase(principalId);
      this.ensureCounters(c);
      if (c.state !== 'flagged' && !(c.pendingNotify && c.state !== 'cleared')) {
        throw new GuardError(`cannot notify from state '${c.state}'`);
      }
      const { case: updated, error } = await this.attemptNotify(c);
      if (error !== undefined) throw error;
      return updated;
    });
  }

  /**
   * Retry pending seam obligations (suspend, notify, cop) in order.
   * Seam failures leave obligations pending and are not thrown; the
   * returned case shows what remains. No-op when nothing is pending.
   */
  async retryPending(principalId: string): Promise<SusCase> {
    return this.enqueue(principalId, async () => {
      let c = await this.requireCase(principalId);
      this.ensureCounters(c);
      if (c.state === 'cleared') return clone(c);
      if (c.pendingSuspend) c = await this.attemptSuspend(c);
      if (c.pendingNotify) c = (await this.attemptNotify(c)).case;
      if (c.pendingCop) c = (await this.attemptCop(c)).case;
      return c;
    });
  }

  /**
   * User's explanation: suspect/flagged/notified -> under-review.
   * Also accepted from under-review when a prior explanation was
   * invalidated by a new incident (or review opened first). Bound to
   * the current incident count; whitespace-only is rejected.
   */
  async submitExplanation(principalId: string, explanation: string): Promise<SusCase> {
    return this.enqueue(principalId, async () => {
      if (typeof explanation !== 'string' || explanation.trim().length === 0) {
        throw new GuardError('explanation must be non-empty; a blank explanation cannot clear sus');
      }
      const c = await this.requireCase(principalId);
      this.ensureCounters(c);
      const allowed = ['suspect', 'flagged', 'notified'].includes(c.state) ||
        (c.state === 'under-review' && c.explanation === undefined);
      if (!allowed) {
        throw new GuardError(`cannot submit explanation from state '${c.state}'`);
      }
      c.state = 'under-review';
      c.explanation = explanation.trim();
      c.explanationAt = this.iso();
      c.explanationIncidentCount = c.totalIncidents ?? c.incidents.length;
      // The user is engaged; a pending "please explain" email is moot.
      // A pending operator page is NOT: explanation must never delete
      // it (service sus pages an operator regardless of explanation).
      if (c.pendingNotify &&
          c.pendingNotify.kind !== 'no-pager' &&
          c.pendingNotify.kind !== 'pager-error' &&
          c.principal.kind !== 'service') {
        delete c.pendingNotify;
      }
      return this.transition(c, {
        type: 'sus-explanation', principalId, at: this.iso(), actor: principalId,
        explanation: c.explanation,
      });
    });
  }

  /** Reviewer opens review (clearing still needs an explanation). */
  async beginReview(principalId: string, reviewer: string): Promise<SusCase> {
    return this.enqueue(principalId, async () => {
      const c = await this.requireCase(principalId);
      if (!['suspect', 'flagged', 'notified'].includes(c.state)) {
        throw new GuardError(`cannot begin review from state '${c.state}'`);
      }
      c.state = 'under-review';
      c.reviewer = reviewer;
      return this.transition(c, { type: 'sus-review-started', principalId, at: this.iso(), actor: reviewer });
    });
  }

  /**
   * Clear suspect+suspended flags and restore access — only after
   * review, and only with a fresh submitted explanation (bound to the
   * current incident count) unless the reviewer override is explicitly
   * configured. No auto-clear: flags persist until this (or
   * confirmSus) actively changes them. Pending seam obligations are
   * discharged: a cleared account must not be revoked/notified/cop-
   * called by a stale retry.
   */
  async clearSus(principalId: string, reviewer: string, resolution: string): Promise<SusCase> {
    return this.enqueue(principalId, async () => {
      const c = await this.requireCase(principalId);
      this.ensureCounters(c);
      if (c.state !== 'under-review') {
        throw new GuardError(`cannot clear sus from state '${c.state}'; security review must complete first`);
      }
      const fresh = c.explanation !== undefined &&
        (c.explanationIncidentCount === undefined ||
         c.explanationIncidentCount === (c.totalIncidents ?? c.incidents.length));
      if (!fresh && this.opts.allowClearWithoutExplanation !== true) {
        throw new GuardError('cannot clear sus without a fresh submitted explanation; explanation is required to weed out false positives and spot patterns, and a new incident invalidates an earlier one');
      }
      c.state = 'cleared';
      c.flags = { suspect: false, suspended: false };
      c.possiblyCompromised = false;
      delete c.pendingSuspend;
      delete c.pendingNotify;
      delete c.pendingCop;
      c.reviewer = reviewer;
      c.resolution = resolution;
      c.resolvedAt = this.iso();
      return this.transition(c, { type: 'sus-cleared', principalId, at: this.iso(), actor: reviewer, reason: resolution });
    });
  }

  /**
   * Confirm the attack: suspect+suspended flags stand. Confirming a
   * suspect-only case runs the suspend callback and the notify path
   * (email/page) — it must not silently deny access. Requires >= 1
   * authorized incident unless the reviewer passes an explicit
   * override, so unauthenticated reports alone cannot lock out a
   * victim. Seam failures leave pending obligations; the case stays
   * confirmed/suspended regardless.
   */
  async confirmSus(
    principalId: string, reviewer: string, resolution: string,
    opts: ConfirmOptions | boolean = {},
  ): Promise<SusCase> {
    const override = typeof opts === 'boolean' ? opts : opts.override === true;
    return this.enqueue(principalId, async () => {
      let c = await this.requireCase(principalId);
      this.ensureCounters(c);
      if (c.state !== 'under-review') {
        throw new GuardError(`cannot confirm sus from state '${c.state}'; security review must complete first`);
      }
      if ((c.authorizedIncidentCount ?? 0) < 1 && !override) {
        throw new GuardError(
          'cannot confirm sus with no authorized incident; unauthenticated reports naming an ' +
          'account must not lock out a possible victim — pass { override: true } only as an ' +
          'explicit reviewer decision',
        );
      }
      const newlySuspending = !c.flags.suspended;
      const action = c.lastAction ?? c.incidents[c.incidents.length - 1]?.action;
      c.state = 'confirmed';
      c.flags = { suspect: true, suspended: true };
      c.reviewer = reviewer;
      c.resolution = resolution;
      c.resolvedAt = this.iso();
      if ((newlySuspending || c.pendingSuspend) && this.opts.suspend && !c.pendingSuspend) {
        c.pendingSuspend = {
          action, reason: `guard: sus confirmed (${action ?? 'review'})`,
          since: this.iso(), attempts: 0, retryable: true,
        };
      }
      // Persist the confirmed/suspended case before any seam runs.
      c = await this.transition(c, {
        type: 'sus-confirmed', principalId, at: this.iso(), actor: reviewer, reason: resolution,
      });
      if (c.pendingSuspend) c = await this.attemptSuspend(c);
      if (!c.notifiedAt || c.pendingNotify) c = (await this.attemptNotify(c)).case;
      if (c.pendingCop) c = (await this.attemptCop(c)).case;
      return c;
    });
  }

  async status(principalId: string): Promise<SusCase | null> {
    return this.store.getCase(principalId);
  }

  async flags(principalId: string): Promise<SusFlags> {
    const c = await this.store.getCase(principalId);
    return c ? { ...c.flags } : { suspect: false, suspended: false };
  }

  async isSuspect(principalId: string): Promise<boolean> {
    return (await this.flags(principalId)).suspect;
  }

  async isSuspended(principalId: string): Promise<boolean> {
    return (await this.flags(principalId)).suspended;
  }

  /**
   * Gate for identity middleware / issuance. Suspect-only (possibly
   * compromised, sus visitor) is allowed but flagged for extra
   * guarding; suspended is denied until review clears it.
   */
  async checkAccess(principal: Principal): Promise<{ allowed: boolean; state?: SusState; flags: SusFlags; extraGuarding: boolean }> {
    if (!principal.id) return { allowed: true, flags: { suspect: false, suspended: false }, extraGuarding: false };
    const c = await this.store.getCase(principal.id);
    if (!c || c.state === 'cleared') {
      return { allowed: true, flags: { suspect: false, suspended: false }, extraGuarding: false };
    }
    return {
      allowed: !c.flags.suspended,
      state: c.state,
      flags: { ...c.flags },
      extraGuarding: c.flags.suspect,
    };
  }

  async auditFor(principalId: string): Promise<GuardAuditRecord[]> {
    return this.store.auditFor(principalId);
  }

  private async requireCase(principalId: string): Promise<SusCase> {
    const c = await this.store.getCase(principalId);
    if (!c) throw new GuardError(`no sus case for principal '${principalId}'`);
    return c;
  }
}

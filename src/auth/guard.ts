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
 *   explicitly configured (`allowClearWithoutExplanation`).
 * - Sus visitors get extra guarding: activity tracking and a geo
 *   picture accumulated over incidents. If activity escalates or
 *   continues past the configured threshold, the Guard calls a "cop"
 *   via the Cop seam. The cop / honeypot process itself is defined
 *   later; this module only defines the interface and audits the call.
 * - Service-principal sus pages an operator (OperatorPager) instead
 *   of emailing a user.
 * - Geo/ISP enrichment: for sensitive actions the Guard may resolve
 *   the connection origin through a GeoLocator seam (network service
 *   in deployment; no real network calls here) and stores the result
 *   on the incident and audit record.
 *
 * Benign failures (expired token, wrong audience, malformed
 * credential) never flag: expiry is not an attack.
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

export function classifySignal(action: SuspiciousAction): 'active-hack' | 'benign' {
  return ACTIVE_HACK.has(action) ? 'active-hack' : 'benign';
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
  ip?: string;
  geo?: GeoInfo;
  evidence?: Record<string, unknown>;
}

export interface SusCase {
  principal: Principal;
  state: SusState;
  flags: SusFlags;
  /** Unauthenticated attacks named this account: possibly compromised. */
  possiblyCompromised: boolean;
  incidents: SusIncident[];
  /** Accumulated geo picture (sus-visitor tracking; all kinds record it). */
  geoPicture: GeoInfo[];
  copCalledAt?: string;
  flaggedAt: string;
  notifiedAt?: string;
  explanation?: string;
  reviewer?: string;
  resolution?: string;
  resolvedAt?: string;
}

export interface GuardAuditRecord {
  type:
    | 'suspect-flagged' | 'possibly-compromised' | 'sus-flagged' | 'sus-notified'
    | 'operator-paged' | 'cop-called' | 'sus-explanation' | 'sus-review-started'
    | 'sus-cleared' | 'sus-confirmed' | 'sus-incident';
  principalId: string;
  at: string;
  actor?: string;
  action?: string;
  reason?: string;
  ip?: string;
  geo?: GeoInfo;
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

const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

export class MemoryGuardStore implements GuardStore {
  private cases = new Map<string, SusCase>();
  private audit: GuardAuditRecord[] = [];
  private pending = new Map<string, SusIncident[]>();
  async getCase(id: string) { const c = this.cases.get(id); return c ? clone(c) : null; }
  async putCase(c: SusCase) { this.cases.set(c.principal.id!, clone(c)); }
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
  /** Paged instead of email when a service principal goes sus. */
  operatorPager?: OperatorPager;
  /** Called when sus activity escalates/continues past copThreshold. */
  cop?: Cop;
  /** Authorized active-hack incidents required before suspending. Default 1. */
  threshold?: number;
  /** Incidents (visitor tracking) at which the Guard calls a cop. Default 3. */
  copThreshold?: number;
  /** Email/page immediately on suspension. Default true. */
  autoNotify?: boolean;
  /**
   * Reviewer override: allow clearSus without a submitted explanation.
   * Default false — explanation is required (Matthew, 2026-12-22).
   */
  allowClearWithoutExplanation?: boolean;
  messageTemplate?: (ctx: { principal: Principal; action: ActiveHackAction; flaggedAt: string }) => { subject: string; body: string };
  hooks?: GuardHooks;
  now?: () => number;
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

export class Guard {
  private store: GuardStore;
  private mailer: Mailer;
  private opts: GuardOptions;
  private now: () => number;

  constructor(opts: GuardOptions = {}) {
    this.opts = opts;
    this.store = opts.store ?? new MemoryGuardStore();
    this.mailer = opts.mailer ?? new RecordingMailer();
    this.now = opts.now ?? (() => Date.now());
  }

  private iso() { return new Date(this.now()).toISOString(); }

  private async transition(c: SusCase, rec: GuardAuditRecord): Promise<SusCase> {
    await this.store.putCase(c);
    await this.store.recordAudit(rec);
    await this.opts.hooks?.onTransition?.(clone(c), clone(rec));
    return clone(c);
  }

  /**
   * Report a suspicious auth action.
   *
   * Authorized (authenticated as this principal) active-hack activity
   * suspends the account and starts review, subject to threshold.
   * Unauthenticated attempts naming the account only flag it suspect /
   * possibly compromised — never suspended (victim-lockout rule).
   * Sus visitors are tracked with extra guarding and geo accumulation;
   * escalation past copThreshold calls a cop. Benign failures ignored.
   * Repeat offenses append evidence without re-suspending/re-mailing.
   */
  async reportSuspicious(
    principal: Principal,
    action: SuspiciousAction,
    evidence?: Record<string, unknown>,
    context: ReportContext = { authorized: false },
  ): Promise<ReportResult> {
    const none = { flagged: false, suspect: false, suspended: false, possiblyCompromised: false, copCalled: false };
    if (classifySignal(action) === 'benign') return { ...none, reason: 'benign' };
    if (!principal.id) return { ...none, reason: 'anonymous' };
    const hack = action as ActiveHackAction;
    const authorized = context.authorized === true;

    // Geo/ISP enrichment for sensitive actions; sus visitors are
    // tracked, so their origin is always resolved when available.
    let geo: GeoInfo | undefined;
    if (context.ip && this.opts.geoLocator && (context.sensitive || principal.kind === 'visitor')) {
      geo = (await this.opts.geoLocator.locate(context.ip)) ?? undefined;
    }
    const incident: SusIncident = {
      action: hack, at: this.iso(), authorized,
      ...(context.ip ? { ip: context.ip } : {}),
      ...(geo ? { geo } : {}),
      evidence,
    };

    let c = await this.store.getCase(principal.id);
    if (!c || c.state === 'cleared') {
      c = {
        principal, state: 'suspect',
        flags: { suspect: true, suspended: false },
        possiblyCompromised: false,
        incidents: [], geoPicture: [], flaggedAt: this.iso(),
      };
    }
    const wasSuspended = c.flags.suspended;
    c.incidents.push(incident);
    if (geo) c.geoPicture.push(clone(geo));
    if (!authorized && principal.kind !== 'visitor') c.possiblyCompromised = true;

    // Suspension decision: authorized + non-visitor + threshold met.
    // Visitors are tracked/guarded, not suspended, until cop/review.
    const authorizedCount = c.incidents.filter((i) => i.authorized).length;
    const threshold = this.opts.threshold ?? 1;
    const shouldSuspend =
      authorized && principal.kind !== 'visitor' &&
      !wasSuspended && c.state !== 'confirmed' && authorizedCount >= threshold;

    let auditType: GuardAuditRecord['type'];
    let reason: ReportResult['reason'];
    if (shouldSuspend) {
      c.flags = { suspect: true, suspended: true };
      c.state = 'flagged';
      auditType = 'sus-flagged';
      reason = 'flagged';
    } else if (wasSuspended || c.state === 'confirmed') {
      auditType = 'sus-incident';
      reason = 'already-sus';
    } else if (!authorized && principal.kind !== 'visitor') {
      auditType = 'possibly-compromised';
      reason = 'possibly-compromised';
    } else if (principal.kind === 'visitor') {
      auditType = c.incidents.length === 1 ? 'suspect-flagged' : 'sus-incident';
      reason = 'suspect';
    } else {
      auditType = 'suspect-flagged';
      reason = 'below-threshold';
    }

    c = await this.transition(c, {
      type: auditType, principalId: principal.id, at: this.iso(), action: hack,
      reason: `suspicious activity: ${hack}${authorized ? ' (authorized)' : ' (unauthenticated)'}`,
      ...(context.ip ? { ip: context.ip } : {}),
      ...(geo ? { geo: clone(geo) } : {}),
    });

    if (shouldSuspend) {
      await this.opts.suspend?.(principal, `guard: sus flagged (${hack})`);
      await this.opts.hooks?.onFlag?.(clone(c));
      if (this.opts.autoNotify !== false) c = await this.notify(principal.id);
    }

    // Escalation: continuing/escalating sus activity calls a cop.
    let copCalled = false;
    const copThreshold = this.opts.copThreshold ?? 3;
    if (this.opts.cop && !c.copCalledAt && c.incidents.length >= copThreshold) {
      await this.opts.cop.callCop({ principal, case: clone(c), incident: clone(incident) });
      copCalled = true;
      c.copCalledAt = this.iso();
      c = await this.transition(c, {
        type: 'cop-called', principalId: principal.id, at: this.iso(), action: hack,
        reason: `sus activity reached cop threshold (${copThreshold} incidents)`,
        ...(context.ip ? { ip: context.ip } : {}),
        ...(geo ? { geo: clone(geo) } : {}),
      });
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

  /**
   * Notify on suspension: email the user at their registered address
   * asking for an explanation; service principals page an operator
   * instead. No email on file: stays flagged, still suspended.
   */
  async notify(principalId: string): Promise<SusCase> {
    const c = await this.requireCase(principalId);
    if (c.state !== 'flagged') throw new GuardError(`cannot notify from state '${c.state}'`);
    const action = c.incidents[c.incidents.length - 1].action;

    if (c.principal.kind === 'service') {
      if (!this.opts.operatorPager) return clone(c); // no pager bound: stays flagged, suspended
      await this.opts.operatorPager.page({
        principal: c.principal, action,
        reason: `service principal sus: ${action} (${ACTION_DESCRIPTION[action]}); suspended pending review`,
      });
      c.state = 'notified';
      c.notifiedAt = this.iso();
      return this.transition(c, { type: 'operator-paged', principalId, at: this.iso(), action });
    }

    const email = await this.opts.emailFor?.(c.principal);
    if (!email) return clone(c);
    const msg = this.opts.messageTemplate
      ? this.opts.messageTemplate({ principal: c.principal, action, flaggedAt: c.flaggedAt })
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
    c.state = 'notified';
    c.notifiedAt = this.iso();
    return this.transition(c, { type: 'sus-notified', principalId, at: this.iso(), action });
  }

  /** User's explanation: suspect/flagged/notified -> under-review. */
  async submitExplanation(principalId: string, explanation: string): Promise<SusCase> {
    const c = await this.requireCase(principalId);
    if (!['suspect', 'flagged', 'notified'].includes(c.state)) {
      throw new GuardError(`cannot submit explanation from state '${c.state}'`);
    }
    c.state = 'under-review';
    c.explanation = explanation;
    return this.transition(c, { type: 'sus-explanation', principalId, at: this.iso(), actor: principalId });
  }

  /** Reviewer opens review (clearing still needs an explanation). */
  async beginReview(principalId: string, reviewer: string): Promise<SusCase> {
    const c = await this.requireCase(principalId);
    if (!['suspect', 'flagged', 'notified'].includes(c.state)) {
      throw new GuardError(`cannot begin review from state '${c.state}'`);
    }
    c.state = 'under-review';
    c.reviewer = reviewer;
    return this.transition(c, { type: 'sus-review-started', principalId, at: this.iso(), actor: reviewer });
  }

  /**
   * Clear suspect+suspended flags and restore access — only after
   * review, and only with a submitted explanation unless the reviewer
   * override is explicitly configured. No auto-clear: flags persist
   * until this (or confirmSus) actively changes them.
   */
  async clearSus(principalId: string, reviewer: string, resolution: string): Promise<SusCase> {
    const c = await this.requireCase(principalId);
    if (c.state !== 'under-review') {
      throw new GuardError(`cannot clear sus from state '${c.state}'; security review must complete first`);
    }
    if (!c.explanation && this.opts.allowClearWithoutExplanation !== true) {
      throw new GuardError('cannot clear sus without a submitted explanation; explanation is required to weed out false positives and spot patterns');
    }
    c.state = 'cleared';
    c.flags = { suspect: false, suspended: false };
    c.possiblyCompromised = false;
    c.reviewer = reviewer;
    c.resolution = resolution;
    c.resolvedAt = this.iso();
    return this.transition(c, { type: 'sus-cleared', principalId, at: this.iso(), actor: reviewer, reason: resolution });
  }

  /** Confirm the attack: suspect+suspended flags stand. */
  async confirmSus(principalId: string, reviewer: string, resolution: string): Promise<SusCase> {
    const c = await this.requireCase(principalId);
    if (c.state !== 'under-review') {
      throw new GuardError(`cannot confirm sus from state '${c.state}'; security review must complete first`);
    }
    c.state = 'confirmed';
    c.flags = { suspect: true, suspended: true };
    c.reviewer = reviewer;
    c.resolution = resolution;
    c.resolvedAt = this.iso();
    return this.transition(c, { type: 'sus-confirmed', principalId, at: this.iso(), actor: reviewer, reason: resolution });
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

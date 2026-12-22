/**
 * Guard — suspicious-auth-activity review (Matthew, 2026-12-22).
 *
 * When a principal actively attempts to hack auth (forged token, kind
 * escalation, alg confusion, claim replay, ceremony abuse, role
 * escalation), the account is flagged "sus" and access is suspended
 * until a security review completes. The Guard messages the user at
 * their registered email (if we have it) asking them to explain the
 * unjustified action; the review process is a state machine —
 * flagged -> notified -> under-review -> cleared | confirmed —
 * definable/modifiable via config hooks, threshold, and message
 * template. Benign failures (expired token, wrong audience, malformed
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

export type SusState = 'flagged' | 'notified' | 'under-review' | 'cleared' | 'confirmed';

export interface SusIncident {
  action: ActiveHackAction;
  at: string; // ISO timestamp
  evidence?: Record<string, unknown>;
}

export interface SusCase {
  principal: Principal;
  state: SusState;
  incidents: SusIncident[];
  flaggedAt: string;
  notifiedAt?: string;
  explanation?: string;
  reviewer?: string;
  resolution?: string;
  resolvedAt?: string;
}

export interface GuardAuditRecord {
  type: 'sus-flagged' | 'sus-notified' | 'sus-explanation' | 'sus-review-started' | 'sus-cleared' | 'sus-confirmed' | 'sus-incident';
  principalId: string;
  at: string;
  actor?: string;
  action?: string;
  reason?: string;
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
  /** Active-hack incidents required before flagging. Default 1. */
  threshold?: number;
  /** Email the user immediately on flag. Default true. */
  autoNotify?: boolean;
  messageTemplate?: (ctx: { principal: Principal; action: ActiveHackAction; flaggedAt: string }) => { subject: string; body: string };
  hooks?: GuardHooks;
  now?: () => number;
}

export interface ReportResult {
  flagged: boolean;
  reason: 'benign' | 'anonymous' | 'below-threshold' | 'flagged' | 'already-sus';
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
   * Report a suspicious auth action. Active-hack signals flag the
   * account sus and suspend access (subject to threshold); benign
   * failures are ignored. Repeat offenses while sus append evidence
   * to the open case without re-suspending or re-mailing.
   */
  async reportSuspicious(principal: Principal, action: SuspiciousAction, evidence?: Record<string, unknown>): Promise<ReportResult> {
    if (classifySignal(action) === 'benign') return { flagged: false, reason: 'benign' };
    if (!principal.id) return { flagged: false, reason: 'anonymous' };
    const hack = action as ActiveHackAction;
    const incident: SusIncident = { action: hack, at: this.iso(), evidence };

    const existing = await this.store.getCase(principal.id);
    if (existing && existing.state !== 'cleared') {
      existing.incidents.push(incident);
      const c = await this.transition(existing, {
        type: 'sus-incident', principalId: principal.id, at: this.iso(), action: hack,
      });
      return { flagged: true, reason: 'already-sus', case: c };
    }

    const incidents = await this.store.addIncident(principal.id, incident);
    const threshold = this.opts.threshold ?? 1;
    if (incidents.length < threshold) return { flagged: false, reason: 'below-threshold' };
    await this.store.clearIncidents(principal.id);

    let c: SusCase = { principal, state: 'flagged', incidents, flaggedAt: this.iso() };
    c = await this.transition(c, {
      type: 'sus-flagged', principalId: principal.id, at: this.iso(), action: hack,
      reason: `suspicious activity: ${hack}`,
    });
    await this.opts.suspend?.(principal, `guard: sus flagged (${hack})`);
    await this.opts.hooks?.onFlag?.(clone(c));
    if (this.opts.autoNotify !== false) c = await this.notify(principal.id);
    return { flagged: true, reason: 'flagged', case: c };
  }

  /** Email the user at their registered address asking for an explanation. */
  async notify(principalId: string): Promise<SusCase> {
    const c = await this.requireCase(principalId);
    if (c.state !== 'flagged') throw new GuardError(`cannot notify from state '${c.state}'`);
    const email = await this.opts.emailFor?.(c.principal);
    if (!email) return clone(c); // no registered email: stays flagged, still suspended
    const action = c.incidents[c.incidents.length - 1].action;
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

  /** User's explanation: notified/flagged -> under-review. */
  async submitExplanation(principalId: string, explanation: string): Promise<SusCase> {
    const c = await this.requireCase(principalId);
    if (c.state !== 'flagged' && c.state !== 'notified') {
      throw new GuardError(`cannot submit explanation from state '${c.state}'`);
    }
    c.state = 'under-review';
    c.explanation = explanation;
    return this.transition(c, { type: 'sus-explanation', principalId, at: this.iso(), actor: principalId });
  }

  /** Reviewer opens review without waiting for an explanation. */
  async beginReview(principalId: string, reviewer: string): Promise<SusCase> {
    const c = await this.requireCase(principalId);
    if (c.state !== 'flagged' && c.state !== 'notified') {
      throw new GuardError(`cannot begin review from state '${c.state}'`);
    }
    c.state = 'under-review';
    c.reviewer = reviewer;
    return this.transition(c, { type: 'sus-review-started', principalId, at: this.iso(), actor: reviewer });
  }

  /** Clear sus and restore access — only after review. */
  async clearSus(principalId: string, reviewer: string, resolution: string): Promise<SusCase> {
    const c = await this.requireCase(principalId);
    if (c.state !== 'under-review') {
      throw new GuardError(`cannot clear sus from state '${c.state}'; security review must complete first`);
    }
    c.state = 'cleared';
    c.reviewer = reviewer;
    c.resolution = resolution;
    c.resolvedAt = this.iso();
    return this.transition(c, { type: 'sus-cleared', principalId, at: this.iso(), actor: reviewer, reason: resolution });
  }

  /** Confirm the attack: suspension stands. */
  async confirmSus(principalId: string, reviewer: string, resolution: string): Promise<SusCase> {
    const c = await this.requireCase(principalId);
    if (c.state !== 'under-review') {
      throw new GuardError(`cannot confirm sus from state '${c.state}'; security review must complete first`);
    }
    c.state = 'confirmed';
    c.reviewer = reviewer;
    c.resolution = resolution;
    c.resolvedAt = this.iso();
    return this.transition(c, { type: 'sus-confirmed', principalId, at: this.iso(), actor: reviewer, reason: resolution });
  }

  async status(principalId: string): Promise<SusCase | null> {
    return this.store.getCase(principalId);
  }

  async isSuspended(principalId: string): Promise<boolean> {
    const c = await this.store.getCase(principalId);
    return !!c && c.state !== 'cleared';
  }

  /** Gate for identity middleware / issuance. */
  async checkAccess(principal: Principal): Promise<{ allowed: boolean; state?: SusState }> {
    if (!principal.id) return { allowed: true };
    const c = await this.store.getCase(principal.id);
    if (!c || c.state === 'cleared') return { allowed: true };
    return { allowed: false, state: c.state };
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

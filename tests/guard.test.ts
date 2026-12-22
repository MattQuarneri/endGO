import { describe, expect, test } from 'bun:test';
import { Guard, MemoryGuardStore, RecordingMailer, classifySignal, GuardError } from '../src/auth/guard.js';
import type { Principal } from '../src/auth/types.js';

const user: Principal = { kind: 'user', id: 'u1' };
let clock = Date.parse('2026-12-22T12:00:00Z');
const now = () => clock;

function makeGuard(overrides: Record<string, unknown> = {}) {
  const mailer = new RecordingMailer();
  const suspended: string[] = [];
  const guard = new Guard({
    store: new MemoryGuardStore(),
    mailer,
    emailFor: async (p: Principal) => (p.id === 'u1' ? 'u1@example.com' : null),
    suspend: async (p: Principal, reason: string) => { suspended.push(`${p.id}:${reason}`); },
    now,
    ...overrides,
  });
  return { guard, mailer, suspended };
}

describe('guard signal classification', () => {
  test('active-hack signals vs benign failures', () => {
    for (const a of ['forged-token', 'kind-escalation', 'alg-confusion', 'claim-replay', 'ceremony-abuse', 'role-escalation'] as const) {
      expect(classifySignal(a)).toBe('active-hack');
    }
    for (const a of ['expired-token', 'wrong-audience', 'malformed-credential', 'no-credential'] as const) {
      expect(classifySignal(a)).toBe('benign');
    }
  });

  test('expired token does not flag or suspend', async () => {
    const { guard, mailer, suspended } = makeGuard();
    const r = await guard.reportSuspicious(user, 'expired-token', { jti: 'x' });
    expect(r.flagged).toBe(false);
    expect(await guard.isSuspended('u1')).toBe(false);
    expect(mailer.sent.length).toBe(0);
    expect(suspended.length).toBe(0);
  });
});

describe('guard flag + suspend + notify', () => {
  test('forged token flags sus, suspends via callback, emails explanation request', async () => {
    const { guard, mailer, suspended } = makeGuard();
    const r = await guard.reportSuspicious(user, 'forged-token', { detail: 'bad signature' });
    expect(r.flagged).toBe(true);
    expect(r.case?.state).toBe('notified');
    expect(await guard.isSuspended('u1')).toBe(true);
    expect(suspended.length).toBe(1);
    expect(suspended[0]).toContain('u1');
    expect(mailer.sent.length).toBe(1);
    expect(mailer.sent[0].to).toBe('u1@example.com');
    expect(mailer.sent[0].body).toContain('forged-token');
    expect(mailer.sent[0].body.toLowerCase()).toContain('explain');
    expect((await guard.checkAccess(user)).allowed).toBe(false);
  });

  test('no registered email: stays flagged, no mail, still suspended', async () => {
    const { guard, mailer } = makeGuard();
    const r = await guard.reportSuspicious({ kind: 'user', id: 'u2' }, 'kind-escalation');
    expect(r.case?.state).toBe('flagged');
    expect(mailer.sent.length).toBe(0);
    expect(await guard.isSuspended('u2')).toBe(true);
  });

  test('anonymous principal cannot be flagged (no account to suspend)', async () => {
    const { guard } = makeGuard();
    const r = await guard.reportSuspicious({ kind: 'anonymous', id: null }, 'forged-token');
    expect(r.flagged).toBe(false);
  });

  test('repeat offense while sus appends evidence, no duplicate suspension mail storm', async () => {
    const { guard, mailer, suspended } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token');
    const r2 = await guard.reportSuspicious(user, 'alg-confusion');
    expect(r2.flagged).toBe(true);
    expect(r2.case?.incidents.length).toBe(2);
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
  });
});

describe('guard review state machine', () => {
  test('clearSus before review is refused; explanation moves to under-review; clear restores', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'claim-replay');
    await expect(guard.clearSus('u1', 'admin', 'looks fine')).rejects.toThrow(GuardError);
    const c = await guard.submitExplanation('u1', 'I was testing my own account recovery.');
    expect(c.state).toBe('under-review');
    expect(c.explanation).toContain('testing');
    expect(await guard.isSuspended('u1')).toBe(true); // still suspended during review
    const cleared = await guard.clearSus('u1', 'admin', 'explanation verified');
    expect(cleared.state).toBe('cleared');
    expect(await guard.isSuspended('u1')).toBe(false);
    expect((await guard.checkAccess(user)).allowed).toBe(true);
  });

  test('beginReview path; confirmSus keeps suspension', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'ceremony-abuse');
    await guard.beginReview('u1', 'admin');
    const confirmed = await guard.confirmSus('u1', 'admin', 'attack confirmed');
    expect(confirmed.state).toBe('confirmed');
    expect(await guard.isSuspended('u1')).toBe(true);
    await expect(guard.clearSus('u1', 'admin', 'changed mind')).rejects.toThrow(GuardError);
  });

  test('illegal transitions throw', async () => {
    const { guard } = makeGuard();
    await expect(guard.beginReview('nobody', 'admin')).rejects.toThrow(GuardError);
    await guard.reportSuspicious(user, 'forged-token');
    await guard.submitExplanation('u1', 'sorry');
    await expect(guard.submitExplanation('u1', 'again')).rejects.toThrow(GuardError);
  });

  test('every transition is audited, searchable by principal, copies not live refs', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token');
    await guard.submitExplanation('u1', 'explanation');
    await guard.clearSus('u1', 'admin', 'ok');
    const audit = await guard.auditFor('u1');
    expect(audit.map((a) => a.type)).toEqual(['sus-flagged', 'sus-notified', 'sus-explanation', 'sus-cleared']);
    audit[0].type = 'sus-cleared' as never;
    expect((await guard.auditFor('u1'))[0].type).toBe('sus-flagged');
  });

  test('new offense after cleared opens a fresh case', async () => {
    const { guard, suspended } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token');
    await guard.submitExplanation('u1', 'oops');
    await guard.clearSus('u1', 'admin', 'ok');
    const r = await guard.reportSuspicious(user, 'forged-token');
    expect(r.flagged).toBe(true);
    expect(r.case?.incidents.length).toBe(1);
    expect(suspended.length).toBe(2);
  });
});

describe('guard configurability', () => {
  test('threshold: require 3 incidents before flagging when configured', async () => {
    const { guard } = makeGuard({ threshold: 3 });
    expect((await guard.reportSuspicious(user, 'forged-token')).flagged).toBe(false);
    expect((await guard.reportSuspicious(user, 'forged-token')).flagged).toBe(false);
    expect((await guard.reportSuspicious(user, 'forged-token')).flagged).toBe(true);
    expect(await guard.isSuspended('u1')).toBe(true);
  });

  test('hooks observe transitions; custom message template used', async () => {
    const seen: string[] = [];
    const { guard, mailer } = makeGuard({
      hooks: { onTransition: (c: { state: string }) => { seen.push(c.state); } },
      messageTemplate: (ctx: { action: string }) => ({ subject: 'Custom', body: `Why ${ctx.action}?` }),
    });
    await guard.reportSuspicious(user, 'alg-confusion');
    expect(seen).toContain('flagged');
    expect(seen).toContain('notified');
    expect(mailer.sent[0].subject).toBe('Custom');
    expect(mailer.sent[0].body).toBe('Why alg-confusion?');
  });

  test('autoNotify off: flagged only, notify() sends later', async () => {
    const { guard, mailer } = makeGuard({ autoNotify: false });
    const r = await guard.reportSuspicious(user, 'forged-token');
    expect(r.case?.state).toBe('flagged');
    expect(mailer.sent.length).toBe(0);
    const c = await guard.notify('u1');
    expect(c.state).toBe('notified');
    expect(mailer.sent.length).toBe(1);
  });
});

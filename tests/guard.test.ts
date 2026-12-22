import { describe, expect, test } from 'bun:test';
import { Guard, MemoryGuardStore, RecordingMailer, RecordingPager, RecordingCop, RecordingGeoLocator, classifySignal, GuardError } from '../src/auth/guard.js';
import type { Principal } from '../src/auth/types.js';

const user: Principal = { kind: 'user', id: 'u1' };
let clock = Date.parse('2026-12-22T12:00:00Z');
const now = () => clock;
const AUTH = { authorized: true }; // acted while authenticated as principal
const UNAUTH = { authorized: false };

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
    const r = await guard.reportSuspicious(user, 'forged-token', { detail: 'bad signature' }, AUTH);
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
    const r = await guard.reportSuspicious({ kind: 'user', id: 'u2' }, 'kind-escalation', undefined, AUTH);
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
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    const r2 = await guard.reportSuspicious(user, 'alg-confusion', undefined, AUTH);
    expect(r2.flagged).toBe(true);
    expect(r2.case?.incidents.length).toBe(2);
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
  });
});

describe('guard review state machine', () => {
  test('clearSus before review is refused; explanation moves to under-review; clear restores', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'claim-replay', undefined, AUTH);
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
    await guard.reportSuspicious(user, 'ceremony-abuse', undefined, AUTH);
    await guard.beginReview('u1', 'admin');
    const confirmed = await guard.confirmSus('u1', 'admin', 'attack confirmed');
    expect(confirmed.state).toBe('confirmed');
    expect(await guard.isSuspended('u1')).toBe(true);
    await expect(guard.clearSus('u1', 'admin', 'changed mind')).rejects.toThrow(GuardError);
  });

  test('illegal transitions throw', async () => {
    const { guard } = makeGuard();
    await expect(guard.beginReview('nobody', 'admin')).rejects.toThrow(GuardError);
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await guard.submitExplanation('u1', 'sorry');
    await expect(guard.submitExplanation('u1', 'again')).rejects.toThrow(GuardError);
  });

  test('every transition is audited, searchable by principal, copies not live refs', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await guard.submitExplanation('u1', 'explanation');
    await guard.clearSus('u1', 'admin', 'ok');
    const audit = await guard.auditFor('u1');
    expect(audit.map((a) => a.type)).toEqual(['sus-flagged', 'sus-notified', 'sus-explanation', 'sus-cleared']);
    audit[0].type = 'sus-cleared' as never;
    expect((await guard.auditFor('u1'))[0].type).toBe('sus-flagged');
  });

  test('new offense after cleared opens a fresh case', async () => {
    const { guard, suspended } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await guard.submitExplanation('u1', 'oops');
    await guard.clearSus('u1', 'admin', 'ok');
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r.flagged).toBe(true);
    expect(r.case?.incidents.length).toBe(1);
    expect(suspended.length).toBe(2);
  });
});

describe('guard configurability', () => {
  test('threshold: require 3 incidents before flagging when configured', async () => {
    const { guard } = makeGuard({ threshold: 3 });
    const r1 = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r1.suspect).toBe(true); // suspect flag from first incident
    expect(r1.suspended).toBe(false);
    expect((await guard.reportSuspicious(user, 'forged-token', undefined, AUTH)).suspended).toBe(false);
    expect((await guard.reportSuspicious(user, 'forged-token', undefined, AUTH)).suspended).toBe(true);
    expect(await guard.isSuspended('u1')).toBe(true);
  });

  test('hooks observe transitions; custom message template used', async () => {
    const seen: string[] = [];
    const { guard, mailer } = makeGuard({
      hooks: { onTransition: (c: { state: string }) => { seen.push(c.state); } },
      messageTemplate: (ctx: { action: string }) => ({ subject: 'Custom', body: `Why ${ctx.action}?` }),
    });
    await guard.reportSuspicious(user, 'alg-confusion', undefined, AUTH);
    expect(seen).toContain('flagged');
    expect(seen).toContain('notified');
    expect(mailer.sent[0].subject).toBe('Custom');
    expect(mailer.sent[0].body).toBe('Why alg-confusion?');
  });

  test('autoNotify off: flagged only, notify() sends later', async () => {
    const { guard, mailer } = makeGuard({ autoNotify: false });
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r.case?.state).toBe('flagged');
    expect(mailer.sent.length).toBe(0);
    const c = await guard.notify('u1');
    expect(c.state).toBe('notified');
    expect(mailer.sent.length).toBe(1);
  });
});

describe('guard policy 2026-12-22: victim-lockout, flags, geo, cop, pager', () => {
  test('unauthenticated hack naming account: suspect + possibly-compromised, NOT suspended, no mail', async () => {
    const { guard, mailer, suspended } = makeGuard();
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, UNAUTH);
    expect(r.suspect).toBe(true);
    expect(r.suspended).toBe(false);
    expect(r.possiblyCompromised).toBe(true);
    expect(r.reason).toBe('possibly-compromised');
    expect(await guard.flags('u1')).toEqual({ suspect: true, suspended: false });
    expect((await guard.checkAccess(user)).allowed).toBe(true);
    expect((await guard.checkAccess(user)).extraGuarding).toBe(true);
    expect(mailer.sent.length).toBe(0);
    expect(suspended.length).toBe(0);
    expect((await guard.auditFor('u1')).map((a) => a.type)).toEqual(['possibly-compromised']);
  });

  test('omitted context defaults unauthenticated: cannot suspend a victim', async () => {
    const { guard, suspended } = makeGuard();
    const r = await guard.reportSuspicious(user, 'kind-escalation');
    expect(r.suspended).toBe(false);
    expect(suspended.length).toBe(0);
  });

  test('suspect escalates to suspended when later action is authorized', async () => {
    const { guard, mailer, suspended } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, UNAUTH);
    const r = await guard.reportSuspicious(user, 'role-escalation', undefined, AUTH);
    expect(r.suspended).toBe(true);
    expect(r.case?.state).toBe('notified');
    expect(r.case?.possiblyCompromised).toBe(true); // history retained
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
  });

  test('flags persist with no auto-clear: time passing changes nothing', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    clock += 30 * 24 * 3600 * 1000; // 30 days later
    try {
      expect(await guard.flags('u1')).toEqual({ suspect: true, suspended: true });
      expect((await guard.checkAccess(user)).allowed).toBe(false);
    } finally { clock -= 30 * 24 * 3600 * 1000; }
  });

  test('explanation required before clear; configured reviewer override permits', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await guard.beginReview('u1', 'admin');
    await expect(guard.clearSus('u1', 'admin', 'looks fine')).rejects.toThrow(/explanation/);
    expect(await guard.isSuspended('u1')).toBe(true);

    const { guard: g2 } = makeGuard({ allowClearWithoutExplanation: true });
    await g2.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await g2.beginReview('u1', 'admin');
    const cleared = await g2.clearSus('u1', 'admin', 'reviewer override');
    expect(cleared.flags).toEqual({ suspect: false, suspended: false });
  });

  test('geo/ISP enrichment on sensitive actions stored on incident + audit', async () => {
    const geoLocator = new RecordingGeoLocator({
      '203.0.113.9': { country: 'US', region: 'CA', city: 'San Jose', isp: 'Example ISP', asn: 'AS64500' },
    });
    const { guard } = makeGuard({ geoLocator });
    const r = await guard.reportSuspicious(user, 'role-escalation', undefined,
      { authorized: true, ip: '203.0.113.9', sensitive: true });
    expect(geoLocator.lookups).toEqual(['203.0.113.9']);
    expect(r.case?.incidents[0].geo?.isp).toBe('Example ISP');
    expect(r.case?.geoPicture[0].city).toBe('San Jose');
    const audit = await guard.auditFor('u1');
    expect(audit[0].geo?.asn).toBe('AS64500');
    expect(audit[0].ip).toBe('203.0.113.9');
  });

  test('non-sensitive action does not call geo locator', async () => {
    const geoLocator = new RecordingGeoLocator({});
    const { guard } = makeGuard({ geoLocator });
    await guard.reportSuspicious(user, 'forged-token', undefined, { authorized: true, ip: '203.0.113.9' });
    expect(geoLocator.lookups.length).toBe(0);
  });

  test('sus visitor: extra guarding + geo picture, not suspended; escalation calls cop once', async () => {
    const cop = new RecordingCop();
    const geoLocator = new RecordingGeoLocator({
      '198.51.100.1': { country: 'NL', city: 'Amsterdam', isp: 'VPN Co' },
      '198.51.100.2': { country: 'NL', city: 'Rotterdam', isp: 'VPN Co' },
    });
    const { guard, suspended } = makeGuard({ cop, geoLocator, copThreshold: 3 });
    const visitor: Principal = { kind: 'visitor', id: 'v1' };
    let r = await guard.reportSuspicious(visitor, 'ceremony-abuse', undefined, { authorized: true, ip: '198.51.100.1' });
    expect(r.suspect).toBe(true);
    expect(r.suspended).toBe(false);
    expect(r.copCalled).toBe(false);
    expect((await guard.checkAccess(visitor)).allowed).toBe(true);
    expect((await guard.checkAccess(visitor)).extraGuarding).toBe(true);
    await guard.reportSuspicious(visitor, 'claim-replay', undefined, { authorized: true, ip: '198.51.100.2' });
    r = await guard.reportSuspicious(visitor, 'forged-token', undefined, { authorized: true, ip: '198.51.100.1' });
    expect(r.copCalled).toBe(true);
    expect(cop.calls.length).toBe(1);
    expect(cop.calls[0].incidentCount).toBe(3);
    expect(r.case?.geoPicture.map((g) => g.city)).toEqual(['Amsterdam', 'Rotterdam', 'Amsterdam']);
    expect(suspended.length).toBe(0);
    // further incidents do not re-call cop for same case
    r = await guard.reportSuspicious(visitor, 'alg-confusion', undefined, AUTH);
    expect(r.copCalled).toBe(false);
    expect(cop.calls.length).toBe(1);
    expect((await guard.auditFor('v1')).map((a) => a.type)).toContain('cop-called');
  });

  test('service sus pages operator instead of email', async () => {
    const operatorPager = new RecordingPager();
    const { guard, mailer, suspended } = makeGuard({ operatorPager });
    const svc: Principal = { kind: 'service', id: 'svc1' };
    const r = await guard.reportSuspicious(svc, 'role-escalation', undefined, AUTH);
    expect(r.suspended).toBe(true);
    expect(r.case?.state).toBe('notified');
    expect(operatorPager.pages.length).toBe(1);
    expect(operatorPager.pages[0].principal.id).toBe('svc1');
    expect(mailer.sent.length).toBe(0);
    expect(suspended.length).toBe(1);
    expect((await guard.auditFor('svc1')).map((a) => a.type)).toEqual(['sus-flagged', 'operator-paged']);
  });

  test('unauthenticated service attack does not page or suspend', async () => {
    const operatorPager = new RecordingPager();
    const { guard } = makeGuard({ operatorPager });
    const r = await guard.reportSuspicious({ kind: 'service', id: 'svc1' }, 'forged-token', undefined, UNAUTH);
    expect(r.suspended).toBe(false);
    expect(r.possiblyCompromised).toBe(true);
    expect(operatorPager.pages.length).toBe(0);
  });
});

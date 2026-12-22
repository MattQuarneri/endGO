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

describe('guard adversarial review 2026-12-22 fixes', () => {
  test('concurrency: 3 parallel authorized reports at threshold 3 suspend exactly once', async () => {
    const { guard, mailer, suspended } = makeGuard({ threshold: 3 });
    const results = await Promise.all([
      guard.reportSuspicious(user, 'forged-token', undefined, AUTH),
      guard.reportSuspicious(user, 'forged-token', undefined, AUTH),
      guard.reportSuspicious(user, 'forged-token', undefined, AUTH),
    ]);
    expect(results.filter((r) => r.suspended).length).toBe(1);
    const c = await guard.status('u1');
    expect(c?.incidents.length).toBe(3);
    expect(c?.authorizedIncidentCount).toBe(3);
    expect(await guard.isSuspended('u1')).toBe(true);
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
  });

  test('concurrency: 5 parallel authorized reports dedupe suspend/mail/cop', async () => {
    const cop = new RecordingCop();
    const { guard, mailer, suspended } = makeGuard({ cop, copThreshold: 3 });
    await Promise.all(Array.from({ length: 5 }, () =>
      guard.reportSuspicious(user, 'forged-token', undefined, AUTH)));
    const c = await guard.status('u1');
    expect(c?.incidents.length).toBe(5);
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
    expect(cop.calls.length).toBe(1);
  });

  test('cop burn: unauthenticated reports naming a victim never count/call/exhaust the cop', async () => {
    const cop = new RecordingCop();
    const { guard } = makeGuard({ cop, copThreshold: 3 });
    for (let i = 0; i < 5; i++) {
      const r = await guard.reportSuspicious(user, 'forged-token', undefined, UNAUTH);
      expect(r.copCalled).toBe(false);
    }
    expect(cop.calls.length).toBe(0);
    expect(await guard.isSuspended('u1')).toBe(false);
    // Later real authorized escalation still gets the cop.
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r.copCalled).toBe(true);
    expect(cop.calls.length).toBe(1);
  });

  test('cop re-arms after clear: fresh case can call the cop again', async () => {
    const cop = new RecordingCop();
    const { guard } = makeGuard({ cop, copThreshold: 2 });
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(cop.calls.length).toBe(1);
    await guard.submitExplanation('u1', 'that was me testing');
    await guard.clearSus('u1', 'admin', 'verified');
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r.copCalled).toBe(true);
    expect(cop.calls.length).toBe(2);
  });

  test('visitor incidents with valid credential presented count toward the cop', async () => {
    const cop = new RecordingCop();
    const { guard } = makeGuard({ cop, copThreshold: 3 });
    const visitor: Principal = { kind: 'visitor', id: 'v9' };
    const CRED = { authorized: false, credentialPresented: true };
    await guard.reportSuspicious(visitor, 'ceremony-abuse', undefined, CRED);
    await guard.reportSuspicious(visitor, 'ceremony-abuse', undefined, CRED);
    const r = await guard.reportSuspicious(visitor, 'ceremony-abuse', undefined, CRED);
    expect(r.copCalled).toBe(true);
    expect(r.suspended).toBe(false);
    expect(cop.calls.length).toBe(1);
  });

  test('visitor-seed cop burn: unauthenticated visitor naming never counts/calls/exhausts cop', async () => {
    const cop = new RecordingCop();
    const { guard } = makeGuard({ cop, copThreshold: 3 });
    const visitor: Principal = { kind: 'visitor', id: 'v10' };
    for (let i = 0; i < 5; i++) {
      const r = await guard.reportSuspicious(visitor, 'ceremony-abuse', undefined, UNAUTH);
      expect(r.copCalled).toBe(false);
    }
    expect(cop.calls.length).toBe(0);
    expect((await guard.status('v10'))?.copEligibleCount).toBe(0);
    // Real credential-presented escalation still gets the cop.
    const CRED = { authorized: false, credentialPresented: true };
    await guard.reportSuspicious(visitor, 'ceremony-abuse', undefined, CRED);
    await guard.reportSuspicious(visitor, 'ceremony-abuse', undefined, CRED);
    const r = await guard.reportSuspicious(visitor, 'ceremony-abuse', undefined, CRED);
    expect(r.copCalled).toBe(true);
    expect(cop.calls.length).toBe(1);
  });

  test('cop re-arms on authorized kind escalation (visitor -> user)', async () => {
    const cop = new RecordingCop();
    const { guard } = makeGuard({ cop, copThreshold: 2 });
    const visitor: Principal = { kind: 'visitor', id: 'v11' };
    await guard.reportSuspicious(visitor, 'ceremony-abuse', undefined, AUTH);
    const r1 = await guard.reportSuspicious(visitor, 'ceremony-abuse', undefined, AUTH);
    expect(r1.copCalled).toBe(true);
    expect(cop.calls.length).toBe(1);
    // Same id now authorized as user: cop re-arms, count resets.
    const asUser: Principal = { kind: 'user', id: 'v11' };
    const r2 = await guard.reportSuspicious(asUser, 'role-escalation', undefined, AUTH);
    expect(r2.copCalled).toBe(false); // 1 of 2 at new kind
    expect(r2.case?.copCalledAt).toBeUndefined();
    const r3 = await guard.reportSuspicious(asUser, 'role-escalation', undefined, AUTH);
    expect(r3.copCalled).toBe(true);
    expect(cop.calls.length).toBe(2);
  });

  test('geo skipped for unauthenticated non-visitor: locator never called, no head-of-line block', async () => {
    let locateCalls = 0;
    const geoLocator = {
      locate: async () => { locateCalls++; await new Promise((res) => setTimeout(res, 50)); return { country: 'US' }; },
    };
    const { guard, suspended } = makeGuard({ geoLocator, geoTimeoutMs: 5000 });
    const started = Date.now();
    // Attacker floods unauthenticated sensitive reports naming victim.
    await Promise.all([1, 2, 3].map(() =>
      guard.reportSuspicious(user, 'forged-token', undefined,
        { authorized: false, ip: '203.0.113.9', sensitive: true })));
    expect(locateCalls).toBe(0);
    expect(Date.now() - started).toBeLessThan(50);
    expect((await guard.status('u1'))?.geoPicture.length).toBe(0);
    // Victim's own authorized report is not queued behind geo.
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r.suspended).toBe(true);
    expect(suspended.length).toBe(1);
  });

  test('authorized flood is bounded: rollup cap, counters/audit bounded, still suspended', async () => {
    const { guard, mailer, suspended } = makeGuard({ authorizedIncidentCap: 10 });
    for (let i = 0; i < 300; i++) {
      await guard.reportSuspicious(user, 'forged-token', { i }, AUTH);
    }
    const c = await guard.status('u1');
    expect(c?.flags.suspended).toBe(true);
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
    expect(c?.incidents.length).toBeLessThanOrEqual(10);
    expect(c?.totalIncidents).toBe(300);
    expect(c?.authorizedIncidentCount).toBe(300);
    expect(c?.authRollup?.count).toBe(290);
    expect(c?.authRollup?.actionCounts['forged-token']).toBe(290);
    expect((c?.authRollup?.sampledEvidence.length ?? 99)).toBeLessThanOrEqual(3);
    expect((await guard.auditFor('u1')).length).toBeLessThan(40);
  });

  test('explanation does not delete pending operator page (service sus)', async () => {
    let pageAttempts = 0;
    const operatorPager = {
      pages: [] as unknown[],
      async page(msg: unknown) {
        pageAttempts++;
        if (pageAttempts === 1) throw new Error('pager down');
        this.pages.push(msg);
      },
    };
    const { guard } = makeGuard({ operatorPager });
    const svc: Principal = { kind: 'service', id: 'svc9' };
    const r = await guard.reportSuspicious(svc, 'role-escalation', undefined, AUTH);
    expect(r.suspended).toBe(true);
    expect(r.case?.pendingNotify?.kind).toBe('pager-error');
    const explained = await guard.submitExplanation('svc9', 'deploy script misfired');
    expect(explained.state).toBe('under-review');
    expect(explained.pendingNotify?.kind).toBe('pager-error'); // page obligation survives
    const retried = await guard.retryPending('svc9');
    expect(pageAttempts).toBe(2);
    expect(operatorPager.pages.length).toBe(1);
    expect(retried.pendingNotify).toBeUndefined();
  });

  test('geo locator throws: still flagged/suspended/notified, geo absent', async () => {
    const geoLocator = { locate: async () => { throw new Error('geo down'); } };
    const { guard, mailer, suspended } = makeGuard({ geoLocator });
    const r = await guard.reportSuspicious(user, 'role-escalation', undefined,
      { authorized: true, ip: '203.0.113.9', sensitive: true });
    expect(r.suspended).toBe(true);
    expect(r.case?.incidents[0].geo).toBeUndefined();
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
  });

  test('geo locator slow: timeout bounds it, still flagged, geo absent', async () => {
    const geoLocator = {
      locate: async () => {
        await new Promise((res) => setTimeout(res, 60));
        return { country: 'US', city: 'Slowville' };
      },
    };
    const { guard, suspended } = makeGuard({ geoLocator, geoTimeoutMs: 5 });
    const started = Date.now();
    const r = await guard.reportSuspicious(user, 'role-escalation', undefined,
      { authorized: true, ip: '203.0.113.9', sensitive: true });
    expect(Date.now() - started).toBeLessThan(60);
    expect(r.suspended).toBe(true);
    expect(r.case?.incidents[0].geo).toBeUndefined();
    expect(suspended.length).toBe(1);
  });

  test('circular/BigInt evidence: defensively cloned, still flagged', async () => {
    const { guard, suspended } = makeGuard();
    const evidence: Record<string, unknown> = { amount: 10n, fn: () => 1 };
    evidence.self = evidence;
    const r = await guard.reportSuspicious(user, 'forged-token', evidence, AUTH);
    expect(r.suspended).toBe(true);
    expect(suspended.length).toBe(1);
    expect(r.case?.incidents[0].evidence?.self).toBe('[circular]');
    expect(r.case?.incidents[0].evidence?.amount).toBe('10n');
    // Stored case is readable (store clone did not choke either).
    expect((await guard.status('u1'))?.incidents[0].evidence?.amount).toBe('10n');
  });

  test('suspend callback throws: stays suspended, obligation recorded, retryPending discharges', async () => {
    let attempts = 0;
    const { guard, mailer } = makeGuard({
      suspend: async () => { attempts++; if (attempts === 1) throw new Error('authority down'); },
    });
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r.suspended).toBe(true);
    expect((await guard.checkAccess(user)).allowed).toBe(false);
    expect(r.case?.pendingSuspend?.attempts).toBe(1);
    expect(mailer.sent.length).toBe(1); // notify still ran
    expect((await guard.auditFor('u1')).map((a) => a.type)).toContain('suspend-failed');
    const retried = await guard.retryPending('u1');
    expect(attempts).toBe(2);
    expect(retried.pendingSuspend).toBeUndefined();
    expect((await guard.auditFor('u1')).map((a) => a.type)).toContain('suspend-succeeded');
  });

  test('suspend obligation retries on next authorized report, no duplicate mail', async () => {
    let attempts = 0;
    const { guard, mailer } = makeGuard({
      suspend: async () => { attempts++; if (attempts === 1) throw new Error('authority down'); },
    });
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    const r = await guard.reportSuspicious(user, 'alg-confusion', undefined, AUTH);
    expect(attempts).toBe(2);
    expect(r.case?.pendingSuspend).toBeUndefined();
    expect(mailer.sent.length).toBe(1);
  });

  test('throwing hooks never block suspend/notify', async () => {
    const { guard, mailer, suspended } = makeGuard({
      hooks: {
        onTransition: () => { throw new Error('hook boom'); },
        onFlag: () => { throw new Error('flag hook boom'); },
      },
    });
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r.suspended).toBe(true);
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
  });

  test('mailer throws: cop still reached, notify obligation recorded and retryable', async () => {
    const cop = new RecordingCop();
    let mailAttempts = 0;
    const mailer = {
      sent: [] as { to: string; subject: string; body: string }[],
      async send(msg: { to: string; subject: string; body: string }) {
        mailAttempts++;
        if (mailAttempts === 1) throw new Error('smtp down');
        this.sent.push(msg);
      },
    };
    const { guard } = makeGuard({ cop, copThreshold: 1, mailer });
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r.suspended).toBe(true);
    expect(r.copCalled).toBe(true);
    expect(cop.calls.length).toBe(1);
    expect(r.case?.state).toBe('flagged');
    expect(r.case?.pendingNotify?.kind).toBe('mailer-error');
    expect((await guard.auditFor('u1')).map((a) => a.type)).toContain('notify-failed');
    const retried = await guard.retryPending('u1');
    expect(mailAttempts).toBe(2);
    expect(retried.state).toBe('notified');
    expect(retried.pendingNotify).toBeUndefined();
    expect(cop.calls.length).toBe(1);
  });

  test('service sus with no pager: audit records paging failed, obligation pending', async () => {
    const { guard, suspended } = makeGuard();
    const r = await guard.reportSuspicious({ kind: 'service', id: 'svc2' }, 'role-escalation', undefined, AUTH);
    expect(r.suspended).toBe(true);
    expect(r.case?.state).toBe('flagged');
    expect(r.case?.pendingNotify?.kind).toBe('no-pager');
    expect(suspended.length).toBe(1);
    expect((await guard.auditFor('svc2')).map((a) => a.type)).toContain('paging-failed');
  });

  test('stale explanation: new incident during review invalidates it; fresh one clears', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await guard.submitExplanation('u1', 'first explanation');
    await guard.reportSuspicious(user, 'alg-confusion', undefined, AUTH);
    expect((await guard.status('u1'))?.explanation).toBeUndefined();
    await expect(guard.clearSus('u1', 'admin', 'ok')).rejects.toThrow(/explanation/);
    // Submitting again is possible after invalidation.
    const c = await guard.submitExplanation('u1', 'second explanation covering both');
    expect(c.explanation).toContain('second');
    const cleared = await guard.clearSus('u1', 'admin', 'verified');
    expect(cleared.state).toBe('cleared');
  });

  test('explanation while merely suspect does not satisfy clear after later suspension', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, UNAUTH);
    await guard.submitExplanation('u1', 'was not me');
    const r = await guard.reportSuspicious(user, 'role-escalation', undefined, AUTH);
    expect(r.suspended).toBe(true);
    expect(r.case?.explanation).toBeUndefined();
    await guard.beginReview('u1', 'admin');
    await expect(guard.clearSus('u1', 'admin', 'ok')).rejects.toThrow(/explanation/);
    await guard.submitExplanation('u1', 'fresh explanation');
    expect((await guard.clearSus('u1', 'admin', 'verified')).state).toBe('cleared');
  });

  test('whitespace-only explanation rejected, state unchanged', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await expect(guard.submitExplanation('u1', '   \n\t ')).rejects.toThrow(GuardError);
    expect((await guard.status('u1'))?.state).toBe('notified');
    expect((await guard.status('u1'))?.explanation).toBeUndefined();
  });

  test('explanation text recorded in audit for pattern-spotting', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await guard.submitExplanation('u1', 'my script replayed an old token');
    const rec = (await guard.auditFor('u1')).find((a) => a.type === 'sus-explanation');
    expect(rec?.explanation).toBe('my script replayed an old token');
  });

  test('kind confusion: authorized service offense after unauth user seed pages operator', async () => {
    const operatorPager = new RecordingPager();
    const { guard, mailer } = makeGuard({ operatorPager });
    await guard.reportSuspicious({ kind: 'user', id: 'svc3' }, 'forged-token', undefined, UNAUTH);
    const r = await guard.reportSuspicious({ kind: 'service', id: 'svc3' }, 'role-escalation', undefined, AUTH);
    expect(r.suspended).toBe(true);
    expect(r.case?.principal.kind).toBe('service');
    expect(operatorPager.pages.length).toBe(1);
    expect(mailer.sent.length).toBe(0);
  });

  test('confirmSus from suspect-only runs suspend + notify', async () => {
    const { guard, mailer, suspended } = makeGuard({ threshold: 3 });
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r.suspended).toBe(false); // suspect only, below threshold
    await guard.beginReview('u1', 'admin');
    const confirmed = await guard.confirmSus('u1', 'admin', 'attack confirmed on review');
    expect(confirmed.state).toBe('confirmed');
    expect(confirmed.flags.suspended).toBe(true);
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
    expect((await guard.checkAccess(user)).allowed).toBe(false);
  });

  test('confirmSus with only unauthenticated incidents requires explicit override', async () => {
    const { guard, mailer, suspended } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, UNAUTH);
    await guard.beginReview('u1', 'admin');
    await expect(guard.confirmSus('u1', 'admin', 'confirming')).rejects.toThrow(/override/);
    expect(await guard.isSuspended('u1')).toBe(false);
    expect(suspended.length).toBe(0);
    const confirmed = await guard.confirmSus('u1', 'admin', 'explicit reviewer decision', { override: true });
    expect(confirmed.state).toBe('confirmed');
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
  });

  test('confirmSus on already-suspended/notified case does not re-suspend or re-mail', async () => {
    const { guard, mailer, suspended } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await guard.beginReview('u1', 'admin');
    await guard.confirmSus('u1', 'admin', 'attack confirmed');
    expect(suspended.length).toBe(1);
    expect(mailer.sent.length).toBe(1);
  });

  test('boot validation: NaN/non-finite/<1 thresholds and geo timeout rejected fail-closed', () => {
    expect(() => new Guard({ threshold: NaN })).toThrow(GuardError);
    expect(() => new Guard({ threshold: 0 })).toThrow(/threshold/);
    expect(() => new Guard({ threshold: Infinity })).toThrow(/threshold/);
    expect(() => new Guard({ copThreshold: NaN })).toThrow(/copThreshold/);
    expect(() => new Guard({ copThreshold: -1 })).toThrow(/copThreshold/);
    expect(() => new Guard({ geoTimeoutMs: NaN })).toThrow(/geoTimeoutMs/);
    expect(() => new Guard({ geoTimeoutMs: 0 })).toThrow(/geoTimeoutMs/);
    expect(() => new Guard({ threshold: 1, copThreshold: 1, geoTimeoutMs: 1 })).not.toThrow();
  });

  test('unauthenticated flood is bounded: rollup, capped geo/audit, still not suspended', async () => {
    const geoLocator = new RecordingGeoLocator({ '198.51.100.7': { country: 'NL', city: 'Amsterdam' } });
    const { guard, suspended } = makeGuard({ geoLocator });
    for (let i = 0; i < 300; i++) {
      await guard.reportSuspicious(user, 'forged-token', { i }, { authorized: false, ip: '198.51.100.7', sensitive: true });
    }
    const c = await guard.status('u1');
    expect(c?.flags.suspended).toBe(false);
    expect(suspended.length).toBe(0);
    expect(c?.incidents.length).toBeLessThanOrEqual(10);
    expect(c?.totalIncidents).toBe(300);
    expect(c?.unauthRollup?.count).toBe(290);
    expect(c?.unauthRollup?.actionCounts['forged-token']).toBe(290);
    expect(c?.unauthRollup?.firstAt).toBeDefined();
    expect(c?.unauthRollup?.lastAt).toBeDefined();
    expect((c?.unauthRollup?.sampledEvidence.length ?? 99)).toBeLessThanOrEqual(3);
    expect(c?.geoPicture.length).toBeLessThanOrEqual(50);
    const audit = await guard.auditFor('u1');
    expect(audit.length).toBeLessThan(40);
    // A later authorized offense still suspends normally.
    const r = await guard.reportSuspicious(user, 'role-escalation', undefined, AUTH);
    expect(r.suspended).toBe(true);
  });

  test('unknown action throws GuardError instead of classifying benign', async () => {
    expect(() => classifySignal('token-smuggling' as never)).toThrow(GuardError);
    const { guard } = makeGuard();
    await expect(
      guard.reportSuspicious(user, 'token-smuggling' as never, undefined, AUTH),
    ).rejects.toThrow(GuardError);
    expect(await guard.isSuspended('u1')).toBe(false);
    expect(await guard.status('u1')).toBeNull();
  });

  test('benign report on suspended account reflects current flags', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    const r = await guard.reportSuspicious(user, 'expired-token', undefined, AUTH);
    expect(r.reason).toBe('benign');
    expect(r.suspended).toBe(true);
    expect(r.suspect).toBe(true);
    expect(r.case?.incidents.length).toBe(1); // benign added no incident
  });

  test('re-offense after clear preserves prior resolution summary', async () => {
    const { guard } = makeGuard();
    await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    await guard.submitExplanation('u1', 'oops, my script');
    await guard.clearSus('u1', 'admin', 'explanation verified');
    const r = await guard.reportSuspicious(user, 'forged-token', undefined, AUTH);
    expect(r.case?.incidents.length).toBe(1);
    expect(r.case?.priorResolutions?.length).toBe(1);
    expect(r.case?.priorResolutions?.[0].resolution).toBe('explanation verified');
    expect(r.case?.priorResolutions?.[0].explanation).toBe('oops, my script');
    expect(r.case?.priorResolutions?.[0].reviewer).toBe('admin');
  });
  test('cop throws: obligation pending, retryPending discharges, report does not throw', async () => {
    let copAttempts = 0;
    const cop = { callCop: async () => { copAttempts++; if (copAttempts === 1) throw new Error('cop down'); } };
    const { guard } = makeGuard({ cop, copThreshold: 1 });
    const r = await guard.reportSuspicious({ kind: 'visitor', id: 'v7' }, 'ceremony-abuse', undefined, AUTH);
    expect(r.copCalled).toBe(false);
    expect(r.case?.pendingCop?.attempts).toBe(1);
    expect((await guard.auditFor('v7')).map((a) => a.type)).toContain('cop-failed');
    const retried = await guard.retryPending('v7');
    expect(copAttempts).toBe(2);
    expect(retried.pendingCop).toBeUndefined();
    expect(retried.copCalledAt).toBeDefined();
  });
});

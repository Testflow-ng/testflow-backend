/**
 * Exam integrity — strict mode, focus loss, single attempt and retake grants.
 *
 * Run only when MONGODB_URI_TEST points at a DISPOSABLE database (it is dropped at the end):
 *   MONGODB_URI_TEST=mongodb://127.0.0.1:27019/tf_integrity_test node --test tests/examIntegrity.integration.test.js
 *
 * The rules this file protects:
 *  - Integrity settings are stored, partially updatable, and shown to students;
 *    they are opt-in per exam and work on the Free plan (not plan-gated).
 *  - A single-attempt exam allows one sitting whatever `attemptsAllowed` says,
 *    and a retake grant buys exactly one more, consumed only past the limit.
 *  - Focus-loss events dedupe bursts, never count offline reports, warn in
 *    strict mode, and auto-submit server-side past `maxFocusLoss` — keeping the
 *    ordinary `submitted` status with `autoSubmittedReason: 'focus_loss'`.
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const URI = process.env.MONGODB_URI_TEST;
const skip = URI ? false : 'MONGODB_URI_TEST not set';

process.env.NODE_ENV = 'test';
process.env.TRIAL_DISABLED = 'true';
process.env.RESEND_API_KEY = ''; // tests never send real email
process.env.SMTP_HOST = '';
process.env.ADS_JOBS_ENABLED = 'false';
process.env.CSRF_TOKEN_MODE = 'enforce';
process.env.TENANT_SELF_SIGNUP = 'true';

describe('exam integrity (integration)', { skip }, () => {
  let m; let server; let base;
  const pw = 'Passw0rdTest';
  const uniq = () => crypto.randomBytes(4).toString('hex');
  let n = 0;

  const client = (defaultHeaders = {}) => {
    const jar = {};
    const call = async (method, path, { body, headers } = {}) => {
      n += 1;
      const h = { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.9.${n % 250}.${Math.floor(n / 250)}`, ...defaultHeaders, ...headers };
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      if (cookie) h.Cookie = cookie;
      if (jar.tfo_csrf || jar.tf_csrf) h['X-CSRF-Token'] = jar.tfo_csrf || jar.tf_csrf;
      const res = await fetch(`${base}${path}`, {
        method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
      });
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        const name = pair.slice(0, i);
        const value = pair.slice(i + 1);
        if (!value || /expires=Thu, 01 Jan 1970/i.test(c)) delete jar[name]; else jar[name] = value;
      }
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null, text };
    };
    return { call, jar };
  };

  const registerLogin = async () => {
    const c = client();
    const email = `o${uniq()}@t.test`;
    assert.equal((await c.call('POST', '/api/auth/register', {
      body: { fullName: 'Org Owner', email, password: pw, confirmPassword: pw },
    })).status, 201);
    assert.equal((await c.call('POST', '/api/auth/login', { body: { email, password: pw } })).status, 200);
    return c;
  };

  const mkOrg = async (c) => {
    const created = await c.call('POST', '/api/v1/everybody/organizations', { body: { name: `Academy ${uniq()}` } });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    return { id: created.json.organization.id, slug: created.json.organization.slug };
  };

  /** A published one-question exam on the Free plan, plus a registered student. */
  const setup = async (examOver = {}) => {
    const c = await registerLogin();
    const org = await mkOrg(c);
    const created = await c.call('POST', `/api/v1/everybody/organizations/${org.id}/exams`, {
      body: { title: `Paper ${uniq()}`, durationMinutes: 30, ...examOver },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const exam = created.json.exam;
    const q = await c.call('POST', `/api/v1/everybody/organizations/${org.id}/questions`, {
      body: { stem: 'Which number is prime?', options: ['2', '4'], correctIndex: 0, examId: exam.id },
    });
    assert.equal(q.status, 201, JSON.stringify(q.json));
    assert.equal((await c.call('POST', `/api/v1/everybody/organizations/${org.id}/exams/${exam.id}/publish`)).status, 200);

    const t = client({ 'X-Tenant-Host': `${org.slug}.testflow.com.ng` });
    const email = `s${uniq()}@t.test`;
    assert.equal((await t.call('POST', '/api/v1/public/auth/register', {
      body: { fullName: 'Site Student', email, password: pw },
    })).status, 201);
    return { c, org, exam, t, email };
  };

  const start = (t, examId) => t.call('POST', `/api/v1/public/exams/${examId}/start`, { body: {} });
  const event = (t, attemptId, body) =>
    t.call('POST', `/api/v1/public/attempts/${attemptId}/integrity-events`, { body });
  const studentMembershipId = async (c, orgId) => {
    const students = await c.call('GET', `/api/v1/everybody/organizations/${orgId}/students`);
    assert.equal(students.status, 200);
    return students.json.items[0].id;
  };

  before(async () => {
    const mongoose = (await import('mongoose')).default;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    m = { mongoose };
    await Promise.all(Object.values(mongoose.models).map((mod) => mod.init()));
    const { seedPlans } = await import('../src/scripts/seed-plans.js');
    await seedPlans();
    const app = (await import('../src/app.js')).default;
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    await new Promise((r) => server.close(r));
    await m.mongoose.connection.dropDatabase();
    await m.mongoose.disconnect();
  });

  it('settings are stored on Free, partially updatable, validated and shown to students', async () => {
    const { c, org, exam, t } = await setup({
      attemptsAllowed: 5,
      integrity: { strictMode: true, maxFocusLoss: 2, focusLossAction: 'warn', singleAttempt: true },
    });
    assert.deepEqual(exam.integrity, {
      strictMode: true, disableCopy: true, maxFocusLoss: 2,
      focusLossAction: 'warn', singleAttempt: true, allowRetakes: false,
    });
    assert.equal(exam.effectiveAttemptsAllowed, 1, 'single attempt caps attemptsAllowed 5');

    const bad = await c.call('PATCH', `/api/v1/everybody/organizations/${org.id}/exams/${exam.id}`, {
      body: { integrity: { maxFocusLoss: 21 } },
    });
    assert.equal(bad.status, 422);

    // A partial update merges: only strictMode changes, the rest survive.
    const patched = await c.call('PATCH', `/api/v1/everybody/organizations/${org.id}/exams/${exam.id}`, {
      body: { integrity: { strictMode: false } },
    });
    assert.equal(patched.status, 200, JSON.stringify(patched.json));
    assert.equal(patched.json.exam.integrity.strictMode, false);
    assert.equal(patched.json.exam.integrity.maxFocusLoss, 2);
    assert.equal(patched.json.exam.integrity.focusLossAction, 'warn');

    const list = await t.call('GET', '/api/v1/public/exams');
    assert.equal(list.status, 200);
    assert.equal(list.json.items[0].integrity.singleAttempt, true);
    assert.equal(list.json.items[0].effectiveAttemptsAllowed, 1);

    const started = await start(t, exam.id);
    assert.equal(started.status, 201, JSON.stringify(started.json));
    assert.equal(started.json.attempt.integrity.maxFocusLoss, 2);
    assert.equal(started.json.attempt.focusLossCount, 0);
  });

  it('single attempt locks the second sitting until a retake grant is spent', async () => {
    const { c, org, exam, t } = await setup({
      attemptsAllowed: 5,
      integrity: { singleAttempt: true, allowRetakes: false },
    });
    const first = await start(t, exam.id);
    assert.equal(first.status, 201);
    assert.equal((await t.call('POST', `/api/v1/public/attempts/${first.json.attempt.id}/submit`, { body: {} })).status, 200);

    const locked = await start(t, exam.id);
    assert.equal(locked.status, 409);
    assert.equal(locked.json.error.code, 'ATTEMPTS_EXHAUSTED');
    assert.equal(locked.json.error.details.attemptsAllowed, 1);

    const studentId = await studentMembershipId(c, org.id);
    const grant = await c.call('POST', `/api/v1/everybody/organizations/${org.id}/exams/${exam.id}/retake-grants`, {
      body: { studentId, reason: 'Connection dropped' },
    });
    assert.equal(grant.status, 201, JSON.stringify(grant.json));
    assert.equal(grant.json.grant.usedAt, null);
    assert.equal(grant.json.grant.reason, 'Connection dropped');

    const second = await start(t, exam.id);
    assert.equal(second.status, 201, JSON.stringify(second.json));
    assert.notEqual(second.json.attempt.id, first.json.attempt.id);
    assert.equal((await t.call('POST', `/api/v1/public/attempts/${second.json.attempt.id}/submit`, { body: {} })).status, 200);

    // The grant bought exactly one sitting.
    assert.equal((await start(t, exam.id)).status, 409);

    const { OrgRetakeGrant } = await import('../src/models/OrgRetakeGrant.js');
    const spent = await OrgRetakeGrant.findById(grant.json.grant.id).lean();
    assert.ok(spent.usedAt, 'grant is marked used');
    const { OrgAttempt } = await import('../src/models/OrgAttempt.js');
    const retake = await OrgAttempt.findById(second.json.attempt.id).lean();
    assert.equal(String(retake.retakeGrant), grant.json.grant.id);
    assert.equal(retake.attemptNumber, 2);
  });

  it('a grant given early is not consumed until the limit is reached, and strangers cannot grant', async () => {
    const { c, org, exam, t } = await setup({ attemptsAllowed: 2 });
    const studentId = await studentMembershipId(c, org.id);
    const grant = await c.call('POST', `/api/v1/everybody/organizations/${org.id}/exams/${exam.id}/retake-grants`, {
      body: { studentId },
    });
    assert.equal(grant.status, 201);

    for (let sitting = 0; sitting < 2; sitting += 1) {
      const started = await start(t, exam.id);
      assert.equal(started.status, 201);
      await t.call('POST', `/api/v1/public/attempts/${started.json.attempt.id}/submit`, { body: {} });
    }
    const { OrgRetakeGrant } = await import('../src/models/OrgRetakeGrant.js');
    assert.equal((await OrgRetakeGrant.findById(grant.json.grant.id).lean()).usedAt, null,
      'the two allowed sittings did not touch the grant');

    const third = await start(t, exam.id);
    assert.equal(third.status, 201, 'the grant covers the third sitting');
    await t.call('POST', `/api/v1/public/attempts/${third.json.attempt.id}/submit`, { body: {} });
    assert.equal((await start(t, exam.id)).status, 409);

    const unknownStudent = await c.call('POST', `/api/v1/everybody/organizations/${org.id}/exams/${exam.id}/retake-grants`, {
      body: { studentId: '507f1f77bcf86cd799439011' },
    });
    assert.equal(unknownStudent.status, 404);

    const stranger = await registerLogin();
    const crossOrg = await stranger.call('POST', `/api/v1/everybody/organizations/${org.id}/exams/${exam.id}/retake-grants`, {
      body: { studentId },
    });
    assert.equal(crossOrg.status, 404, 'another organisation cannot grant on this exam');
  });

  it('focus loss warns, dedupes, forgives offline, then auto-submits past the limit', async () => {
    const { c, org, exam, t } = await setup({
      integrity: { strictMode: true, maxFocusLoss: 1, focusLossAction: 'auto_submit' },
    });
    const started = await start(t, exam.id);
    const attempt = started.json.attempt;
    await t.call('PATCH', `/api/v1/public/attempts/${attempt.id}/answers`, {
      body: { questionId: attempt.questions[0].id, selectedIndex: 0 },
    });

    const first = await event(t, attempt.id, { type: 'visibility_hidden' });
    assert.equal(first.status, 200, JSON.stringify(first.json));
    assert.equal(first.json.action, 'warning');
    assert.equal(first.json.focusLossCount, 1);
    assert.equal(first.json.maxFocusLoss, 1);
    assert.equal(first.json.remainingFocusLoss, 0);

    const burst = await event(t, attempt.id, { type: 'visibility_hidden' });
    assert.equal(burst.json.deduped, true);
    assert.equal(burst.json.focusLossCount, 1, 'a burst is one loss, not two');

    const offline = await event(t, attempt.id, { type: 'pagehide', offline: true });
    assert.equal(offline.json.action, 'logged');
    assert.equal(offline.json.counted, false);
    assert.equal(offline.json.focusLossCount, 1, 'offline reports never count');

    const badType = await event(t, attempt.id, { type: 'webcam_look_away' });
    assert.equal(badType.status, 422);

    const past = await event(t, attempt.id, { type: 'window_blur' });
    assert.equal(past.status, 200, JSON.stringify(past.json));
    assert.equal(past.json.action, 'auto_submitted');
    assert.equal(past.json.focusLossCount, 2);
    assert.equal(past.json.result.status, 'submitted', 'no separate auto_submitted status');
    assert.equal(past.json.result.autoSubmittedReason, 'focus_loss');
    assert.equal(past.json.result.focusLossCount, 2);
    assert.equal(past.json.result.scorePercent, 100, 'the paper is marked as it stood');

    // A queued event after the auto-submit gets the same answer, not an error.
    const queued = await event(t, attempt.id, { type: 'back_navigation' });
    assert.equal(queued.status, 200);
    assert.equal(queued.json.action, 'auto_submitted');

    const result = await t.call('GET', `/api/v1/public/results/${attempt.id}`);
    assert.equal(result.json.focusLossCount, 2);
    assert.equal(result.json.autoSubmittedReason, 'focus_loss');

    const results = await c.call('GET', `/api/v1/everybody/organizations/${org.id}/exams/${exam.id}/results`);
    assert.equal(results.json.items[0].focusLossCount, 2);
    assert.equal(results.json.items[0].autoSubmittedReason, 'focus_loss');
    assert.equal(results.json.summary.attempts, 1, 'auto-submitted papers still count as results');

    const detail = await c.call('GET', `/api/v1/everybody/organizations/${org.id}/attempts/${attempt.id}`);
    assert.equal(detail.json.attempt.focusLossEvents.length, 3, 'deduped burst is not logged');
    assert.equal(detail.json.attempt.integrity.strictMode, true);
  });

  it('warn action and non-strict mode never end the paper', async () => {
    const warnSetup = await setup({
      integrity: { strictMode: true, maxFocusLoss: 0, focusLossAction: 'warn' },
    });
    const warnStart = await start(warnSetup.t, warnSetup.exam.id);
    const warned = await event(warnSetup.t, warnStart.json.attempt.id, { type: 'window_blur' });
    assert.equal(warned.json.action, 'warning');
    assert.equal(warned.json.focusLossCount, 1);
    const warnSubmit = await warnSetup.t.call(
      'POST', `/api/v1/public/attempts/${warnStart.json.attempt.id}/submit`, { body: {} },
    );
    assert.equal(warnSubmit.status, 200);
    assert.equal(warnSubmit.json.result.autoSubmittedReason, null);
    assert.equal(warnSubmit.json.result.focusLossCount, 1);

    const laxSetup = await setup({ integrity: { strictMode: false, maxFocusLoss: 0 } });
    const laxStart = await start(laxSetup.t, laxSetup.exam.id);
    const logged = await event(laxSetup.t, laxStart.json.attempt.id, { type: 'visibility_hidden' });
    assert.equal(logged.json.action, 'logged');
    assert.equal(logged.json.focusLossCount, 1, 'counted for the record, not enforced');
    const laxSubmit = await laxSetup.t.call(
      'POST', `/api/v1/public/attempts/${laxStart.json.attempt.id}/submit`, { body: {} },
    );
    assert.equal(laxSubmit.status, 200);
    assert.equal(laxSubmit.json.result.autoSubmittedReason, null);
  });

  it('editing the exam mid-sitting does not change the rules of a paper already started', async () => {
    const { c, org, exam, t } = await setup({
      integrity: { strictMode: true, maxFocusLoss: 0, focusLossAction: 'auto_submit' },
    });
    const started = await start(t, exam.id);
    await c.call('PATCH', `/api/v1/everybody/organizations/${org.id}/exams/${exam.id}`, {
      body: { integrity: { strictMode: false, maxFocusLoss: 20 } },
    });
    const out = await event(t, started.json.attempt.id, { type: 'window_blur' });
    assert.equal(out.json.action, 'auto_submitted', 'the snapshot at start governs the sitting');
    assert.equal(out.json.maxFocusLoss, 0);
  });

  it('enabling strict mode after a paper auto-started escalates the resumed sitting', async () => {
    // The sitting page auto-starts on open, so a student can hold an
    // in-progress paper snapshotted before the organiser turned strict mode
    // on. Resuming it must adopt strict mode, or it never reaches the page.
    const { c, org, exam, t } = await setup({ integrity: { strictMode: false } });
    const started = await start(t, exam.id);
    assert.equal(started.json.attempt.integrity.strictMode, false);
    await t.call('PATCH', `/api/v1/public/attempts/${started.json.attempt.id}/answers`, {
      body: { questionId: started.json.attempt.questions[0].id, selectedIndex: 0 },
    });

    const patched = await c.call('PATCH', `/api/v1/everybody/organizations/${org.id}/exams/${exam.id}`, {
      body: { integrity: { strictMode: true, disableCopy: true, maxFocusLoss: 0, focusLossAction: 'auto_submit' } },
    });
    assert.equal(patched.json.exam.integrity.strictMode, true);

    const resumed = await start(t, exam.id);
    assert.equal(resumed.status, 201, JSON.stringify(resumed.json));
    assert.equal(resumed.json.attempt.id, started.json.attempt.id, 'same paper resumed');
    assert.equal(resumed.json.attempt.integrity.strictMode, true, 'strict mode reaches the sitting view');
    assert.equal(resumed.json.attempt.integrity.disableCopy, true);
    assert.equal(resumed.json.attempt.integrity.maxFocusLoss, 0);

    const out = await event(t, resumed.json.attempt.id, { type: 'window_blur' });
    assert.equal(out.json.action, 'auto_submitted', 'focus loss is enforced on the escalated paper');
  });
});

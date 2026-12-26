/**
 * Exam integrity rules (unit): settings defaults and merging, the effective
 * attempt limit, the focus-loss decision, validators and model defaults.
 * The sitting flow itself is covered in examIntegrity.integration.test.js.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULT_INTEGRITY,
  effectiveAttemptsAllowed,
  evaluateFocusLoss,
  normalizeIntegrity,
} from '../src/config/examIntegrity.js';
import { orgExamCreateSchema, orgExamUpdateSchema, orgRetakeGrantSchema } from '../src/validators/everybody.schema.js';
import { tenantIntegrityEventSchema } from '../src/validators/tenant.schema.js';
import { OrgExam } from '../src/models/OrgExam.js';
import { OrgAttempt } from '../src/models/OrgAttempt.js';
import { OrgRetakeGrant } from '../src/models/OrgRetakeGrant.js';

const oid = '507f1f77bcf86cd799439011';
const strict = (over = {}) => ({ ...DEFAULT_INTEGRITY, strictMode: true, ...over });

describe('integrity settings (unit)', () => {
  it('defaults keep an existing exam exactly as it behaved before', () => {
    assert.deepEqual(normalizeIntegrity(), {
      strictMode: false,
      disableCopy: true,
      maxFocusLoss: 3,
      focusLossAction: 'auto_submit',
      singleAttempt: false,
      allowRetakes: false,
    });
    assert.deepEqual(normalizeIntegrity(undefined), { ...DEFAULT_INTEGRITY });
  });

  it('a partial update merges over the current settings instead of resetting them', () => {
    const current = strict({ maxFocusLoss: 5, focusLossAction: 'warn', singleAttempt: true });
    const merged = normalizeIntegrity({ strictMode: false }, current);
    assert.equal(merged.strictMode, false);
    assert.equal(merged.maxFocusLoss, 5);
    assert.equal(merged.focusLossAction, 'warn');
    assert.equal(merged.singleAttempt, true);
  });

  it('a Mongoose subdocument keeps its settings instead of resetting to defaults', () => {
    // The sitting view and focus-loss evaluation pass attempt.integrity,
    // a subdocument. Spreading it copies internals, not fields.
    const attempt = new OrgAttempt({
      organization: oid, exam: oid, student: oid, endsAt: new Date(Date.now() + 60_000),
      integrity: strict({ maxFocusLoss: 2, focusLossAction: 'warn', singleAttempt: true }),
    });
    assert.deepEqual(normalizeIntegrity(attempt.integrity), {
      strictMode: true, disableCopy: true, maxFocusLoss: 2,
      focusLossAction: 'warn', singleAttempt: true, allowRetakes: false,
    });
  });

  it('unknown keys are dropped and out-of-range values are clamped', () => {
    const out = normalizeIntegrity({ maxFocusLoss: 99, focusLossAction: 'expel', webcam: true });
    assert.equal(out.maxFocusLoss, 20);
    assert.equal(out.focusLossAction, 'auto_submit');
    assert.equal('webcam' in out, false);
    assert.equal(normalizeIntegrity({ maxFocusLoss: 0 }).maxFocusLoss, 0);
  });

  it('model defaults carry the same settings on the exam and the attempt snapshot', async () => {
    const exam = new OrgExam({ organization: oid, title: 'Paper', durationMinutes: 30 });
    assert.deepEqual(exam.integrity.toObject(), { ...DEFAULT_INTEGRITY });
    await exam.validate();

    const attempt = new OrgAttempt({
      organization: oid, exam: oid, student: oid, endsAt: new Date(Date.now() + 60_000),
    });
    assert.deepEqual(attempt.integrity.toObject(), { ...DEFAULT_INTEGRITY });
    assert.equal(attempt.focusLossCount, 0);
    assert.deepEqual(attempt.focusLossEvents.toObject(), []);
    assert.equal(attempt.autoSubmittedReason, null);
    assert.equal(attempt.retakeGrant, null);
    assert.equal(attempt.status, 'in_progress');
    await attempt.validate();
  });

  it('the model refuses a maxFocusLoss outside 0-20 and an unknown event type', async () => {
    const exam = new OrgExam({
      organization: oid, title: 'Paper', durationMinutes: 30, integrity: { maxFocusLoss: 21 },
    });
    await assert.rejects(exam.validate(), /maxFocusLoss/);

    const attempt = new OrgAttempt({
      organization: oid, exam: oid, student: oid, endsAt: new Date(),
      focusLossEvents: [{ type: 'webcam_look_away', at: new Date() }],
    });
    await assert.rejects(attempt.validate(), /focusLossEvents/);
  });

  it('a retake grant needs its organisation, exam, student and granter', async () => {
    await assert.rejects(new OrgRetakeGrant({}).validate());
    const grant = new OrgRetakeGrant({ organization: oid, exam: oid, student: oid, grantedBy: oid });
    await grant.validate();
    assert.equal(grant.usedAt, null);
    assert.equal(grant.reason, '');
  });
});

describe('effective attempts (unit)', () => {
  it('attemptsAllowed governs a normal exam', () => {
    assert.equal(effectiveAttemptsAllowed({ attemptsAllowed: 3 }), 3);
    assert.equal(effectiveAttemptsAllowed({}), 1);
    assert.equal(effectiveAttemptsAllowed({ attemptsAllowed: 3, integrity: { allowRetakes: true } }), 3);
  });

  it('singleAttempt without allowRetakes caps the exam at one sitting', () => {
    const exam = { attemptsAllowed: 5, integrity: { singleAttempt: true, allowRetakes: false } };
    assert.equal(effectiveAttemptsAllowed(exam), 1);
  });

  it('singleAttempt with allowRetakes falls back to attemptsAllowed', () => {
    const exam = { attemptsAllowed: 5, integrity: { singleAttempt: true, allowRetakes: true } };
    assert.equal(effectiveAttemptsAllowed(exam), 5);
  });

  it('each retake grant adds one sitting on top of the cap', () => {
    const exam = { attemptsAllowed: 5, integrity: { singleAttempt: true } };
    assert.equal(effectiveAttemptsAllowed(exam, 2), 3);
    assert.equal(effectiveAttemptsAllowed({ attemptsAllowed: 2 }, 1), 3);
  });
});

describe('focus-loss decision (unit)', () => {
  const at = (ms) => new Date(1_700_000_000_000 + ms);

  it('outside strict mode an event is logged and counted, never enforced', () => {
    const out = evaluateFocusLoss({
      integrity: { ...DEFAULT_INTEGRITY, maxFocusLoss: 0 },
      focusLossCount: 4, type: 'window_blur', now: at(0),
    });
    assert.equal(out.action, 'logged');
    assert.equal(out.counted, true);
    assert.equal(out.focusLossCount, 5);
  });

  it('strict mode warns on each counted loss up to the limit', () => {
    const out = evaluateFocusLoss({
      integrity: strict({ maxFocusLoss: 3 }), focusLossCount: 2, type: 'visibility_hidden', now: at(0),
    });
    assert.equal(out.action, 'warning');
    assert.equal(out.focusLossCount, 3);
    assert.equal(out.remainingFocusLoss, 0);
  });

  it('passing the limit auto-submits: maxFocusLoss 3 tolerates three, acts on the fourth', () => {
    const out = evaluateFocusLoss({
      integrity: strict({ maxFocusLoss: 3 }), focusLossCount: 3, type: 'pagehide', now: at(0),
    });
    assert.equal(out.action, 'auto_submitted');
    assert.equal(out.focusLossCount, 4);
    assert.equal(out.maxFocusLoss, 3);
  });

  it('maxFocusLoss 0 auto-submits on the first counted loss', () => {
    const out = evaluateFocusLoss({
      integrity: strict({ maxFocusLoss: 0 }), focusLossCount: 0, type: 'back_navigation', now: at(0),
    });
    assert.equal(out.action, 'auto_submitted');
  });

  it('the warn action keeps warning past the limit instead of submitting', () => {
    const out = evaluateFocusLoss({
      integrity: strict({ maxFocusLoss: 1, focusLossAction: 'warn' }),
      focusLossCount: 5, type: 'window_blur', now: at(0),
    });
    assert.equal(out.action, 'warning');
    assert.equal(out.focusLossCount, 6);
  });

  it('an offline event is logged but never counted (grace)', () => {
    const out = evaluateFocusLoss({
      integrity: strict({ maxFocusLoss: 0 }), focusLossCount: 0,
      type: 'visibility_hidden', offline: true, now: at(0),
    });
    assert.equal(out.action, 'logged');
    assert.equal(out.counted, false);
    assert.equal(out.focusLossCount, 0);
  });

  it('a same-type burst within two seconds dedupes; a later or different event counts', () => {
    const events = [{ type: 'visibility_hidden', at: at(0), offline: false }];
    const burst = evaluateFocusLoss({
      integrity: strict(), focusLossCount: 1, events, type: 'visibility_hidden', now: at(1_500),
    });
    assert.equal(burst.deduped, true);
    assert.equal(burst.counted, false);
    assert.equal(burst.focusLossCount, 1);

    const later = evaluateFocusLoss({
      integrity: strict(), focusLossCount: 1, events, type: 'visibility_hidden', now: at(2_000),
    });
    assert.equal(later.deduped, false);
    assert.equal(later.focusLossCount, 2);

    const different = evaluateFocusLoss({
      integrity: strict(), focusLossCount: 1, events, type: 'window_blur', now: at(500),
    });
    assert.equal(different.deduped, false);
    assert.equal(different.focusLossCount, 2);
  });

  it('a queued offline event does not dedupe a real loss moments later', () => {
    const events = [{ type: 'window_blur', at: at(0), offline: true }];
    const out = evaluateFocusLoss({
      integrity: strict(), focusLossCount: 0, events, type: 'window_blur', now: at(500),
    });
    assert.equal(out.deduped, false);
    assert.equal(out.counted, true);
  });
});

describe('integrity validators (unit)', () => {
  it('exam create/update accept integrity settings and reject bad ones', () => {
    const create = (integrity) => orgExamCreateSchema.safeParse({
      params: { organizationId: oid },
      body: { title: 'Paper', durationMinutes: 30, integrity },
    });
    assert.equal(create({ strictMode: true, maxFocusLoss: 0, focusLossAction: 'warn' }).success, true);
    assert.equal(create({}).success, true);
    assert.equal(create(undefined).success, true);
    assert.equal(create({ maxFocusLoss: 21 }).success, false);
    assert.equal(create({ maxFocusLoss: -1 }).success, false);
    assert.equal(create({ maxFocusLoss: 1.5 }).success, false);
    assert.equal(create({ focusLossAction: 'expel' }).success, false);
    assert.equal(create({ strictMode: 'yes' }).success, false);
    assert.equal(create({ webcam: true }).success, false, 'a typo in a setting is refused, not dropped');

    const update = orgExamUpdateSchema.safeParse({
      params: { organizationId: oid, examId: oid },
      body: { integrity: { singleAttempt: true, allowRetakes: false } },
    });
    assert.equal(update.success, true);
  });

  it('the integrity-event schema takes a known type and defaults offline to false', () => {
    const ok = tenantIntegrityEventSchema.safeParse({
      params: { attemptId: oid }, body: { type: 'visibility_hidden' },
    });
    assert.equal(ok.success, true);
    assert.equal(ok.data.body.offline, false);
    assert.equal(tenantIntegrityEventSchema.safeParse({
      params: { attemptId: oid }, body: { type: 'webcam_look_away' },
    }).success, false);
    assert.equal(tenantIntegrityEventSchema.safeParse({
      params: { attemptId: oid }, body: { type: 'pagehide', at: '2026-01-01T00:00:00Z' },
    }).success, false, 'the client clock is not accepted');
  });

  it('the retake-grant schema needs a student id and caps the reason', () => {
    const grant = (body) => orgRetakeGrantSchema.safeParse({
      params: { organizationId: oid, examId: oid }, body,
    });
    assert.equal(grant({ studentId: oid }).success, true);
    assert.equal(grant({ studentId: oid, reason: 'Connection dropped' }).success, true);
    assert.equal(grant({}).success, false);
    assert.equal(grant({ studentId: 'not-an-id' }).success, false);
    assert.equal(grant({ studentId: oid, reason: 'x'.repeat(501) }).success, false);
  });
});

import { OrgAttempt } from '../models/OrgAttempt.js';
import { OrgExam } from '../models/OrgExam.js';
import { OrgPayment } from '../models/OrgPayment.js';
import { OrgQuestion } from '../models/OrgQuestion.js';
import { OrgRetakeGrant } from '../models/OrgRetakeGrant.js';
import { effectiveAttemptsAllowed, evaluateFocusLoss, normalizeIntegrity } from '../config/examIntegrity.js';
import { AppError } from '../utils/AppError.js';
import { shuffle } from '../utils/shuffle.js';
import { mediaSnapshot, shuffleGrouped } from '../utils/questionGroups.js';
import { entitlementsFor, requireWritableSubscription } from './entitlements.js';
import { assertFeature } from './orgContent.service.js';
import { accessCodeMatches, examHasAccessCode, hashAccessCode } from '../utils/accessCode.js';
import { RateLimitHit } from '../models/RateLimitHit.js';

/**
 * Taking an organisation's exam on its own tenant site.
 *
 * The server owns the clock: `endsAt` is written at start (for a live exam it is the same for
 * everyone), and every read, answer and submit checks it. A paper is marked exactly once. The
 * attempt keeps its own snapshot of the questions, so an edit to the bank after the sitting can
 * never move a past score or rewrite its corrections.
 *
 * What a student may see afterwards is decided by the exam's `showCorrections` setting, read at
 * request time; `hidden` never returns a score, in the submit response as well as in the result
 * endpoints.
 *
 * Integrity settings are snapshotted onto the attempt at start, like the marking rules, so the
 * rules a paper is sat under cannot change mid-sitting. They are opt-in per exam and not
 * plan-gated. A focus-loss auto-submit keeps the ordinary `submitted` status and records
 * `autoSubmittedReason: 'focus_loss'`, so result counts never need a second status.
 */

const LIVE_LATE_JOIN_MS = 10 * 60 * 1000;
const LIVE_CORRECTIONS_GRACE_MS = 10 * 60 * 1000;

const nowMs = () => Date.now();

const isExpired = (attempt) => new Date(attempt.endsAt).getTime() <= nowMs();

const remainingSeconds = (attempt) =>
  Math.max(0, Math.floor((new Date(attempt.endsAt).getTime() - nowMs()) / 1000));

const requirePaidAccess = async (org, user, exam) => {
  if (!(exam.priceMinor > 0)) return;
  const policy = exam.paymentPolicy ?? 'per_session';
  if (policy === 'per_session') {
    const paidCount = await OrgPayment.countDocuments({
      organization: org._id,
      student: user._id,
      item: 'exam',
      itemRef: exam._id,
      status: 'paid',
    });
    const completedAttempts = await OrgAttempt.countDocuments({
      organization: org._id,
      exam: exam._id,
      student: user._id,
      status: { $in: ['submitted', 'timed_out'] },
    });
    if (paidCount <= completedAttempts) {
      const error = new AppError(402, 'PAYMENT_REQUIRED', completedAttempts > 0 ? 'Pay for this retake session before you start.' : 'Pay for this exam before you start it.');
      error.details = { examId: String(exam._id), priceMinor: exam.priceMinor, currency: exam.currency ?? 'NGN' };
      throw error;
    }
  } else {
    const paid = await OrgPayment.exists({
      organization: org._id,
      student: user._id,
      item: 'exam',
      itemRef: exam._id,
      status: 'paid',
    });
    if (!paid) {
      const error = new AppError(402, 'PAYMENT_REQUIRED', 'Pay for this exam before you start it.');
      error.details = { examId: String(exam._id), priceMinor: exam.priceMinor, currency: exam.currency ?? 'NGN' };
      throw error;
    }
  }
};

const ACCESS_CODE_WINDOW_MS = 15 * 60_000;
const ACCESS_CODE_MAX_FAILURES = 10;

/**
 * Access-code check with a failure throttle: only wrong codes count, so legitimate
 * refreshes/resumes are never throttled, but online guessing stops at 10 failures
 * per student+exam per 15 minutes. Legacy plaintext codes migrate to the hash on
 * first correct use.
 */
const assertAccessCode = async (exam, provided, user) => {
  if (exam.access !== 'code') return;
  const windowStart = Math.floor(Date.now() / ACCESS_CODE_WINDOW_MS) * ACCESS_CODE_WINDOW_MS;
  const key = `access-code:${user?._id ?? 'anon'}:${exam._id}:${windowStart}`;
  const hits = await RateLimitHit.findOne({ key }).lean().catch(() => null);
  if ((hits?.count ?? 0) >= ACCESS_CODE_MAX_FAILURES) {
    throw new AppError(429, 'RATE_LIMITED', 'Too many wrong access codes. Please wait and try again.');
  }
  if (!examHasAccessCode(exam) || !accessCodeMatches(exam, provided)) {
    await RateLimitHit.findOneAndUpdate(
      { key },
      { $inc: { count: 1 }, $setOnInsert: { expireAt: new Date(windowStart + ACCESS_CODE_WINDOW_MS + 60_000) } },
      { upsert: true },
    ).catch(() => null);
    throw new AppError(403, 'INVALID_ACCESS_CODE', 'That access code is not correct.');
  }
  if (!exam.accessCodeHash && exam.accessCode) {
    await OrgExam.updateOne(
      { _id: exam._id },
      { $set: { accessCodeHash: hashAccessCode(exam.accessCode), accessCode: '' } },
    ).catch(() => null);
  }
};

/** An invited-only exam is for the listed email addresses alone. */
export const isInvited = (exam, user) =>
  exam.access !== 'invited' || (exam.allowedEmails ?? []).includes(String(user.email ?? '').toLowerCase());

const assertInvited = (exam, user) => {
  if (!isInvited(exam, user)) throw new AppError(403, 'NOT_INVITED', 'This exam is only open to students the organisation invited.');
};

/** Live exams only start at their announced time, and late joiners get 10 minutes. */
const assertLiveWindow = (exam) => {
  if (exam.mode !== 'live') return;
  const startsAt = exam.startsAt ? new Date(exam.startsAt).getTime() : null;
  if (!startsAt) throw new AppError(422, 'START_IN_PAST', 'This live exam has no start time.');
  if (nowMs() < startsAt) {
    const error = new AppError(409, 'EXAM_NOT_STARTED', 'This live exam has not started yet.');
    error.details = { startsAt: exam.startsAt };
    throw error;
  }
  if (nowMs() > startsAt + LIVE_LATE_JOIN_MS) {
    throw new AppError(409, 'EXAM_CLOSED', 'This live exam has already started and the join window has closed.');
  }
};

const snapshotQuestions = async (orgId, exam) => {
  const ids = (exam.questionIds ?? []).map(String);
  if (!ids.length) throw new AppError(422, 'NO_QUESTIONS', 'This exam has no questions yet.');
  const rows = await OrgQuestion.find({
    _id: { $in: ids },
    organization: orgId,
    softDeleted: { $ne: true },
  }).lean();
  const byId = new Map(rows.map((row) => [String(row._id), row]));
  const uniqueIds = [...new Set(ids)];
  let paper = uniqueIds.map((id) => byId.get(id)).filter(Boolean);

  if (!paper.length) throw new AppError(422, 'NO_QUESTIONS', 'This exam has no questions yet.');
  if (paper.length !== uniqueIds.length) {
    throw new AppError(422, 'QUESTIONS_MISSING', 'Some questions on this exam are missing. Please tell the organiser.');
  }
  if (exam.shuffleQuestions) paper = shuffleGrouped(paper);

  return paper.map((question) => {
    let options = (question.options ?? []).map((option) => ({
      text: option.text ?? '',
      imageUrl: option.imageUrl ?? null,
    }));
    let correctIndex = question.correctIndex;
    if (exam.shuffleOptions && options.length) {
      const indexed = options.map((option, index) => ({ option, index }));
      const mixed = shuffle(indexed);
      options = mixed.map((entry) => entry.option);
      correctIndex = mixed.findIndex((entry) => entry.index === question.correctIndex);
    }
    const media = mediaSnapshot(question);
    return {
      question: question._id,
      stem: question.stem,
      stemImageUrl: media.stemImageUrl,
      options,
      correctIndex,
      explanation: question.explanation ?? '',
      explanationImageUrl: media.explanationImageUrl,
      passageText: media.passageText,
      passageImageUrl: media.passageImageUrl,
      groupId: media.groupId,
      groupOrder: media.groupOrder,
      topic: question.topic ?? '',
    };
  });
};

const markAttempt = (attempt, submittedAt = new Date()) => {
  const byQuestion = new Map((attempt.answers ?? []).map((answer) => [String(answer.question), answer]));
  let correctCount = 0;
  let wrongCount = 0;
  const answers = (attempt.questions ?? []).map((question) => {
    const answer = byQuestion.get(String(question.question));
    const selectedIndex = answer?.selectedIndex ?? null;
    const correct = selectedIndex !== null && selectedIndex === question.correctIndex;
    if (correct) correctCount += 1;
    else if (selectedIndex !== null) wrongCount += 1;
    return {
      question: question.question,
      selectedIndex,
      correct,
    };
  });

  const total = (attempt.questions ?? []).length;
  const marks = Math.max(0, Number(attempt.marksPerQuestion ?? 1));
  const negative = Math.max(0, Number(attempt.negativeMarking ?? 0));
  const raw = correctCount * marks - wrongCount * negative;
  const max = total * marks;
  attempt.answers = answers;
  attempt.correctCount = correctCount;
  attempt.total = total;
  attempt.scorePercent = max > 0 ? Math.max(0, Math.min(100, Math.round((raw / max) * 100))) : 0;
  attempt.status = submittedAt.getTime() >= new Date(attempt.endsAt).getTime() ? 'timed_out' : 'submitted';
  attempt.submittedAt = submittedAt;
  attempt.timeMinutes = Math.max(1, Math.round((submittedAt.getTime() - new Date(attempt.startedAt).getTime()) / 60000));
  return attempt;
};

/**
 * Mark and close a paper exactly once. The write only lands while the paper
 * is still `in_progress`, so a submit, a timeout and a focus-loss
 * auto-submit racing each other cannot overwrite one another's result (or
 * clear the auto-submit reason); the loser reads back the winner's paper.
 */
const finalize = async (attempt, submittedAt = new Date(), { autoSubmittedReason } = {}) => {
  const reason = autoSubmittedReason ?? attempt.autoSubmittedReason;
  // Claim the paper first by stamping submittedAt while still in_progress.
  // Autosave refuses rows with submittedAt set, so no answer can land after
  // marking starts; then re-read the answers that actually reached the DB.
  const claimed = await OrgAttempt.findOneAndUpdate(
    { _id: attempt._id, status: 'in_progress', $or: [{ submittedAt: null }, { submittedAt: { $exists: false } }] },
    { $set: { submittedAt } },
    { new: true },
  );
  if (!claimed) {
    const current = await OrgAttempt.findById(attempt._id);
    if (!current || current.status !== 'in_progress') return current;
    // A previous finalize claimed but crashed before writing the result: finish it.
    attempt = current;
    submittedAt = new Date(current.submittedAt);
  } else {
    attempt = claimed;
  }
  if (reason) attempt.autoSubmittedReason = reason;
  markAttempt(attempt, submittedAt);
  const { matchedCount } = await OrgAttempt.updateOne(
    { _id: attempt._id, status: 'in_progress', submittedAt },
    {
      $set: {
        answers: attempt.answers,
        correctCount: attempt.correctCount,
        total: attempt.total,
        scorePercent: attempt.scorePercent,
        status: attempt.status,
        submittedAt: attempt.submittedAt,
        timeMinutes: attempt.timeMinutes,
        ...(attempt.autoSubmittedReason ? { autoSubmittedReason: attempt.autoSubmittedReason } : {}),
      },
    },
  );
  if (!matchedCount) return OrgAttempt.findById(attempt._id);
  return attempt;
};

const toSittingView = (attempt) => ({
  id: String(attempt._id),
  examId: String(attempt.exam),
  examTitle: attempt.examTitle,
  status: attempt.status,
  startedAt: attempt.startedAt,
  endsAt: attempt.endsAt,
  remainingSeconds: remainingSeconds(attempt),
  totalQuestions: (attempt.questions ?? []).length,
  // The rules this paper is sat under, so the page can enforce copy/focus behaviour.
  integrity: normalizeIntegrity(attempt.integrity),
  focusLossCount: attempt.focusLossCount ?? 0,
  questions: (attempt.questions ?? []).map((question, index) => ({
    id: String(question.question),
    index,
    stem: question.stem,
    stemImageUrl: question.stemImageUrl ?? null,
    options: (question.options ?? []).map((option) => option.text ?? ''),
    optionImages: (question.options ?? []).map((option) => option.imageUrl ?? null),
    passageText: question.passageText ?? null,
    passageImageUrl: question.passageImageUrl ?? null,
    groupId: question.groupId ?? null,
    groupOrder: question.groupOrder ?? 0,
    topic: question.topic ?? '',
  })),
  // For resuming an in-progress paper: restore the student's current selections without exposing answers/correctness.
  answers: (attempt.answers ?? [])
    .filter((a) => a?.selectedIndex !== null && a?.selectedIndex !== undefined)
    .map((a) => ({ questionId: String(a.question), selectedIndex: a.selectedIndex })),
});

/** Whether the exam is closed, for `after_exam` corrections. Anytime exams close on unpublish. */
const examClosed = (exam) => {
  if (!exam || exam.status !== 'published') return true;
  if (exam.mode !== 'live') return false;
  if (!exam.startsAt) return true;
  return nowMs() >= new Date(exam.startsAt).getTime() + exam.durationMinutes * 60_000 + LIVE_CORRECTIONS_GRACE_MS;
};

const canShowCorrections = (exam) => {
  const setting = exam?.showCorrections ?? 'now';
  if (setting === 'now') return true;
  if (setting === 'after_exam') return examClosed(exam);
  return false;
};

const correctionsFor = (attempt) =>
  (attempt.questions ?? []).map((question) => {
    const answer = (attempt.answers ?? []).find((row) => String(row.question) === String(question.question));
    const selectedIndex = answer?.selectedIndex ?? null;
    return {
      questionId: String(question.question),
      stem: question.stem,
      stemImageUrl: question.stemImageUrl ?? null,
      options: (question.options ?? []).map((option) => option.text ?? ''),
      optionImages: (question.options ?? []).map((option) => option.imageUrl ?? null),
      passageText: question.passageText ?? null,
      passageImageUrl: question.passageImageUrl ?? null,
      groupId: question.groupId ?? null,
      groupOrder: question.groupOrder ?? 0,
      correctIndex: question.correctIndex,
      selectedIndex,
      correct: selectedIndex !== null && selectedIndex === question.correctIndex,
      explanation: question.explanation ?? '',
      explanationImageUrl: question.explanationImageUrl ?? null,
      topic: question.topic ?? '',
    };
  });

/** A result the student is allowed to see. `hidden` carries no score at all. */
const toStudentResult = (attempt, exam) => {
  const base = {
    id: String(attempt._id),
    examId: String(attempt.exam),
    examTitle: attempt.examTitle,
    status: attempt.status,
    submittedAt: attempt.submittedAt,
    // The student's own conduct record: shown even when the score is hidden,
    // because it is what explains an auto-submitted paper.
    focusLossCount: attempt.focusLossCount ?? 0,
    autoSubmittedReason: attempt.autoSubmittedReason ?? null,
  };
  if ((exam?.showCorrections ?? 'now') === 'hidden') return { ...base, hidden: true };

  const corrections = canShowCorrections(exam) ? correctionsFor(attempt) : null;
  return {
    ...base,
    hidden: false,
    scorePercent: attempt.scorePercent,
    correct: attempt.correctCount,
    total: attempt.total,
    timeMinutes: attempt.timeMinutes,
    corrections,
    correctionsAvailable: Boolean(corrections),
  };
};

const toStudentResultRow = (attempt, exam) => {
  const base = {
    id: String(attempt._id),
    examId: String(attempt.exam),
    examTitle: attempt.examTitle,
    status: attempt.status,
    submittedAt: attempt.submittedAt,
    // The student's own conduct record: shown even when the score is hidden,
    // because it is what explains an auto-submitted paper.
    focusLossCount: attempt.focusLossCount ?? 0,
    autoSubmittedReason: attempt.autoSubmittedReason ?? null,
  };
  if ((exam?.showCorrections ?? 'now') === 'hidden') return { ...base, hidden: true };
  return {
    ...base,
    hidden: false,
    scorePercent: attempt.scorePercent,
    correct: attempt.correctCount,
    total: attempt.total,
    timeMinutes: attempt.timeMinutes,
  };
};

const examsByIds = async (orgId, attempts) => {
  const ids = [...new Set(attempts.map((attempt) => String(attempt.exam)))];
  if (!ids.length) return new Map();
  const rows = await OrgExam.find({ _id: { $in: ids }, organization: orgId })
    .select('showCorrections status mode startsAt durationMinutes')
    .lean();
  return new Map(rows.map((row) => [String(row._id), row]));
};

export const startAttempt = async (org, user, examId, { accessCode } = {}) => {
  // Resume first: a student already sitting this paper gets it back without
  // re-running fresh-entry gates (live join window, access code, invite list,
  // payment, subscription). A refresh 11 minutes into a live exam, or after a
  // code change, must not strand the paper while its clock runs. Membership is
  // already checked by the tenant controller; ownership is in the query.
  const existing = await OrgAttempt.findOne({
    organization: org._id,
    exam: examId,
    student: user._id,
    status: 'in_progress',
  });
  if (existing && !isExpired(existing) && !existing.submittedAt) {
    const exam = await OrgExam.findOne({ _id: examId, organization: org._id })
      .select('integrity').lean();
    // Escalation only: a paper started before the organiser switched strict
    // mode on must not resume under the old lax snapshot. Loosening mid-sitting
    // still does not apply.
    const examIntegrity = normalizeIntegrity(exam?.integrity);
    if (examIntegrity.strictMode && !normalizeIntegrity(existing.integrity).strictMode) {
      existing.integrity = examIntegrity;
      await existing.save();
    }
    return { attempt: toSittingView(existing) };
  }
  if (existing) {
    // Expired (or claimed by a crashed finalize): close it before any fresh
    // gate counts attempts/payments, so per-session payment cannot be bypassed
    // by letting a paid paper time out.
    await finalize(existing, new Date(existing.endsAt));
  }

  await requireWritableSubscription(org._id);
  const exam = await OrgExam.findOne({ _id: examId, organization: org._id, status: 'published' })
    .select('+accessCode +accessCodeHash').lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');

  if (exam.mode === 'live') {
    // Studio live_cbt, or the Student Pass perk that let the organiser publish it.
    const ent = await entitlementsFor(org._id);
    if (!ent.liveCbt) {
      const { canUseLiveCbtPerk } = await import('./orgPerks.service.js');
      const { Organization } = await import('../models/Organization.js');
      const fullOrg = org.ownerUser ? org : await Organization.findById(org._id).select('ownerUser').lean();
      if (!(await canUseLiveCbtPerk(fullOrg, exam._id))) assertFeature(ent, 'live_cbt');
    }
    assertLiveWindow(exam);
  }
  assertInvited(exam, user);
  await assertAccessCode(exam, accessCode, user);
  await requirePaidAccess(org, user, exam);

  const count = await OrgAttempt.countDocuments({ organization: org._id, exam: exam._id, student: user._id });

  // A single-attempt exam caps this at one sitting whatever `attemptsAllowed`
  // says (unless retakes are allowed). Past the cap, one unused retake grant
  // buys exactly one more sitting.
  const attemptsAllowed = effectiveAttemptsAllowed(exam);
  const exhausted = () => {
    const error = new AppError(409, 'ATTEMPTS_EXHAUSTED', 'You have used all the attempts for this exam.');
    error.details = { attemptsAllowed, attemptsUsed: count };
    return error;
  };
  const grantFilter = { organization: org._id, exam: exam._id, student: user._id, usedAt: null };
  if (count >= attemptsAllowed && !(await OrgRetakeGrant.exists(grantFilter))) throw exhausted();

  const paper = await snapshotQuestions(org._id, exam);
  const now = new Date();

  let retakeGrant = null;
  if (count >= attemptsAllowed) {
    // Claim the oldest unused grant atomically, so two start requests cannot
    // spend the same grant. Claimed only once the paper is known to exist,
    // and handed back below if the attempt cannot be created.
    retakeGrant = await OrgRetakeGrant.findOneAndUpdate(
      grantFilter,
      { $set: { usedAt: now } },
      { sort: { createdAt: 1 }, new: true },
    );
    if (!retakeGrant) throw exhausted();
  }

  const startsAt = exam.startsAt ? new Date(exam.startsAt) : now;
  const endsAt =
    exam.mode === 'live'
      ? new Date(startsAt.getTime() + exam.durationMinutes * 60_000)
      : new Date(now.getTime() + exam.durationMinutes * 60_000);

  let attempt;
  try {
    attempt = await OrgAttempt.create({
      organization: org._id,
      exam: exam._id,
      student: user._id,
      examTitle: exam.title,
      attemptNumber: count + 1,
      questions: paper,
      answers: paper.map((question) => ({ question: question.question, selectedIndex: null, correct: false })),
      marksPerQuestion: exam.marksPerQuestion ?? 1,
      negativeMarking: exam.negativeMarking ?? 0,
      integrity: normalizeIntegrity(exam.integrity),
      retakeGrant: retakeGrant?._id ?? null,
      startedAt: now,
      endsAt,
    });
  } catch (error) {
    if (retakeGrant) {
      await OrgRetakeGrant.updateOne(
        { _id: retakeGrant._id, usedAt: now },
        { $set: { usedAt: null } },
      ).catch(() => {});
    }
    // Lost a race with a second start request: return the paper the other request created.
    if (error?.code === 11000) {
      const resumed = await OrgAttempt.findOne({
        organization: org._id,
        exam: exam._id,
        student: user._id,
        status: 'in_progress',
      });
      if (resumed) return { attempt: toSittingView(resumed) };
    }
    throw error;
  }

  return { attempt: toSittingView(attempt) };
};

const loadOwnAttempt = async (orgId, userId, attemptId) => {
  const attempt = await OrgAttempt.findOne({ _id: attemptId, organization: orgId, student: userId });
  if (!attempt) throw new AppError(404, 'ATTEMPT_NOT_FOUND', 'That attempt does not exist.');
  return attempt;
};

export const saveAnswer = async (orgId, userId, attemptId, { questionId, selectedIndex }) => {
  const attempt = await loadOwnAttempt(orgId, userId, attemptId);
  if (attempt.status !== 'in_progress' || attempt.submittedAt) {
    throw new AppError(409, 'ATTEMPT_CLOSED', 'This paper has already been submitted.');
  }
  if (isExpired(attempt)) {
    await finalize(attempt, new Date(attempt.endsAt));
    throw new AppError(409, 'EXAM_ENDED', 'Time is up. Your paper has been submitted.');
  }
  const question = attempt.questions.find((row) => String(row.question) === String(questionId));
  if (!question) throw new AppError(422, 'QUESTION_NOT_IN_ATTEMPT', 'That question is not on this paper.');
  if (selectedIndex !== null && selectedIndex !== undefined) {
    if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= question.options.length) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Choose one of the options on this question.');
    }
  }
  // Positional atomic update, guarded by status + clock + finalize claim, so
  // concurrent saves to different questions cannot clobber each other and a
  // save racing submit/timeout is refused instead of acknowledged then lost.
  const guard = {
    _id: attempt._id,
    organization: orgId,
    student: userId,
    status: 'in_progress',
    endsAt: { $gt: new Date() },
    $or: [{ submittedAt: null }, { submittedAt: { $exists: false } }],
  };
  let { matchedCount } = await OrgAttempt.updateOne(
    { ...guard, 'answers.question': question.question },
    { $set: { 'answers.$.selectedIndex': selectedIndex ?? null } },
  );
  if (!matchedCount) {
    // Legacy attempt without a pre-created answer row: push, still guarded.
    ({ matchedCount } = await OrgAttempt.updateOne(
      { ...guard, 'answers.question': { $ne: question.question } },
      { $push: { answers: { question: question.question, selectedIndex: selectedIndex ?? null, correct: false } } },
    ));
  }
  if (!matchedCount) {
    const current = await OrgAttempt.findById(attempt._id).select('status endsAt submittedAt').lean();
    if (current && current.status === 'in_progress' && !current.submittedAt && isExpired(current)) {
      await finalize(attempt, new Date(attempt.endsAt));
      throw new AppError(409, 'EXAM_ENDED', 'Time is up. Your paper has been submitted.');
    }
    throw new AppError(409, 'ATTEMPT_CLOSED', 'This paper has already been submitted.');
  }
  return { ok: true, questionId: String(questionId), selectedIndex: selectedIndex ?? null };
};

export const submitAttempt = async (orgId, userId, attemptId) => {
  let attempt = await loadOwnAttempt(orgId, userId, attemptId);
  const exam = await OrgExam.findOne({ _id: attempt.exam, organization: orgId }).lean();
  if (attempt.status === 'in_progress') {
    attempt = await finalize(attempt, isExpired(attempt) ? new Date(attempt.endsAt) : new Date());
  }
  return { result: toStudentResult(attempt, exam) };
};

/**
 * Record one focus-loss event against a sitting paper and enforce the
 * attempt's snapshotted integrity rules. The decision itself (dedupe,
 * offline grace, threshold) lives in `evaluateFocusLoss`; this writes it
 * atomically against the count it was decided from, so two events arriving
 * together cannot both slip past the threshold, and finalizes the paper
 * server-side when the limit is passed in strict auto-submit mode.
 *
 * Returns `{ focusLossCount, maxFocusLoss, remainingFocusLoss, counted,
 * deduped, action }` where action is `logged`, `warning` or
 * `auto_submitted`; the last also carries the student's `result`.
 */
export const recordIntegrityEvent = async (orgId, userId, attemptId, { type, offline = false } = {}) => {
  for (let tries = 0; tries < 3; tries += 1) {
    const attempt = await loadOwnAttempt(orgId, userId, attemptId);
    const integrity = normalizeIntegrity(attempt.integrity);

    if (attempt.status !== 'in_progress') {
      // A queued event arriving after the paper already auto-submitted gets
      // the same answer again, not an error the page has to special-case.
      if (attempt.autoSubmittedReason === 'focus_loss') {
        const exam = await OrgExam.findOne({ _id: attempt.exam, organization: orgId }).lean();
        return {
          focusLossCount: attempt.focusLossCount ?? 0,
          maxFocusLoss: integrity.maxFocusLoss,
          remainingFocusLoss: Math.max(0, integrity.maxFocusLoss - (attempt.focusLossCount ?? 0)),
          counted: false,
          deduped: false,
          action: 'auto_submitted',
          result: toStudentResult(attempt, exam),
        };
      }
      throw new AppError(409, 'ATTEMPT_CLOSED', 'This paper has already been submitted.');
    }
    if (isExpired(attempt)) {
      await finalize(attempt, new Date(attempt.endsAt));
      throw new AppError(409, 'EXAM_ENDED', 'Time is up. Your paper has been submitted.');
    }

    const now = new Date();
    const decision = evaluateFocusLoss({
      integrity,
      focusLossCount: attempt.focusLossCount ?? 0,
      events: attempt.focusLossEvents ?? [],
      type,
      offline: Boolean(offline),
      now,
    });
    if (decision.deduped) return decision;

    // A paper started before integrity shipped has no count field stored yet;
    // that is a count of zero, not a conflict.
    const count = attempt.focusLossCount ?? 0;
    const updated = await OrgAttempt.findOneAndUpdate(
      {
        _id: attempt._id,
        status: 'in_progress',
        ...(count === 0
          ? { $or: [{ focusLossCount: 0 }, { focusLossCount: { $exists: false } }] }
          : { focusLossCount: count }),
      },
      {
        $push: { focusLossEvents: { type, at: now, offline: Boolean(offline) } },
        ...(decision.counted ? { $inc: { focusLossCount: 1 } } : {}),
      },
      { new: true },
    );
    if (!updated) continue; // A parallel event landed first; decide again from its count.

    if (decision.action !== 'auto_submitted') return decision;

    const finalized = await finalize(updated, new Date(), { autoSubmittedReason: 'focus_loss' });
    const exam = await OrgExam.findOne({ _id: updated.exam, organization: orgId }).lean();
    return { ...decision, result: toStudentResult(finalized, exam) };
  }
  throw new AppError(409, 'ATTEMPT_CONFLICT', 'That event could not be recorded. Please try again.');
};

export const getMyResults = async (orgId, userId, { page = 1, limit = 20 } = {}) => {
  const where = { organization: orgId, student: userId, status: { $in: ['submitted', 'timed_out'] } };
  const skip = (page - 1) * limit;
  const [rows, total] = await Promise.all([
    OrgAttempt.find(where).sort({ submittedAt: -1 }).skip(skip).limit(limit).lean(),
    OrgAttempt.countDocuments(where),
  ]);
  const exams = await examsByIds(orgId, rows);
  return {
    items: rows.map((attempt) => toStudentResultRow(attempt, exams.get(String(attempt.exam)))),
    page,
    limit,
    total,
  };
};

export const getMyResult = async (orgId, userId, attemptId) => {
  let attempt = await loadOwnAttempt(orgId, userId, attemptId);
  if (attempt.status === 'in_progress') {
    if (isExpired(attempt)) {
      attempt = await finalize(attempt, new Date(attempt.endsAt));
    } else {
      throw new AppError(409, 'ATTEMPT_IN_PROGRESS', 'Finish this paper before viewing its result.');
    }
  }
  const exam = await OrgExam.findOne({ _id: attempt.exam, organization: orgId }).lean();
  return toStudentResult(attempt, exam);
};

/** Live counts for the organiser console (polling). */
export const getExamLiveCounts = async (orgId, examId) => {
  const exam = await OrgExam.findOne({ _id: examId, organization: orgId }).select('mode status startsAt durationMinutes title').lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');
  const [joined, started, submitted, timedOut] = await Promise.all([
    OrgAttempt.countDocuments({ organization: orgId, exam: examId }),
    OrgAttempt.countDocuments({ organization: orgId, exam: examId, status: { $ne: 'in_progress' } }),
    OrgAttempt.countDocuments({ organization: orgId, exam: examId, status: 'submitted' }),
    OrgAttempt.countDocuments({ organization: orgId, exam: examId, status: 'timed_out' }),
  ]);
  return {
    examId: String(exam._id),
    title: exam.title,
    mode: exam.mode,
    status: exam.status,
    startsAt: exam.startsAt,
    durationMinutes: exam.durationMinutes,
    counts: { joined, started, submitted, timedOut, inProgress: Math.max(0, joined - started) },
  };
};

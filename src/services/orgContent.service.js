import mongoose from 'mongoose';
import { OrgExam } from '../models/OrgExam.js';
import { OrgQuestion } from '../models/OrgQuestion.js';
import { OrgQuestionBank } from '../models/OrgQuestionBank.js';
import { OrgQuestionFlag } from '../models/OrgQuestionFlag.js';
import { OrgPost } from '../models/OrgPost.js';
import { OrgAttempt } from '../models/OrgAttempt.js';
import { OrgRetakeGrant } from '../models/OrgRetakeGrant.js';
import { OrgBook } from '../models/OrgBook.js';
import { OrgMembership } from '../models/OrgMembership.js';
import { User } from '../models/User.js';
import { effectiveAttemptsAllowed, normalizeIntegrity } from '../config/examIntegrity.js';
import { AppError } from '../utils/AppError.js';
import { deleteObject } from '../utils/r2.js';
import { entitlementsFor, requireWritableSubscription } from './entitlements.js';
import { canUseLiveCbtPerk } from './orgPerks.service.js';
import { pushToOrgStudents } from './orgNotify.service.js';
import { storeOrgBookFile } from './orgMedia.service.js';
import { assertStudentCap } from './orgJoin.service.js';
import { hashAccessCode, examHasAccessCode, normalizeAccessCode } from '../utils/accessCode.js';

/**
 * The organisation console's content: exams, the question bank, the books on its shelf, and the
 * students it invites.
 *
 * Every read and write is scoped to one `organization` id, and the two paid surfaces (a priced
 * exam, a priced book) refuse to go live without an active payout account, which is the
 * `PAYOUT_REQUIRED` the console turns into "Add a payout account first".
 */

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export const isPayoutActive = (org) => org?.payout?.status === 'active';

/** A priced item may not be published until money has somewhere to go. */
export const requirePayoutForPrice = (org, priceMinor) => {
  if (Number(priceMinor) > 0 && !isPayoutActive(org)) {
    throw new AppError(422, 'PAYOUT_REQUIRED', 'Add a payout account before selling anything.');
  }
};

/* ------------------------------------------------------------ plan features */

const FEATURE_FIELDS = Object.freeze({
  live_cbt: 'liveCbt',
  paid_exams: 'paidExams',
  question_banks: 'questionBanks',
  announcements: 'announcements',
  reports: 'reports',
});

const FEATURE_MESSAGES = Object.freeze({
  live_cbt: 'Live CBT is part of the Studio plan.',
  paid_exams: 'Charging students for an exam is part of the Studio plan.',
  question_banks: 'Question banks are part of the Pro plan.',
  announcements: 'Announcements are part of the Pro plan.',
  reports: 'Reported questions are part of the Pro plan.',
  exam_limit: 'The Free plan allows three exams. Upgrade to Pro to make as many as you like.',
});

const planError = (feature) => {
  const requiredPlan = feature === 'paid_exams' || feature === 'live_cbt' ? 'studio' : 'pro';
  const error = new AppError(402, 'PLAN_REQUIRED', FEATURE_MESSAGES[feature]);
  error.details = { feature, requiredPlan };
  return error;
};

/** Refuse a write the plan does not include. Reads stay open, so a downgrade is never a data loss. */
export const assertFeature = (entitlements, feature) => {
  if (!entitlements?.[FEATURE_FIELDS[feature]]) throw planError(feature);
};

export const assertExamLimit = async (orgId, entitlements) => {
  if (entitlements?.maxExams == null) return;
  const count = await OrgExam.countDocuments({ organization: orgId, status: { $ne: 'archived' } });
  if (count >= entitlements.maxExams) throw planError('exam_limit');
};

/** Live CBT comes with the Studio plan, or, for a Student Pass holder's organisation, as a small free allowance. */
const assertLiveCbt = async (org, entitlements, excludeExamId) => {
  if (entitlements?.liveCbt) return;
  if (await canUseLiveCbtPerk(org, excludeExamId)) return;
  throw planError('live_cbt');
};

const assertPublishLimit = async (orgId, entitlements, exam) => {
  if (entitlements?.maxExams == null || exam.status === 'published') return;
  const count = await OrgExam.countDocuments({ organization: orgId, status: 'published' });
  if (count >= entitlements.maxExams) throw planError('exam_limit');
};

const LOCKED_EXAM_FIELDS = Object.freeze([
  'questionIds', 'durationMinutes', 'negativeMarking', 'marksPerQuestion',
  'attemptsAllowed', 'shuffleQuestions', 'shuffleOptions', 'priceMinor',
  'paymentPolicy', 'access', 'accessCodeHash', 'allowedEmails',
  'showCorrections', 'mode', 'startsAt', 'currency',
  // integrity is deliberately not locked: enabling strict mode mid-sitting
  // escalates resumed papers (loosening never applies to a live snapshot).
]);
const RESULT_STATUSES = Object.freeze(['submitted', 'timed_out']);

const hasAttempts = async (orgId, examId) =>
  Boolean(await OrgAttempt.exists({ organization: orgId, exam: examId }));

const sameValue = (a, b) => {
  const norm = (v) => {
    if (v instanceof Date) return v.getTime();
    if (Array.isArray(v)) return v.map((x) => String(x)).sort().join(',');
    if (v && typeof v === 'object') return JSON.stringify(v, Object.keys(v).sort());
    return v ?? null;
  };
  return norm(a) === norm(b);
};

/**
 * A published exam that has been sat may not have its paper, length, marking, price or
 * entry terms changed: two students in one cohort must sit the same exam on the same
 * terms. Only an actual change is refused, so a console resending the whole form with
 * unchanged values still saves title/instructions. Duplicate the exam to change terms.
 */
const assertExamUnlocked = async (orgId, exam, patch = {}) => {
  if (exam.status !== 'published') return;
  const touchesLocked = LOCKED_EXAM_FIELDS.some(
    (key) => patch[key] !== undefined && !sameValue(patch[key], exam[key]),
  );
  if (!touchesLocked) return;
  if (await hasAttempts(orgId, exam._id)) {
    throw new AppError(409, 'EXAM_LOCKED', 'This exam has already been sat. Its questions, marking, price and entry terms are locked. Duplicate it to change them.');
  }
};

/** Every question id must resolve to a live question this organisation owns; duplicates collapse. */
const validateQuestionIds = async (orgId, questionIds) => {
  const ids = [...new Set((questionIds ?? []).map(String))];
  if (ids.length) {
    const owned = await OrgQuestion.countDocuments({ _id: { $in: ids }, organization: orgId, softDeleted: { $ne: true } });
    if (owned !== ids.length) {
      throw new AppError(422, 'VALIDATION_ERROR', 'One of those questions does not exist in this organisation.');
    }
  }
  return ids;
};

/* ------------------------------------------------------------------ exams */

const toDate = (value) => {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d;
};

export const toExamView = (exam) => ({
  id: String(exam._id),
  title: exam.title,
  instructions: exam.instructions ?? '',
  mode: exam.mode ?? 'anytime',
  startsAt: exam.startsAt ?? null,
  durationMinutes: exam.durationMinutes,
  questionCount: (exam.questionIds ?? []).length,
  questionIds: (exam.questionIds ?? []).map(String),
  access: exam.access ?? 'link',
  // The code itself is never returned (stored hashed); the console shows "code set".
  accessCode: '',
  hasAccessCode: examHasAccessCode(exam),
  allowedEmails: exam.allowedEmails ?? [],
  allowedCount: (exam.allowedEmails ?? []).length,
  showCorrections: exam.showCorrections ?? 'now',
  attemptsAllowed: exam.attemptsAllowed ?? 1,
  // Sittings before a retake grant is needed; a single-attempt exam caps this at one.
  effectiveAttemptsAllowed: effectiveAttemptsAllowed(exam),
  integrity: normalizeIntegrity(exam.integrity),
  shuffleQuestions: Boolean(exam.shuffleQuestions),
  shuffleOptions: Boolean(exam.shuffleOptions),
  marksPerQuestion: exam.marksPerQuestion ?? 1,
  negativeMarking: exam.negativeMarking ?? 0,
  priceMinor: exam.priceMinor ?? 0,
  currency: exam.currency ?? 'NGN',
  paymentPolicy: exam.paymentPolicy ?? 'per_session',
  status: exam.status ?? 'draft',
  createdAt: exam.createdAt ?? null,
  updatedAt: exam.updatedAt ?? null,
});

const examPatchFrom = (body, existingIntegrity) => {
  const patch = {};
  if (body.title !== undefined) patch.title = body.title;
  if (body.instructions !== undefined) patch.instructions = body.instructions;
  if (body.mode !== undefined) patch.mode = body.mode;
  if (body.startsAt !== undefined) patch.startsAt = toDate(body.startsAt);
  if (body.durationMinutes !== undefined) patch.durationMinutes = body.durationMinutes;
  if (body.questionIds !== undefined) patch.questionIds = body.questionIds;
  if (body.access !== undefined) patch.access = body.access;
  if (body.accessCode !== undefined && normalizeAccessCode(body.accessCode)) {
    patch.accessCodeHash = hashAccessCode(body.accessCode);
    patch.accessCode = '';
  }
  if (body.allowedEmails !== undefined) patch.allowedEmails = [...new Set(body.allowedEmails)];
  if (body.showCorrections !== undefined) patch.showCorrections = body.showCorrections;
  if (body.attemptsAllowed !== undefined) patch.attemptsAllowed = body.attemptsAllowed;
  if (body.shuffleQuestions !== undefined) patch.shuffleQuestions = body.shuffleQuestions;
  if (body.shuffleOptions !== undefined) patch.shuffleOptions = body.shuffleOptions;
  if (body.marksPerQuestion !== undefined) patch.marksPerQuestion = body.marksPerQuestion;
  if (body.negativeMarking !== undefined) patch.negativeMarking = body.negativeMarking;
  if (body.priceMinor !== undefined) patch.priceMinor = body.priceMinor;
  if (body.currency !== undefined) patch.currency = body.currency;
  if (body.paymentPolicy !== undefined) patch.paymentPolicy = body.paymentPolicy;
  // Partial integrity updates merge over the current settings, never reset them.
  if (body.integrity !== undefined) patch.integrity = normalizeIntegrity(body.integrity, existingIntegrity);
  return patch;
};

export const listExams = async (orgId, { page = 1, limit = 20, status, q, withEmails = false } = {}) => {
  const where = { organization: orgId };
  if (status) where.status = status;
  if (q) where.title = new RegExp(escapeRegExp(q), 'i');
  const skip = (page - 1) * limit;
  const [rows, total] = await Promise.all([
    OrgExam.find(where).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    OrgExam.countDocuments(where),
  ]);
  // The invited list can be thousands of addresses: lists carry only the count unless asked.
  const items = rows.map((r) => (withEmails ? toExamView(r) : { ...toExamView(r), allowedEmails: [] }));
  return { items, page, limit, pageCount: Math.max(1, Math.ceil(total / limit)), total };
};

export const createExam = async (org, body, actorId) => {
  await requireWritableSubscription(org._id);
  const patch = examPatchFrom(body);
  if (patch.questionIds !== undefined) patch.questionIds = await validateQuestionIds(org._id, patch.questionIds);
  const entitlements = await entitlementsFor(org._id);
  if (patch.mode === 'live') await assertLiveCbt(org, entitlements);
  if ((patch.priceMinor ?? 0) > 0) assertFeature(entitlements, 'paid_exams');
  await assertExamLimit(org._id, entitlements);
  requirePayoutForPrice(org, patch.priceMinor ?? 0);
  const exam = await OrgExam.create({
    organization: org._id,
    title: patch.title,
    instructions: patch.instructions ?? '',
    mode: patch.mode ?? 'anytime',
    startsAt: patch.startsAt ?? null,
    questionIds: patch.questionIds ?? [],
    durationMinutes: patch.durationMinutes,
    access: patch.access ?? 'link',
    accessCode: '',
    accessCodeHash: patch.accessCodeHash ?? null,
    allowedEmails: patch.allowedEmails ?? [],
    showCorrections: patch.showCorrections ?? 'now',
    attemptsAllowed: patch.attemptsAllowed ?? 1,
    shuffleQuestions: patch.shuffleQuestions ?? true,
    shuffleOptions: patch.shuffleOptions ?? false,
    marksPerQuestion: patch.marksPerQuestion ?? 1,
    negativeMarking: patch.negativeMarking ?? 0,
    priceMinor: patch.priceMinor ?? 0,
    currency: patch.currency ?? 'NGN',
    paymentPolicy: patch.paymentPolicy ?? 'per_session',
    integrity: patch.integrity ?? normalizeIntegrity(),
    createdBy: actorId,
  });
  return toExamView(exam.toObject());
};

export const getExam = async (orgId, examId) => {
  const exam = await OrgExam.findOne({ _id: examId, organization: orgId }).select('+accessCodeHash').lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');
  return toExamView(exam);
};

/** The questions in this exam, in the order the owner arranged them. */
export const getExamQuestions = async (orgId, examId) => {
  const exam = await OrgExam.findOne({ _id: examId, organization: orgId }).select('questionIds').lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');
  const ids = (exam.questionIds ?? []).map(String);
  if (!ids.length) return { items: [] };
  const rows = await OrgQuestion.find({ _id: { $in: ids }, organization: orgId, softDeleted: { $ne: true } }).lean();
  const byId = new Map(rows.map((q) => [String(q._id), q]));
  return { items: ids.map((id) => byId.get(id)).filter(Boolean).map(toQuestionView) };
};

/** Replace the exam's question list. Every id must be a question this organisation owns. */
export const setExamQuestions = async (orgId, examId, questionIds) => {
  await requireWritableSubscription(orgId);
  const exam = await OrgExam.findOne({ _id: examId, organization: orgId }).lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');
  const ids = await validateQuestionIds(orgId, questionIds ?? []);
  await assertExamUnlocked(orgId, exam, { questionIds: ids });
  const updated = await OrgExam.findOneAndUpdate(
    { _id: examId, organization: orgId },
    { $set: { questionIds: ids } },
    { new: true },
  ).select('+accessCodeHash').lean();
  return toExamView(updated);
};

const studentNameOf = (student) => student?.fullName ?? student?.email ?? 'Student';

const resultRow = (attempt) => ({
  id: String(attempt._id),
  studentId: attempt.student?._id ? String(attempt.student._id) : String(attempt.student ?? ''),
  userId: attempt.student?._id ? String(attempt.student._id) : String(attempt.student ?? ''),
  studentName: studentNameOf(attempt.student),
  email: attempt.student?.email ?? '',
  examTitle: attempt.examTitle ?? '',
  scorePercent: attempt.scorePercent,
  correct: attempt.correctCount,
  total: attempt.total,
  timeMinutes: attempt.timeMinutes,
  submittedAt: attempt.submittedAt,
  status: attempt.status,
  focusLossCount: attempt.focusLossCount ?? 0,
  autoSubmittedReason: attempt.autoSubmittedReason ?? null,
});

/** One paper with the snapshot it was marked against, for the organiser. */
export const toAttemptAdminView = (attempt) => {
  const answers = new Map((attempt.answers ?? []).map((answer) => [String(answer.question), answer]));
  return {
    ...resultRow(attempt),
    startedAt: attempt.startedAt,
    integrity: normalizeIntegrity(attempt.integrity),
    focusLossEvents: (attempt.focusLossEvents ?? []).map((event) => ({
      type: event.type,
      at: event.at,
      offline: Boolean(event.offline),
    })),
    retakeGrantId: attempt.retakeGrant ? String(attempt.retakeGrant) : null,
    questions: (attempt.questions ?? []).map((question) => {
      const answer = answers.get(String(question.question));
      return {
        questionId: String(question.question),
        stem: question.stem,
        stemImageUrl: question.stemImageUrl ?? null,
        options: (question.options ?? []).map((option) => option.text ?? ''),
        optionImages: (question.options ?? []).map((option) => option.imageUrl ?? null),
        correctIndex: question.correctIndex,
        explanation: question.explanation ?? '',
        explanationImageUrl: question.explanationImageUrl ?? null,
        passageText: question.passageText ?? null,
        passageImageUrl: question.passageImageUrl ?? null,
        groupId: question.groupId ?? null,
        groupOrder: question.groupOrder ?? 0,
        topic: question.topic ?? '',
        selectedIndex: answer?.selectedIndex ?? null,
        correct: Boolean(answer?.correct),
      };
    }),
  };
};

const membershipIdsForUsers = async (orgId, userIds) => {
  if (!userIds.length) return new Map();
  const rows = await OrgMembership.find({ organization: orgId, user: { $in: userIds } })
    .select('_id user')
    .lean();
  return new Map(rows.map((row) => [String(row.user), String(row._id)]));
};

/** How students did. Always the real score, whatever `showCorrections` says to students. */
export const getExamResults = async (orgId, examId, { page = 1, limit = 50 } = {}) => {
  const exam = await OrgExam.findOne({ _id: examId, organization: orgId }).select('_id').lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');

  const where = { organization: orgId, exam: examId, status: { $in: RESULT_STATUSES } };
  const skip = (page - 1) * limit;
  const [rows, total, summaryRows] = await Promise.all([
    OrgAttempt.find(where)
      .sort({ submittedAt: -1 })
      .skip(skip)
      .limit(limit)
      .populate('student', 'fullName email')
      .lean(),
    OrgAttempt.countDocuments(where),
    OrgAttempt.aggregate([
      { $match: { organization: new mongoose.Types.ObjectId(String(orgId)), exam: new mongoose.Types.ObjectId(String(examId)), status: { $in: RESULT_STATUSES } } },
      {
        $group: {
          _id: null,
          attempts: { $sum: 1 },
          average: { $avg: '$scorePercent' },
          highest: { $max: '$scorePercent' },
          lowest: { $min: '$scorePercent' },
        },
      },
    ]),
  ]);

  const membershipIds = await membershipIdsForUsers(
    orgId,
    rows.map((row) => row.student?._id).filter(Boolean),
  );
  const summary = summaryRows[0] ?? {};
  return {
    items: rows.map((row) => ({
      ...resultRow(row),
      // The student page is keyed by the membership row, so link there when there is one.
      studentId: membershipIds.get(String(row.student?._id)) ?? resultRow(row).studentId,
    })),
    page,
    limit,
    total,
    summary: {
      attempts: summary.attempts ?? 0,
      average: summary.average == null ? 0 : Math.round(summary.average * 10) / 10,
      highest: summary.highest ?? 0,
      lowest: summary.lowest ?? 0,
    },
  };
};

/** The CSV body is streamed row by row; no whole history is held in memory. */
export const forEachExamResultRow = async (orgId, examId, visit) => {
  const exam = await OrgExam.findOne({ _id: examId, organization: orgId }).select('_id').lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');
  const cursor = OrgAttempt.find({ organization: orgId, exam: examId, status: { $in: RESULT_STATUSES } })
    .sort({ submittedAt: 1 })
    .populate('student', 'fullName email')
    .lean()
    .cursor();
  for await (const attempt of cursor) await visit(resultRow(attempt));
};

/** One paper, for the organiser. Scoped to the organisation; another tenant gets a 404. */
export const getAttempt = async (orgId, attemptId) => {
  const attempt = await OrgAttempt.findOne({ _id: attemptId, organization: orgId })
    .populate('student', 'fullName email')
    .lean();
  if (!attempt) throw new AppError(404, 'ATTEMPT_NOT_FOUND', 'That attempt does not exist.');
  return toAttemptAdminView(attempt);
};

export const toRetakeGrantView = (grant) => ({
  id: String(grant._id),
  examId: String(grant.exam),
  studentId: String(grant.student),
  grantedBy: String(grant.grantedBy),
  reason: grant.reason ?? '',
  usedAt: grant.usedAt ?? null,
  createdAt: grant.createdAt ?? null,
});

/**
 * Give one student one extra sitting of one exam. The grant sits unused
 * until the student starts past their attempt limit, so it can be given
 * before they have used the attempts they already have. `studentId` is the
 * console's student id (the membership row); the user id works too.
 */
export const grantRetake = async (orgId, examId, { studentId, reason } = {}, actorId) => {
  await requireWritableSubscription(orgId);
  const exam = await OrgExam.findOne({ _id: examId, organization: orgId }).select('_id').lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');

  const membership =
    (await OrgMembership.findOne({ _id: studentId, organization: orgId, role: 'student', status: 'active' }).lean()) ??
    (await OrgMembership.findOne({ user: studentId, organization: orgId, role: 'student', status: 'active' }).lean());
  if (!membership) throw new AppError(404, 'STUDENT_NOT_FOUND', 'That student does not exist.');

  const grant = await OrgRetakeGrant.create({
    organization: orgId,
    exam: exam._id,
    student: membership.user,
    grantedBy: actorId,
    reason: reason ?? '',
  });
  return toRetakeGrantView(grant.toObject());
};

export const updateExam = async (org, examId, body) => {
  await requireWritableSubscription(org._id);
  const existing = await OrgExam.findOne({ _id: examId, organization: org._id })
    .select('+accessCode +accessCodeHash').lean();
  if (!existing) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');
  const patch = examPatchFrom(body, existing.integrity);
  if (patch.questionIds !== undefined) patch.questionIds = await validateQuestionIds(org._id, patch.questionIds);
  // Switching away from code access clears the stored code; staying on code with an
  // empty field keeps it (the console never receives the code to send back).
  const nextAccess = patch.access ?? existing.access;
  if (nextAccess !== 'code' && examHasAccessCode(existing)) {
    patch.accessCodeHash = null;
    patch.accessCode = '';
  }
  await assertExamUnlocked(org._id, existing, patch);

  // Only *switching to* a paid feature is blocked. A downgraded organisation can still edit the
  // live or paid exams it already has, as long as it does not republish them.
  const entitlements = await entitlementsFor(org._id);
  if (body.mode === 'live') await assertLiveCbt(org, entitlements, examId);
  if (patch.priceMinor !== undefined && patch.priceMinor > 0) assertFeature(entitlements, 'paid_exams');

  const price = patch.priceMinor !== undefined ? patch.priceMinor : existing.priceMinor ?? 0;
  // A paid exam that is already live must keep a live payout; a still-draft one only needs it to publish.
  if (price > 0 && existing.status === 'published') requirePayoutForPrice(org, price);

  const updated = await OrgExam.findOneAndUpdate(
    { _id: examId, organization: org._id },
    { $set: patch },
    { new: true, runValidators: true },
  ).select('+accessCodeHash').lean();
  return toExamView(updated);
};

export const setExamPublished = async (org, examId, publish) => {
  await requireWritableSubscription(org._id);
  const exam = await OrgExam.findOne({ _id: examId, organization: org._id })
    .select('+accessCode +accessCodeHash').lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');
  if (publish) {
    const uniqueIds = [...new Set((exam.questionIds ?? []).map(String))];
    const questionCount = await OrgQuestion.countDocuments({
      _id: { $in: uniqueIds },
      organization: org._id,
      softDeleted: { $ne: true },
    });
    if (!questionCount) {
      throw new AppError(422, 'NO_QUESTIONS', 'Add at least one question before publishing.');
    }
    if (questionCount !== uniqueIds.length) {
      throw new AppError(422, 'QUESTIONS_MISSING', 'Some questions on this exam no longer exist. Remove them before publishing.');
    }
    if (exam.access === 'code' && !examHasAccessCode(exam)) {
      throw new AppError(422, 'ACCESS_CODE_REQUIRED', 'Set an access code before publishing a code exam.');
    }
    if (exam.access === 'invited' && !(exam.allowedEmails ?? []).length) {
      throw new AppError(422, 'INVITEES_REQUIRED', 'Add at least one invited email before publishing.');
    }
    if (!(exam.marksPerQuestion > 0)) {
      throw new AppError(422, 'VALIDATION_ERROR', 'Marks per question must be more than zero.');
    }
    if (exam.mode === 'live') {
      if (!exam.startsAt || new Date(exam.startsAt).getTime() <= Date.now()) {
        throw new AppError(422, 'START_IN_PAST', 'A live exam needs a start time in the future.');
      }
    }
    const entitlements = await entitlementsFor(org._id);
    if (exam.mode === 'live') await assertLiveCbt(org, entitlements, examId);
    if ((exam.priceMinor ?? 0) > 0) assertFeature(entitlements, 'paid_exams');
    await assertPublishLimit(org._id, entitlements, exam);
    requirePayoutForPrice(org, exam.priceMinor ?? 0);
  }
  const updated = await OrgExam.findOneAndUpdate(
    { _id: examId, organization: org._id },
    { $set: { status: publish ? 'published' : 'draft' } },
    { new: true },
  ).select('+accessCodeHash').lean();
  // Only a first publish tells students; republishing after an edit stays quiet.
  if (publish && exam.status !== 'published') {
    pushToOrgStudents(org, { title: 'New exam', body: updated.title });
  }
  return toExamView(updated);
};

/**
 * A draft that was never sat is deleted outright. Anything else is archived: results and attempts
 * stay, and the owner can still find the paper, but it leaves the active list.
 */
export const deleteExam = async (orgId, examId) => {
  await requireWritableSubscription(orgId);
  const exam = await OrgExam.findOne({ _id: examId, organization: orgId }).lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');
  if (exam.status === 'draft' && !(await hasAttempts(orgId, examId))) {
    await OrgExam.deleteOne({ _id: examId, organization: orgId });
    return { id: String(examId), deleted: true, archived: false };
  }
  await OrgExam.updateOne({ _id: examId, organization: orgId }, { $set: { status: 'archived' } });
  return { id: String(examId), deleted: false, archived: true };
};

/* -------------------------------------------------------------- questions */

export const toQuestionView = (q) => ({
  id: String(q._id),
  bankId: q.bank ? String(q.bank) : null,
  stem: q.stem,
  stemImageUrl: q.stemImageUrl ?? null,
  options: (q.options ?? []).map((o) => o.text ?? ''),
  optionImages: (q.options ?? []).map((o) => o.imageUrl ?? null),
  correctIndex: q.correctIndex,
  topic: q.topic ?? '',
  difficulty: q.difficulty ?? 'medium',
  explanation: q.explanation ?? '',
  explanationImageUrl: q.explanationImageUrl ?? null,
  passageText: q.passageText ?? null,
  passageImageUrl: q.passageImageUrl ?? null,
  groupId: q.groupId ?? null,
  groupOrder: q.groupOrder ?? 0,
  createdAt: q.createdAt ?? null,
});

/**
 * The console sends options as strings with a parallel `optionImages` array, while the API's own
 * shape names each option's text and image together. Accept both, so neither client is wrong.
 */
const optionsFromBody = (body) => {
  const raw = body.options ?? [];
  return raw.map((option, index) =>
    typeof option === 'string'
      ? { text: option.trim(), imageUrl: body.optionImages?.[index] ?? null }
      : { text: (option?.text ?? '').trim(), imageUrl: option?.imageUrl ?? null },
  );
};

/** Throws a `VALIDATION_ERROR` with the same rules the console checks client-side. */
const assertQuestion = (body, { partial = false } = {}) => {
  if (body.stem !== undefined && !body.stem.trim()) throw new AppError(422, 'VALIDATION_ERROR', 'Write the question.');
  if (body.options === undefined) {
    if (partial) return;
    throw new AppError(422, 'VALIDATION_ERROR', 'Add at least two options.');
  }
  const options = optionsFromBody(body);
  if (options.length < 2 || options.length > 6) {
    throw new AppError(422, 'VALIDATION_ERROR', 'A question has between 2 and 6 options.');
  }
  const filled = options.filter((o) => o.text || o.imageUrl);
  if (filled.length < 2) throw new AppError(422, 'VALIDATION_ERROR', 'Add at least two options.');
  if (body.correctIndex === undefined || body.correctIndex < 0 || body.correctIndex >= options.length) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Mark the correct option.');
  }
  const texts = options.map((o) => o.text.toLowerCase()).filter(Boolean);
  if (new Set(texts).size !== texts.length) throw new AppError(422, 'VALIDATION_ERROR', 'Options must be different from each other.');
};

/** The document fields a validated body maps onto. */
const questionDoc = (body) => {
  const doc = {};
  if (body.stem !== undefined) doc.stem = body.stem;
  if (body.options !== undefined) doc.options = optionsFromBody(body);
  if (body.correctIndex !== undefined) doc.correctIndex = body.correctIndex;
  if (body.stemImageUrl !== undefined) doc.stemImageUrl = body.stemImageUrl;
  if (body.topic !== undefined) doc.topic = body.topic;
  if (body.difficulty !== undefined) doc.difficulty = body.difficulty;
  if (body.explanation !== undefined) doc.explanation = body.explanation;
  if (body.explanationImageUrl !== undefined) doc.explanationImageUrl = body.explanationImageUrl;
  if (body.passageText !== undefined) doc.passageText = body.passageText?.trim() || null;
  if (body.passageImageUrl !== undefined) doc.passageImageUrl = body.passageImageUrl || null;
  if (body.groupId !== undefined) doc.groupId = body.groupId?.trim() || null;
  if (body.groupOrder !== undefined) doc.groupOrder = body.groupOrder;
  return doc;
};

export const listQuestions = async (orgId, { page = 1, limit = 20, search, topic, difficulty, bankId } = {}) => {
  const where = { organization: orgId, softDeleted: { $ne: true } };
  if (bankId) where.bank = bankId;
  if (topic) where.topic = topic;
  if (difficulty) where.difficulty = difficulty;
  const needle = String(search ?? '').trim();
  if (needle) {
    const rx = new RegExp(escapeRegExp(needle), 'i');
    where.$or = [{ stem: rx }, { topic: rx }];
  }
  const skip = (page - 1) * limit;
  const [rows, total] = await Promise.all([
    OrgQuestion.find(where).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
    OrgQuestion.countDocuments(where),
  ]);
  return { items: rows.map(toQuestionView), page, limit, pages: Math.max(1, Math.ceil(total / limit)), total };
};

/** Adding a question to an exam is a paper change: the sat-exam lock applies here too. */
const assertExamAcceptsQuestions = async (orgId, examId) => {
  const exam = await OrgExam.findOne({ _id: examId, organization: orgId }).lean();
  if (!exam) throw new AppError(404, 'EXAM_NOT_FOUND', 'That exam does not exist.');
  await assertExamUnlocked(orgId, exam, { questionIds: [...(exam.questionIds ?? []), 'new-question'] });
  return exam;
};

export const createQuestion = async (orgId, body, actorId) => {
  await requireWritableSubscription(orgId);
  assertQuestion(body);
  const { examId, bankId } = body;
  if (bankId) {
    assertFeature(await entitlementsFor(orgId), 'question_banks');
    const bank = await OrgQuestionBank.findOne({ _id: bankId, organization: orgId }).lean();
    if (!bank) throw new AppError(404, 'BANK_NOT_FOUND', 'That question bank does not exist.');
  }
  if (examId) await assertExamAcceptsQuestions(orgId, examId);
  const question = await OrgQuestion.create({
    organization: orgId,
    ...questionDoc(body),
    bank: bankId ?? null,
    createdBy: actorId,
  });
  if (examId) {
    await OrgExam.updateOne({ _id: examId, organization: orgId }, { $addToSet: { questionIds: question._id } });
  }
  return toQuestionView(question.toObject());
};

export const updateQuestion = async (orgId, questionId, body) => {
  await requireWritableSubscription(orgId);
  const existing = await OrgQuestion.findOne({ _id: questionId, organization: orgId, softDeleted: { $ne: true } }).lean();
  if (!existing) throw new AppError(404, 'QUESTION_NOT_FOUND', 'That question does not exist.');
  // Validate the merged question, so a lone correctIndex (or a shrunk options list)
  // can never strand the correct answer outside the options.
  assertQuestion({
    stem: body.stem ?? existing.stem,
    options: body.options ?? (existing.options ?? []).map((o) => ({ text: o.text ?? '', imageUrl: o.imageUrl ?? null })),
    optionImages: body.optionImages,
    correctIndex: body.correctIndex ?? existing.correctIndex,
  });
  // Content edits are a paper change for any published, already-sat exam using it.
  const CONTENT_FIELDS = ['stem', 'options', 'optionImages', 'correctIndex', 'stemImageUrl', 'explanation', 'explanationImageUrl', 'passageText', 'passageImageUrl', 'groupId', 'groupOrder'];
  if (CONTENT_FIELDS.some((key) => body[key] !== undefined)) {
    const locked = await lockedQuestionIds(orgId, [questionId]);
    if (locked.has(String(questionId))) {
      throw new AppError(409, 'EXAM_LOCKED', 'This question is on an exam that has already been sat, so its content is locked. Duplicate the exam to change it.');
    }
  }
  const updated = await OrgQuestion.findOneAndUpdate(
    { _id: questionId, organization: orgId, softDeleted: { $ne: true } },
    { $set: questionDoc(body) },
    { new: true, runValidators: true },
  ).lean();
  if (!updated) throw new AppError(404, 'QUESTION_NOT_FOUND', 'That question does not exist.');
  return toQuestionView(updated);
};

/** Question ids that a published, already-sat exam relies on. Those may only be soft-deleted. */
const lockedQuestionIds = async (orgId, questionIds) => {
  if (!questionIds.length) return new Set();
  const published = await OrgExam.find({
    organization: orgId,
    status: 'published',
    questionIds: { $in: questionIds },
  })
    .select('_id questionIds')
    .lean();
  if (!published.length) return new Set();
  const satExamIds = await OrgAttempt.distinct('exam', {
    organization: orgId,
    exam: { $in: published.map((exam) => exam._id) },
  });
  const sat = new Set(satExamIds.map(String));
  const locked = new Set();
  for (const exam of published) {
    if (!sat.has(String(exam._id))) continue;
    for (const id of exam.questionIds) if (questionIds.some((q) => String(q) === String(id))) locked.add(String(id));
  }
  return locked;
};

export const deleteQuestion = async (orgId, questionId) => {
  await requireWritableSubscription(orgId);
  const existing = await OrgQuestion.findOne({ _id: questionId, organization: orgId, softDeleted: { $ne: true } })
    .select('_id')
    .lean();
  if (!existing) throw new AppError(404, 'QUESTION_NOT_FOUND', 'That question does not exist.');

  const locked = await lockedQuestionIds(orgId, [questionId]);
  if (locked.has(String(questionId))) {
    // Soft-deleting would silently shorten the paper for the next student in the cohort.
    throw new AppError(409, 'EXAM_LOCKED', 'This question is on an exam that has already been sat, so it cannot be deleted. Duplicate the exam to change the paper.');
  }

  await OrgQuestion.deleteOne({ _id: questionId, organization: orgId });
  // An exam keeps only ids it can resolve, and a report dies with the question it is about.
  await Promise.all([
    OrgExam.updateMany({ organization: orgId, questionIds: questionId }, { $pull: { questionIds: questionId } }),
    OrgQuestionFlag.deleteMany({ organization: orgId, question: questionId }),
  ]);
  return { id: String(questionId), deleted: true, softDeleted: false };
};

/**
 * Import up to 500 rows at once. A bad row never sinks the batch: it comes back in `failed` with
 * the messages the console would have shown, and everything valid is written.
 */
export const bulkQuestions = async (orgId, rows, actorId, { examId, bankId } = {}) => {
  await requireWritableSubscription(orgId);
  if (bankId) {
    assertFeature(await entitlementsFor(orgId), 'question_banks');
    const bank = await OrgQuestionBank.findOne({ _id: bankId, organization: orgId }).lean();
    if (!bank) throw new AppError(404, 'BANK_NOT_FOUND', 'That question bank does not exist.');
  }
  if (examId) await assertExamAcceptsQuestions(orgId, examId);

  const failed = [];
  const docs = [];
  rows.forEach((row, index) => {
    try {
      assertQuestion(row);
      docs.push({ organization: orgId, ...questionDoc(row), bank: bankId ?? null, createdBy: actorId });
    } catch (error) {
      failed.push({ row: index + 1, problems: [error.message] });
    }
  });
  const inserted = docs.length ? await OrgQuestion.insertMany(docs) : [];
  if (examId && inserted.length) {
    await OrgExam.updateOne(
      { _id: examId, organization: orgId },
      { $addToSet: { questionIds: { $each: inserted.map((q) => q._id) } } },
    );
  }
  return { imported: inserted.length, failed };
};

const MAX_IMPORT_ROWS = 500;

/**
 * Write already-parsed rows (from CSV or a ZIP) as questions. Each row carries its original
 * spreadsheet line (`row`) so a failure points at the file the organiser uploaded, not at the
 * filtered subset that reached validation. `dryRun` validates without writing anything.
 */
export const importQuestionRows = async (orgId, entries, actorId, { examId, bankId, dryRun = false } = {}) => {
  await requireWritableSubscription(orgId);
  if (!Array.isArray(entries) || !entries.length) {
    throw new AppError(422, 'VALIDATION_ERROR', 'The file has no question rows.');
  }
  if (entries.length > MAX_IMPORT_ROWS) {
    throw new AppError(422, 'TOO_MANY_ROWS', `Import at most ${MAX_IMPORT_ROWS} questions at a time.`);
  }
  if (bankId) {
    assertFeature(await entitlementsFor(orgId), 'question_banks');
    const bank = await OrgQuestionBank.findOne({ _id: bankId, organization: orgId }).lean();
    if (!bank) throw new AppError(404, 'BANK_NOT_FOUND', 'That question bank does not exist.');
  }
  if (examId) await assertExamAcceptsQuestions(orgId, examId);

  const failed = [];
  const docs = [];
  for (const entry of entries) {
    try {
      assertQuestion(entry.data);
      docs.push({ organization: orgId, ...questionDoc(entry.data), bank: bankId ?? null, createdBy: actorId });
    } catch (error) {
      failed.push({ row: entry.row, problems: [error.message] });
    }
  }

  if (dryRun) return { imported: 0, valid: docs.length, failed, dryRun: true };

  const inserted = docs.length ? await OrgQuestion.insertMany(docs) : [];
  if (examId && inserted.length) {
    await OrgExam.updateOne(
      { _id: examId, organization: orgId },
      { $addToSet: { questionIds: { $each: inserted.map((q) => q._id) } } },
    );
  }
  return { imported: inserted.length, valid: docs.length, failed, dryRun: false };
};

/* --------------------------------------------------------- question banks */

export const toBankView = (bank, questionCount = 0) => ({
  id: String(bank._id),
  name: bank.name,
  description: bank.description ?? '',
  questionCount,
  createdAt: bank.createdAt ?? null,
});

export const listBanks = async (orgId) => {
  const [rows, counts] = await Promise.all([
    OrgQuestionBank.find({ organization: orgId }).sort({ createdAt: -1 }).lean(),
    OrgQuestion.aggregate([
      { $match: { organization: orgId, bank: { $ne: null } } },
      { $group: { _id: '$bank', count: { $sum: 1 } } },
    ]),
  ]);
  const byBank = new Map(counts.map((c) => [String(c._id), c.count]));
  return { items: rows.map((b) => toBankView(b, byBank.get(String(b._id)) ?? 0)) };
};

export const createBank = async (orgId, body, actorId) => {
  await requireWritableSubscription(orgId);
  assertFeature(await entitlementsFor(orgId), 'question_banks');
  const bank = await OrgQuestionBank.create({
    organization: orgId,
    name: body.name,
    description: body.description ?? '',
    createdBy: actorId,
  });
  return toBankView(bank.toObject(), 0);
};

export const updateBank = async (orgId, bankId, body) => {
  await requireWritableSubscription(orgId);
  assertFeature(await entitlementsFor(orgId), 'question_banks');
  const doc = {};
  if (body.name !== undefined) doc.name = body.name;
  if (body.description !== undefined) doc.description = body.description;
  const updated = await OrgQuestionBank.findOneAndUpdate(
    { _id: bankId, organization: orgId },
    { $set: doc },
    { new: true, runValidators: true },
  ).lean();
  if (!updated) throw new AppError(404, 'BANK_NOT_FOUND', 'That question bank does not exist.');
  const questionCount = await OrgQuestion.countDocuments({ organization: orgId, bank: bankId });
  return toBankView(updated, questionCount);
};

/** Deleting a bank deletes the questions filed in it, which is what the confirm dialog says. */
export const deleteBank = async (orgId, bankId) => {
  await requireWritableSubscription(orgId);
  assertFeature(await entitlementsFor(orgId), 'question_banks');
  const removed = await OrgQuestionBank.findOneAndDelete({ _id: bankId, organization: orgId }).lean();
  if (!removed) throw new AppError(404, 'BANK_NOT_FOUND', 'That question bank does not exist.');
  const questions = await OrgQuestion.find({ organization: orgId, bank: bankId }).select('_id').lean();
  const ids = questions.map((q) => q._id);
  if (!ids.length) return { id: String(bankId), deleted: 0, softDeleted: 0, retained: 0 };

  const locked = await lockedQuestionIds(orgId, ids);
  const retainedIds = ids.filter((id) => locked.has(String(id)));
  const hardIds = ids.filter((id) => !locked.has(String(id)));

  if (retainedIds.length) {
    // A question on a published, already-sat paper is retained (detached from the
    // bank) so the paper never silently shortens for the next student.
    await OrgQuestion.updateMany(
      { organization: orgId, _id: { $in: retainedIds } },
      { $set: { bank: null } },
    );
  }

  if (hardIds.length) {
    await Promise.all([
      OrgQuestion.deleteMany({ organization: orgId, _id: { $in: hardIds } }),
      OrgExam.updateMany(
        { organization: orgId, questionIds: { $in: hardIds } },
        { $pull: { questionIds: { $in: hardIds } } },
      ),
      OrgQuestionFlag.deleteMany({ organization: orgId, question: { $in: hardIds } }),
    ]);
  }

  return { id: String(bankId), deleted: hardIds.length, softDeleted: 0, retained: retainedIds.length };
};

export const listBankQuestions = async (orgId, bankId, query = {}) => {
  const bank = await OrgQuestionBank.findOne({ _id: bankId, organization: orgId }).select('_id').lean();
  if (!bank) throw new AppError(404, 'BANK_NOT_FOUND', 'That question bank does not exist.');
  return listQuestions(orgId, { ...query, bankId });
};

/* ----------------------------------------------------------------- books */

export const toBookView = (book) => ({
  id: String(book._id),
  title: book.title,
  code: book.code ?? '',
  description: book.description ?? '',
  color: book.color ?? 'ink',
  priceMinor: book.priceMinor ?? 0,
  currency: book.currency ?? 'NGN',
  visibility: book.visibility ?? 'all_students',
  previewPages: book.previewPages ?? 0,
  pages: book.pages ?? 0,
  fileName: book.fileName ?? '',
  // The console shows whether a file is attached without ever receiving the storage key.
  hasFile: Boolean(book.fileKey),
  sizeKb: Math.round((book.sizeBytes ?? 0) / 1024),
  published: Boolean(book.published),
  createdAt: book.createdAt ?? null,
});

export const listBooks = async (orgId) => {
  const rows = await OrgBook.find({ organization: orgId }).sort({ createdAt: -1 }).lean();
  return { items: rows.map(toBookView), total: rows.length };
};

/**
 * The fields a console may set, and the two rules that keep price and visibility honest:
 *
 *  - A priced book is visible to `paid` only. The price is what the student pays, so a positive
 *    price silently switching the visibility to `paid` is the one rule a console cannot forget.
 *  - `paid` with no price would be a book nobody can unlock, so it is refused at write time.
 *  - `group` predates the shelf's student surface and no group model exists to honour it; it is
 *    refused for new writes rather than served to everyone, which would leak it.
 */
const BOOK_FIELDS = Object.freeze([
  'title', 'code', 'description', 'color', 'priceMinor', 'currency', 'visibility',
  'previewPages', 'pages', 'fileName', 'published',
]);

const bookDoc = (body, existing = null) => {
  const doc = {};
  for (const key of BOOK_FIELDS) {
    if (body[key] !== undefined) doc[key] = body[key];
  }

  const price = doc.priceMinor !== undefined ? Number(doc.priceMinor) : Number(existing?.priceMinor ?? 0);
  if (doc.visibility === 'group') {
    throw new AppError(422, 'UNSUPPORTED_VISIBILITY', 'Only "all_students" and "paid" books are supported.');
  }
  if (doc.visibility === 'paid' && price <= 0) {
    throw new AppError(422, 'BOOK_PRICE_REQUIRED', 'A paid book needs a price above zero.');
  }
  if (doc.priceMinor !== undefined && price > 0) doc.visibility = 'paid';

  return doc;
};

export const createBook = async (org, body, actorId) => {
  await requireWritableSubscription(org._id);
  const doc = bookDoc(body);
  if ((doc.priceMinor ?? 0) > 0) requirePayoutForPrice(org, doc.priceMinor);
  const book = await OrgBook.create({ organization: org._id, ...doc, createdBy: actorId });
  return toBookView(book.toObject());
};

export const updateBook = async (org, bookId, body) => {
  await requireWritableSubscription(org._id);
  const existing = await OrgBook.findOne({ _id: bookId, organization: org._id }).lean();
  if (!existing) throw new AppError(404, 'BOOK_NOT_FOUND', 'That book does not exist.');
  const doc = bookDoc(body, existing);
  const price = doc.priceMinor !== undefined ? doc.priceMinor : existing.priceMinor ?? 0;
  if (price > 0) requirePayoutForPrice(org, price);
  const updated = await OrgBook.findOneAndUpdate(
    { _id: bookId, organization: org._id },
    { $set: doc },
    { new: true, runValidators: true },
  ).lean();
  return toBookView(updated);
};

/**
 * Attach (or replace) the PDF a book is downloaded from.
 *
 * The bytes never touch disk: multer holds them in memory, `storeOrgBookFile` validates the magic
 * number and writes to R2, and only then is the key saved on the row. The previous object is
 * removed after the row points at the new one, so a failed upload leaves the old file working.
 */
export const uploadBookFile = async (org, bookId, file) => {
  await requireWritableSubscription(org._id);
  const existing = await OrgBook.findOne({ _id: bookId, organization: org._id }).lean();
  if (!existing) throw new AppError(404, 'BOOK_NOT_FOUND', 'That book does not exist.');
  if ((existing.priceMinor ?? 0) > 0) requirePayoutForPrice(org, existing.priceMinor);

  const stored = await storeOrgBookFile(org, file, { existingSize: existing.sizeBytes ?? 0 });
  const updated = await OrgBook.findOneAndUpdate(
    { _id: bookId, organization: org._id },
    { $set: { fileKey: stored.key, fileName: stored.fileName, sizeBytes: stored.sizeBytes } },
    { new: true, runValidators: true },
  ).lean();

  if (existing.fileKey && existing.fileKey !== stored.key) {
    await deleteObject(existing.fileKey).catch(() => {});
  }
  return toBookView(updated);
};

/** Detach the file. The row stays (a book can be republished with a new file later). */
export const removeBookFile = async (orgId, bookId) => {
  await requireWritableSubscription(orgId);
  const existing = await OrgBook.findOne({ _id: bookId, organization: orgId }).lean();
  if (!existing) throw new AppError(404, 'BOOK_NOT_FOUND', 'That book does not exist.');

  if (existing.fileKey) await deleteObject(existing.fileKey).catch(() => {});
  const updated = await OrgBook.findOneAndUpdate(
    { _id: bookId, organization: orgId },
    { $set: { fileKey: null, fileName: '', sizeBytes: 0 } },
    { new: true },
  ).lean();
  return toBookView(updated);
};

export const deleteBook = async (orgId, bookId) => {
  await requireWritableSubscription(orgId);
  const removed = await OrgBook.findOneAndDelete({ _id: bookId, organization: orgId }).lean();
  if (!removed) throw new AppError(404, 'BOOK_NOT_FOUND', 'That book does not exist.');
  // Best effort: the row is gone either way, and a stray object costs storage but leaks nothing.
  if (removed.fileKey) await deleteObject(removed.fileKey).catch(() => {});
  return { id: String(bookId), deleted: true };
};

/* -------------------------------------------------------------- students */

/**
 * The organisation's students, with the account fields the console shows. A search matches the
 * account first (so it works across the whole membership list), then the memberships are paged.
 */
export const listStudents = async (orgId, { page = 1, limit = 20, search, role = 'student' } = {}) => {
  const memberWhere = { organization: orgId, role };

  const needle = String(search ?? '').trim();
  if (needle) {
    const rx = new RegExp(escapeRegExp(needle), 'i');
    const users = await User.find({ $or: [{ fullName: rx }, { email: rx }] }).select('_id').lean();
    memberWhere.user = { $in: users.map((u) => u._id) };
  }

  const skip = (page - 1) * limit;
  const [rows, total, stats] = await Promise.all([
    OrgMembership.find(memberWhere).sort({ createdAt: 1 }).skip(skip).limit(limit).populate('user', 'fullName email username').lean(),
    OrgMembership.countDocuments(memberWhere),
    OrgAttempt.aggregate([
      { $match: { organization: new mongoose.Types.ObjectId(String(orgId)), status: { $in: RESULT_STATUSES } } },
      { $group: { _id: '$student', attempts: { $sum: 1 }, average: { $avg: '$scorePercent' } } },
    ]),
  ]);
  const byUser = new Map(stats.map((row) => [String(row._id), row]));

  return {
    items: rows.map((m) => {
      const stat = byUser.get(String(m.user?._id));
      return {
        id: String(m._id),
        userId: m.user?._id ? String(m.user._id) : null,
        fullName: m.user?.fullName ?? 'Student',
        email: m.user?.email ?? '',
        status: m.status === 'suspended' ? 'suspended' : m.status === 'active' ? 'active' : 'invited',
        role: m.role,
        attempts: stat?.attempts ?? 0,
        average: stat?.average == null ? null : Math.round(stat.average * 10) / 10,
        joinedAt: m.joinedAt ?? m.createdAt ?? null,
      };
    }),
    page,
    limit,
    total,
  };
};

/** Suspend or reinstate a student. The membership id is the student id used in the console. */
export const setStudentStatus = async (orgId, studentId, status) => {
  await requireWritableSubscription(orgId);
  if (status === 'active') {
    const current = await OrgMembership.findOne({ _id: studentId, organization: orgId, role: 'student' }).select('status').lean();
    if (current && current.status !== 'active') await assertStudentCap(orgId);
  }
  const m = await OrgMembership.findOneAndUpdate(
    { _id: studentId, organization: orgId, role: 'student', status: { $in: ['active', 'suspended'] } },
    { $set: { status } },
    { new: true },
  );
  if (!m) throw new AppError(404, 'STUDENT_NOT_FOUND', 'That student does not exist.');
  return { id: String(m._id), status: m.status };
};

/** One student, and the papers they have taken. */
export const getStudent = async (orgId, studentId) => {
  const m = await OrgMembership.findOne({ _id: studentId, organization: orgId })
    .populate('user', 'fullName email username')
    .lean();
  if (!m) throw new AppError(404, 'STUDENT_NOT_FOUND', 'That student does not exist.');

  const attempts = m.user?._id
    ? await OrgAttempt.find({
        organization: orgId,
        student: m.user._id,
        status: { $in: RESULT_STATUSES },
      })
        .sort({ submittedAt: -1 })
        .populate('exam', 'title')
        .lean()
    : [];
  const stat = attempts.length
    ? attempts.reduce((sum, row) => sum + (row.scorePercent ?? 0), 0) / attempts.length
    : null;

  return {
    student: {
      id: String(m._id),
      userId: m.user?._id ? String(m.user._id) : null,
      fullName: m.user?.fullName ?? 'Student',
      email: m.user?.email ?? '',
      status: m.status === 'active' ? 'active' : 'invited',
      role: m.role,
      attempts: attempts.length,
      average: stat == null ? null : Math.round(stat * 10) / 10,
      joinedAt: m.joinedAt ?? m.createdAt ?? null,
    },
    attempts: attempts.map((row) => ({
      id: String(row._id),
      examId: String(row.exam?._id ?? row.exam),
      examTitle: row.examTitle || row.exam?.title || '',
      scorePercent: row.scorePercent,
      correct: row.correctCount,
      total: row.total,
      timeMinutes: row.timeMinutes,
      submittedAt: row.submittedAt,
      status: row.status,
      focusLossCount: row.focusLossCount ?? 0,
      autoSubmittedReason: row.autoSubmittedReason ?? null,
    })),
  };
};

/* -------------------------------------------------------------- community */

/** The card reads `post.time`, so the view carries a short human date alongside the ISO timestamp. */
const shortDate = (value) => {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(date);
};

export const toPostView = (post) => ({
  id: String(post._id),
  type: post.type ?? 'announcement',
  text: post.text,
  pinned: Boolean(post.pinned),
  hidden: Boolean(post.hidden),
  time: shortDate(post.createdAt),
  createdAt: post.createdAt ?? null,
  updatedAt: post.updatedAt ?? null,
});

export const listPosts = async (orgId) => {
  const rows = await OrgPost.find({ organization: orgId }).sort({ pinned: -1, createdAt: -1 }).limit(500).lean();
  return { items: rows.map(toPostView), total: rows.length };
};

export const createPost = async (orgId, body, actorId) => {
  await requireWritableSubscription(orgId);
  assertFeature(await entitlementsFor(orgId), 'announcements');
  const post = await OrgPost.create({
    organization: orgId,
    type: body.type ?? 'announcement',
    text: body.text,
    pinned: Boolean(body.pinned),
    hidden: Boolean(body.hidden),
    createdBy: actorId,
  });
  return toPostView(post.toObject());
};

export const updatePost = async (orgId, postId, body) => {
  await requireWritableSubscription(orgId);
  assertFeature(await entitlementsFor(orgId), 'announcements');
  const doc = {};
  for (const key of ['type', 'text', 'pinned', 'hidden']) {
    if (body[key] !== undefined) doc[key] = body[key];
  }
  const updated = await OrgPost.findOneAndUpdate(
    { _id: postId, organization: orgId },
    { $set: doc },
    { new: true, runValidators: true },
  ).lean();
  if (!updated) throw new AppError(404, 'POST_NOT_FOUND', 'That post does not exist.');
  return toPostView(updated);
};

export const deletePost = async (orgId, postId) => {
  await requireWritableSubscription(orgId);
  assertFeature(await entitlementsFor(orgId), 'announcements');
  const removed = await OrgPost.findOneAndDelete({ _id: postId, organization: orgId }).lean();
  if (!removed) throw new AppError(404, 'POST_NOT_FOUND', 'That post does not exist.');
  return { id: String(postId), deleted: true };
};

/** What a student sees on the tenant home page: visible posts, pinned first. */
export const listAnnouncements = async (orgId) => {
  const rows = await OrgPost.find({ organization: orgId, hidden: { $ne: true } })
    .sort({ pinned: -1, createdAt: -1 })
    .limit(100)
    .lean();
  return { items: rows.map(toPostView) };
};

/* -------------------------------------------------------- reported questions */

const flagQuestionKey = (flag) => (flag.question?._id ? String(flag.question._id) : String(flag.question ?? ''));

export const toFlagView = (flag, reportCount = 1) => ({
  id: String(flag._id),
  status: flag.status ?? 'open',
  reason: flag.reason ?? 'other',
  note: flag.note ?? '',
  resolution: flag.resolution ?? '',
  examTitle: flag.examTitle ?? '',
  reportCount,
  studentName: flag.reporter?.fullName || flag.student?.fullName || null,
  question: flag.question?.stem ? toQuestionView(flag.question) : null,
  createdAt: flag.createdAt ?? null,
  resolvedAt: flag.resolvedAt ?? null,
});

/**
 * The console queue. Every row carries how many students reported its question, because one
 * confused student and ten are different problems.
 */
export const listFlags = async (orgId) => {
  const rows = await OrgQuestionFlag.find({ organization: orgId })
    .sort({ status: 1, createdAt: -1 })
    .limit(1000)
    .populate('question')
    .populate('student', 'fullName')
    .lean();
  const perQuestion = new Map();
  for (const row of rows) {
    const key = flagQuestionKey(row);
    perQuestion.set(key, (perQuestion.get(key) ?? 0) + 1);
  }
  const counts = { open: 0, resolved: 0, dismissed: 0 };
  for (const row of rows) {
    if (counts[row.status] !== undefined) counts[row.status] += 1;
  }
  return {
    items: rows.map((row) => toFlagView(row, perQuestion.get(flagQuestionKey(row)) ?? 1)),
    counts,
  };
};

export const updateFlag = async (orgId, flagId, body, actorId, { all = false } = {}) => {
  await requireWritableSubscription(orgId);
  assertFeature(await entitlementsFor(orgId), 'reports');
  const flag = await OrgQuestionFlag.findOne({ _id: flagId, organization: orgId });
  if (!flag) throw new AppError(404, 'FLAG_NOT_FOUND', 'That report does not exist.');

  const nextStatus = body.status;
  const resolution = body.resolution !== undefined ? String(body.resolution).trim() : flag.resolution ?? '';
  if ((nextStatus === 'resolved' || nextStatus === 'dismissed') && resolution.length < 3) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Add a short resolution note (at least 3 characters) when closing a report.');
  }

  const patch = {
    status: nextStatus,
    resolution,
    ...(nextStatus === 'open'
      ? { resolvedBy: null, resolvedAt: null }
      : { resolvedBy: actorId ?? null, resolvedAt: new Date() }),
  };

  if (all && flag.question) {
    await OrgQuestionFlag.updateMany({ organization: orgId, question: flag.question, status: 'open' }, { $set: patch });
  }
  Object.assign(flag, patch);
  await flag.save();
  await flag.populate([
    { path: 'question' },
    { path: 'student', select: 'fullName' },
  ]);
  const reportCount = await OrgQuestionFlag.countDocuments({ organization: orgId, question: flag.question?._id ?? null });
  return toFlagView(flag.toObject(), Math.max(1, reportCount));
};

/**
 * A student reports a question they were given. One row per student per question; a repeat
 * updates the note rather than piling up duplicates. Only a student who has actually seen the
 * question (it is on one of their papers) may report it.
 */
export const flagQuestion = async (org, user, questionId, body = {}) => {
  assertFeature(await entitlementsFor(org._id), 'reports');

  const question = await OrgQuestion.findOne({
    _id: questionId,
    organization: org._id,
    softDeleted: { $ne: true },
  })
    .select('_id')
    .lean();
  if (!question) throw new AppError(404, 'QUESTION_NOT_FOUND', 'That question does not exist.');

  const attempt = await OrgAttempt.findOne({
    organization: org._id,
    student: user._id,
    'questions.question': questionId,
  })
    .sort({ createdAt: -1 })
    .select('examTitle')
    .lean();
  if (!attempt) {
    throw new AppError(403, 'NOT_A_PARTICIPANT', 'You can only report a question you have seen in an exam.');
  }

  const flag = await OrgQuestionFlag.findOneAndUpdate(
    { organization: org._id, question: questionId, student: user._id },
    {
      $set: {
        reason: body.reason ?? 'other',
        note: body.note ?? '',
        examTitle: attempt.examTitle ?? '',
        reporter: { fullName: user.fullName ?? '', email: user.email ?? '' },
      },
      $setOnInsert: { status: 'open' },
    },
    { upsert: true, new: true, runValidators: true },
  ).lean();
  return { ok: true, flagId: String(flag._id) };
};

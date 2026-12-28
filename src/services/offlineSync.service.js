import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { ExamSession } from '../models/ExamSession.js';
import { Question } from '../models/Question.js';
import { Subject } from '../models/Subject.js';
import { User } from '../models/User.js';
import { AppError } from '../utils/AppError.js';
import { publishedQuestionFilter } from '../utils/publishedQuestion.js';
import { mediaSnapshot, mediaView } from '../utils/questionGroups.js';

/**
 * The three endpoints behind the phone's offline-first store:
 *
 * - `questionBank`: a subject's questions, answer key included, for sitting it
 *   with no connection. Only for subjects the student has picked, so one
 *   account can't walk off with the whole catalogue.
 * - `uploadOfflineAttempt`: a paper sat offline. The server marks it again
 *   from its own copy of the questions and never trusts the phone's score.
 * - `pull`: everything of this student's that changed since the phone's last
 *   copy, for the phone's local backup.
 */

const summary = (s) => ({
  id: String(s._id),
  subjectCode: s.subjectCode,
  status: s.status,
  score: s.score ?? null,
  correctCount: s.correctCount ?? null,
  totalQuestions: s.totalQuestions,
  startedAt: s.startedAt,
  submittedAt: s.submittedAt ?? null,
  updatedAt: s.updatedAt,
  clientId: s.clientId ?? null,
});

/** Changes when any active question in the subject is added, edited or retired. */
const bankVersion = async (subjectId) => {
  const [row] = await Question.aggregate([
    { $match: { subject: subjectId, ...publishedQuestionFilter } },
    { $group: { _id: null, count: { $sum: 1 }, latest: { $max: '$updatedAt' } } },
  ]);
  const count = row?.count ?? 0;
  const latest = row?.latest ? new Date(row.latest).getTime() : 0;
  const version = crypto.createHash('sha256').update(`${subjectId}:${count}:${latest}`).digest('hex').slice(0, 16);
  return { version, count };
};

export const questionBank = async (studentId, subjectId, { meta = false } = {}) => {
  const subject = await Subject.findById(subjectId);
  if (!subject || subject.isActive === false) {
    throw new AppError(404, 'SUBJECT_NOT_FOUND', 'That subject was not found.');
  }
  const user = await User.findById(studentId).select('pinnedSubjects');
  const picked = (user?.pinnedSubjects ?? []).some((id) => String(id) === String(subject._id));
  if (!picked) {
    throw new AppError(403, 'NOT_PICKED', 'Add this subject to your subjects to download it.');
  }

  const stamp = await bankVersion(subject._id);
  if (meta) return { bank: stamp };

  const questions = await Question.find({ subject: subject._id, ...publishedQuestionFilter })
    .select('stem options correctIndex explanation topicId topic stemImageUrl optionImageUrls explanationImageUrl passageText passageImageUrl groupId groupOrder')
    .sort({ _id: 1 })
    .lean();
  return {
    bank: {
      subjectId: String(subject._id),
      subjectCode: subject.code,
      subjectTitle: subject.title,
      version: stamp.version,
      count: questions.length,
      questions: questions.map((q) => ({
        id: String(q._id),
        stem: q.stem,
        options: q.options,
        ...mediaView(q, { includeExplanation: true }),
        correctIndex: q.correctIndex,
        explanation: q.explanation ?? null,
        topicId: q.topicId ?? null,
        topic: q.topic ?? null,
      })),
    },
  };
};

// Clocks on phones drift; this much is tolerated either side.
const CLOCK_SKEW_MS = 10 * 60 * 1000;
// A paper sat on a phone that stayed offline a long time still counts, up to this age.
const MAX_AGE_MS = 60 * 24 * 60 * 60 * 1000;

export const uploadOfflineAttempt = async (studentId, body, now = new Date()) => {
  const { clientId, subject: code, durationMinutes, answers } = body;
  const startedAt = new Date(body.startedAt);
  const submittedAt = new Date(body.submittedAt);

  // Already stored: hand back the same row, so a retry is free.
  const existing = await ExamSession.findOne({ student: studentId, clientId });
  if (existing) return { session: summary(existing), duplicate: true };

  if (submittedAt < startedAt) {
    throw new AppError(422, 'BAD_TIMES', 'This paper finished before it started.');
  }
  if (submittedAt.getTime() > now.getTime() + CLOCK_SKEW_MS) {
    throw new AppError(422, 'BAD_TIMES', 'This paper finished in the future.');
  }
  if (now.getTime() - startedAt.getTime() > MAX_AGE_MS) {
    throw new AppError(422, 'TOO_OLD', 'This paper is too old to upload.');
  }
  const allowedMs = durationMinutes * 60 * 1000 + CLOCK_SKEW_MS;
  if (submittedAt.getTime() - startedAt.getTime() > allowedMs) {
    throw new AppError(422, 'BAD_TIMES', 'This paper ran longer than its time limit.');
  }

  const subject = await Subject.findOne({ code: String(code).toUpperCase() });
  if (!subject) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'That subject was not found.');

  const ids = answers.map((a) => a.questionId);
  if (new Set(ids).size !== ids.length) {
    throw new AppError(422, 'DUPLICATE_QUESTION', 'A question appears twice in this paper.');
  }
  if (!ids.every((id) => mongoose.isValidObjectId(id))) {
    throw new AppError(422, 'UNKNOWN_QUESTION', 'This paper has a question we do not know.');
  }
  // Retired questions still count: the student downloaded them in good faith.
  // Unpublished ones never count: they were never downloadable.
  const found = await Question.find({
    _id: { $in: ids },
    subject: subject._id,
    $or: [{ status: 'published' }, { status: { $exists: false } }, { status: null }],
  })
    .select('stem options correctIndex explanation topic stemImageUrl optionImageUrls explanationImageUrl passageText passageImageUrl groupId groupOrder')
    .lean();
  if (found.length !== ids.length) {
    throw new AppError(422, 'UNKNOWN_QUESTION', 'This paper has a question we do not know.');
  }
  const byId = new Map(found.map((q) => [String(q._id), q]));

  const questions = answers.map((a) => {
    const q = byId.get(a.questionId);
    const picked = a.selectedOption;
    return {
      question: q._id,
      stem: q.stem,
      options: q.options,
      ...mediaSnapshot(q),
      correctOption: q.correctIndex,
      explanation: q.explanation,
      topic: q.topic,
      selectedOption: Number.isInteger(picked) && picked >= 0 && picked < q.options.length ? picked : null,
      markedForReview: false,
    };
  });
  const correctCount = questions.filter((q) => q.selectedOption === q.correctOption).length;

  try {
    const session = await ExamSession.create({
      student: studentId,
      subject: subject._id,
      subjectCode: subject.code,
      status: 'submitted',
      durationMinutes,
      startedAt,
      submittedAt,
      expiresAt: new Date(startedAt.getTime() + durationMinutes * 60 * 1000),
      timeTakenSeconds: Math.round((submittedAt - startedAt) / 1000),
      questions,
      totalQuestions: questions.length,
      correctCount,
      score: Math.round((correctCount / questions.length) * 100),
      clientId,
    });
    return { session: summary(session), duplicate: false };
  } catch (err) {
    // Two uploads of the same paper racing: the other one won, return it.
    if (err?.code === 11000) {
      const row = await ExamSession.findOne({ student: studentId, clientId });
      if (row) return { session: summary(row), duplicate: true };
    }
    throw err;
  }
};

/** Max rows per pull page. */
export const PULL_LIMIT = 200;

/**
 * The cursor is "<updatedAt ISO>|<id>", so rows sharing a timestamp across a
 * page edge are never skipped or sent twice.
 */
export const pull = async (studentId, { since, limit = PULL_LIMIT } = {}) => {
  const filter = { student: studentId };
  if (since) {
    const [iso, id] = String(since).split('|');
    const at = new Date(iso);
    if (Number.isNaN(at.getTime())) {
      throw new AppError(422, 'BAD_CURSOR', 'That sync cursor is not valid.');
    }
    filter.$or = id && mongoose.isValidObjectId(id)
      ? [{ updatedAt: { $gt: at } }, { updatedAt: at, _id: { $gt: new mongoose.Types.ObjectId(id) } }]
      : [{ updatedAt: { $gt: at } }];
  }
  const rows = await ExamSession.find(filter)
    .sort({ updatedAt: 1, _id: 1 })
    .limit(limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    sessions: page.map(summary),
    cursor: last ? `${last.updatedAt.toISOString()}|${last._id}` : since ?? null,
    hasMore: rows.length > limit,
  };
};

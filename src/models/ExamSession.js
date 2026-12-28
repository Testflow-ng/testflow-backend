import mongoose from 'mongoose';
import { snapshotMediaFields } from '../utils/questionGroups.js';

/**
 * A per-question snapshot taken at session start. `options` is already shuffled
 * for this attempt; `correctOption` is the index of the right answer WITHIN that
 * shuffled array. `correctOption` and `explanation` are answer-key data and must
 * never reach the student before submission (see the service projections and the
 * defensive toJSON transform below).
 */
const sessionQuestionSchema = new mongoose.Schema(
  {
    question: { type: mongoose.Schema.Types.ObjectId, ref: 'Question', required: true },
    stem: { type: String, required: true },
    options: { type: [String], required: true },
    correctOption: { type: Number, required: true },
    explanation: { type: String },
    ...snapshotMediaFields(),
    // Snapshotted so the printed report's topic breakdown is the paper the student actually
    // sat, even if the bank question is retopiced later.
    topic: { type: String, trim: true, maxlength: 160 },
    selectedOption: { type: Number, default: null },
    markedForReview: { type: Boolean, default: false },
  },
  { _id: false },
);

const examSessionSchema = new mongoose.Schema(
  {
    student: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    subject: { type: mongoose.Schema.Types.ObjectId, ref: 'Subject', required: true },
    subjectCode: { type: String, required: true },
    status: {
      type: String,
      enum: ['in_progress', 'submitted', 'abandoned'],
      default: 'in_progress',
    },
    durationMinutes: { type: Number, required: true },
    startedAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, required: true },
    submittedAt: { type: Date },
    timeTakenSeconds: { type: Number },
    questions: { type: [sessionQuestionSchema], required: true },
    totalQuestions: { type: Number, required: true },
    correctCount: { type: Number },
    score: { type: Number },
    strikes: { type: Number, default: 0 }, // For focus detection (anti-cheating)
    // Whether this sitting may use the on-screen calculator. Copied from the subject at
    // start so the paper keeps the rule it was launched under.
    allowCalculator: { type: Boolean, default: true },
    // The token in the public result link. Opaque on purpose: the attempt id is never the thing
    // in the URL, and clearing this field is what revokes a link. Absent until a student shares.
    shareToken: { type: String },
    // Set on papers sat offline: the phone's own id for the attempt, so a
    // retried upload lands once. Absent on papers sat online.
    clientId: { type: String, trim: true, maxlength: 80 },
  },
  { timestamps: true },
);

// At most one in-progress session per student+subject (enforces the resume
// invariant even under a start race).
examSessionSchema.index(
  { student: 1, subject: 1 },
  { unique: true, partialFilterExpression: { status: 'in_progress' } },
);
examSessionSchema.index({ student: 1, createdAt: -1 });
// One stored attempt per offline paper, however many times the phone retries.
examSessionSchema.index(
  { student: 1, clientId: 1 },
  { unique: true, partialFilterExpression: { clientId: { $type: 'string' } } },
);
// The phone's sync pull: what changed for this student since its last copy.
examSessionSchema.index({ student: 1, updatedAt: 1, _id: 1 });
// Looking a shared attempt up by token, and never handing the same token to two attempts.
examSessionSchema.index({ shareToken: 1 }, { unique: true, sparse: true });

// Defense in depth: even if a raw session is ever serialized, strip the answer key.
examSessionSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    delete ret._id;
    if (Array.isArray(ret.questions)) {
      ret.questions.forEach((question) => {
        delete question.correctOption;
        delete question.explanation;
        delete question.explanationImageUrl;
      });
    }
    return ret;
  },
});

// Admin command centre reporting indexes (status/date aggregations).
examSessionSchema.index({ status: 1, submittedAt: -1 });
examSessionSchema.index({ subjectCode: 1, status: 1, submittedAt: -1 });
examSessionSchema.index({ status: 1, createdAt: -1 });
examSessionSchema.index({ student: 1, status: 1, submittedAt: -1 });

export const ExamSession = mongoose.model('ExamSession', examSessionSchema);

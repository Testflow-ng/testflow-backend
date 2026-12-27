import mongoose from 'mongoose';
import { DEFAULT_INTEGRITY, FOCUS_LOSS_EVENT_TYPES } from '../config/examIntegrity.js';
import { integritySchema } from './OrgExam.js';

export const ORG_ATTEMPT_STATUSES = Object.freeze(['in_progress', 'submitted', 'timed_out']);

/**
 * Why a paper was ended by the server rather than the student. There is no
 * separate `auto_submitted` status: the paper is `submitted` like any other
 * (so result counts and averages keep working) and this field says why.
 */
export const AUTO_SUBMITTED_REASONS = Object.freeze(['focus_loss']);

const focusLossEventSchema = new mongoose.Schema(
  {
    type: { type: String, enum: FOCUS_LOSS_EVENT_TYPES, required: true },
    // Server receipt time, never the client's clock.
    at: { type: Date, required: true },
    // Reported after a connection drop: logged for the record, never counted.
    offline: { type: Boolean, default: false },
  },
  { _id: false },
);

const optionSchema = new mongoose.Schema(
  {
    text: { type: String, trim: true, default: '' },
    imageUrl: { type: String, trim: true, default: null },
  },
  { _id: false },
);

/**
 * The paper as it was handed to this student.
 *
 * An organisation may edit a question after an exam has run. Every attempt keeps its own copy, so
 * an old score and its corrections can never be rewritten by a later edit to the bank.
 */
const snapshotQuestionSchema = new mongoose.Schema(
  {
    question: { type: mongoose.Schema.Types.ObjectId, ref: 'OrgQuestion', required: true },
    stem: { type: String, required: true },
    stemImageUrl: { type: String, trim: true, default: null },
    options: { type: [optionSchema], default: [] },
    correctIndex: { type: Number, required: true },
    explanation: { type: String, default: '' },
    explanationImageUrl: { type: String, trim: true, default: null },
    topic: { type: String, trim: true, default: '' },
  },
  { _id: false },
);

const answerSchema = new mongoose.Schema(
  {
    question: { type: mongoose.Schema.Types.ObjectId, ref: 'OrgQuestion', required: true },
    selectedIndex: { type: Number, default: null },
    correct: { type: Boolean, default: false },
  },
  { _id: false },
);

/**
 * One student sitting one organisation exam.
 *
 * `endsAt` is set from the server clock at start. A live exam ends at `startsAt + duration` for
 * everyone, so a late joiner gets only the time that is left. The paper is marked once, on submit
 * or when the clock runs out, and the score fields are frozen from then on.
 */
const orgAttemptSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    exam: { type: mongoose.Schema.Types.ObjectId, ref: 'OrgExam', required: true, index: true },
    student: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    examTitle: { type: String, trim: true, default: '' },
    attemptNumber: { type: Number, default: 1, min: 1 },
    status: { type: String, enum: ORG_ATTEMPT_STATUSES, default: 'in_progress' },
    questions: { type: [snapshotQuestionSchema], default: [] },
    answers: { type: [answerSchema], default: [] },
    correctCount: { type: Number, default: 0, min: 0 },
    total: { type: Number, default: 0, min: 0 },
    // Copied from the exam at start, so a later rules edit cannot rescore this paper.
    marksPerQuestion: { type: Number, default: 1, min: 0 },
    negativeMarking: { type: Number, default: 0, min: 0 },
    scorePercent: { type: Number, default: null },
    // Copied from the exam at start, like the marking rules above.
    integrity: { type: integritySchema, default: () => ({ ...DEFAULT_INTEGRITY }) },
    focusLossEvents: { type: [focusLossEventSchema], default: [] },
    // Counted losses only: offline events and deduped bursts are excluded.
    focusLossCount: { type: Number, default: 0, min: 0 },
    autoSubmittedReason: { type: String, enum: [...AUTO_SUBMITTED_REASONS, null], default: null },
    // The retake grant this sitting consumed, when it ran past the attempt limit.
    retakeGrant: { type: mongoose.Schema.Types.ObjectId, ref: 'OrgRetakeGrant', default: null },
    timeMinutes: { type: Number, default: null },
    startedAt: { type: Date, default: Date.now },
    endsAt: { type: Date, required: true },
    submittedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

orgAttemptSchema.index({ organization: 1, exam: 1, status: 1 });
orgAttemptSchema.index({ organization: 1, student: 1, submittedAt: -1 });
orgAttemptSchema.index({ exam: 1, student: 1, attemptNumber: 1 }, { unique: true });

orgAttemptSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    ret.id = ret._id;
    delete ret._id;
    return ret;
  },
});

// Admin command centre reporting indexes (status/date aggregations).
orgAttemptSchema.index({ status: 1, submittedAt: -1 });
orgAttemptSchema.index({ organization: 1, status: 1, submittedAt: -1 });
orgAttemptSchema.index({ startedAt: -1 });

export const OrgAttempt = mongoose.model('OrgAttempt', orgAttemptSchema);

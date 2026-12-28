import mongoose from 'mongoose';
import { DEFAULT_INTEGRITY, FOCUS_LOSS_ACTIONS } from '../config/examIntegrity.js';

/**
 * The integrity settings an organisation opts into for one exam. Shared with
 * `OrgAttempt`, which snapshots them at start so a later edit to the exam
 * cannot change the rules of a paper already being sat.
 */
export const integritySchema = new mongoose.Schema(
  {
    strictMode: { type: Boolean, default: DEFAULT_INTEGRITY.strictMode },
    // Only enforced while `strictMode` is on; stored either way.
    disableCopy: { type: Boolean, default: DEFAULT_INTEGRITY.disableCopy },
    maxFocusLoss: { type: Number, default: DEFAULT_INTEGRITY.maxFocusLoss, min: 0, max: 20 },
    focusLossAction: { type: String, enum: FOCUS_LOSS_ACTIONS, default: DEFAULT_INTEGRITY.focusLossAction },
    singleAttempt: { type: Boolean, default: DEFAULT_INTEGRITY.singleAttempt },
    allowRetakes: { type: Boolean, default: DEFAULT_INTEGRITY.allowRetakes },
  },
  { _id: false },
);

/**
 * An exam an organisation builds and runs for its own students.
 *
 * The field names follow the console's settings form, not the platform CBT: `mode` (anytime or a
 * live start), `startsAt`, `access` (link, invited or a code) and `showCorrections` (what a student
 * sees after submitting). The console is the contract here; a second set of aliases would only
 * create two ways to say the same thing.
 *
 * The console creates an exam from a title and a mode before any questions exist, so the question
 * list starts empty and is filled in later. `questionCount` is derived from `questionIds`, never
 * stored separately.
 *
 * `priceMinor > 0` makes it a paid exam. Paid exams cannot go live without an active payout
 * account, which is enforced in the console service rather than here.
 */
const orgExamSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    title: { type: String, required: true, trim: true, maxlength: 200 },
    instructions: { type: String, trim: true, default: '', maxlength: 5000 },

    mode: { type: String, enum: ['anytime', 'live'], default: 'anytime' },
    // Only meaningful in live mode: when everyone starts together.
    startsAt: { type: Date, default: null },
    durationMinutes: { type: Number, required: true, min: 1, max: 600 },

    questionIds: { type: [mongoose.Schema.Types.ObjectId], ref: 'OrgQuestion', default: [] },

    access: { type: String, enum: ['link', 'invited', 'code'], default: 'link' },
    // Legacy plaintext code (pre-hash rows only). New writes store only the hash below
    // and clear this; a successful legacy sign-in migrates the row.
    accessCode: { type: String, trim: true, maxlength: 20, default: '', select: false },
    accessCodeHash: { type: String, trim: true, default: null, select: false },
    // With access 'invited': the email addresses allowed to see and sit this exam. Emails, not accounts,
    // so a student can be listed before they sign up.
    allowedEmails: { type: [String], default: [] },

    // What a student sees after submitting. `score_only` records the paper but shows only the
    // score; `hidden` records it for the owner alone.
    showCorrections: { type: String, enum: ['now', 'after_exam', 'score_only', 'hidden'], default: 'now' },

    shuffleQuestions: { type: Boolean, default: true },
    shuffleOptions: { type: Boolean, default: false },
    marksPerQuestion: { type: Number, default: 1, min: 0 },
    negativeMarking: { type: Number, default: 0, min: 0 },
    attemptsAllowed: { type: Number, default: 1, min: 1 },
    // Opt-in sitting rules (strict mode, focus loss, single attempt). Not
    // plan-gated: every plan may switch them on per exam.
    integrity: { type: integritySchema, default: () => ({ ...DEFAULT_INTEGRITY }) },

    priceMinor: { type: Number, default: 0, min: 0 },
    currency: { type: String, default: 'NGN', uppercase: true },
    // How payments behave on retakes: 'per_session' requires a payment for every attempt,
    // 'once' unlocks all allowed attempts with a single payment.
    paymentPolicy: { type: String, enum: ['per_session', 'once'], default: 'per_session' },

    status: { type: String, enum: ['draft', 'published', 'archived'], default: 'draft' },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

orgExamSchema.index({ organization: 1, status: 1, startsAt: 1 });
orgExamSchema.index({ organization: 1, title: 1 });

orgExamSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    ret.id = ret._id;
    delete ret._id;
    return ret;
  },
});

// Admin command centre reporting indexes (status/date aggregations).
orgExamSchema.index({ status: 1, createdAt: -1 });

export const OrgExam = mongoose.model('OrgExam', orgExamSchema);

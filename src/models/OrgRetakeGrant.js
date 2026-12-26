import mongoose from 'mongoose';

/**
 * One extra sitting an organisation grants a student for one exam.
 *
 * A grant is only consumed when the student starts past their attempt limit
 * (the exam's `attemptsAllowed`, or one sitting for a single-attempt exam):
 * granting one early never eats into the attempts they already have. The
 * oldest unused grant is spent first, and `usedAt` is what marks it spent.
 */
const orgRetakeGrantSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    exam: { type: mongoose.Schema.Types.ObjectId, ref: 'OrgExam', required: true, index: true },
    student: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    grantedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    reason: { type: String, trim: true, maxlength: 500, default: '' },
    usedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

orgRetakeGrantSchema.index({ organization: 1, exam: 1, student: 1, usedAt: 1, createdAt: 1 });

orgRetakeGrantSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    ret.id = ret._id;
    delete ret._id;
    return ret;
  },
});

export const OrgRetakeGrant = mongoose.model('OrgRetakeGrant', orgRetakeGrantSchema);

import mongoose from 'mongoose';

export const QUESTION_BATCH_STATUSES = Object.freeze([
  'draft', 'in_review', 'approved', 'published', 'rejected', 'rolled_back',
]);

/** A generated/imported question set awaiting review before it reaches students. */
const questionImportBatchSchema = new mongoose.Schema(
  {
    subject: { type: mongoose.Schema.Types.ObjectId, ref: 'Subject', required: true, index: true },
    sourceBook: { type: mongoose.Schema.Types.ObjectId, ref: 'Book' },
    sourceName: { type: String, trim: true, maxlength: 300 },
    sourceChecksum: { type: String, trim: true, maxlength: 128 },
    pageRange: { type: String, trim: true, maxlength: 80 },
    status: { type: String, enum: QUESTION_BATCH_STATUSES, default: 'draft', index: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    reviewNotes: { type: String, trim: true, maxlength: 2000, default: '' },
    counts: {
      submitted: { type: Number, default: 0 },
      valid: { type: Number, default: 0 },
      duplicate: { type: Number, default: 0 },
      rejected: { type: Number, default: 0 },
      published: { type: Number, default: 0 },
    },
    questionIds: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Question' }],
  },
  { timestamps: true },
);

questionImportBatchSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    ret.id = ret._id;
    delete ret._id;
    return ret;
  },
});

export const QuestionImportBatch = mongoose.model('QuestionImportBatch', questionImportBatchSchema);

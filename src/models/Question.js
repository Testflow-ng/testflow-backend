import mongoose from 'mongoose';
import { questionMediaFields } from '../utils/questionGroups.js';

const questionSchema = new mongoose.Schema(
  {
    subject: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Subject',
      required: true,
      index: true,
    },
    stem: { type: String, required: true, trim: true, maxlength: 2000 },
    options: {
      type: [String],
      required: true,
      validate: {
        validator: (arr) =>
          Array.isArray(arr) &&
          arr.length >= 2 &&
          arr.length <= 6 &&
          arr.every((option) => typeof option === 'string' && option.trim().length > 0) &&
          new Set(arr.map((option) => option.trim())).size === arr.length,
        message: 'A question must have 2 to 6 distinct, non-empty options.',
      },
    },
    correctIndex: { type: Number, required: true, min: 0 },
    explanation: { type: String, trim: true, maxlength: 2000 },
    // Images/passage/group: option images are a parallel array aligned with
    // `options` (null = no image), so option text stays plain strings.
    optionImageUrls: { type: [String], default: [] },
    ...questionMediaFields(),
    topicId: { type: String, trim: true, maxlength: 20 },
    topic: { type: String, trim: true, maxlength: 160 },
    subtopic: { type: String, trim: true, maxlength: 160 },
    difficulty: { type: String, enum: ['easy', 'medium', 'hard'], default: 'medium' },
    // Review lifecycle for generated/imported questions. Existing rows default to
    // published; draft batches set status:'draft' and isActive:false together.
    status: { type: String, enum: ['draft', 'in_review', 'approved', 'published', 'rejected', 'archived'], default: 'published', index: true },
    sourceBatch: { type: mongoose.Schema.Types.ObjectId, ref: 'QuestionImportBatch', index: true },
    sourceBook: { type: mongoose.Schema.Types.ObjectId, ref: 'Book' },
    sourcePages: { type: String, trim: true, maxlength: 80 },
    dedupeHash: { type: String, trim: true, maxlength: 128, index: true },
    generatedBy: { type: String, trim: true, maxlength: 80 },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    isActive: { type: Boolean, default: true },
    isShareable: { type: Boolean, default: true },
    shareTitle: { type: String, trim: true, maxlength: 200 },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);

// Cross-field guard: the correct answer must point at an existing option.
questionSchema.pre('validate', function validateCorrectIndex(next) {
  if (Array.isArray(this.options) && this.correctIndex >= this.options.length) {
    this.invalidate('correctIndex', 'correctIndex must reference a valid option.');
  }
  if (
    Array.isArray(this.optionImageUrls) &&
    this.optionImageUrls.length > 0 &&
    this.optionImageUrls.length !== (this.options?.length ?? 0)
  ) {
    this.invalidate('optionImageUrls', 'optionImageUrls must align with options (one entry per option, null for none).');
  }
  next();
});

questionSchema.index({ subject: 1, isActive: 1 });
questionSchema.index({ subject: 1, isActive: 1, status: 1, topic: 1 });
// Backs the admin list query (filter by subject, sort by newest).
questionSchema.index({ subject: 1, createdAt: -1 });

// NOTE: this transform intentionally keeps correctIndex/explanation — question
// routes are admin-only. The exam engine (Phase 4) must project those out when
// serving questions to students.
questionSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    delete ret._id;
    return ret;
  },
});

export const Question = mongoose.model('Question', questionSchema);

import mongoose from 'mongoose';

/**
 * Audit + idempotency record for admin MCP writes. One row per tool call that
 * changes state; repeating an idempotency key returns the stored result.
 */
const adminActionSchema = new mongoose.Schema(
  {
    actor: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    apiToken: { type: mongoose.Schema.Types.ObjectId, ref: 'ApiToken', index: true },
    tool: { type: String, required: true, trim: true, maxlength: 120 },
    scopes: { type: [String], default: [] },
    action: { type: String, required: true, trim: true, maxlength: 120 },
    targetType: { type: String, trim: true, maxlength: 80 },
    targetId: { type: String, trim: true, maxlength: 80 },
    batchId: { type: mongoose.Schema.Types.ObjectId, ref: 'QuestionImportBatch' },
    idempotencyKey: { type: String, required: true, trim: true, maxlength: 200 },
    requestId: { type: String, trim: true, maxlength: 120 },
    before: { type: mongoose.Schema.Types.Mixed },
    after: { type: mongoose.Schema.Types.Mixed },
    result: { type: mongoose.Schema.Types.Mixed },
    approvalNote: { type: String, trim: true, maxlength: 500 },
    ip: { type: String },
    userAgent: { type: String, maxlength: 300 },
    undoneBy: { type: mongoose.Schema.Types.ObjectId, ref: 'AdminAction' },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

adminActionSchema.index({ actor: 1, tool: 1, idempotencyKey: 1 }, { unique: true });
adminActionSchema.index({ createdAt: -1 });

adminActionSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    ret.id = ret._id;
    delete ret._id;
    return ret;
  },
});

// Admin command centre reporting indexes (status/date aggregations).
adminActionSchema.index({ tool: 1, createdAt: -1 });
adminActionSchema.index({ actor: 1, createdAt: -1 });

export const AdminAction = mongoose.model('AdminAction', adminActionSchema);

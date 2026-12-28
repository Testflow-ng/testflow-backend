import mongoose from 'mongoose';

/**
 * Append-only product analytics event. Ids and small sanitized properties only:
 * never email, name, answers, tokens or free text (see productAnalytics.service).
 * actorKey is `u:<userId>` for signed-in users or `a:<anonymousId>` for guests,
 * so funnel unique-actor counts work across the signup boundary per device.
 */
const productEventSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, maxlength: 64 },
    actorKey: { type: String, required: true, maxlength: 80 },
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    anonymousId: { type: String, maxlength: 80 },
    sessionId: { type: String, maxlength: 80 },
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization' },
    path: { type: String, maxlength: 300 },
    source: { type: String, enum: ['client', 'server'], default: 'client' },
    properties: { type: mongoose.Schema.Types.Mixed, default: {} },
    // Retention bound: raw events expire after ~13 months; funnel history beyond
    // that should come from a rollup, not unbounded raw storage.
    expiresAt: { type: Date, default: () => new Date(Date.now() + 400 * 24 * 60 * 60 * 1000) },
  },
  { timestamps: { createdAt: true, updatedAt: false } },
);

productEventSchema.index({ name: 1, createdAt: -1 });
productEventSchema.index({ actorKey: 1, createdAt: -1 });
productEventSchema.index({ createdAt: -1 });
productEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ProductEvent = mongoose.model('ProductEvent', productEventSchema);

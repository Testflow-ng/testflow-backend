import mongoose from 'mongoose';

export const SUB_STATUSES = Object.freeze(['pending', 'active', 'past_due', 'expired', 'cancelled']);

const subscriptionSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true },
    // Free is the default subscription every organisation starts on; Pro and Studio are paid.
    planKey: { type: String, enum: ['free', 'pro', 'studio'], required: true },
    planSnapshot: {
      priceMinor: { type: Number, required: true },
      currency: { type: String, required: true, default: 'NGN', uppercase: true },
      entitlements: {
        type: new mongoose.Schema({
          adsEnabled: { type: Boolean },
          maxExams: { type: Number },
          questionBanks: { type: Boolean },
          announcements: { type: Boolean },
          reports: { type: Boolean },
          paidExams: { type: Boolean },
          liveCbt: { type: Boolean },
          maxStudents: { type: Number },
          maxActiveExams: { type: Number },
          maxExamsPerMonth: { type: Number },
          customDomain: { type: Boolean },
          storageMb: { type: Number },
          maxImages: { type: Number },
          communityEnabled: { type: Boolean },
        }),
        default: {},
      },
    },
    // Subscription lifecycle. The controller, the entitlements lookup and
    // `scripts/subscription-lifecycle.js` all read and write these at the top level; nested under
    // `planSnapshot` they were unknown paths, so strict mode silently dropped every update and
    // `status` never left 'pending'.
    status: { type: String, enum: SUB_STATUSES, default: 'pending' },
    currentPeriodStart: { type: Date, default: Date.now },
    // Null on Free, which never expires. Paid subscriptions always carry a date.
    currentPeriodEnd: { type: Date, default: null },
    // A free Studio trial: Studio entitlements until `trialEndsAt`, then back to Free.
    isTrial: { type: Boolean, default: false },
    trialEndsAt: { type: Date },
    cancelAtPeriodEnd: { type: Boolean, default: false },
    pendingPlanKey: { type: String, enum: ['free', 'pro', 'studio'] },
    graceEndsAt: { type: Date },
    lastPaymentId: { type: String },
    idempotencyKey: { type: String },
    provider: { type: String, enum: ['paystack', 'none'] },
    providerReference: { type: String },
    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: true },
);

subscriptionSchema.index({ organization: 1, status: 1 });
// Sparse, and declared once: a subscription created without a provider idempotency key must not
// collide with the next keyless one, which a plain unique index would.
subscriptionSchema.index({ idempotencyKey: 1 }, { unique: true, sparse: true });

subscriptionSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    ret.id = ret._id;
    delete ret._id;
    return ret;
  },
});

// Admin command centre reporting indexes (status/date aggregations).
subscriptionSchema.index({ status: 1, planKey: 1, currentPeriodEnd: 1 });
subscriptionSchema.index({ isTrial: 1, trialEndsAt: 1 });

export const Subscription = mongoose.model('Subscription', subscriptionSchema);
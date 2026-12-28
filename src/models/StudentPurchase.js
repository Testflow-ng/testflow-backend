import mongoose from 'mongoose';

export const PURCHASE_STATUSES = Object.freeze(['initialized', 'paid', 'failed', 'abandoned', 'refunded']);
export const PURCHASE_PAYMENT_METHODS = Object.freeze(['paystack_checkout', 'paystack_bank_transfer']);

const transferInstructionsSchema = new mongoose.Schema(
  {
    bankName: { type: String },
    accountName: { type: String },
    accountNumber: { type: String },
    amountKobo: { type: Number },
    currency: { type: String, uppercase: true },
    expiresAt: { type: Date },
    displayText: { type: String },
    transferReference: { type: String },
    channel: { type: String },
  },
  { _id: false },
);

/**
 * A one-time purchase of a student plan (see `config/plans.js`). This is the auditable transaction
 * history for the ad-free / live-CBT entitlement: the entitlement itself says what is held now,
 * this says how it was paid for.
 *
 * Amounts are stored in minor units and are copied from the catalogue at checkout time, never from
 * the request. `planSnapshot` freezes the terms of the purchase so a later price or duration change
 * cannot rewrite history (the same pattern as `Subscription.planSnapshot`).
 */
const studentPurchaseSchema = new mongoose.Schema(
  {
    reference: { type: String, required: true, unique: true }, // e.g. TFS-<hex>
    user: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    planKey: { type: String, required: true },
    planSnapshot: {
      name: { type: String, required: true },
      priceMinor: { type: Number, required: true },
      currency: { type: String, required: true, uppercase: true },
      durationDays: { type: Number, required: true },
      entitlementKeys: { type: [String], default: [] },
    },
    amountKobo: { type: Number, required: true },
    currency: { type: String, required: true, default: 'NGN', uppercase: true },
    status: { type: String, enum: PURCHASE_STATUSES, default: 'initialized' },
    provider: { type: String, enum: ['paystack', 'none'], default: 'none' },
    paymentMethod: { type: String, enum: PURCHASE_PAYMENT_METHODS, default: 'paystack_checkout' },
    authorizationUrl: { type: String },
    // Native bank transfer (Paystack "Pay with Transfer") instructions returned by provider.
    // Persisted so refresh/status recovery does not create duplicate pending transactions.
    transferInstructions: { type: transferInstructionsSchema },
    providerChannel: { type: String },
    providerTransactionId: { type: String },
    // Paystack's cut (data.fees) captured at verification. Null = not reported
    // (historic rows); net revenue is only computable where this is set.
    providerFeeKobo: { type: Number, default: null, min: 0 },
    idempotencyKey: { type: String, unique: true, sparse: true },
    paidAt: { type: Date },
    verifiedAt: { type: Date },
    refundedAt: { type: Date },
    refundId: { type: String },
    revokedReason: { type: String, default: null },
    // Recorded instead of activated when the provider reports a different amount/currency.
    mismatch: { type: mongoose.Schema.Types.Mixed, default: null },
    // Provider webhook events already applied, so a redelivery is a no-op.
    processedEventIds: { type: [String], default: [] },
    // Paid-but-not-granted guard: entitlements are granted under a short lease
    // (grantClaimedAt) and stamped when done, so a crash mid-grant is healed by the
    // next status read / webhook redelivery instead of stranding a paid pass.
    entitlementsGrantedAt: { type: Date, default: null },
    grantClaimedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

studentPurchaseSchema.index({ user: 1, createdAt: -1 });
studentPurchaseSchema.index({ status: 1, createdAt: -1 });
// One purchase per (student, idempotency key). Deliberately a PARTIAL index, not `sparse`: a
// compound sparse index still indexes a document that has only one of the two fields, so two
// purchases by the same student that carry no key at all would both index as (user, null) and the
// second would be refused as a duplicate. A buyer is allowed to buy a second pass.
studentPurchaseSchema.index(
  { user: 1, idempotencyKey: 1 },
  { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
);

studentPurchaseSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    ret.id = ret._id;
    delete ret._id;
    return ret;
  },
});

// Admin command centre reporting indexes (status/date aggregations).
studentPurchaseSchema.index({ status: 1, paidAt: -1 });
studentPurchaseSchema.index({ planKey: 1, status: 1, paidAt: -1 });

export const StudentPurchase = mongoose.model('StudentPurchase', studentPurchaseSchema);

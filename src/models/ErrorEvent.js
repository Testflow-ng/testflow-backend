import mongoose from 'mongoose';

/**
 * Lightweight self-hosted error tracking: one row per fingerprint, counted.
 * This is the always-on layer; Sentry (when SENTRY_DSN is set) is additive.
 * No request bodies, cookies, tokens or user emails are stored.
 */
const errorEventSchema = new mongoose.Schema(
  {
    fingerprint: { type: String, required: true, unique: true, maxlength: 64 },
    source: { type: String, enum: ['server', 'client'], default: 'server' },
    name: { type: String, maxlength: 120 },
    message: { type: String, maxlength: 500 },
    code: { type: String, maxlength: 80 },
    statusCode: { type: Number },
    route: { type: String, maxlength: 300 },
    method: { type: String, maxlength: 10 },
    stack: { type: String, maxlength: 4000 },
    release: { type: String, maxlength: 80 },
    count: { type: Number, default: 1, min: 1 },
    firstSeenAt: { type: Date, default: Date.now },
    lastSeenAt: { type: Date, default: Date.now },
    expiresAt: { type: Date, default: () => new Date(Date.now() + 180 * 24 * 60 * 60 * 1000) },
  },
  { timestamps: true },
);

errorEventSchema.index({ lastSeenAt: -1 });
errorEventSchema.index({ source: 1, lastSeenAt: -1 });
errorEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ErrorEvent = mongoose.model('ErrorEvent', errorEventSchema);

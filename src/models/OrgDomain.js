import mongoose from 'mongoose';

const orgDomainSchema = new mongoose.Schema(
  {
    organization: { type: mongoose.Schema.Types.ObjectId, ref: 'Organization', required: true, index: true },
    hostname: { type: String, required: true, lowercase: true, trim: true, index: true },
    type: { type: String, enum: ['subdomain', 'custom'], required: true },
    status: { type: String, enum: ['pending', 'verified', 'active', 'failed', 'removed'], default: 'pending', index: true },
    verification: {
      token: { type: String, select: false },
      method: { type: String, enum: ['dns', 'cname'], default: 'dns' },
      expiresAt: { type: Date },
      lastCheckedAt: { type: Date },
      failures: { type: Number, default: 0 },
    },
    isPrimary: { type: Boolean, default: false },
    verifiedAt: { type: Date },
  },
  { timestamps: true },
);

// One live claim per hostname across the platform; a removed row frees the name for re-claim.
// ($ne is not supported in partial indexes, hence the explicit live-status list. The legacy
// plain unique hostname_1 index must be dropped once per environment:
// src/scripts/drop-orgdomain-hostname-unique.js)
const LIVE_DOMAIN_STATUSES = ['pending', 'verified', 'active', 'failed'];
orgDomainSchema.index(
  { hostname: 1 },
  { unique: true, name: 'hostname_live_unique', partialFilterExpression: { status: { $in: LIVE_DOMAIN_STATUSES } } },
);
orgDomainSchema.index({ status: 1, createdAt: -1 });

orgDomainSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    ret.id = ret._id;
    delete ret._id;
    return ret;
  },
});

export const OrgDomain = mongoose.model('OrgDomain', orgDomainSchema);
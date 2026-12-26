import mongoose from 'mongoose';

export const API_TOKEN_SCOPES = Object.freeze([
  'subjects:read', 'subjects:write', 'subjects:delete',
  'library:read', 'library:draft', 'library:publish', 'library:delete',
  'questions:read', 'questions:draft', 'questions:publish', 'questions:delete',
  'reviews:read', 'reviews:write',
  'reports:read', 'audit:read',
  'users:read', 'users:write', 'users:delete',
  'settings:read', 'settings:write',
  'ads:read', 'ads:write',
  'orgs:read', 'orgs:write',
  'billing:write',
  'notifications:read', 'notifications:write',
  'email:read', 'email:write',
  'tokens:read', 'tokens:write',
  'system:write',
]);

/**
 * Publish/write/delete/money scopes: only a super admin may grant these.
 * Read and draft scopes stay grantable by a normal admin for their own token.
 */
export const ELEVATED_API_TOKEN_SCOPES = Object.freeze([
  'subjects:write', 'subjects:delete',
  'library:publish', 'library:delete',
  'questions:publish', 'questions:delete',
  'reviews:write',
  'users:write', 'users:delete',
  'settings:write', 'ads:write', 'orgs:write', 'billing:write',
  'notifications:write', 'email:write', 'tokens:write', 'system:write',
]);

/** Read + draft scopes a normal admin may grant their own token. */
export const ADMIN_API_TOKEN_SCOPES = Object.freeze(
  API_TOKEN_SCOPES.filter((scope) => !ELEVATED_API_TOKEN_SCOPES.includes(scope)),
);

/**
 * Scoped service token for the admin MCP. Plaintext is shown once at creation;
 * only its SHA-256 hash and a short lookup prefix are stored.
 */
const apiTokenSchema = new mongoose.Schema(
  {
    name: { type: String, required: true, trim: true, maxlength: 120 },
    prefix: { type: String, required: true, index: true, maxlength: 32 },
    tokenHash: { type: String, required: true, unique: true, select: false },
    scopes: { type: [String], enum: API_TOKEN_SCOPES, default: [] },
    owner: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    createdBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    expiresAt: { type: Date, default: null },
    revokedAt: { type: Date, default: null },
    lastUsedAt: { type: Date, default: null },
  },
  { timestamps: true },
);

apiTokenSchema.index({ owner: 1, revokedAt: 1, createdAt: -1 });

apiTokenSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    ret.id = ret._id;
    delete ret._id;
    delete ret.tokenHash;
    return ret;
  },
});

export const ApiToken = mongoose.model('ApiToken', apiTokenSchema);

import crypto from 'node:crypto';
import { ApiToken, API_TOKEN_SCOPES, ELEVATED_API_TOKEN_SCOPES } from '../models/ApiToken.js';
import { User } from '../models/User.js';
import { AppError } from '../utils/AppError.js';
import { isSuspended } from '../utils/accountStatus.js';

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

/**
 * Scope policy: a normal admin may create their own read + draft token.
 * Publish/write scopes, and tokens owned by someone else, are super-admin only.
 */
export const assertTokenCreationAllowed = ({ scopes = [], actor, ownerId }) => {
  const cleanScopes = [...new Set(scopes)];
  const unknown = cleanScopes.filter((scope) => !API_TOKEN_SCOPES.includes(scope));
  if (unknown.length) throw new AppError(422, 'INVALID_SCOPE', `Unknown scope: ${unknown.join(', ')}`);
  if (actor?.role !== 'super_admin') {
    const elevated = cleanScopes.filter((scope) => ELEVATED_API_TOKEN_SCOPES.includes(scope));
    if (elevated.length) {
      throw new AppError(403, 'SUPER_ADMIN_SCOPE', `Only a super admin can grant: ${elevated.join(', ')}`);
    }
    if (ownerId && String(ownerId) !== String(actor?._id)) {
      throw new AppError(403, 'TOKEN_OWNER_FORBIDDEN', 'Admins can only create tokens for their own account.');
    }
  }
  return cleanScopes;
};

export const createApiToken = async ({ name, scopes = [], ownerId, createdBy, actor = null, expiresAt = null }) => {
  const cleanScopes = actor
    ? assertTokenCreationAllowed({ scopes, actor, ownerId })
    : [...new Set(scopes)];
  const owner = await User.findById(ownerId).select('role').lean();
  if (!owner || !['admin', 'super_admin'].includes(owner.role)) {
    throw new AppError(422, 'INVALID_TOKEN_OWNER', 'MCP tokens must belong to an admin account.');
  }
  const secret = crypto.randomBytes(32).toString('base64url');
  const prefix = `tf_mcp_${crypto.randomBytes(4).toString('hex')}`;
  const token = `${prefix}.${secret}`;
  const doc = await ApiToken.create({
    name, prefix, tokenHash: hashToken(token), scopes: cleanScopes,
    owner: ownerId, createdBy, expiresAt,
  });
  // Plaintext returned once, to the creating admin only. Never stored or logged.
  return { token, apiToken: doc.toJSON() };
};

export const listApiTokens = async (actor = null) => {
  const filter = actor && actor.role !== 'super_admin' ? { owner: actor._id } : {};
  return (await ApiToken.find(filter).sort({ createdAt: -1 }).lean()).map((doc) => ({
    id: String(doc._id), name: doc.name, prefix: doc.prefix, scopes: doc.scopes,
    owner: String(doc.owner), expiresAt: doc.expiresAt, revokedAt: doc.revokedAt,
    lastUsedAt: doc.lastUsedAt, createdAt: doc.createdAt,
  }));
};

export const revokeApiToken = async (id, actor = null) => {
  const filter = actor && actor.role !== 'super_admin' ? { _id: id, owner: actor._id } : { _id: id };
  const doc = await ApiToken.findOneAndUpdate(filter, { $set: { revokedAt: new Date() } }, { new: true });
  if (!doc) throw new AppError(404, 'TOKEN_NOT_FOUND', 'That token does not exist.');
  return { id: String(doc._id), revokedAt: doc.revokedAt };
};

/** Verify a bearer token. Returns { apiToken, user } or null. Fail closed. */
export const verifyApiToken = async (raw) => {
  if (!raw || typeof raw !== 'string' || raw.length > 300) return null;
  const doc = await ApiToken.findOne({ tokenHash: hashToken(raw) }).select('+tokenHash');
  if (!doc || doc.revokedAt) return null;
  if (doc.expiresAt && doc.expiresAt.getTime() <= Date.now()) return null;
  const user = await User.findById(doc.owner).select('+role');
  if (!user || isSuspended(user) || !['admin', 'super_admin'].includes(user.role)) return null;
  doc.lastUsedAt = new Date();
  await doc.save().catch(() => {});
  return { apiToken: doc, user };
};

export const hasScope = (apiToken, scope) => Boolean(apiToken?.scopes?.includes(scope));

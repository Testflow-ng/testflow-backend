import crypto from 'node:crypto';
import { ApiToken, API_TOKEN_SCOPES } from '../models/ApiToken.js';
import { User } from '../models/User.js';
import { AppError } from '../utils/AppError.js';

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

export const createApiToken = async ({ name, scopes = [], ownerId, createdBy, expiresAt = null }) => {
  const cleanScopes = [...new Set(scopes)];
  const unknown = cleanScopes.filter((scope) => !API_TOKEN_SCOPES.includes(scope));
  if (unknown.length) throw new AppError(422, 'INVALID_SCOPE', `Unknown scope: ${unknown.join(', ')}`);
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

export const listApiTokens = async () =>
  (await ApiToken.find().sort({ createdAt: -1 }).lean()).map((doc) => ({
    id: String(doc._id), name: doc.name, prefix: doc.prefix, scopes: doc.scopes,
    owner: String(doc.owner), expiresAt: doc.expiresAt, revokedAt: doc.revokedAt,
    lastUsedAt: doc.lastUsedAt, createdAt: doc.createdAt,
  }));

export const revokeApiToken = async (id) => {
  const doc = await ApiToken.findByIdAndUpdate(id, { $set: { revokedAt: new Date() } }, { new: true });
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
  if (!user || !['admin', 'super_admin'].includes(user.role)) return null;
  doc.lastUsedAt = new Date();
  await doc.save().catch(() => {});
  return { apiToken: doc, user };
};

export const hasScope = (apiToken, scope) => Boolean(apiToken?.scopes?.includes(scope));

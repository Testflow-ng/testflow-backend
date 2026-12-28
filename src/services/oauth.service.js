import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';
import { z } from 'zod';
import { config } from '../config/env.js';
import { AuthCode } from '../models/AuthCode.js';
import { User } from '../models/User.js';
import { AppError } from '../utils/AppError.js';
import { hasMembership, defaultActiveProduct } from '../utils/identity.js';
import { verifyPkce } from '../utils/pkce.js';
import { signAccessToken } from './token.service.js';
import { recordAction } from './audit.service.js';
import { accountPayload } from './identity.service.js';
import { assertNotSuspended } from '../utils/accountStatus.js';

const CODE_TTL_MS = 2 * 60 * 1000;
const clientsSchema = z.array(z.object({ id: z.string().min(1).max(60), redirectUris: z.array(z.string().url()).min(1) }));

const BUILTIN_CLIENTS = [
  {
    id: 'testflow-everyone',
    redirectUris: [
      'https://api.testflow.com.ng/api/auth/testflow/callback',
      'http://localhost:5001/api/auth/testflow/callback',
      'http://localhost:5000/api/auth/testflow/callback',
      'http://127.0.0.1:5001/api/auth/testflow/callback',
      'http://127.0.0.1:5000/api/auth/testflow/callback',
    ],
  },
];

let override = null;
/** Test hook. */
export const setClientsForTests = (clients) => { override = clients; };

/** Allow-listed clients from AUTH_CLIENTS (JSON) plus built-in first-party apps. */
export const getClients = () => {
  if (override) return override;
  let parsed = [];
  if (config.AUTH_CLIENTS) {
    try {
      parsed = clientsSchema.parse(JSON.parse(config.AUTH_CLIENTS));
    } catch {
      parsed = [];
    }
  }
  const clientMap = new Map();
  for (const c of BUILTIN_CLIENTS) {
    clientMap.set(c.id, { ...c, redirectUris: [...c.redirectUris] });
  }
  for (const c of parsed) {
    if (clientMap.has(c.id)) {
      const existing = clientMap.get(c.id);
      const uris = new Set([...existing.redirectUris, ...c.redirectUris]);
      clientMap.set(c.id, { ...existing, redirectUris: [...uris] });
    } else {
      clientMap.set(c.id, c);
    }
  }
  return [...clientMap.values()];
};

const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');
const bad = (code, msg, status = 400) => new AppError(status, code, msg);

const validateRedirect = (clientId, redirectUri) => {
  const client = getClients().find((c) => c.id === clientId);
  if (!client) throw bad('INVALID_CLIENT', 'Unknown client.');
  // Exact string match only — no prefix/wildcard matching.
  if (!client.redirectUris.includes(redirectUri)) throw bad('INVALID_REDIRECT_URI', 'Redirect URI is not allowed for this client.');
  const u = new URL(redirectUri);
  const local = ['localhost', '127.0.0.1'].includes(u.hostname);
  if (u.protocol !== 'https:' && !(local && !config.isProduction)) throw bad('INVALID_REDIRECT_URI', 'Redirect URI must use https.');
  if (u.hash) throw bad('INVALID_REDIRECT_URI', 'Redirect URI must not contain a fragment.');
  return u;
};

/** Issue a single-use code for the signed-in user. The client must later present the PKCE verifier. */
export const issueCode = async (user, { clientId, redirectUri, codeChallenge, state, product }, req) => {
  const target = validateRedirect(clientId, redirectUri);
  if (product && !hasMembership(user, product)) {
    const err = bad('NO_MEMBERSHIP', `This account does not have access to ${product}.`, 403);
    err.details = { product, canJoin: true };
    throw err;
  }
  const code = crypto.randomBytes(32).toString('base64url');
  await AuthCode.create({
    codeHash: sha256(code), user: user._id, clientId, redirectUri, codeChallenge, product, expireAt: new Date(Date.now() + CODE_TTL_MS),
  });
  target.searchParams.set('code', code);
  if (state) target.searchParams.set('state', state);
  await recordAction({ actorId: user._id, action: 'OAUTH_CODE_ISSUED', targetId: user._id, targetType: 'User', metadata: { clientId, product }, req });
  return { redirectTo: target.toString() };
};

/** Burn a code and check the client, redirect and PKCE verifier. Returns the code's document. */
export const redeemCode = async ({ code, codeVerifier, clientId, redirectUri }) => {
  const doc = await AuthCode.findOneAndUpdate(
    { codeHash: sha256(code), usedAt: null, expireAt: { $gt: new Date() } }, { $set: { usedAt: new Date() } }, { new: true },
  );
  const invalid = () => bad('INVALID_GRANT', 'The authorization code is invalid, expired or already used.');
  if (!doc) throw invalid();
  if (doc.clientId !== clientId || doc.redirectUri !== redirectUri) throw invalid();
  if (!verifyPkce(codeVerifier, doc.codeChallenge)) throw invalid();
  return doc;
};

/** Exchange code + verifier for a short-lived bearer access token. The code is burned on first use, valid or not. */
export const exchangeCode = async (params, req) => {
  const { clientId } = params;
  const doc = await redeemCode(params);
  const invalid = () => bad('INVALID_GRANT', 'The authorization code is invalid, expired or already used.');
  const user = await User.findById(doc.user).select('+tokenVersion');
  if (!user) throw invalid();
  assertNotSuspended(user);
  const activeProduct = defaultActiveProduct(user, doc.product);
  const accessToken = signAccessToken(user, activeProduct, { cid: clientId });
  const { exp, iat } = jwt.decode(accessToken);
  await recordAction({ actorId: user._id, action: 'OAUTH_TOKEN_ISSUED', targetId: user._id, targetType: 'User', metadata: { clientId }, req });
  return { accessToken, tokenType: 'Bearer', expiresIn: exp - iat, ...(await accountPayload(user, activeProduct)) };
};

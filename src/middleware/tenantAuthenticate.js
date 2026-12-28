import { verifyAccessToken } from '../services/token.service.js';
import { ORG_ACCESS_COOKIE } from '../config/cookies.js';
import { User } from '../models/User.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from './asyncHandler.js';
import { assertNotSuspended } from '../utils/accountStatus.js';

/**
 * The session on an organisation's site: its own cookie, never the Testflow one.
 * The token must be bound to the resolved tenant (`oid`) and carry the current
 * `orgTokenVersion`, so a session from one org cannot be replayed on another and
 * a password change/reset/suspension revokes org sessions too. Attaches `req.user`.
 */
export const tenantAuthenticate = asyncHandler(async (req, _res, next) => {
  const token = req.cookies?.[ORG_ACCESS_COOKIE];
  if (!token) throw new AppError(401, 'UNAUTHENTICATED', 'Authentication required.');
  let payload;
  try {
    payload = verifyAccessToken(token);
  } catch {
    throw new AppError(401, 'UNAUTHENTICATED', 'Your session has expired. Please sign in again.');
  }
  if (!payload.org || !payload.oid) throw new AppError(401, 'UNAUTHENTICATED', 'Your session is no longer valid.');
  if (req.tenant?.org?._id && String(payload.oid) !== String(req.tenant.org._id)) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Your session is for a different organisation.');
  }
  const user = await User.findById(payload.sub).select('+role +orgTokenVersion');
  if (!user) throw new AppError(401, 'UNAUTHENTICATED', 'Your session is no longer valid.');
  if ((user.orgTokenVersion ?? 0) !== (payload.otv ?? -1)) {
    throw new AppError(401, 'UNAUTHENTICATED', 'Your session is no longer valid. Please sign in again.');
  }
  assertNotSuspended(user);
  req.user = user;
  req.activeProduct = 'student';
  req.authVia = 'cookie';
  return next();
});

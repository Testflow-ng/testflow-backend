import { Router } from 'express';
import multer from 'multer';
import { AppError } from '../utils/AppError.js';
import * as auth from '../controllers/auth.controller.js';
import { validate } from '../middleware/validate.js';
import { authenticate } from '../middleware/authenticate.js';
import { sharedRateLimit } from '../middleware/rateLimit.js';
import {
  registerSchema,
  loginSchema,
  emailOnlySchema,
  verifyEmailSchema,
  resetPasswordSchema,
  googleMobileSchema,
  updateProfileSchema,
  deleteAccountSchema,
} from '../validators/auth.schema.js';
import { membershipSchema, switchProductSchema, oauthAuthorizeSchema, oauthTokenSchema } from '../validators/identity.schema.js';

const router = Router();

// Global (all products) rate limits, shared across API instances.
const ip = (req) => req.ip;
const ipAndEmail = (req) => `${req.ip}:${String(req.body?.email ?? '').toLowerCase()}`;
const WINDOW = 15 * 60 * 1000;
const loginLimiter = sharedRateLimit({ name: 'auth-login', windowMs: WINDOW, max: 10, key: ipAndEmail });
const loginIpLimiter = sharedRateLimit({ name: 'auth-login-ip', windowMs: WINDOW, max: 50, key: ip });
const registerLimiter = sharedRateLimit({ name: 'auth-register', windowMs: 60 * 60 * 1000, max: 15, key: ip });
const emailLimiter = sharedRateLimit({ name: 'auth-email', windowMs: 60 * 60 * 1000, max: 6, key: ipAndEmail });
const resetPasswordLimiter = sharedRateLimit({ name: 'auth-reset', windowMs: 15 * 60 * 1000, max: 10, key: ip });
const tokenLimiter = sharedRateLimit({ name: 'auth-token', windowMs: WINDOW, max: 5, key: (r) => `${r.ip}:${r.cookies?.tf_refresh ? 'r' : 'n'}` });
// The Google / Testflow-login hops are plain browser redirects (a refused one shows raw JSON), so they get a roomier limit.
const redirectLimiter = sharedRateLimit({ name: 'auth-oauth-redirect', windowMs: WINDOW, max: 200, key: ip });
const exchangeLimiter = sharedRateLimit({ name: 'auth-oauth', windowMs: WINDOW, max: 30, key: ip });

/** Use the session when present; otherwise let the handler fall back to email+password. */
const optionalAuthenticate = (req, res, next) =>
  (req.cookies?.tf_access || /^Bearer /i.test(req.get('authorization') ?? '') ? authenticate(req, res, next) : next());

router.post('/register', registerLimiter, validate(registerSchema), auth.register);
router.post('/login', loginIpLimiter, loginLimiter, validate(loginSchema), auth.login);
router.post('/logout', authenticate, auth.logout);
router.post('/refresh', tokenLimiter, auth.refresh);
router.get('/me', authenticate, auth.me);
router.post('/memberships', loginIpLimiter, optionalAuthenticate, validate(membershipSchema), auth.addMembership);
router.post('/switch-product', authenticate, validate(switchProductSchema), auth.switchProduct);
router.get('/google', redirectLimiter, auth.googleStart);
router.get('/google/callback', redirectLimiter, auth.googleCallback);
router.post('/google/mobile', loginIpLimiter, validate(googleMobileSchema), auth.googleMobile);
router.get('/testflow/consent', redirectLimiter, authenticate, auth.testflowConsent);
router.get('/testflow/callback', redirectLimiter, auth.testflowCallback);
router.post('/oauth/authorize', exchangeLimiter, authenticate, validate(oauthAuthorizeSchema), auth.oauthAuthorize);
router.post('/oauth/token', exchangeLimiter, validate(oauthTokenSchema), auth.oauthToken);
router.patch('/username', authenticate, auth.setUsername);
router.post('/verify-email', emailLimiter, validate(verifyEmailSchema), auth.verifyEmail);
router.post('/resend-verification', emailLimiter, validate(emailOnlySchema), auth.resendVerification);
router.post('/forgot-password', emailLimiter, validate(emailOnlySchema), auth.forgotPassword);
router.post('/reset-password', resetPasswordLimiter, validate(resetPasswordSchema), auth.resetPassword);

router.patch('/profile', authenticate, validate(updateProfileSchema), auth.updateProfile);
// Per account, so a stolen session can't guess the password forever.
const deleteLimiter = sharedRateLimit({ name: 'auth-delete', windowMs: WINDOW, max: 5, key: (r) => String(r.user?._id) });
router.post('/delete-account', authenticate, deleteLimiter, validate(deleteAccountSchema), auth.deleteAccount);
const avatarUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 5 * 1024 * 1024, files: 1, fields: 4, fieldSize: 64 * 1024, fieldNameSize: 100, parts: 8 } });
const singleAvatar = (req, res, next) => {
  avatarUpload.any()(req, res, (err) => {
    if (err) return next(new AppError(422, 'INVALID_UPLOAD', err.message));
    if (req.files && req.files.length) req.file = req.files[0];
    next();
  });
};
router.post('/profile/avatar', authenticate, singleAvatar, auth.uploadAvatar);
router.delete('/profile/avatar', authenticate, auth.deleteAvatar);
router.patch('/migrate', authenticate, auth.migrateToUniversity);
router.patch('/utme-data', authenticate, auth.updateUtmeData);
router.post('/change-password', authenticate, auth.changePassword);

export default router;

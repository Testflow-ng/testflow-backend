import crypto from 'node:crypto';
import { Router } from 'express';
import * as tenant from '../controllers/tenant.controller.js';
import { resolveTenant } from '../middleware/resolveTenant.js';
import { tenantAuthenticate as authenticate } from '../middleware/tenantAuthenticate.js';
import { validate } from '../middleware/validate.js';
import {
  tenantRegisterSchema,
  tenantLoginSchema,
  tenantTestflowCompleteSchema,
  tenantGoogleCompleteSchema,
  tenantStartExamSchema,
  tenantAttemptParamSchema,
  tenantAnswerSchema,
  tenantIntegrityEventSchema,
  tenantResultsQuerySchema,
  tenantCheckoutSchema,
  tenantVerifyPaymentSchema,
  tenantFlagSchema,
  tenantBookListSchema,
  tenantBookParamSchema,
  tenantBookCheckoutSchema,
} from '../validators/tenant.schema.js';
import { sharedRateLimit } from '../middleware/rateLimit.js';

const router = Router();

// Tenant auth gets the same shared limiters as main auth: credential stuffing must not
// simply move to an org site. Primary keys are IP+email (campus NATs share one IP, so
// IP-only caps are generous backstops, never the main gate).
const WINDOW = 15 * 60_000;
const ipAndEmail = (req) => `${req.ip}:${String(req.body?.email ?? '').toLowerCase()}`;
const tenantLoginLimit = sharedRateLimit({ name: 'tenant-login', windowMs: WINDOW, max: 10, key: ipAndEmail });
const tenantLoginIpLimit = sharedRateLimit({ name: 'tenant-login-ip', windowMs: WINDOW, max: 100, key: (req) => req.ip });
const tenantRegisterLimit = sharedRateLimit({ name: 'tenant-register', windowMs: 60 * 60_000, max: 15, key: (req) => req.ip });
const tenantRegisterEmailLimit = sharedRateLimit({ name: 'tenant-register-email', windowMs: 60 * 60_000, max: 5, key: ipAndEmail });
const tenantCompleteLimit = sharedRateLimit({ name: 'tenant-complete', windowMs: WINDOW, max: 30, key: (req) => req.ip });
// Refresh is keyed by a hash of the refresh cookie itself, so a lecture hall behind one
// NAT does not share one small bucket; the IP ceiling is only an abuse backstop.
const refreshLimit = sharedRateLimit({
  name: 'tenant-refresh', windowMs: WINDOW, max: 60,
  key: (req) => crypto.createHash('sha256').update(String(req.cookies?.tfo_refresh ?? req.ip)).digest('hex').slice(0, 32),
});
const refreshIpLimit = sharedRateLimit({ name: 'tenant-refresh-ip', windowMs: WINDOW, max: 600, key: (req) => req.ip });

// Focus-loss reports are small and bursty by nature; cap them per student and
// paper so the event log cannot be used as a write amplifier.
const integrityLimit = sharedRateLimit({
  name: 'tenant-integrity-events',
  windowMs: 60_000,
  max: 60,
  key: (req) => `${req.user?._id ?? req.ip}:${req.params?.attemptId ?? ''}`,
});

const flagLimit = sharedRateLimit({
  name: 'tenant-question-flag',
  windowMs: 60_000,
  max: 20,
  key: (req) => String(req.user?._id ?? req.ip),
});

// Signing a book URL is cheap, but a signed link is what a student forwards; limit per student and
// per book so one account cannot turn the shelf into a signing oracle.
const bookDownloadLimit = sharedRateLimit({
  name: 'tenant-book-download',
  windowMs: 60 * 60 * 1000,
  max: 60,
  key: (req) => `${req.user?._id ?? req.ip}:${req.params?.bookId ?? ''}`,
});

// The organisation's public face and the share image. Crawlers read these without a session.
router.get('/site', resolveTenant, tenant.getSite);
router.get('/site/og.png', resolveTenant, tenant.getSiteCard);
router.get('/site/page', tenant.getSiteHtml); // resolves the host itself; sends an HTML 404
router.get('/site/pages/:page', resolveTenant, tenant.getSitePage);

// The student account calls. `resolveTenant` must run first: the organisation is the address.
router.get('/auth/me', resolveTenant, authenticate, tenant.me);
router.post('/auth/register', resolveTenant, tenantRegisterLimit, tenantRegisterEmailLimit, validate(tenantRegisterSchema), tenant.register);
router.post('/auth/login', resolveTenant, tenantLoginIpLimit, tenantLoginLimit, validate(tenantLoginSchema), tenant.login);
router.post('/auth/google/complete', resolveTenant, tenantCompleteLimit, validate(tenantGoogleCompleteSchema), tenant.googleComplete);
router.post('/auth/testflow/complete', resolveTenant, tenantCompleteLimit, validate(tenantTestflowCompleteSchema), tenant.testflowComplete);
router.post('/auth/refresh', resolveTenant, refreshIpLimit, refreshLimit, tenant.refresh);
router.post('/auth/logout', tenant.logout);

// The organisation's published exams, for its own students.
router.get('/exams', resolveTenant, authenticate, tenant.getExams);

// Payments. The webhook is server-to-server: no host, no session, signature only.
router.post('/payments/webhook', tenant.paymentWebhook);

// Taking an exam. The server owns the clock; the student's page never decides time or scores.
router.post('/exams/:examId/checkout', resolveTenant, authenticate, validate(tenantCheckoutSchema), tenant.checkoutExam);
router.get('/payments/verify', resolveTenant, authenticate, validate(tenantVerifyPaymentSchema), tenant.verifyPayment);
router.post('/exams/:examId/start', resolveTenant, authenticate, validate(tenantStartExamSchema), tenant.startExam);
router.patch('/attempts/:attemptId/answers', resolveTenant, authenticate, validate(tenantAnswerSchema), tenant.saveAnswer);
router.post('/attempts/:attemptId/submit', resolveTenant, authenticate, validate(tenantAttemptParamSchema), tenant.submitAttempt);
router.post('/attempts/:attemptId/integrity-events', resolveTenant, authenticate, validate(tenantIntegrityEventSchema), integrityLimit, tenant.recordIntegrityEvent);

// Results and corrections.
router.get('/results', resolveTenant, authenticate, validate(tenantResultsQuerySchema), tenant.getResults);
router.get('/results/:attemptId', resolveTenant, authenticate, validate(tenantAttemptParamSchema), tenant.getResult);

// Announcements and question reports.
router.get('/announcements', resolveTenant, authenticate, tenant.getAnnouncements);
router.post('/questions/:questionId/flag', resolveTenant, authenticate, validate(tenantFlagSchema), flagLimit, tenant.flagQuestion);

// The organisation's own Library: its shelf, its book detail, the signed download and the purchase
// of a priced book. Browsing needs a session and an active membership; the price gate lives in the
// service, next to the two functions that hand out the file.
router.get('/library/books', resolveTenant, authenticate, validate(tenantBookListSchema), tenant.getLibraryBooks);
router.get('/library/books/:bookId', resolveTenant, authenticate, validate(tenantBookParamSchema), tenant.getLibraryBook);
router.get('/library/books/:bookId/download', resolveTenant, authenticate, bookDownloadLimit, validate(tenantBookParamSchema), tenant.downloadLibraryBook);
router.post('/library/books/:bookId/checkout', resolveTenant, authenticate, validate(tenantBookCheckoutSchema), tenant.checkoutBook);

export default router;

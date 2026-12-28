import { Router } from 'express';
import * as org from '../controllers/orgConsole.controller.js';
import { validate } from '../middleware/validate.js';
import { authenticate } from '../middleware/authenticate.js';
import { requireOrgRole } from '../middleware/requireOrgRole.js';
import { csvWithImages, singleBookFile, singleImage, singleImport } from '../middleware/uploadImage.js';
import { sharedRateLimit } from '../middleware/rateLimit.js';
import {
  orgExamListSchema,
  orgExamCreateSchema,
  orgExamUpdateSchema,
  orgExamParamSchema,
  orgExamQuestionsSchema,
  orgExamResultsSchema,
  orgAttemptParamSchema,
  orgRetakeGrantSchema,
  orgQuestionListSchema,
  orgQuestionCreateSchema,
  orgQuestionUpdateSchema,
  orgQuestionParamSchema,
  orgQuestionBulkSchema,
  orgQuestionAssetsSchema,
  orgQuestionImportSchema,
  orgQuestionImportTemplateSchema,
  orgBankListSchema,
  orgBankCreateSchema,
  orgBankUpdateSchema,
  orgBankParamSchema,
  orgBankQuestionsSchema,
  orgStudentsListSchema,
  orgStudentsAddSchema,
  orgStudentParamSchema,
  orgStudentStatusSchema,
  orgPostListSchema,
  orgPostCreateSchema,
  orgPostUpdateSchema,
  orgPostParamSchema,
  orgFlagListSchema,
  orgFlagUpdateSchema,
  orgBookListSchema,
  orgBookCreateSchema,
  orgBookUpdateSchema,
  orgBookParamSchema,
  orgPayoutVerifySchema,
  orgPayoutSaveSchema,
  orgEarningsSchema,
  orgWithdrawalCreateSchema,
  orgWithdrawalListSchema,
  orgPaymentsListSchema,
  orgDomainListSchema,
  checkSubdomainSchema,
  orgDomainAddSchema,
  orgDomainParamSchema,
  orgSubscriptionSchema,
  orgPlansSchema,
  orgSubscriptionPaymentsSchema,
} from '../validators/everybody.schema.js';

const router = Router();

const staff = requireOrgRole('owner', 'admin');
// Examiners run exams: papers, questions, banks, results and flags. Not
// students, community, library, money or domains.
const examinerStaff = requireOrgRole('owner', 'admin', 'examiner');
const ownerOnly = requireOrgRole('owner');

/** Image intake is cheap per request but expensive per byte; cap it per organiser. */
const imageLimit = sharedRateLimit({
  name: 'org-question-image',
  windowMs: 60_000,
  max: 30,
  key: (req) => String(req.user?._id ?? req.ip),
});

/** `requireOrgRole` reads the id from params; for a flat call it comes in the query. */
const orgFromQuery = (req, _res, next) => {
  req.params.organizationId = req.query.organizationId;
  next();
};

/* --- top-level console calls (no org in the path) --- */

router.get('/banks', authenticate, org.listBanks);
router.get('/plans', authenticate, validate(orgPlansSchema), org.listPlans);
router.get(
  '/subscription',
  authenticate,
  validate(orgSubscriptionSchema),
  orgFromQuery,
  examinerStaff,
  org.getSubscription,
);
router.get(
  '/payments',
  authenticate,
  validate(orgSubscriptionPaymentsSchema),
  orgFromQuery,
  examinerStaff,
  org.listSubscriptionPayments,
);

/* --- exams --- */

router.get('/organizations/:organizationId/exams', authenticate, validate(orgExamListSchema), examinerStaff, org.listExams);
router.post('/organizations/:organizationId/exams', authenticate, validate(orgExamCreateSchema), examinerStaff, org.createExam);
router.get('/organizations/:organizationId/exams/:examId', authenticate, validate(orgExamParamSchema), examinerStaff, org.getExam);
router.patch('/organizations/:organizationId/exams/:examId', authenticate, validate(orgExamUpdateSchema), examinerStaff, org.updateExam);
router.delete('/organizations/:organizationId/exams/:examId', authenticate, validate(orgExamParamSchema), examinerStaff, org.deleteExam);
router.get('/organizations/:organizationId/exams/:examId/questions', authenticate, validate(orgExamParamSchema), examinerStaff, org.getExamQuestions);
router.put('/organizations/:organizationId/exams/:examId/questions', authenticate, validate(orgExamQuestionsSchema), examinerStaff, org.setExamQuestions);
router.get('/organizations/:organizationId/exams/:examId/results', authenticate, validate(orgExamResultsSchema), examinerStaff, org.getExamResults);
router.get('/organizations/:organizationId/exams/:examId/results.csv', authenticate, validate(orgExamParamSchema), examinerStaff, org.downloadExamResults);
router.get('/organizations/:organizationId/exams/:examId/live', authenticate, validate(orgExamParamSchema), examinerStaff, org.getExamLive);
router.get('/organizations/:organizationId/attempts/:attemptId', authenticate, validate(orgAttemptParamSchema), examinerStaff, org.getAttempt);
router.post('/organizations/:organizationId/exams/:examId/publish', authenticate, validate(orgExamParamSchema), examinerStaff, org.publishExam);
router.post('/organizations/:organizationId/exams/:examId/unpublish', authenticate, validate(orgExamParamSchema), examinerStaff, org.unpublishExam);
router.post('/organizations/:organizationId/exams/:examId/retake-grants', authenticate, validate(orgRetakeGrantSchema), examinerStaff, org.grantRetake);

/* --- questions --- */

router.get('/organizations/:organizationId/questions', authenticate, validate(orgQuestionListSchema), examinerStaff, org.listQuestions);
router.post('/organizations/:organizationId/questions/bulk', authenticate, validate(orgQuestionBulkSchema), examinerStaff, org.bulkQuestions);
router.get(
  '/organizations/:organizationId/questions/import/template',
  authenticate,
  validate(orgQuestionImportTemplateSchema),
  examinerStaff,
  org.downloadQuestionTemplate,
);
router.post(
  '/organizations/:organizationId/questions/import',
  authenticate,
  validate(orgQuestionImportSchema),
  examinerStaff,
  imageLimit,
  singleImport('file'),
  org.importQuestions,
);
router.post(
  '/organizations/:organizationId/questions/import/with-images',
  authenticate,
  validate(orgQuestionImportSchema),
  examinerStaff,
  imageLimit,
  csvWithImages,
  org.importQuestionsWithImages,
);
router.post(
  '/organizations/:organizationId/questions/assets',
  authenticate,
  validate(orgQuestionAssetsSchema),
  examinerStaff,
  imageLimit,
  singleImage('file'),
  org.uploadQuestionImage,
);
router.post('/organizations/:organizationId/questions', authenticate, validate(orgQuestionCreateSchema), examinerStaff, org.createQuestion);
router.patch('/organizations/:organizationId/questions/:questionId', authenticate, validate(orgQuestionUpdateSchema), examinerStaff, org.updateQuestion);
router.delete('/organizations/:organizationId/questions/:questionId', authenticate, validate(orgQuestionParamSchema), examinerStaff, org.deleteQuestion);

/* --- question banks --- */

router.get('/organizations/:organizationId/question-banks', authenticate, validate(orgBankListSchema), examinerStaff, org.listQuestionBanks);
router.post('/organizations/:organizationId/question-banks', authenticate, validate(orgBankCreateSchema), examinerStaff, org.createQuestionBank);
router.patch('/organizations/:organizationId/question-banks/:bankId', authenticate, validate(orgBankUpdateSchema), examinerStaff, org.updateQuestionBank);
router.delete('/organizations/:organizationId/question-banks/:bankId', authenticate, validate(orgBankParamSchema), examinerStaff, org.deleteQuestionBank);
router.get('/organizations/:organizationId/question-banks/:bankId/questions', authenticate, validate(orgBankQuestionsSchema), examinerStaff, org.listQuestionBankQuestions);

/* --- students --- */

router.get('/organizations/:organizationId/students', authenticate, validate(orgStudentsListSchema), staff, org.listStudents);
router.post('/organizations/:organizationId/students', authenticate, validate(orgStudentsAddSchema), staff, org.addStudents);
router.patch('/organizations/:organizationId/students/:studentId', authenticate, validate(orgStudentStatusSchema), staff, org.setStudentStatus);
router.get('/organizations/:organizationId/students/:studentId', authenticate, validate(orgStudentParamSchema), staff, org.getStudent);

/* --- community and reported questions --- */

router.get('/organizations/:organizationId/community/posts', authenticate, validate(orgPostListSchema), staff, org.listPosts);
router.post('/organizations/:organizationId/community/posts', authenticate, validate(orgPostCreateSchema), staff, org.createPost);
router.patch('/organizations/:organizationId/community/posts/:postId', authenticate, validate(orgPostUpdateSchema), staff, org.updatePost);
router.delete('/organizations/:organizationId/community/posts/:postId', authenticate, validate(orgPostParamSchema), staff, org.deletePost);
router.get('/organizations/:organizationId/question-flags', authenticate, validate(orgFlagListSchema), examinerStaff, org.listFlags);
router.patch('/organizations/:organizationId/question-flags/:flagId', authenticate, validate(orgFlagUpdateSchema), examinerStaff, org.updateFlag);

/* --- library --- */

router.get('/organizations/:organizationId/library/books', authenticate, validate(orgBookListSchema), staff, org.listBooks);
router.post('/organizations/:organizationId/library/books', authenticate, validate(orgBookCreateSchema), staff, org.createBook);
router.patch('/organizations/:organizationId/library/books/:bookId', authenticate, validate(orgBookUpdateSchema), staff, org.updateBook);
router.delete('/organizations/:organizationId/library/books/:bookId', authenticate, validate(orgBookParamSchema), staff, org.deleteBook);
// The PDF itself is a separate call: metadata saves instantly, the file upload can fail on its own
// without losing the row. Replacing it swaps the object and removes the old one.
router.post('/organizations/:organizationId/library/books/:bookId/file', authenticate, singleBookFile(), validate(orgBookParamSchema), staff, org.uploadBookFile);
router.delete('/organizations/:organizationId/library/books/:bookId/file', authenticate, validate(orgBookParamSchema), staff, org.removeBookFile);

/* --- money --- */

const payoutVerifyLimit = sharedRateLimit({ name: 'org-payout-verify', windowMs: 60_000, max: 10, key: (req) => String(req.user?._id ?? req.ip) });
router.post('/organizations/:organizationId/payout/verify', authenticate, validate(orgPayoutVerifySchema), ownerOnly, payoutVerifyLimit, org.verifyPayout);
router.put('/organizations/:organizationId/payout', authenticate, validate(orgPayoutSaveSchema), ownerOnly, org.savePayout);
const withdrawLimit = sharedRateLimit({ name: 'org-withdrawal', windowMs: 60_000, max: 5, key: (req) => String(req.user?._id ?? req.ip) });
router.get('/organizations/:organizationId/wallet', authenticate, validate(orgEarningsSchema), ownerOnly, org.getWallet);
router.get('/organizations/:organizationId/withdrawals', authenticate, validate(orgWithdrawalListSchema), ownerOnly, org.listWithdrawals);
router.post('/organizations/:organizationId/withdrawals', authenticate, validate(orgWithdrawalCreateSchema), ownerOnly, withdrawLimit, org.createWithdrawal);
router.get('/organizations/:organizationId/earnings', authenticate, validate(orgEarningsSchema), ownerOnly, org.getEarnings);
router.get('/organizations/:organizationId/payments', authenticate, validate(orgPaymentsListSchema), ownerOnly, org.listPayments);

/* --- domains --- */

router.get('/domains/check-subdomain', authenticate, validate(checkSubdomainSchema), org.checkSubdomain);
router.get('/organizations/:organizationId/domains', authenticate, validate(orgDomainListSchema), staff, org.listDomains);
router.post('/organizations/:organizationId/domains', authenticate, validate(orgDomainAddSchema), ownerOnly, org.addDomain);
router.post('/organizations/:organizationId/domains/:domainId/verify', authenticate, validate(orgDomainParamSchema), ownerOnly, org.verifyDomain);
router.delete('/organizations/:organizationId/domains/:domainId', authenticate, validate(orgDomainParamSchema), ownerOnly, org.removeDomain);

export default router;

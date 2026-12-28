import { Router } from 'express';
import * as admin from '../controllers/admin.controller.js';
import * as apiTokens from '../controllers/apiToken.controller.js';
import * as emailAdmin from '../controllers/emailAdmin.controller.js';
import * as publicLibrary from '../controllers/publicLibrary.controller.js';
import { listMaterialRequestsSchema, materialRequestStatusSchema } from '../validators/publicLibrary.schema.js';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { validate } from '../middleware/validate.js';
import { listFeedbackSchema, updateFeedbackSchema } from '../validators/feedback.schema.js';
import { listQuestionFlagsSchema, updateQuestionFlagSchema } from '../validators/study.schema.js';
import { bulkPublishQuestionsSchema } from '../validators/question.schema.js';

const router = Router();

// All routes here are admin-only
router.use(authenticate, authorize('admin'));

router.get('/stats', admin.getDashboardStats);
router.get('/activity', admin.getActivityFeed);
router.get('/settings', admin.getSettings);
router.patch('/settings', authorize('super_admin'), admin.updateSettings);
router.get('/students', admin.listStudents);
router.post('/students', admin.createStudent);
router.patch('/students/:id/reset-password', admin.resetUserPassword);
router.patch('/students/:id/toggle-status', admin.toggleUserStatus);
router.post('/verify-utme', admin.verifyPostUtme);
router.get('/post-utme/rankings', admin.getPostUtmeRankings);
router.get('/questions/:id/analytics', admin.getQuestionAnalytics);
router.get('/export-results', admin.exportResults);

// Student feedback (the queue behind Settings > Feedback)
router.get('/feedback', validate(listFeedbackSchema), admin.listFeedback);
router.patch('/feedback/:id', validate(updateFeedbackSchema), admin.updateFeedback);

// Reported questions (the queue behind /admin/reports)
router.get('/question-flags', validate(listQuestionFlagsSchema), admin.listQuestionFlags);
router.patch('/question-flags/:id', validate(updateQuestionFlagSchema), admin.updateQuestionFlag);

// Bulk Questions
router.post('/questions/bulk-delete', admin.bulkDeleteQuestions);
router.post('/questions/bulk-toggle', admin.bulkToggleQuestions);
router.post('/questions/bulk-publish', validate(bulkPublishQuestionsSchema), admin.bulkPublishQuestions);

// Data Retention
router.get('/retention/overview', admin.getRetentionOverview);
router.post('/retention/sweep', admin.triggerRetentionSweep);

// Missing-material demand queue from public course pages
router.get('/library/material-requests', validate(listMaterialRequestsSchema), publicLibrary.listMaterialRequests);
router.patch('/library/material-requests/:id', validate(materialRequestStatusSchema), publicLibrary.setMaterialRequestStatus);

// MCP service tokens (admins: own read+draft tokens; publish/write scopes super-admin only)
router.get('/api-tokens', apiTokens.listTokens);
router.post('/api-tokens', apiTokens.createToken);
router.delete('/api-tokens/:id', apiTokens.revokeToken);

// Email diagnostics (Super Admin only; status is a dry run, test mails only the requester)
router.get('/email/status', authorize('super_admin'), emailAdmin.getEmailStatus);
router.post('/email/test', authorize('super_admin'), emailAdmin.sendEmailTest);

// Admin Management (Super Admin only)
router.get('/roster', authorize('super_admin'), admin.listAdmins);
router.post('/create', authorize('super_admin'), admin.createAdmin);
router.post('/promote', authorize('super_admin'), admin.promoteToAdmin);
router.patch('/demote/:id', authorize('super_admin'), admin.demoteAdmin);
router.delete('/users/:id', authorize('super_admin'), admin.deleteUser);

export default router;

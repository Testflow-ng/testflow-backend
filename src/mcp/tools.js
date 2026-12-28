import { z } from 'zod';
import * as svc from '../services/adminMcp.service.js';
import { runIdempotentAdminAction } from '../services/adminAction.service.js';
import { hasScope } from '../services/apiToken.service.js';
import { AppError } from '../utils/AppError.js';
import { ADMIN_TOOLS } from './adminActions.js';

const id = z.string().regex(/^[0-9a-fA-F]{24}$/);
const page = z.number().int().min(1).max(10000).optional().default(1);
const limit = z.number().int().min(1).max(100).optional().default(20);
const idempotencyKey = z.string().trim().min(8).max(200);

const jsonSchema = (properties, required = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const str = { type: 'string' };
const num = { type: 'number' };
const bool = { type: 'boolean' };
// Image/passage/group fields accepted by every question write tool. Passage
// sets share groupId with groupOrder 0..n; sampling keeps them together.
const mediaZod = {
  stemImageUrl: z.string().trim().max(2048).nullable().optional(),
  optionImageUrls: z.array(z.string().trim().max(2048).nullable()).max(6).optional(),
  explanationImageUrl: z.string().trim().max(2048).nullable().optional(),
  passageText: z.string().trim().max(20000).nullable().optional(),
  passageImageUrl: z.string().trim().max(2048).nullable().optional(),
  groupId: z.string().trim().max(80).nullable().optional(),
  groupOrder: z.number().int().min(0).max(999).optional(),
};
const mediaJson = {
  stemImageUrl: str, optionImageUrls: { type: 'array' }, explanationImageUrl: str,
  passageText: str, passageImageUrl: str, groupId: str, groupOrder: num,
};

/**
 * Tool registry. `scope` is enforced server-side from the API token; the
 * advertised inputSchema is documentation only, zod validates every call.
 * Write tools require an idempotencyKey and are audited in AdminAction.
 */
export const TOOLS = [
  { name: 'testflow_get_status', scope: 'reports:read', description: 'TestFlow counts: subjects, questions, books, open flags/feedback.', inputSchema: jsonSchema({}), schema: z.object({}).strict(), run: () => svc.getStatus() },
  { name: 'testflow_list_subjects', scope: 'subjects:read', description: 'List subjects/courses with question counts.', inputSchema: jsonSchema({ includeInactive: bool, level: str }), schema: z.object({ includeInactive: z.boolean().optional(), level: z.enum(['post-utme', '100', '200', '300', '400', '500']).optional() }).strict(), run: (a) => svc.listSubjectsTool(a) },
  { name: 'testflow_get_subject', scope: 'subjects:read', description: 'Get one subject by course code.', inputSchema: jsonSchema({ code: str }, ['code']), schema: z.object({ code: z.string().trim().min(1).max(24) }).strict(), run: (a) => svc.getSubjectTool(a) },
  { name: 'testflow_list_subject_topics', scope: 'subjects:read', description: 'List topics and question counts for a subject.', inputSchema: jsonSchema({ subjectCode: str }, ['subjectCode']), schema: z.object({ subjectCode: z.string().trim().min(1).max(24) }).strict(), run: (a) => svc.listTopicsTool(a) },
  { name: 'testflow_search_questions', scope: 'questions:read', description: 'Search the question bank. Admin only, includes answers.', inputSchema: jsonSchema({ subjectCode: str, topic: str, search: str, status: str, page: num, limit: num }), schema: z.object({ subjectCode: z.string().trim().max(24).optional(), topic: z.string().trim().max(160).optional(), search: z.string().trim().max(120).optional(), status: z.enum(['draft', 'in_review', 'approved', 'published', 'rejected', 'archived']).optional(), page, limit }).strict(), run: (a) => svc.searchQuestionsTool(a) },
  { name: 'testflow_get_question', scope: 'questions:read', description: 'Get one question by id.', inputSchema: jsonSchema({ id: str }, ['id']), schema: z.object({ id }).strict(), run: (a) => svc.getQuestionTool(a) },
  { name: 'testflow_list_library_books', scope: 'library:read', description: 'List library books including drafts. Never returns storage keys.', inputSchema: jsonSchema({ published: bool, code: str, search: str, page: num, limit: num }), schema: z.object({ published: z.boolean().optional(), code: z.string().trim().max(24).optional(), search: z.string().trim().max(120).optional(), page, limit }).strict(), run: (a) => svc.listBooksTool(a) },
  { name: 'testflow_get_library_book', scope: 'library:read', description: 'Get one library book by id, draft or published.', inputSchema: jsonSchema({ id: str }, ['id']), schema: z.object({ id }).strict(), run: (a) => svc.getBookTool(a) },
  { name: 'testflow_list_library_notes', scope: 'library:read', description: 'List library notes, optionally by moderation status (draft/published/rejected). Never returns storage keys.', inputSchema: jsonSchema({ status: str, page: num, limit: num }), schema: z.object({ status: z.enum(['draft', 'published', 'rejected']).optional(), page, limit }).strict(), run: (a) => svc.listNotesTool(a) },
  { name: 'testflow_list_material_requests', scope: 'library:read', description: 'Missing-material demand queue from public course pages, with per-course totals.', inputSchema: jsonSchema({ status: str, courseCode: str, page: num, limit: num }), schema: z.object({ status: z.enum(['all', 'new', 'reviewed', 'fulfilled', 'dismissed']).optional(), courseCode: z.string().trim().max(24).optional(), page, limit }).strict(), run: (a) => svc.listMaterialRequestsTool(a) },
  { name: 'testflow_list_question_flags', scope: 'reviews:read', description: 'List student question reports.', inputSchema: jsonSchema({ limit: num }), schema: z.object({ limit: z.number().int().min(1).max(200).optional().default(50) }).strict(), run: (a) => svc.listFlagsTool(a) },
  { name: 'testflow_list_feedback', scope: 'reviews:read', description: 'List student feedback queue.', inputSchema: jsonSchema({ status: str, page: num, limit: num }), schema: z.object({ status: z.enum(['open', 'in_review', 'resolved']).optional(), page, limit }).strict(), run: (a) => svc.listFeedbackTool(a) },
  { name: 'testflow_get_dashboard_stats', scope: 'reports:read', description: 'Headline TestFlow stats.', inputSchema: jsonSchema({}), schema: z.object({}).strict(), run: () => svc.getStatsTool() },
  { name: 'testflow_list_admin_actions', scope: 'audit:read', description: 'Recent audited MCP admin actions.', inputSchema: jsonSchema({ limit: num }), schema: z.object({ limit: z.number().int().min(1).max(200).optional().default(50) }).strict(), run: (a) => svc.listActionsTool(a) },
  { name: 'testflow_get_question_import_batch', scope: 'questions:read', description: 'Get a generated question draft batch with its questions.', inputSchema: jsonSchema({ id: str }, ['id']), schema: z.object({ id }).strict(), run: (a) => svc.getBatchTool(a) },

  {
    name: 'testflow_create_subject_draft', scope: 'subjects:write', write: true,
    description: 'Create an inactive subject draft. Requires idempotencyKey.',
    inputSchema: jsonSchema({ code: str, title: str, description: str, level: str, department: str, allowCalculator: bool, idempotencyKey: str }, ['code', 'title', 'idempotencyKey']),
    schema: z.object({ code: z.string().trim().min(1).max(24), title: z.string().trim().min(1).max(160), description: z.string().trim().max(500).optional(), level: z.enum(['post-utme', '100', '200', '300', '400', '500']).optional(), department: z.string().trim().max(100).optional(), allowCalculator: z.boolean().optional(), idempotencyKey }).strict(),
    run: (a, ctx) => svc.createSubjectDraft(ctx.user, a),
  },
  {
    name: 'testflow_create_book_draft', scope: 'library:draft', write: true,
    description: 'Create an unpublished library book draft. Requires idempotencyKey.',
    inputSchema: jsonSchema({ code: str, title: str, subtitle: str, description: str, level: num, semester: str, bookType: str, visibility: str, priceMinor: num, author: str, topics: { type: 'array', items: str }, idempotencyKey: str }, ['code', 'title', 'idempotencyKey']),
    schema: z.object({ code: z.string().trim().min(1).max(24), title: z.string().trim().min(1).max(200), subtitle: z.string().trim().max(200).optional(), description: z.string().trim().max(2000).optional(), color: z.enum(['red', 'blue', 'ink', 'green', 'amber', 'violet', 'teal']).optional(), level: z.number().int().refine((v) => [100, 200, 300, 400, 500].includes(v)).optional(), semester: z.enum(['first', 'second']).optional(), pages: z.number().int().min(1).max(4000).optional(), bookType: z.enum(['slides', 'textbook']).optional(), visibility: z.enum(['all_students', 'paid']).optional(), priceMinor: z.number().int().min(0).optional(), edition: z.string().trim().max(80).optional(), author: z.string().trim().max(160).optional(), year: z.number().int().min(1900).max(2100).nullable().optional(), topics: z.array(z.string().trim().min(1).max(80)).max(50).optional(), idempotencyKey }).strict(),
    run: (a, ctx) => svc.createBookDraft(ctx.user, a),
  },
  {
    name: 'testflow_update_book_metadata', scope: 'library:draft', write: true,
    description: 'Update book metadata. Cannot publish. Requires idempotencyKey.',
    inputSchema: jsonSchema({ id: str, title: str, code: str, description: str, visibility: str, priceMinor: num, idempotencyKey: str }, ['id', 'idempotencyKey']),
    schema: z.object({ id, code: z.string().trim().min(1).max(24).optional(), title: z.string().trim().min(1).max(200).optional(), subtitle: z.string().trim().max(200).optional(), description: z.string().trim().max(2000).optional(), color: z.enum(['red', 'blue', 'ink', 'green', 'amber', 'violet', 'teal']).optional(), level: z.number().int().refine((v) => [100, 200, 300, 400, 500].includes(v)).optional(), semester: z.enum(['first', 'second']).optional(), pages: z.number().int().min(1).max(4000).optional(), bookType: z.enum(['slides', 'textbook']).optional(), visibility: z.enum(['all_students', 'paid']).optional(), priceMinor: z.number().int().min(0).optional(), edition: z.string().trim().max(80).optional(), author: z.string().trim().max(160).optional(), year: z.number().int().min(1900).max(2100).nullable().optional(), topics: z.array(z.string().trim().min(1).max(80)).max(50).optional(), idempotencyKey }).strict(),
    run: (a, ctx) => svc.updateBookMetadata(ctx.user, a),
  },
  {
    name: 'testflow_create_question_draft_batch', scope: 'questions:draft', write: true,
    description: 'Create generated questions as a draft batch for review. Never publishes. Questions may carry stemImageUrl, optionImageUrls (parallel to options), explanationImageUrl, passageText/passageImageUrl and groupId/groupOrder for passage sets. Requires idempotencyKey.',
    inputSchema: jsonSchema({ subjectCode: str, sourceName: str, pageRange: str, questions: { type: 'array' }, idempotencyKey: str }, ['subjectCode', 'questions', 'idempotencyKey']),
    schema: z.object({
      subjectCode: z.string().trim().min(1).max(24),
      sourceBookId: id.optional(), sourceName: z.string().trim().max(300).optional(),
      sourceChecksum: z.string().trim().max(128).optional(), pageRange: z.string().trim().max(80).optional(),
      questions: z.array(z.object({
        stem: z.string().trim().min(1).max(2000),
        options: z.array(z.string().trim().min(1).max(2000)).min(2).max(6),
        correctIndex: z.number().int().min(0),
        explanation: z.string().trim().min(1).max(2000),
        topicId: z.string().trim().max(20).optional(),
        topic: z.string().trim().min(1).max(160),
        subtopic: z.string().trim().max(160).optional(),
        difficulty: z.enum(['easy', 'medium', 'hard']).optional(),
        sourcePages: z.string().trim().max(80).optional(),
        ...mediaZod,
      }).strict().refine((q) => q.correctIndex < q.options.length, 'correctIndex must reference a valid option')
        .refine((q) => new Set(q.options.map((o) => o.trim())).size === q.options.length, 'options must be distinct'))
        .min(1).max(200),
      idempotencyKey,
    }).strict(),
    run: (a, ctx) => svc.createQuestionDraftBatch(ctx.user, a),
  },
  /* ------------------------------------------- publish / upload / delete */
  {
    name: 'testflow_create_book_upload', scope: 'library:draft',
    description: 'Mint a signed PUT URL to upload a book PDF (up to 50 MB) direct to storage, then complete with testflow_complete_book_upload. Replacing a published book file needs library:publish.',
    inputSchema: jsonSchema({ bookId: str, fileName: str }, ['bookId']),
    schema: z.object({ bookId: id, fileName: z.string().trim().max(200).optional() }).strict(),
    run: (a, ctx) => svc.createBookUploadUrl(ctx, a),
  },
  {
    name: 'testflow_complete_book_upload', scope: 'library:draft', write: true, targetType: 'Book',
    description: 'Verify an uploaded staging PDF and attach it to the book. Optionally publish (needs library:publish). Requires idempotencyKey.',
    inputSchema: jsonSchema({ bookId: str, uploadKey: str, sha256: str, sizeBytes: num, publish: bool, idempotencyKey: str }, ['bookId', 'uploadKey', 'idempotencyKey']),
    schema: z.object({ bookId: id, uploadKey: z.string().trim().min(1).max(300), sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(), sizeBytes: z.number().int().min(1).max(50 * 1024 * 1024).optional(), publish: z.boolean().optional().default(false), idempotencyKey }).strict(),
    run: (a, ctx) => svc.completeBookUpload(ctx, ctx.user, a),
  },
  {
    name: 'testflow_upload_book_file_base64', scope: 'library:draft', write: true, targetType: 'Book',
    description: 'Upload a small book PDF as base64 (about 3.5 MB max; use signed upload for larger). Optionally publish (needs library:publish). Requires idempotencyKey.',
    inputSchema: jsonSchema({ bookId: str, fileBase64: str, sha256: str, publish: bool, idempotencyKey: str }, ['bookId', 'fileBase64', 'idempotencyKey']),
    schema: z.object({ bookId: id, fileBase64: z.string().min(1).max(4900000), sha256: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(), publish: z.boolean().optional().default(false), idempotencyKey }).strict(),
    run: (a, ctx) => svc.uploadBookFileBase64(ctx, ctx.user, a),
  },
  {
    name: 'testflow_set_book_published', scope: 'library:publish', write: true, targetType: 'Book',
    description: 'Publish or unpublish a library book. Publishing requires an uploaded file. Requires confirm: true and idempotencyKey.',
    inputSchema: jsonSchema({ id: str, published: bool, confirm: bool, idempotencyKey: str }, ['id', 'published', 'confirm', 'idempotencyKey']),
    schema: z.object({ id, published: z.boolean(), confirm: z.literal(true), idempotencyKey }).strict(),
    run: (a, ctx) => svc.setBookPublished(ctx.user, a),
  },
  {
    name: 'testflow_delete_book', scope: 'library:delete', write: true, targetType: 'Book',
    description: 'Permanently delete a library book, its pages and its stored PDF. Requires confirm: true and idempotencyKey.',
    inputSchema: jsonSchema({ id: str, confirm: bool, idempotencyKey: str }, ['id', 'confirm', 'idempotencyKey']),
    schema: z.object({ id, confirm: z.literal(true), idempotencyKey }).strict(),
    run: (a, ctx) => svc.deleteBookTool(ctx.user, a),
  },
  {
    name: 'testflow_create_library_note', scope: 'library:draft', write: true, targetType: 'Note',
    description: 'Create a library note (draft unless status published, which needs library:publish). Requires idempotencyKey.',
    inputSchema: jsonSchema({ subjectCode: str, title: str, description: str, level: num, semester: str, visibility: str, status: str, idempotencyKey: str }, ['subjectCode', 'title', 'idempotencyKey']),
    schema: z.object({ subjectCode: z.string().trim().min(1).max(24), title: z.string().trim().min(1).max(200), description: z.string().trim().max(2000).optional(), level: z.number().int().optional(), semester: z.enum(['first', 'second']).optional(), visibility: z.enum(['all_students', 'paid']).optional(), status: z.enum(['draft', 'published']).optional().default('draft'), idempotencyKey }).strict(),
    run: (a, ctx) => svc.createNoteTool(ctx, ctx.user, a),
  },
  {
    name: 'testflow_upload_note_images', scope: 'library:draft', write: true, targetType: 'Note',
    description: 'Attach up to 10 base64 images to a library note. Requires idempotencyKey.',
    inputSchema: jsonSchema({ id: str, imagesBase64: { type: 'array', items: str }, idempotencyKey: str }, ['id', 'imagesBase64', 'idempotencyKey']),
    schema: z.object({ id, imagesBase64: z.array(z.string().min(1).max(2800000)).min(1).max(10), idempotencyKey }).strict(),
    run: (a, ctx) => svc.uploadNoteImagesTool(ctx.user, a),
  },
  {
    name: 'testflow_set_note_status', scope: 'library:publish', write: true, targetType: 'Note',
    description: 'Moderate a library note: draft, published or rejected. Requires idempotencyKey.',
    inputSchema: jsonSchema({ id: str, status: str, idempotencyKey: str }, ['id', 'status', 'idempotencyKey']),
    schema: z.object({ id, status: z.enum(['draft', 'published', 'rejected']), idempotencyKey }).strict(),
    run: (a, ctx) => svc.setNoteStatusTool(ctx.user, a),
  },
  {
    name: 'testflow_delete_library_note', scope: 'library:delete', write: true, targetType: 'Note',
    description: 'Permanently delete a library note and its images. Requires confirm: true and idempotencyKey.',
    inputSchema: jsonSchema({ id: str, confirm: bool, idempotencyKey: str }, ['id', 'confirm', 'idempotencyKey']),
    schema: z.object({ id, confirm: z.literal(true), idempotencyKey }).strict(),
    run: (a, ctx) => svc.deleteNoteTool(ctx.user, a),
  },

  /* ------------------------------------------------ subjects and questions */
  {
    name: 'testflow_create_subject', scope: 'subjects:write', write: true, targetType: 'Subject',
    description: 'Create a subject (active unless isActive false). Requires idempotencyKey.',
    inputSchema: jsonSchema({ code: str, title: str, description: str, level: str, department: str, isActive: bool, allowCalculator: bool, idempotencyKey: str }, ['title', 'idempotencyKey']),
    schema: z.object({ code: z.string().trim().max(24).optional(), title: z.string().trim().min(1).max(160), description: z.string().trim().max(500).optional(), level: z.enum(['post-utme', '100', '200', '300', '400', '500']).optional(), department: z.string().trim().max(100).optional(), isActive: z.boolean().optional(), allowCalculator: z.boolean().optional(), idempotencyKey }).strict(),
    run: (a, ctx) => svc.createSubjectTool(ctx.user, a),
  },
  {
    name: 'testflow_update_subject', scope: 'subjects:write', write: true, targetType: 'Subject',
    description: 'Update a subject, including activating/deactivating it. Requires idempotencyKey.',
    inputSchema: jsonSchema({ id: str, code: str, title: str, description: str, level: str, department: str, isActive: bool, allowCalculator: bool, idempotencyKey: str }, ['id', 'idempotencyKey']),
    schema: z.object({ id, code: z.string().trim().min(1).max(24).optional(), title: z.string().trim().min(1).max(160).optional(), description: z.string().trim().max(500).optional(), level: z.enum(['post-utme', '100', '200', '300', '400', '500']).optional(), department: z.string().trim().max(100).optional(), isActive: z.boolean().optional(), allowCalculator: z.boolean().optional(), idempotencyKey }).strict(),
    run: (a, ctx) => svc.updateSubjectTool(ctx.user, a),
  },
  {
    name: 'testflow_delete_subject', scope: 'subjects:delete', write: true, targetType: 'Subject',
    description: 'Permanently delete a subject and all its questions. Exam history is kept. Requires confirm: true and idempotencyKey.',
    inputSchema: jsonSchema({ id: str, confirm: bool, idempotencyKey: str }, ['id', 'confirm', 'idempotencyKey']),
    schema: z.object({ id, confirm: z.literal(true), idempotencyKey }).strict(),
    run: (a, ctx) => svc.deleteSubjectTool(ctx.user, a),
  },
  {
    name: 'testflow_create_question', scope: 'questions:publish', write: true, targetType: 'Question',
    description: 'Create a live question directly (publish scope). Use draft batch for generated questions. Requires idempotencyKey.',
    inputSchema: jsonSchema({ subject: str, stem: str, options: { type: 'array', items: str }, correctIndex: num, explanation: str, topic: str, difficulty: str, isActive: bool, ...mediaJson, idempotencyKey: str }, ['subject', 'stem', 'options', 'correctIndex', 'idempotencyKey']),
    schema: z.object({ subject: z.string().trim().min(1).max(50), topicId: z.string().trim().max(20).optional(), topic: z.string().trim().max(160).optional(), subtopic: z.string().trim().max(160).optional(), stem: z.string().trim().min(1).max(5000), options: z.array(z.string().trim().min(1).max(2000)).min(2).max(6), correctIndex: z.number().int().min(0), explanation: z.string().trim().max(5000).optional(), ...mediaZod, difficulty: z.enum(['easy', 'medium', 'hard']).optional(), isActive: z.boolean().optional(), status: z.enum(['draft', 'in_review', 'approved', 'published', 'rejected', 'archived']).optional(), idempotencyKey }).strict(),
    run: (a, ctx) => svc.createQuestionTool(ctx.user, a),
  },
  {
    name: 'testflow_bulk_create_questions', scope: 'questions:publish', write: true, targetType: 'Question',
    description: 'Bulk-create live questions (publish scope, max 500). Requires idempotencyKey.',
    inputSchema: jsonSchema({ questions: { type: 'array' }, idempotencyKey: str }, ['questions', 'idempotencyKey']),
    schema: z.object({ questions: z.array(z.object({ subject: z.string().trim().min(1).max(50), topicId: z.string().trim().max(20).optional(), topic: z.string().trim().max(160).optional(), subtopic: z.string().trim().max(160).optional(), stem: z.string().trim().min(1).max(5000), options: z.array(z.string().trim().min(1).max(2000)).min(2).max(6), correctIndex: z.number().int().min(0), explanation: z.string().trim().max(5000).optional(), ...mediaZod, difficulty: z.enum(['easy', 'medium', 'hard']).optional(), isActive: z.boolean().optional() }).strict()).min(1).max(500), idempotencyKey }).strict(),
    run: (a, ctx) => svc.bulkCreateQuestionsTool(ctx.user, a),
  },
  {
    name: 'testflow_update_question', scope: 'questions:publish', write: true, targetType: 'Question',
    description: 'Update a question, including status/isActive (approve, publish, archive). Requires idempotencyKey.',
    inputSchema: jsonSchema({ id: str, stem: str, options: { type: 'array', items: str }, correctIndex: num, explanation: str, topic: str, difficulty: str, isActive: bool, status: str, ...mediaJson, idempotencyKey: str }, ['id', 'idempotencyKey']),
    schema: z.object({ id, stem: z.string().trim().min(1).max(5000).optional(), options: z.array(z.string().trim().min(1).max(2000)).min(2).max(6).optional(), correctIndex: z.number().int().min(0).optional(), explanation: z.string().trim().max(5000).optional(), ...mediaZod, topic: z.string().trim().max(160).optional(), subtopic: z.string().trim().max(160).optional(), difficulty: z.enum(['easy', 'medium', 'hard']).optional(), isActive: z.boolean().optional(), status: z.enum(['draft', 'in_review', 'approved', 'published', 'rejected', 'archived']).optional(), idempotencyKey }).strict(),
    run: (a, ctx) => svc.updateQuestionTool(ctx.user, a),
  },
  {
    name: 'testflow_delete_question', scope: 'questions:delete', write: true, targetType: 'Question',
    description: 'Permanently delete one question. Requires confirm: true and idempotencyKey.',
    inputSchema: jsonSchema({ id: str, confirm: bool, idempotencyKey: str }, ['id', 'confirm', 'idempotencyKey']),
    schema: z.object({ id, confirm: z.literal(true), idempotencyKey }).strict(),
    run: (a, ctx) => svc.deleteQuestionTool(ctx.user, a),
  },
  {
    name: 'testflow_bulk_delete_questions', scope: 'questions:delete', write: true, targetType: 'Question',
    description: 'Permanently delete questions by id list. Requires confirm: true and idempotencyKey.',
    inputSchema: jsonSchema({ ids: { type: 'array', items: str }, confirm: bool, idempotencyKey: str }, ['ids', 'confirm', 'idempotencyKey']),
    schema: z.object({ ids: z.array(id).min(1).max(1000), confirm: z.literal(true), idempotencyKey }).strict(),
    run: (a, ctx) => svc.bulkDeleteQuestionsTool(ctx.user, a),
  },
  {
    name: 'testflow_bulk_toggle_questions', scope: 'questions:publish', write: true, targetType: 'Question',
    description: 'Activate/deactivate questions by id list. Requires idempotencyKey.',
    inputSchema: jsonSchema({ ids: { type: 'array', items: str }, isActive: bool, idempotencyKey: str }, ['ids', 'isActive', 'idempotencyKey']),
    schema: z.object({ ids: z.array(id).min(1).max(1000), isActive: z.boolean(), idempotencyKey }).strict(),
    run: (a, ctx) => svc.bulkToggleQuestionsTool(ctx.user, a),
  },

  /* ---------------------------------------------------------------- reviews */
  {
    name: 'testflow_update_feedback', scope: 'reviews:write', write: true, targetType: 'Feedback',
    description: 'Update student feedback status and/or reply. Requires idempotencyKey.',
    inputSchema: jsonSchema({ id: str, status: str, reply: str, idempotencyKey: str }, ['id', 'idempotencyKey']),
    schema: z.object({ id, status: z.enum(['open', 'in_review', 'resolved']).optional(), reply: z.string().trim().max(2000).optional(), idempotencyKey }).strict(),
    run: (a, ctx) => svc.updateFeedbackTool(ctx.user, a),
  },
  {
    name: 'testflow_update_question_flag', scope: 'reviews:write', write: true, targetType: 'QuestionFlag',
    description: 'Resolve a reported question. Requires idempotencyKey.',
    inputSchema: jsonSchema({ id: str, status: str, resolution: str, idempotencyKey: str }, ['id', 'status', 'idempotencyKey']),
    schema: z.object({ id, status: z.string().trim().min(1).max(40), resolution: z.string().trim().max(2000).optional(), idempotencyKey }).strict(),
    run: (a, ctx) => svc.updateQuestionFlagTool(ctx.user, a),
  },
  {
    name: 'testflow_set_material_request_status', scope: 'reviews:write', write: true, targetType: 'MaterialRequest',
    description: 'Update a missing-material request status. Requires idempotencyKey.',
    inputSchema: jsonSchema({ id: str, status: str, idempotencyKey: str }, ['id', 'status', 'idempotencyKey']),
    schema: z.object({ id, status: z.enum(['new', 'reviewed', 'fulfilled', 'dismissed']), idempotencyKey }).strict(),
    run: (a, ctx) => svc.setMaterialRequestStatusTool(ctx.user, a),
  },

  ...ADMIN_TOOLS,
];


export const listToolsForToken = (apiToken) => TOOLS
  .filter((tool) => hasScope(apiToken, tool.scope))
  .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }));

export const callTool = async (name, args, ctx) => {
  const tool = TOOLS.find((entry) => entry.name === name);
  if (!tool) throw new AppError(404, 'TOOL_NOT_FOUND', `Unknown tool: ${name}`);
  if (!hasScope(ctx.apiToken, tool.scope)) {
    throw new AppError(403, 'INSUFFICIENT_SCOPE', `This token lacks the ${tool.scope} scope.`);
  }
  const parsed = tool.schema.safeParse(args ?? {});
  if (!parsed.success) {
    throw new AppError(422, 'VALIDATION_ERROR', parsed.error.issues[0]?.message || 'Invalid tool arguments.');
  }
  if (!tool.write) return tool.run(parsed.data, ctx);

  const { idempotencyKey: key, ...input } = parsed.data;
  const outcome = await runIdempotentAdminAction({
    actor: ctx.user, apiToken: ctx.apiToken, tool: tool.name, scopes: [tool.scope],
    action: tool.name, targetType: tool.targetType ?? (tool.name.includes('book') ? 'Book' : tool.name.includes('subject') ? 'Subject' : 'QuestionImportBatch'),
    idempotencyKey: key, requestId: ctx.requestId, ip: ctx.ip, userAgent: ctx.userAgent,
  }, () => tool.run(input, ctx));
  return outcome.result;
};

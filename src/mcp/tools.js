import { z } from 'zod';
import * as svc from '../services/adminMcp.service.js';
import { runIdempotentAdminAction } from '../services/adminAction.service.js';
import { hasScope } from '../services/apiToken.service.js';
import { AppError } from '../utils/AppError.js';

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
    description: 'Create generated questions as a draft batch for review. Never publishes. Requires idempotencyKey.',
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
      }).strict().refine((q) => q.correctIndex < q.options.length, 'correctIndex must reference a valid option')
        .refine((q) => new Set(q.options.map((o) => o.trim())).size === q.options.length, 'options must be distinct'))
        .min(1).max(200),
      idempotencyKey,
    }).strict(),
    run: (a, ctx) => svc.createQuestionDraftBatch(ctx.user, a),
  },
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
    action: tool.name, targetType: tool.name.includes('book') ? 'Book' : tool.name.includes('subject') ? 'Subject' : 'QuestionImportBatch',
    idempotencyKey: key, requestId: ctx.requestId, ip: ctx.ip, userAgent: ctx.userAgent,
  }, () => tool.run(input, ctx));
  return outcome.result;
};

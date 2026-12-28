import crypto from 'node:crypto';
import { Subject } from '../models/Subject.js';
import { Question } from '../models/Question.js';
import { Book } from '../models/Book.js';
import { Note } from '../models/Note.js';
import { Feedback } from '../models/Feedback.js';
import { QuestionFlag } from '../models/QuestionFlag.js';
import { User } from '../models/User.js';
import { ExamSession } from '../models/ExamSession.js';
import { QuestionImportBatch } from '../models/QuestionImportBatch.js';
import { AppError } from '../utils/AppError.js';
import { createBook, updateBook, usableFileKey, uploadBookFile, deleteBook as deleteBookService, setNoteStatus as setNoteStatusService, deleteNote as deleteNoteService, createNote as createNoteService, uploadNoteImages as uploadNoteImagesService } from './library.service.js';
import { presignPut, getObjectBuffer, deleteObject } from '../utils/r2.js';
import { updateSubject as updateSubjectService, deleteSubject as deleteSubjectService, createSubject as createSubjectService } from './subject.service.js';
import { createQuestion as createQuestionService, bulkCreateQuestions as bulkCreateQuestionsService, updateQuestion as updateQuestionService, deleteQuestion as deleteQuestionService } from './question.service.js';
import { updateForAdmin as updateFeedbackService } from './feedback.service.js';
import { resolveForAdmin as resolveFlagService } from './questionFlag.service.js';
import { setMaterialRequestStatus as setMaterialRequestStatusService } from './publicLibrary.service.js';
import { hasScope } from './apiToken.service.js';
import { listSubjects } from './subject.service.js';
import { listSubjectTopics } from './question.service.js';
import { listForAdmin as listFeedbackForAdmin } from './feedback.service.js';
import { listForAdmin as listFlagsForAdmin } from './questionFlag.service.js';
import { listAdminActions } from './adminAction.service.js';
import { listMaterialRequests } from './publicLibrary.service.js';

/**
 * Admin MCP business logic. Every view here is built field by field so storage
 * keys, share tokens, password hashes and token hashes can never leak.
 */

const subjectView = (s) => ({
  id: String(s._id ?? s.id), code: s.code, title: s.title, description: s.description ?? '',
  level: s.level ?? null, department: s.department ?? null, isActive: Boolean(s.isActive),
  allowCalculator: s.allowCalculator !== false, questionCount: s.questionCount ?? undefined,
});

const questionView = (q) => ({
  id: String(q._id), subject: q.subject?.code ?? String(q.subject),
  subjectTitle: q.subject?.title ?? undefined,
  stem: q.stem, options: q.options, correctIndex: q.correctIndex,
  stemImageUrl: q.stemImageUrl ?? null, optionImageUrls: q.optionImageUrls ?? [],
  explanationImageUrl: q.explanationImageUrl ?? null,
  passageText: q.passageText ?? null, passageImageUrl: q.passageImageUrl ?? null,
  groupId: q.groupId ?? null, groupOrder: q.groupOrder ?? 0,
  explanation: q.explanation ?? '', topicId: q.topicId ?? null, topic: q.topic ?? null,
  subtopic: q.subtopic ?? null, difficulty: q.difficulty, status: q.status ?? 'published',
  isActive: Boolean(q.isActive), sourcePages: q.sourcePages ?? null,
  createdAt: q.createdAt, updatedAt: q.updatedAt,
});

const bookView = (b) => ({
  id: String(b._id), code: b.code, title: b.title, subtitle: b.subtitle ?? '',
  description: b.description ?? '', color: b.color, level: b.level, semester: b.semester,
  pages: b.pages, sizeBytes: b.sizeBytes ?? 0, bookType: b.bookType, edition: b.edition ?? '',
  author: b.author, year: b.year ?? null, topics: b.topics ?? [],
  visibility: b.visibility, priceMinor: b.priceMinor ?? 0,
  published: Boolean(b.published), publishedAt: b.publishedAt ?? null,
  hasFile: Boolean(usableFileKey(b)), updatedAt: b.updatedAt,
});

const noteView = (n) => ({
  id: String(n._id), title: n.title, description: n.description ?? '',
  subjectCode: n.subject?.code ?? '', level: n.level, semester: n.semester,
  imageCount: (n.images?.length ?? 0) + (n.imageKey ? 1 : 0),
  visibility: n.visibility, status: n.status ?? 'published', createdAt: n.createdAt,
});

export const getStatus = async () => {
  const [subjects, questions, books, draftBooks, openFlags, openFeedback] = await Promise.all([
    Subject.countDocuments({ isActive: true }),
    Question.countDocuments({ isActive: true }),
    Book.countDocuments({ published: true }),
    Book.countDocuments({ published: false }),
    QuestionFlag.countDocuments({ status: 'open' }),
    Feedback.countDocuments({ status: 'open' }),
  ]);
  return { subjects, activeQuestions: questions, publishedBooks: books, draftBooks, openFlags, openFeedback };
};

export const listSubjectsTool = async ({ includeInactive = false, level } = {}) =>
  (await listSubjects({ includeInactive, level })).map(subjectView);

export const getSubjectTool = async ({ code }) => {
  const subject = await Subject.findOne({ code: String(code).toUpperCase().trim() }).lean();
  if (!subject) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found.');
  return subjectView(subject);
};

export const listTopicsTool = async ({ subjectCode }) => {
  const subject = await Subject.findOne({ code: String(subjectCode).toUpperCase().trim() }).select('_id code').lean();
  if (!subject) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found.');
  return { subject: subject.code, topics: await listSubjectTopics(subject._id) };
};

export const searchQuestionsTool = async ({ subjectCode, topic, search, status, page = 1, limit = 20 } = {}) => {
  const filter = {};
  if (subjectCode) {
    const subject = await Subject.findOne({ code: String(subjectCode).toUpperCase().trim() }).select('_id').lean();
    if (!subject) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found.');
    filter.subject = subject._id;
  }
  if (topic) filter.topic = topic;
  if (status) filter.status = status;
  if (search) filter.stem = { $regex: String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), $options: 'i' };
  const safeLimit = Math.min(Math.max(1, limit), 100);
  const total = await Question.countDocuments(filter);
  const rows = await Question.find(filter).populate('subject', 'code title')
    .sort({ createdAt: -1 }).skip((page - 1) * safeLimit).limit(safeLimit).lean();
  return { questions: rows.map(questionView), total, page, limit: safeLimit };
};

export const getQuestionTool = async ({ id }) => {
  const q = await Question.findById(id).populate('subject', 'code title').lean();
  if (!q) throw new AppError(404, 'QUESTION_NOT_FOUND', 'Question not found.');
  return questionView(q);
};

export const listBooksTool = async ({ published, code, search, page = 1, limit = 20 } = {}) => {
  const filter = {};
  if (published !== undefined) filter.published = published;
  if (code) filter.code = String(code).toUpperCase().trim();
  if (search) {
    const rx = new RegExp(String(search).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
    filter.$or = [{ title: rx }, { code: rx }, { author: rx }, { topics: rx }];
  }
  const safeLimit = Math.min(Math.max(1, limit), 100);
  const total = await Book.countDocuments(filter);
  const rows = await Book.find(filter).sort({ updatedAt: -1 }).skip((page - 1) * safeLimit).limit(safeLimit).lean();
  return { books: rows.map(bookView), total, page, limit: safeLimit };
};

export const getBookTool = async ({ id }) => {
  const book = await Book.findById(id).lean();
  if (!book) throw new AppError(404, 'BOOK_NOT_FOUND', 'Book not found.');
  return bookView(book);
};

export const listNotesTool = async ({ page = 1, limit = 20, status } = {}) => {
  const safeLimit = Math.min(Math.max(1, limit), 100);
  const filter = status ? { status } : {};
  const total = await Note.countDocuments(filter);
  const rows = await Note.find(filter).populate('subject', 'code title')
    .sort({ createdAt: -1 }).skip((page - 1) * safeLimit).limit(safeLimit).lean();
  return { notes: rows.map(noteView), total, page, limit: safeLimit };
};

export const listMaterialRequestsTool = async ({ status, courseCode, page = 1, limit = 20 } = {}) =>
  listMaterialRequests({ status, courseCode, page, limit });

export const listFlagsTool = async ({ limit = 50 } = {}) => listFlagsForAdmin({ limit: Math.min(limit, 200) });
export const listFeedbackTool = async ({ status, page = 1, limit = 20 } = {}) =>
  listFeedbackForAdmin({ status, page, limit: Math.min(limit, 100) });

export const getStatsTool = async () => {
  const [students, subjects, questions, books, exams] = await Promise.all([
    User.countDocuments({ role: 'student' }),
    Subject.countDocuments({ isActive: true }),
    Question.countDocuments({ isActive: true }),
    Book.countDocuments({ published: true }),
    ExamSession.countDocuments({ status: 'submitted' }),
  ]);
  return { students, subjects, activeQuestions: questions, publishedBooks: books, submittedExams: exams };
};

export const listActionsTool = async ({ limit = 50 } = {}) => ({ actions: await listAdminActions({ limit }) });

export const getBatchTool = async ({ id }) => {
  const batch = await QuestionImportBatch.findById(id).populate('subject', 'code title').lean();
  if (!batch) throw new AppError(404, 'BATCH_NOT_FOUND', 'Question batch not found.');
  const questions = await Question.find({ sourceBatch: batch._id }).populate('subject', 'code title').lean();
  return {
    id: String(batch._id), subject: batch.subject?.code, status: batch.status,
    sourceName: batch.sourceName ?? null, pageRange: batch.pageRange ?? null,
    counts: batch.counts, reviewNotes: batch.reviewNotes ?? '',
    questions: questions.map(questionView), createdAt: batch.createdAt,
  };
};

/* ------------------------------------------------------------- draft writes */

export const createSubjectDraft = async (actor, { code, title, description, level = '100', department, allowCalculator }) => {
  const doc = await Subject.create({
    code: String(code).toUpperCase().trim(), title, description, level, department,
    allowCalculator: allowCalculator !== false, isActive: false,
  });
  return { result: subjectView(doc), targetId: doc._id, after: subjectView(doc) };
};

export const createBookDraft = async (actor, input) => {
  const book = await createBook(actor._id, { ...input, published: false });
  return { result: book, targetId: book.id, after: book };
};

export const updateBookMetadata = async (actor, { id, ...updates }) => {
  const before = await Book.findById(id).lean();
  if (!before) throw new AppError(404, 'BOOK_NOT_FOUND', 'Book not found.');
  // Draft scope cannot publish. Publishing is a separate scope/tool later.
  const safe = { ...updates };
  delete safe.published;
  const book = await updateBook(actor._id, id, safe);
  return { result: book, targetId: id, before: bookView(before), after: book };
};

const dedupeHashFor = (subjectId, stem) => crypto.createHash('sha256')
  .update(`${subjectId}:${String(stem).replace(/\s+/g, ' ').trim().toLowerCase()}`).digest('hex');

export const createQuestionDraftBatch = async (actor, { subjectCode, sourceBookId, sourceName, sourceChecksum, pageRange, questions }) => {
  const subject = await Subject.findOne({ code: String(subjectCode).toUpperCase().trim() }).lean();
  if (!subject) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found. Create the subject draft first; MCP never auto-creates placeholder subjects.');

  const batch = await QuestionImportBatch.create({
    subject: subject._id, sourceBook: sourceBookId, sourceName, sourceChecksum, pageRange,
    status: 'draft', createdBy: actor._id,
    counts: { submitted: questions.length, valid: 0, duplicate: 0, rejected: 0, published: 0 },
  });

  const seen = new Set();
  const docs = [];
  let duplicates = 0;
  for (const q of questions) {
    const hash = dedupeHashFor(subject._id, q.stem);
    if (seen.has(hash)) { duplicates += 1; continue; }
    seen.add(hash);
    const existing = await Question.findOne({ subject: subject._id, dedupeHash: hash }).select('_id').lean();
    if (existing) { duplicates += 1; continue; }
    docs.push({
      subject: subject._id, stem: q.stem, options: q.options, correctIndex: q.correctIndex,
      stemImageUrl: q.stemImageUrl ?? null, optionImageUrls: q.optionImageUrls ?? [],
      explanationImageUrl: q.explanationImageUrl ?? null,
      passageText: q.passageText ?? null, passageImageUrl: q.passageImageUrl ?? null,
      groupId: q.groupId ?? null, groupOrder: q.groupOrder ?? 0,
      explanation: q.explanation, topicId: q.topicId, topic: q.topic, subtopic: q.subtopic,
      difficulty: q.difficulty ?? 'medium', status: 'draft', isActive: false,
      sourceBatch: batch._id, sourceBook: sourceBookId, sourcePages: q.sourcePages ?? pageRange,
      dedupeHash: hash, generatedBy: 'mcp', createdBy: actor._id,
    });
  }

  const inserted = docs.length ? await Question.insertMany(docs) : [];
  batch.questionIds = inserted.map((doc) => doc._id);
  batch.counts.valid = inserted.length;
  batch.counts.duplicate = duplicates;
  batch.counts.rejected = questions.length - inserted.length - duplicates;
  await batch.save();

  const result = {
    id: String(batch._id), subject: subject.code, status: batch.status,
    counts: batch.counts, questionIds: batch.questionIds.map(String),
  };
  return { result, targetId: batch._id, batchId: batch._id, after: result };
};


/* ------------------------------------------------- publish / upload / delete */

const requirePublishScope = (ctx, what) => {
  if (!hasScope(ctx?.apiToken, 'library:publish')) {
    throw new AppError(403, 'INSUFFICIENT_SCOPE', `This token lacks the library:publish scope needed to ${what}.`);
  }
};

/**
 * Mint a short-lived signed PUT URL for a book PDF. The file lands under a
 * staging key; nothing on the book changes until completeBookUpload verifies
 * the bytes (PDF header, size, optional SHA-256) and attaches them.
 * Replacing a published book's file is a publish-level action.
 */
export const createBookUploadUrl = async (ctx, { bookId, fileName }) => {
  const book = await Book.findById(bookId).lean();
  if (!book) throw new AppError(404, 'BOOK_NOT_FOUND', 'Book not found.');
  if (book.published) requirePublishScope(ctx, 'replace a published book file');
  const uploadKey = `library/uploads/${book._id}/${crypto.randomUUID()}.pdf`;
  const signed = presignPut(uploadKey, { expiresSec: 900 });
  return {
    bookId: String(book._id), uploadKey, uploadUrl: signed.uploadUrl,
    method: 'PUT', contentType: 'application/pdf', expiresInSec: signed.expiresInSec,
    maxBytes: 50 * 1024 * 1024, fileName: fileName ?? null,
    next: 'PUT the PDF bytes to uploadUrl, then call testflow_complete_book_upload with bookId and uploadKey.',
  };
};

const attachPdfBuffer = async (ctx, actor, { bookId, buffer, publish }) => {
  const book = await Book.findById(bookId).lean();
  if (!book) throw new AppError(404, 'BOOK_NOT_FOUND', 'Book not found.');
  if (book.published || publish) requirePublishScope(ctx, publish ? 'publish a book' : 'replace a published book file');
  const uploaded = await uploadBookFile(actor._id, bookId, { buffer, originalname: 'book.pdf', mimetype: 'application/pdf' });
  let view = uploaded.book;
  if (publish && !view.published) view = await updateBook(actor._id, bookId, { published: true });
  const safe = { ...view };
  delete safe.fileKey; delete safe.shareToken;
  return { result: { book: safe, sizeBytes: uploaded.sizeBytes, hasFile: true }, targetId: bookId, before: bookView(book), after: safe };
};

export const completeBookUpload = async (ctx, actor, { bookId, uploadKey, sha256, sizeBytes, publish = false }) => {
  const prefix = `library/uploads/${bookId}/`;
  if (!String(uploadKey).startsWith(prefix) || !String(uploadKey).endsWith('.pdf') || String(uploadKey).includes('..')) {
    throw new AppError(422, 'INVALID_UPLOAD_KEY', 'uploadKey must be the staging key returned by testflow_create_book_upload.');
  }
  let object;
  try { object = await getObjectBuffer(uploadKey); }
  catch { throw new AppError(404, 'UPLOAD_NOT_FOUND', 'No uploaded file found for that uploadKey. PUT the PDF first.'); }
  const buffer = object.buffer;
  if (sizeBytes !== undefined && buffer.length !== sizeBytes) {
    throw new AppError(422, 'UPLOAD_SIZE_MISMATCH', `Uploaded ${buffer.length} bytes, expected ${sizeBytes}.`);
  }
  if (sha256) {
    const digest = crypto.createHash('sha256').update(buffer).digest('hex');
    if (digest !== String(sha256).toLowerCase()) throw new AppError(422, 'UPLOAD_CHECKSUM_MISMATCH', 'Uploaded file checksum does not match.');
  }
  const outcome = await attachPdfBuffer(ctx, actor, { bookId, buffer, publish });
  await deleteObject(uploadKey).catch(() => {});
  return outcome;
};

export const uploadBookFileBase64 = async (ctx, actor, { bookId, fileBase64, sha256, publish = false }) => {
  const clean = String(fileBase64).replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(clean) || clean.length % 4 !== 0) {
    throw new AppError(422, 'INVALID_BASE64', 'fileBase64 is not valid base64.');
  }
  const buffer = Buffer.from(clean, 'base64');
  if (sha256 && crypto.createHash('sha256').update(buffer).digest('hex') !== String(sha256).toLowerCase()) {
    throw new AppError(422, 'UPLOAD_CHECKSUM_MISMATCH', 'File checksum does not match.');
  }
  return attachPdfBuffer(ctx, actor, { bookId, buffer, publish });
};

export const setBookPublished = async (actor, { id, published }) => {
  const before = await Book.findById(id).lean();
  if (!before) throw new AppError(404, 'BOOK_NOT_FOUND', 'Book not found.');
  if (published && !usableFileKey(before)) {
    throw new AppError(422, 'BOOK_HAS_NO_FILE', 'Upload a PDF before publishing this book.');
  }
  const book = await updateBook(actor._id, id, { published });
  const safe = { ...book }; delete safe.fileKey; delete safe.shareToken;
  return { result: safe, targetId: id, before: bookView(before), after: safe };
};

export const deleteBookTool = async (actor, { id }) => {
  const before = await Book.findById(id).lean();
  if (!before) throw new AppError(404, 'BOOK_NOT_FOUND', 'Book not found.');
  const result = await deleteBookService(actor._id, id);
  return { result, targetId: id, before: bookView(before), after: result };
};

export const setNoteStatusTool = async (actor, { id, status }) => {
  const note = await setNoteStatusService(actor, id, status);
  return { result: note, targetId: id, after: note };
};

export const deleteNoteTool = async (actor, { id }) => {
  const result = await deleteNoteService(actor, id);
  return { result, targetId: id, after: result };
};

export const createNoteTool = async (ctx, actor, input) => {
  if (input.status === 'published') requirePublishScope(ctx, 'publish a library note');
  const note = await createNoteService(actor, input);
  return { result: note, targetId: note.id, after: note };
};

export const uploadNoteImagesTool = async (actor, { id, imagesBase64 }) => {
  const files = imagesBase64.map((b64) => ({ buffer: Buffer.from(String(b64).replace(/\s+/g, ''), 'base64') }));
  const note = await uploadNoteImagesService(actor, id, files);
  return { result: note, targetId: id, after: note };
};

/* ------------------------------------------------------- subjects/questions */

export const createSubjectTool = async (actor, input) => {
  const doc = await createSubjectService({ ...input, code: input.code ? String(input.code).toUpperCase().trim() : input.code });
  const view = subjectView(doc);
  return { result: view, targetId: doc._id, after: view };
};

export const updateSubjectTool = async (actor, { id, ...updates }) => {
  const before = await Subject.findById(id).lean();
  if (!before) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found.');
  if (updates.code) updates.code = String(updates.code).toUpperCase().trim();
  const doc = await updateSubjectService(id, updates);
  const view = subjectView(doc);
  return { result: view, targetId: id, before: subjectView(before), after: view };
};

export const deleteSubjectTool = async (actor, { id }) => {
  const before = await Subject.findById(id).lean();
  if (!before) throw new AppError(404, 'SUBJECT_NOT_FOUND', 'Subject not found.');
  const questionCount = await Question.countDocuments({ subject: id });
  await deleteSubjectService(id);
  const result = { id, deleted: true, deletedQuestions: questionCount };
  return { result, targetId: id, before: subjectView(before), after: result };
};

const questionDocView = async (doc) => {
  const q = await Question.findById(doc._id).populate('subject', 'code title').lean();
  return questionView(q);
};

export const createQuestionTool = async (actor, input) => {
  const doc = await createQuestionService(input, actor._id);
  const view = await questionDocView(doc);
  return { result: view, targetId: doc._id, after: view };
};

export const bulkCreateQuestionsTool = async (actor, { questions }) => {
  const docs = await bulkCreateQuestionsService(questions, actor._id);
  const result = { created: docs.length, ids: docs.map((d) => String(d._id)) };
  return { result, targetId: docs[0]?._id, after: result };
};

export const updateQuestionTool = async (actor, { id, ...updates }) => {
  const before = await Question.findById(id).populate('subject', 'code title').lean();
  if (!before) throw new AppError(404, 'QUESTION_NOT_FOUND', 'Question not found.');
  const doc = await updateQuestionService(id, updates);
  const view = await questionDocView(doc);
  return { result: view, targetId: id, before: questionView(before), after: view };
};

export const deleteQuestionTool = async (actor, { id }) => {
  const before = await Question.findById(id).populate('subject', 'code title').lean();
  if (!before) throw new AppError(404, 'QUESTION_NOT_FOUND', 'Question not found.');
  await deleteQuestionService(id);
  const result = { id, deleted: true };
  return { result, targetId: id, before: questionView(before), after: result };
};

export const bulkDeleteQuestionsTool = async (actor, { ids }) => {
  const result = await Question.deleteMany({ _id: { $in: ids } });
  const out = { deleted: result.deletedCount, ids };
  return { result: out, after: out };
};

export const bulkToggleQuestionsTool = async (actor, { ids, isActive }) => {
  // Same guard as the admin endpoint: activating must never expose an
  // unpublished question. Legacy rows without a status count as published.
  const active = Boolean(isActive);
  const filter = active
    ? { _id: { $in: ids }, $or: [{ status: 'published' }, { status: { $exists: false } }, { status: null }] }
    : { _id: { $in: ids } };
  const result = await Question.updateMany(filter, { $set: { isActive: active } });
  const out = {
    updated: result.modifiedCount,
    matched: result.matchedCount,
    skipped: active ? ids.length - result.matchedCount : 0,
    isActive: active,
    ids,
  };
  return { result: out, after: out };
};

/* ------------------------------------------------------------------- reviews */

export const updateFeedbackTool = async (actor, { id, status, reply }) => {
  const feedback = await updateFeedbackService(id, { status, reply }, actor._id);
  return { result: feedback, targetId: id, after: feedback };
};

export const updateQuestionFlagTool = async (actor, { id, status, resolution }) => {
  const flag = await resolveFlagService(id, { status, resolution }, actor._id);
  return { result: flag, targetId: id, after: flag };
};

export const setMaterialRequestStatusTool = async (actor, { id, status }) => {
  const row = await setMaterialRequestStatusService(id, status, actor);
  return { result: row, targetId: id, after: row };
};

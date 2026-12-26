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
import { createBook, updateBook, usableFileKey } from './library.service.js';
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

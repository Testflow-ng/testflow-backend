import crypto from 'node:crypto';
import { AppError } from '../utils/AppError.js';
import { config } from '../config/env.js';
import { libraryAccess, publicLibraryItemAccess } from '../config/libraryAccess.js';
import { Book } from '../models/Book.js';
import { Note } from '../models/Note.js';
import { Question } from '../models/Question.js';
import { Subject } from '../models/Subject.js';
import { MaterialRequest } from '../models/MaterialRequest.js';
import { publishedNoteFilter, usableFileKey } from './library.service.js';

/**
 * Public course shelf: the shareable `/library/mth-101` page's data.
 *
 * Everything returned here is built field by field. Published metadata and
 * counts are public; storage keys, share tokens, uploader identity, draft
 * items and file URLs never leave this service. Paid items appear as locked
 * metadata only.
 */

const COURSE_CODE = /^([A-Z]{2,6})(\d{2,4}[A-Z]?)$/;

/**
 * Normalise a course slug/code alias to `{ code, slug, displayCode }`.
 * `mth-101`, `MTH101`, `mth 101` and `mth_101` all resolve to the same
 * course. Returns null for anything that is not a course code.
 */
export const normalizeCourseSlug = (input) => {
  const compact = String(input ?? '').trim().toUpperCase().replace(/[\s_-]+/g, '');
  const match = compact.match(COURSE_CODE);
  if (!match) return null;
  const [, letters, digits] = match;
  return {
    code: `${letters}${digits}`,
    slug: `${letters.toLowerCase()}-${digits.toLowerCase()}`,
    displayCode: `${letters} ${digits}`,
  };
};

export const courseSlugForCode = (code) => normalizeCourseSlug(code)?.slug ?? null;

export const publicSiteUrl = () => String(config.PUBLIC_SITE_URL || config.CLIENT_URL).replace(/\/+$/, '');
export const courseCanonicalPath = (slug) => `/library/${slug}`;
export const courseCanonicalUrl = (slug) => `${publicSiteUrl()}${courseCanonicalPath(slug)}`;

const assertPublicCoursePages = () => {
  if (!libraryAccess().publicCoursePages) {
    throw new AppError(404, 'NOT_FOUND', 'Course pages are not available.');
  }
};

/**
 * Legacy bulk imports stored some subject codes with a space ("CHM 102",
 * "SEN 106") while course pages normalise to "CHM102". Match every stored
 * variant of the same code so those questions are not hidden / 404.
 */
export const courseCodeVariantRegex = (code) => {
  const match = String(code ?? '').match(/^([A-Z]{2,6})(\d{2,4}[A-Z]?)$/);
  if (!match) return null;
  return new RegExp(`^\\s*${match[1]}[\\s_-]*${match[2]}\\s*$`, 'i');
};

const requireCourse = (slugInput) => {
  const course = normalizeCourseSlug(slugInput);
  if (!course) throw new AppError(400, 'INVALID_COURSE_SLUG', 'That is not a course code like mth-101.');
  return course;
};

/** Published questions only; legacy rows without a status count as published. */
export const publishedQuestionFilter = Object.freeze({
  isActive: true,
  $or: [{ status: 'published' }, { status: { $exists: false } }, { status: null }],
});

export const publicBookView = (book) => ({
  id: String(book._id),
  kind: book.bookType === 'slides' ? 'slides' : 'textbook',
  code: book.code,
  title: book.title,
  subtitle: book.subtitle ?? '',
  description: book.description ?? '',
  color: book.color ?? 'ink',
  level: book.level,
  semester: book.semester,
  pages: book.pages,
  sizeKb: Math.round((book.sizeBytes ?? 0) / 1024),
  edition: book.edition ?? '',
  author: book.author ?? '',
  year: book.year ?? null,
  topics: book.topics ?? [],
  hasFile: Boolean(usableFileKey(book)),
  visibility: book.visibility ?? 'all_students',
  priceMinor: book.priceMinor ?? 0,
  access: publicLibraryItemAccess(book),
  updatedAt: book.updatedAt,
});

export const publicNoteView = (note) => ({
  id: String(note._id),
  kind: 'notes',
  title: note.title,
  description: note.description ?? '',
  subjectCode: note.subject?.code ?? '',
  level: note.level ?? 100,
  semester: note.semester ?? 'first',
  imageCount: (note.images?.length ?? 0) + (note.imageKey ? 1 : 0),
  visibility: note.visibility ?? 'all_students',
  status: 'published',
  access: publicLibraryItemAccess(note),
  createdAt: note.createdAt,
  updatedAt: note.updatedAt ?? note.createdAt,
});

const relatedCourseView = (subject) => {
  const normalized = normalizeCourseSlug(subject.code);
  return {
    code: subject.code,
    displayCode: normalized?.displayCode ?? subject.code,
    slug: normalized?.slug ?? null,
    title: subject.title,
    level: subject.level ?? null,
    department: subject.department ?? null,
    canonicalPath: normalized ? courseCanonicalPath(normalized.slug) : null,
  };
};

/**
 * GET /api/public/library/courses/:slug
 *
 * An active subject renders even when empty (the page becomes demand
 * capture). Published books render even without a subject row, so a shared
 * link never 404s during content import. An inactive/draft subject with no
 * published material is a plain 404: drafts do not leak.
 */
export const getPublicCourse = async (slugInput) => {
  assertPublicCoursePages();
  const { code, slug, displayCode } = requireCourse(slugInput);
  const policy = libraryAccess();

  const codePattern = courseCodeVariantRegex(code);
  const subjects = await Subject.find({ code: codePattern }).lean();
  const activeSubjects = subjects.filter((s) => s.isActive);
  const activeSubject =
    activeSubjects.find((s) => s.code === code) ?? activeSubjects[0] ?? null;
  const activeSubjectIds = activeSubjects.map((s) => s._id);

  const [books, notes, questionCount, topics, sample] = await Promise.all([
    Book.find({ code: codePattern, published: true }).sort({ bookType: 1, updatedAt: -1 }).limit(100).lean(),
    activeSubject
      ? Note.find({ subject: { $in: activeSubjectIds }, ...publishedNoteFilter })
          .populate('subject', 'code title')
          .sort({ createdAt: -1 })
          .limit(100)
          .lean()
      : [],
    activeSubject ? Question.countDocuments({ subject: { $in: activeSubjectIds }, ...publishedQuestionFilter }) : 0,
    activeSubject
      ? Question.aggregate([
          { $match: { subject: { $in: activeSubjectIds }, ...publishedQuestionFilter, topic: { $type: 'string', $ne: '' } } },
          { $group: { _id: '$topic', questionCount: { $sum: 1 } } },
          { $sort: { questionCount: -1, _id: 1 } },
          { $limit: 50 },
        ])
      : [],
    activeSubject
      ? Question.findOne({
          subject: { $in: activeSubjectIds },
          ...publishedQuestionFilter,
          isShareable: { $ne: false },
        }).select('_id').sort({ _id: 1 }).lean()
      : null,
  ]);

  if (!activeSubject && books.length === 0) {
    throw new AppError(404, 'COURSE_NOT_FOUND', 'That course is not on TestFlow yet.');
  }

  const slides = books.filter((b) => b.bookType === 'slides').map(publicBookView);
  const textbooks = books.filter((b) => b.bookType !== 'slides').map(publicBookView);
  const noteViews = notes.map(publicNoteView);

  let relatedCourses = [];
  if (activeSubject && (activeSubject.level || activeSubject.department)) {
    const or = [];
    if (activeSubject.level) or.push({ level: activeSubject.level });
    if (activeSubject.department) or.push({ department: activeSubject.department });
    const related = (await Subject.find({ isActive: true, $or: or })
      .sort({ code: 1 })
      .lean()).filter((s) => normalizeCourseSlug(s.code)?.code !== code).slice(0, 6);
    relatedCourses = related.map(relatedCourseView).filter((c) => c.slug);
  }

  return {
    course: {
      code,
      displayCode,
      slug,
      canonicalSlug: slug,
      canonicalPath: courseCanonicalPath(slug),
      canonicalUrl: courseCanonicalUrl(slug),
      title: activeSubject?.title ?? `${displayCode} materials`,
      description: activeSubject?.description ?? '',
      level: activeSubject?.level ?? (books[0]?.level ? String(books[0].level) : null),
      department: activeSubject?.department ?? null,
      isGeneral: Boolean(activeSubject?.isGeneral),
      hasSubject: Boolean(activeSubject),
    },
    counts: {
      slides: slides.length,
      textbooks: textbooks.length,
      notes: noteViews.length,
      materials: slides.length + textbooks.length + noteViews.length,
      questions: questionCount,
      topics: topics.length,
    },
    materials: { slides, textbooks, notes: noteViews },
    topics: topics.map((t) => ({ name: t._id, questionCount: t.questionCount })),
    relatedCourses,
    sampleQuestion: sample ? { id: String(sample._id), path: `/question/${sample._id}` } : null,
    access: {
      slidesFreeRead: policy.slidesFreeRead,
      notesFreeView: policy.notesFreeView,
      downloadRequiresPass: policy.downloadRequiresPass,
    },
    requestMaterial: {
      method: 'POST',
      endpoint: `/api/public/library/courses/${slug}/request-material`,
    },
  };
};

const materialRequestView = (row) => ({
  id: String(row._id),
  courseCode: row.courseCode,
  courseSlug: row.courseSlug,
  materialType: row.materialType,
  topic: row.topic ?? '',
  message: row.message ?? '',
  name: row.name ?? '',
  email: row.email ?? '',
  source: row.source ?? 'course_page',
  status: row.status,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/**
 * POST /api/public/library/courses/:slug/request-material
 * Demand capture for a course that may not exist yet, so an unknown code is
 * accepted (that is the point). The honeypot field silently drops bots.
 */
export const createMaterialRequest = async (slugInput, body = {}, { user = null, ip = '' } = {}) => {
  assertPublicCoursePages();
  const { code, slug } = requireCourse(slugInput);
  if (body.website) return { accepted: true, courseCode: code, courseSlug: slug };

  const subject = await Subject.findOne({ code: courseCodeVariantRegex(code), isActive: true }).select('_id').lean();
  const ipHash = ip
    ? crypto.createHash('sha256').update(`${config.JWT_ACCESS_SECRET}:${ip}`).digest('hex')
    : undefined;
  const row = await MaterialRequest.create({
    courseCode: code,
    courseSlug: slug,
    subject: subject?._id,
    materialType: body.materialType ?? 'any',
    topic: body.topic ?? '',
    message: body.message ?? '',
    name: body.name ?? '',
    email: body.email ?? '',
    source: body.source ?? 'course_page',
    requestedBy: user?._id,
    ipHash,
  });
  return { accepted: true, request: materialRequestView(row) };
};

/** Admin/MCP demand queue, newest first, with per-course totals for triage. */
export const listMaterialRequests = async ({ status = null, courseCode = null, page = 1, limit = 20 } = {}) => {
  const where = {};
  if (status && status !== 'all') where.status = status;
  if (courseCode) where.courseCode = String(courseCode).toUpperCase().trim();
  const safeLimit = Math.min(Math.max(1, Number(limit) || 20), 100);
  const total = await MaterialRequest.countDocuments(where);
  const pageCount = Math.max(1, Math.ceil(total / safeLimit));
  const current = Math.min(Math.max(1, Number(page) || 1), pageCount);
  const [rows, summary] = await Promise.all([
    MaterialRequest.find(where).sort({ createdAt: -1 }).skip((current - 1) * safeLimit).limit(safeLimit).lean(),
    MaterialRequest.aggregate([
      { $match: where },
      { $group: { _id: '$courseCode', total: { $sum: 1 } } },
      { $sort: { total: -1, _id: 1 } },
      { $limit: 20 },
    ]),
  ]);
  return {
    requests: rows.map(materialRequestView),
    summary: summary.map((s) => ({ courseCode: s._id, total: s.total })),
    total,
    page: current,
    pageCount,
  };
};

export const setMaterialRequestStatus = async (id, status, user) => {
  const row = await MaterialRequest.findByIdAndUpdate(
    id,
    { $set: { status, reviewedBy: user?._id, reviewedAt: new Date() } },
    { new: true, runValidators: true },
  ).lean();
  if (!row) throw new AppError(404, 'REQUEST_NOT_FOUND', 'That material request does not exist.');
  return materialRequestView(row);
};

const escapeXml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');

/** Pure sitemap builder, exported for unit tests. */
export const buildSitemapXml = (entries) => {
  const urls = entries
    .map((entry) => {
      const lastmod = entry.lastmod ? `\n    <lastmod>${escapeXml(new Date(entry.lastmod).toISOString().slice(0, 10))}</lastmod>` : '';
      return `  <url>\n    <loc>${escapeXml(entry.loc)}</loc>${lastmod}\n  </url>`;
    })
    .join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls}\n</urlset>\n`;
};

/**
 * Dynamic sitemap: home, library index and every public course page
 * (active subjects union published-book course codes). Served at
 * `GET /api/public/sitemap.xml` (and `/sitemap.xml` on the API host);
 * the frontend rewrites its `/sitemap.xml` to this endpoint.
 */
export const getSitemapXml = async () => {
  assertPublicCoursePages();
  const [subjects, bookCodes] = await Promise.all([
    Subject.find({ isActive: true }).select('code updatedAt').lean(),
    Book.aggregate([
      { $match: { published: true } },
      { $group: { _id: '$code', lastmod: { $max: '$updatedAt' } } },
    ]),
  ]);
  const bySlug = new Map();
  for (const subject of subjects) {
    const normalized = normalizeCourseSlug(subject.code);
    if (normalized) bySlug.set(normalized.slug, subject.updatedAt);
  }
  for (const row of bookCodes) {
    const normalized = normalizeCourseSlug(row._id);
    if (!normalized) continue;
    const existing = bySlug.get(normalized.slug);
    if (!existing || new Date(row.lastmod) > new Date(existing)) bySlug.set(normalized.slug, row.lastmod);
  }
  const base = publicSiteUrl();
  const entries = [
    { loc: `${base}/` },
    { loc: `${base}/library` },
    ...[...bySlug.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([slug, lastmod]) => ({ loc: courseCanonicalUrl(slug), lastmod })),
  ];
  return buildSitemapXml(entries);
};

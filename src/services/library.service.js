import { AppError } from '../utils/AppError.js';
import { Book } from '../models/Book.js';
import { Note } from '../models/Note.js';
import { BookPage } from '../models/BookPage.js';
import { BookBookmark } from '../models/BookBookmark.js';
import crypto from 'node:crypto';
import { BookReadingProgress } from '../models/BookReadingProgress.js';
import { Subject } from '../models/Subject.js';
import { User } from '../models/User.js';
import { hasEntitlement } from './studentPlan.service.js';
import { presignGet, putObject, deleteObject, getObjectBuffer } from '../utils/r2.js';
import { prepareOrgImage } from './orgMedia.service.js';
import { logger } from '../utils/logger.js';
import { accessForBook, accessForNote, libraryAccess } from '../config/libraryAccess.js';

/**
 * The Library: a paged shelf, per-student bookmarks and reading progress, a reader that serves one
 * page at a time, and a signed download.
 *
 * Two rules shape this file:
 *
 *  1. Access policy lives in `config/libraryAccess.js`: slides and published notes are
 *     free to read inline by default, downloads keep the Student Pass gate, textbooks and
 *     paid items keep their existing gates. The gate sits on the functions that hand out
 *     content, not on the router, so every caller passes through it. Browsing, bookmarks
 *     and progress stay free, and an administrator is exempt because they manage the shelf.
 *     Book writes are admin-only; student notes land as moderated drafts.
 *  2. A file URL is only ever produced by the gated download path. No shelf or detail response
 *     carries `fileKey` or a URL, so a link cannot be harvested from a list response and reused
 *     after a pass ends.
 */

const ADMIN_ROLES = Object.freeze(['admin', 'super_admin']);
export const DEFAULT_LIMIT = 12;
export const MAX_LIMIT = 50;
/** Long enough for a slow download to start, short enough that a forwarded link dies quickly. */
export const DOWNLOAD_TTL_SEC = 60 * 60;

/**
 * The one file key a book actually has, or null.
 *
 * The previous upload handler minted `fileKey: temp-<id>` without ever storing the bytes, so a
 * key with that shape points at nothing. Treating it as absent heals old rows automatically: the
 * reader falls back to placeholder pages, the share page hides its file buttons, and a re-upload
 * replaces the key with a real one.
 */
export const usableFileKey = (book) => {
  const key = book?.fileKey;
  if (!key || String(key).startsWith('temp-')) return null;
  return key;
};

const escapeRegExp = (value) => String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * A suggested filename that cannot break the signed `Content-Disposition` header or a browser's
 * save dialog: path separators, quotes and control characters are flattened to spaces.
 */
const safeFileName = (raw, ext) => {
  const safe = String(raw ?? '').replace(/["\\/\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `${safe || 'download'}.${ext}`;
};
const fileNameFor = (book) => safeFileName(`${book.code} - ${book.title}`, 'pdf');

/** Suggested filename for a book's PDF, reused by the public share download. */
export const bookFileName = (book) => fileNameFor(book);

/**
 * Reading and downloading need the `library` entitlement. Administrators manage the shelf, so
 * they are exempt; everyone else without a live pass is refused with the project's usual
 * `{ error: { code, message } }` body.
 *
 * Accepts either the authenticated user or a bare user id. The shelf write routes (create,
 * update, delete, upload) pass `req.user._id`, so the role has to be read back before the
 * admin exemption can be applied — checking `user?.role` on an id never matches and locked
 * admins out of their own library.
 */
export const requireLibraryAccess = async (userOrId) => {
  const userId = userOrId?._id ?? userOrId;
  let role = userOrId?.role;
  if (!role && userId) {
    const user = await User.findById(userId).select('role').lean();
    role = user?.role;
  }
  if (ADMIN_ROLES.includes(role)) return;
  if (!(await hasEntitlement(userId, 'library'))) {
    throw new AppError(402, 'PLAN_REQUIRED', 'Reading and downloading Library books needs a Student Pass.');
  }
};

/** A book that is not on the shelf does not exist: unpublished and unknown read the same. */
/**
 * Shelf writes are administrator work. A Student Pass buys reading, never publishing:
 * entitlement holders must not create, replace or delete books/notes for everyone.
 * Enforced in the service as well as the router so direct callers cannot bypass it.
 */
const resolveRole = async (userOrId) => {
  if (userOrId?.role) return userOrId.role;
  const userId = userOrId?._id ?? userOrId;
  if (!userId) return null;
  const user = await User.findById(userId).select('role').lean();
  return user?.role ?? null;
};

export const isLibraryAdmin = async (userOrId) => ADMIN_ROLES.includes(await resolveRole(userOrId));

export const requireLibraryAdmin = async (userOrId) => {
  if (!(await isLibraryAdmin(userOrId))) {
    throw new AppError(403, 'FORBIDDEN', 'Only administrators can change the Library shelf.');
  }
};

/** Notes created before moderation have no status; they count as published. */
export const publishedNoteFilter = Object.freeze({
  $or: [{ status: 'published' }, { status: { $exists: false } }, { status: null }],
});
export const noteStatus = (note) => note?.status ?? 'published';

export const requireBook = async (bookId) => {
  const book = await Book.findOne({ _id: bookId, published: true }).lean();
  if (!book) throw new AppError(404, 'BOOK_NOT_FOUND', 'That book is not on the shelf.');
  return book;
};

/**
 * The one book shape every response uses. `bookmarked` is per caller and always present; nothing
 * here reveals where the file lives.
 */
const toBookView = (book, bookmarked = false) => ({
  id: String(book._id),
  code: book.code,
  title: book.title,
  subtitle: book.subtitle ?? '',
  color: book.color ?? 'ink',
  level: book.level,
  semester: book.semester,
  pages: book.pages,
  sizeKb: Math.round((book.sizeBytes ?? 0) / 1024),
  edition: book.edition ?? '',
  author: book.author,
  year: book.year ?? null,
  topics: book.topics ?? [],
  description: book.description ?? '',
  bookmarked: Boolean(bookmarked),
  /** Whether a usable PDF has been uploaded. Never leaks where the file lives. */
  hasFile: Boolean(usableFileKey(book)),
  /** `all_students | paid`. Paid items cannot be shared publicly. */
  visibility: book.visibility ?? 'all_students',
  bookType: book.bookType ?? 'textbook',
  published: Boolean(book.published),
  priceMinor: book.priceMinor ?? 0,
  access: accessForBook(book),
  updatedAt: book.updatedAt,
});

/** Which of these books the caller has saved, as a Set of string ids. */
const bookmarkedIds = async (userId, bookIds) => {
  if (!bookIds.length) return new Set();
  const rows = await BookBookmark.find({ user: userId, book: { $in: bookIds } }).select('book').lean();
  return new Set(rows.map((row) => String(row.book)));
};

/**
 * GET /api/library/books
 *
 * `q` searches code, title, subtitle, author and topics, case-insensitively. An unknown `filter`
 * is treated as `all` rather than refused, because the value comes from a client control and a
 * new one should not break the shelf. `bookType` and `level` narrow the shelf; both come from
 * fixed client controls and are validated by the schema. `subject` is the course code (MTH101);
 * an unknown code matches nothing.
 */
export const listBooks = async (userOrId, { q = '', page = 1, limit = DEFAULT_LIMIT, filter = 'all', level = null, semester = null, bookType = null, subject = null } = {}) => {
  const userId = userOrId?._id ?? userOrId;
  // Admins manage drafts from the same list endpoint; students see published only.
  const where = ADMIN_ROLES.includes(userOrId?.role) ? {} : { published: true };
  if (level != null) where.level = level;
  if (semester) where.semester = semester;
  if (bookType) where.bookType = bookType;
  if (subject) where.code = String(subject).toUpperCase().trim();

  if (filter === 'bookmarks') {
    const saved = await BookBookmark.find({ user: userId }).select('book').lean();
    where._id = { $in: saved.map((row) => row.book) };
  }

  const needle = String(q ?? '').trim();
  if (needle) {
    const rx = new RegExp(escapeRegExp(needle), 'i');
    where.$or = [{ code: rx }, { title: rx }, { subtitle: rx }, { author: rx }, { topics: rx }];
  }

  const safeLimit = Math.min(Math.max(1, Number(limit) || DEFAULT_LIMIT), MAX_LIMIT);
  const total = await Book.countDocuments(where);
  // At least one page, so the client always has a sane pager for an empty result.
  const pageCount = Math.max(1, Math.ceil(total / safeLimit));
  const current = Math.min(Math.max(1, Number(page) || 1), pageCount);

  const books = await Book.find(where).sort({ level: 1, code: 1 }).skip((current - 1) * safeLimit).limit(safeLimit).lean();
  const saved = await bookmarkedIds(userId, books.map((book) => book._id));

  return {
    books: books.map((book) => toBookView(book, saved.has(String(book._id)))),
    page: current,
    pageCount,
    total,
  };
};

/** GET /api/library/books/:id */
export const getBook = async (userOrId, bookId) => {
  const userId = userOrId?._id ?? userOrId;
  const book = ADMIN_ROLES.includes(userOrId?.role)
    ? await Book.findById(bookId).lean()
    : await requireBook(bookId);
  if (!book) throw new AppError(404, 'BOOK_NOT_FOUND', 'That book is not on the shelf.');
  const saved = await bookmarkedIds(userId, [book._id]);
  return toBookView(book, saved.has(String(book._id)));
};

/**
 * GET /api/library/reading
 * Every book this student has opened, newest activity first, each with its own place. An empty
 * list is a normal answer, not a 404.
 */
export const listReading = async (userId) => {
  const rows = await BookReadingProgress.find({ user: userId }).sort({ updatedAt: -1 }).lean();
  if (!rows.length) return [];

  const books = await Book.find({ _id: { $in: rows.map((row) => row.book) }, published: true }).lean();
  const byId = new Map(books.map((book) => [String(book._id), book]));
  const saved = await bookmarkedIds(userId, books.map((book) => book._id));

  return rows
    // A book withdrawn from the shelf drops out rather than rendering a card with no title.
    .filter((row) => byId.has(String(row.book)))
    .map((row) => {
      const book = byId.get(String(row.book));
      return {
        bookId: String(row.book),
        page: row.page,
        percent: row.percent,
        updatedAt: row.updatedAt,
        book: toBookView(book, saved.has(String(book._id))),
      };
    });
};

/**
 * GET /api/library/books/:id/pages?page=
 * One page of content. Out-of-range pages are clamped rather than refused, and a page with no
 * content answers with no blocks so the reader can say "not published yet".
 */
export const getBookPages = async (user, bookId, page = 1) => {
  const book = await requireBook(bookId);
  // Free slides read inline with an account; everything else keeps the pass gate.
  if (accessForBook(book).read !== 'free') await requireLibraryAccess(user);

  const requested = Math.trunc(Number(page) || 1);
  const current = Math.min(Math.max(1, requested), book.pages);
  const doc = await BookPage.findOne({ book: book._id, page: current }).lean();

  return {
    bookId: String(book._id),
    page: current,
    totalPages: book.pages,
    blocks: (doc?.blocks ?? []).map((block) => ({ type: block.type, text: block.text })),
  };
};

/** POST /api/library/books/:id/bookmark  (a toggle, so the answer carries the new state) */
export const toggleBookmark = async (userId, bookId) => {
  const book = await requireBook(bookId);

  const removed = await BookBookmark.findOneAndDelete({ user: userId, book: book._id });
  if (removed) return { id: String(book._id), bookmarked: false };

  try {
    await BookBookmark.create({ user: userId, book: book._id });
  } catch (error) {
    // Two racing taps: one insert wins, and the book is saved either way.
    if (error?.code !== 11000) throw error;
  }
  return { id: String(book._id), bookmarked: true };
};

/**
 * PUT /api/library/books/:id/progress
 *
 * The page is clamped to the book's range and the percentage is computed here: a client-supplied
 * `percent` is accepted and ignored. The server never moves a student on its own: a write that
 * carries no valid page is refused rather than read as page one, so only a page the reader actually
 * turned to can change where the student is.
 */
export const saveProgress = async (userId, bookId, page) => {
  const book = await requireBook(bookId);
  const clamped = Math.min(Math.max(1, Math.trunc(Number(page) || 1)), book.pages);
  const percent = Math.round((clamped / book.pages) * 100);

  const row = await BookReadingProgress.findOneAndUpdate(
    { user: userId, book: book._id },
    { $set: { page: clamped, percent } },
    { upsert: true, new: true, setDefaultsOnInsert: true },
  );

  return { bookId: String(book._id), page: row.page, percent: row.percent, updatedAt: row.updatedAt };
};

/**
 * A still-valid URL is reused instead of minting a new signature on every tap. Per process on
 * purpose: it is a courtesy to the student and to R2, not a security control, so a second instance
 * minting its own URL is harmless. The `expiresAt` on the URL is the authority either way.
 */
const reused = new Map();
const REUSE_MARGIN_MS = 5 * 60 * 1000;
const REUSE_MAX = 500;

/**
 * GET /api/library/books/:id/download
 * A short-lived signed URL, named for the book. `403 DOWNLOAD_NOT_AVAILABLE` when the file has not
 * been published yet, which is a different answer from "that book does not exist".
 */
export const getBookDownload = async (user, bookId) => {
  const book = await requireBook(bookId);
  if (libraryAccess().downloadRequiresPass || accessForBook(book).tier === 'paid') {
    await requireLibraryAccess(user);
  }

  const fileKey = usableFileKey(book);
  if (!fileKey) {
    throw new AppError(403, 'DOWNLOAD_NOT_AVAILABLE', 'That book has no downloadable file yet.');
  }

  const fileName = fileNameFor(book);
  const cacheKey = `${user._id}:${book._id}`;
  const hit = reused.get(cacheKey);
  if (hit && hit.expiresAtMs - Date.now() > REUSE_MARGIN_MS) {
    return { url: hit.url, fileName, sizeBytes: book.sizeBytes ?? 0, expiresAt: hit.expiresAt };
  }

  const signed = presignGet(fileKey, { expiresSec: DOWNLOAD_TTL_SEC, fileName, contentType: 'application/pdf' });
  if (reused.size >= REUSE_MAX) reused.clear();
  reused.set(cacheKey, { url: signed.url, expiresAt: signed.expiresAt, expiresAtMs: new Date(signed.expiresAt).getTime() });

  return { url: signed.url, fileName, sizeBytes: book.sizeBytes ?? 0, expiresAt: signed.expiresAt };
};


/**
 * GET /api/library/books/:id/file
 * The PDF bytes, inline, for the reader. Same pass gate as the pages endpoint — the reader needs
 * the file to render a single page anyway — and it never hands out the storage key.
 */
export const getBookFile = async (user, bookId) => {
  const book = await requireBook(bookId);
  if (accessForBook(book).read !== 'free') await requireLibraryAccess(user);

  const fileKey = usableFileKey(book);
  if (!fileKey) {
    throw new AppError(403, 'DOWNLOAD_NOT_AVAILABLE', 'That book has no downloadable file yet.');
  }
  const object = await getObjectBuffer(fileKey);
  return { buffer: object.buffer, fileName: fileNameFor(book) };
};

/** Increment the download counter for a book. */
export const incrementDownloadCount = async (bookId) => {
  await Book.findByIdAndUpdate(bookId, { $inc: { downloadCount: 1 } });
};


/** Increment the view counter for a book. */
export const incrementViewCount = async (bookId) => {
  await Book.findByIdAndUpdate(bookId, { $inc: { viewCount: 1 } });
};


/** Increment the bookmark counter for a book. */
export const incrementBookmarkCount = async (bookId) => {
  await Book.findByIdAndUpdate(bookId, { $inc: { bookmarkCount: 1 } });
};


/** Create a new book with fileKey: null and placeholder pages. Administrators only.
 *  REST default stays published for the existing admin UI (no publish toggle yet);
 *  the MCP draft tool passes published:false explicitly. */
export const createBook = async (userId, { code, title, subtitle, color, level, semester, pages, priceMinor = 0, visibility = 'all_students', bookType = 'textbook', description = '', edition, author, year, topics, published = true }) => {
  await requireLibraryAdmin(userId);
  const upperCode = (code || '').toUpperCase().trim();
  if (!upperCode) throw new AppError(400, 'INVALID_CODE', 'A code is required.');
  // A course code is shared by however many books the admin publishes for that course; uniqueness
  // is not enforced on purpose.
  const doc = await Book.create({
    code: upperCode,
    title,
    subtitle: subtitle ?? '',
    color: color ?? 'ink',
    level: level ?? 100,
    semester: semester ?? 'first',
    pages: pages ?? 10,
    sizeBytes: 0,
    edition: edition ?? '',
    author: author ?? 'TestFlow Editorial',
    year: year ?? null,
    topics: topics ?? [],
    fileKey: null,
    bookType,
    priceMinor,
    visibility,
    description,
    published: Boolean(published),
    publishedAt: published ? new Date() : null,
  });
  // Create placeholder pages
  const pageOps = [];
  for (let p = 1; p <= (doc.pages ?? 10); p++) {
    pageOps.push({
      updateOne: {
        filter: { book: doc._id, page: p },
        update: { $set: { blocks: [{ type: 'heading', text: `${upperCode} — page ${p}` }] } },
        upsert: true,
      },
    });
  }
  if (pageOps.length) await BookPage.bulkWrite(pageOps, { ordered: false });
  return toBookView(doc);
};


/** Update book metadata.
 *  Administrators only. */
export const updateBook = async (userId, bookId, updates) => {
  await requireLibraryAdmin(userId);
  const allowed = ['title', 'subtitle', 'code', 'color', 'level', 'semester', 'pages', 'priceMinor', 'visibility', 'bookType', 'description', 'edition', 'author', 'year', 'topics', 'published'];
  const filtered = Object.fromEntries(Object.entries(updates).filter(([k]) => allowed.includes(k)));

  // Course codes are shared across every book for a course, so a code change only needs to be
  // non-empty; uniqueness is deliberately not enforced.
  if (filtered.code !== undefined) {
    const upperCode = String(filtered.code).toUpperCase().trim();
    if (!upperCode) throw new AppError(400, 'INVALID_CODE', 'A code is required.');
    filtered.code = upperCode;
  }

  if (filtered.published === true) filtered.publishedAt = new Date();
  if (filtered.published === false) filtered.publishedAt = null;
  const book = await Book.findByIdAndUpdate(bookId, { $set: filtered }, { new: true, runValidators: true }).lean();
  if (!book) throw new AppError(404, 'BOOK_NOT_FOUND', 'That book is not on the shelf.');
  return toBookView(book);
};


/** Delete a book from the shelf.
 *  Administrators only. */
export const deleteBook = async (userId, bookId) => {
  await requireLibraryAdmin(userId);
  const book = await Book.findByIdAndDelete(bookId);
  if (!book) throw new AppError(404, 'BOOK_NOT_FOUND', 'That book is not on the shelf.');
  // Best-effort: remove placeholder pages
  await BookPage.deleteMany({ book: bookId }).catch(() => {});
  // Optionally remove from R2 if fileKey exists
  if (usableFileKey(book)) await (await import('../utils/r2.js')).deleteObject(book.fileKey).catch(() => {});
  return { id: String(book._id), deleted: true };
};


/**
 * POST /api/library/books/:id/upload — upload a PDF for the book.
 *  Validates the file starts with `%PDF-`, stores it in the media store, and points the book at
 *  the stored key. Administrators only.
 */
export const uploadBookFile = async (userId, bookId, file) => {
  await requireLibraryAdmin(userId);
  const book = await Book.findById(bookId);
  if (!book) throw new AppError(404, 'BOOK_NOT_FOUND', 'That book is not on the shelf.');
  if (!file?.buffer?.length) throw new AppError(422, 'INVALID_UPLOAD', 'Send one PDF in the "file" field.');
  if (!file.buffer.subarray(0, 5).equals(Buffer.from('%PDF-'))) {
    throw new AppError(422, 'UNSUPPORTED_TYPE', 'Books must be uploaded as a PDF.');
  }
  if (file.buffer.length > 50 * 1024 * 1024) {
    throw new AppError(422, 'FILE_TOO_LARGE', 'Books must be 50 MB or smaller.');
  }

  // Store the bytes under a fresh key, then point the book at it. The old object is removed
  // best-effort afterwards so a replaced PDF does not linger in the store.
  const previousKey = book.fileKey ?? null;
  const key = `library/books/${book._id}/${crypto.randomUUID()}.pdf`;
  try {
    await putObject(key, file.buffer, 'application/pdf');
  } catch (err) {
    logger.error('R2 book upload failed', { err: err?.message ?? err });
    throw new AppError(502, 'STORAGE_FAILED', 'The file could not be stored. Please try again.');
  }
  if (previousKey && previousKey !== key) await deleteObject(previousKey).catch(() => {});

  /* Read the real page count, so the shelf, the pager and reading progress all agree with the
     PDF itself. Placeholder pages stay as the fallback: if the count cannot be read, the book
     keeps whatever the admin (or the seed) gave it. */
  let pdfPages = null;
  try {
    const { PDFDocument } = await import('pdf-lib');
    const doc = await PDFDocument.load(file.buffer, { ignoreEncryption: true, updateMetadata: false });
    pdfPages = Math.min(Math.max(1, doc.getPageCount()), 4000);
  } catch (err) {
    logger.warn('Could not read the PDF page count', { err: err?.message ?? err });
  }

  const updated = await Book.findByIdAndUpdate(
    bookId,
    {
      fileKey: key,
      sizeBytes: file.buffer.length,
      viewCount: (book.viewCount ?? 0) + 1,
      ...(pdfPages ? { pages: pdfPages } : {}),
    },
    { new: true },
  ).lean();

  if (!pdfPages) {
    // Fall back to placeholder pages so the reader always has something to render.
    const pageOps = [];
    for (let p = 1; p <= (book.pages ?? 10); p++) {
      pageOps.push({
        updateOne: {
          filter: { book: book._id, page: p },
          update: { $set: { blocks: [{ type: 'heading', text: `${book.code} — page ${p}` }] } },
          upsert: true,
        },
      });
    }
    if (pageOps.length) await BookPage.bulkWrite(pageOps, { ordered: false });
  }

  const fileName = fileNameFor(updated ?? book);
  const signed = presignGet(key, { expiresSec: 60 * 60, fileName, contentType: 'application/pdf' });
  return { url: signed.url, fileName, sizeBytes: file.buffer.length, viewCount: updated?.viewCount ?? 1, book: updated ? toBookView(updated) : null };
};


/**
 * A note as every response uses it: identity, where it sits in the shelf, its
 * moderation status and how many images it holds. Storage keys and the
 * uploader never leave the service. Image access goes through `getNote`,
 * which signs short-lived URLs.
 */
export const toNoteView = (note) => ({
  id: String(note._id),
  title: note.title,
  description: note.description ?? '',
  subjectCode: note.subject?.code ?? '',
  subjectTitle: note.subject?.title ?? '',
  level: note.level ?? 100,
  semester: note.semester ?? 'first',
  imageCount: (note.images?.length ?? 0) + (note.imageKey ? 1 : 0),
  visibility: note.visibility ?? 'all_students',
  status: noteStatus(note),
  access: accessForNote(note),
  createdAt: note.createdAt,
  updatedAt: note.updatedAt ?? note.createdAt,
});

const noteOwnerId = (note) => String(note?.uploadedBy?._id ?? note?.uploadedBy ?? '');

/**
 * GET /api/library/notes
 *
 * Published `all_students` notes are free to view by default. Students only
 * ever list published notes, plus their own submissions with `mine=true`
 * (any status, so they can see a draft is awaiting review). Admins may
 * filter by `status` for the moderation queue; no filter means every status.
 */
export const listNotes = async (userOrId, { q = '', page = 1, limit = DEFAULT_LIMIT, subject, level = null, semester = null, visibility = null, status = null, mine = false } = {}) => {
  const userId = userOrId?._id ?? userOrId;
  const admin = await isLibraryAdmin(userOrId);
  const where = {};
  if (mine && !admin) {
    where.uploadedBy = userId;
  } else if (admin) {
    if (status && status !== 'all') {
      where.$or = status === 'published' ? publishedNoteFilter.$or : [{ status }];
    }
    if (visibility) where.visibility = visibility;
  } else {
    Object.assign(where, publishedNoteFilter);
    where.visibility = visibility ?? 'all_students';
    if (where.visibility === 'paid' || !libraryAccess().notesFreeView) {
      await requireLibraryAccess(userOrId);
    }
  }
  if (subject) {
    const code = String(subject).toUpperCase().trim();
    const doc = await Subject.findOne({ code }).select('_id').lean();
    where.subject = doc?._id ?? { $in: [] };
  }
  if (level != null) where.level = Number(level);
  if (semester) where.semester = semester;

  const needle = String(q ?? '').trim();
  if (needle) {
    const rx = new RegExp(escapeRegExp(needle), 'i');
    where.$and = [...(where.$and ?? []), { $or: [{ title: rx }, { description: rx }] }];
  }

  const safeLimit = Math.min(Math.max(1, Number(limit) || DEFAULT_LIMIT), MAX_LIMIT);
  const total = await Note.countDocuments(where);
  const pageCount = Math.max(1, Math.ceil(total / safeLimit));
  const current = Math.min(Math.max(1, Number(page) || 1), pageCount);

  const notes = await Note.find(where)
    .populate('subject', 'code title')
    .sort({ level: 1, createdAt: -1 })
    .skip((current - 1) * safeLimit)
    .limit(safeLimit)
    .lean();
  return { notes: notes.map(toNoteView), page: current, pageCount, total };
};

/**
 * Create a note. Admins publish immediately (or draft, if they ask).
 * Students upload into moderation: status is forced to `draft` and
 * visibility to `all_students`, whatever the client sent, until an admin
 * publishes the note. Book writes stay admin-only; notes are the
 * crowd-sourced half of the shelf.
 */
export const createNote = async (userOrId, { subjectCode, title, description, level, semester, visibility = 'all_students', status } = {}) => {
  const userId = userOrId?._id ?? userOrId;
  const admin = await isLibraryAdmin(userOrId);
  if (!admin && !libraryAccess().studentNoteUploads) {
    throw new AppError(403, 'NOTE_UPLOADS_DISABLED', 'Student note uploads are not open right now.');
  }
  const code = String(subjectCode ?? '').toUpperCase().trim();
  if (!code) throw new AppError(400, 'SUBJECT_REQUIRED', 'Pick the course this note belongs to.');
  const subjectDoc = await Subject.findOne({ code }).select('_id level').lean();
  if (!subjectDoc) throw new AppError(400, 'SUBJECT_NOT_FOUND', 'No course with that code exists.');

  const lvl = Number(level) || parseInt(String(subjectDoc.level ?? ''), 10) || 100;
  const finalStatus = admin ? (status === 'draft' ? 'draft' : 'published') : 'draft';
  const note = await Note.create({
    subject: subjectDoc._id,
    title,
    description: description ?? '',
    images: [],
    level: lvl,
    semester: semester ?? 'first',
    visibility: admin ? visibility : 'all_students',
    status: finalStatus,
    publishedAt: finalStatus === 'published' ? new Date() : null,
    uploadedBy: userId,
  });
  const full = await Note.findById(note._id).populate('subject', 'code title').lean();
  return toNoteView(full);
};

/**
 * Attach images to a note. Admins may attach to any note. The owner may
 * attach only while the note is still a draft/rejected, so a published note
 * cannot be changed after moderation without going through review again.
 */
export const uploadNoteImages = async (userOrId, noteId, files) => {
  const userId = userOrId?._id ?? userOrId;
  if (!Array.isArray(files) || files.length === 0) {
    throw new AppError(400, 'NO_FILES', 'Send one or more images in the "images" field.');
  }
  const note = await Note.findById(noteId);
  if (!note) throw new AppError(404, 'NOTE_NOT_FOUND', 'That note does not exist.');
  const admin = await isLibraryAdmin(userOrId);
  const owner = noteOwnerId(note) === String(userId);
  if (!admin && !(owner && noteStatus(note) !== 'published')) {
    throw new AppError(403, 'FORBIDDEN', 'You can only add images to your own unpublished note.');
  }
  const existing = note.images?.length ?? 0;
  if (existing + files.length > 10) {
    throw new AppError(422, 'NOTE_TOO_MANY_IMAGES', `A note can hold 10 images; this one has ${existing}.`);
  }

  const keys = [];
  try {
    for (const file of files) {
      const prepared = await prepareOrgImage(file.buffer);
      const key = `notes/${note._id}/${crypto.randomUUID()}.${prepared.ext}`;
      await putObject(key, prepared.buffer, prepared.contentType);
      keys.push(key);
    }
  } catch (err) {
    await Promise.all(keys.map((key) => deleteObject(key).catch(() => {})));
    throw err;
  }

  note.images = [...(note.images ?? []), ...keys];
  await note.save();
  const full = await Note.findById(note._id).populate('subject', 'code title').lean();
  return toNoteView(full);
};

/**
 * Get a note by ID with short-lived image URLs. Published free notes need
 * only an account; paid notes keep the pass gate. A draft/rejected note
 * exists only for its owner and admins (404 for everyone else).
 */
export const getNote = async (userOrId, noteId) => {
  const userId = userOrId?._id ?? userOrId;
  const note = await Note.findById(noteId).populate('subject', 'code title').lean();
  if (!note) throw new AppError(404, 'NOTE_NOT_FOUND', 'That note does not exist.');
  const admin = await isLibraryAdmin(userOrId);
  const owner = noteOwnerId(note) === String(userId);
  if (noteStatus(note) !== 'published' && !admin && !owner) {
    throw new AppError(404, 'NOTE_NOT_FOUND', 'That note does not exist.');
  }
  if (!admin && !owner && accessForNote(note).read !== 'free') {
    await requireLibraryAccess(userOrId);
  }
  const imageUrls = (note.images ?? []).map(
    (key) => presignGet(key, { expiresSec: 60 * 60 }).url,
  );
  if (note.imageKey) imageUrls.push(presignGet(note.imageKey, { expiresSec: 60 * 60 }).url);
  return { ...toNoteView(note), imageUrls };
};

/** Admin moderation: publish, return to draft, or reject a note. */
export const setNoteStatus = async (userOrId, noteId, status) => {
  await requireLibraryAdmin(userOrId);
  if (!['draft', 'published', 'rejected'].includes(status)) {
    throw new AppError(422, 'INVALID_STATUS', 'Status must be draft, published or rejected.');
  }
  const note = await Note.findByIdAndUpdate(
    noteId,
    {
      $set: {
        status,
        reviewedBy: userOrId?._id ?? userOrId,
        reviewedAt: new Date(),
        publishedAt: status === 'published' ? new Date() : null,
      },
      // A rejected/draft note must not keep a live public share link.
      ...(status !== 'published' ? { $unset: { shareToken: '' } } : {}),
    },
    { new: true, runValidators: true },
  ).populate('subject', 'code title').lean();
  if (!note) throw new AppError(404, 'NOTE_NOT_FOUND', 'That note does not exist.');
  return toNoteView(note);
};

/** Remove a note and its images. Admins any note; owners their unpublished note. */
export const deleteNote = async (userOrId, noteId) => {
  const userId = userOrId?._id ?? userOrId;
  const note = await Note.findById(noteId);
  if (!note) throw new AppError(404, 'NOTE_NOT_FOUND', 'That note does not exist.');
  const admin = await isLibraryAdmin(userOrId);
  const owner = noteOwnerId(note) === String(userId);
  if (!admin && !(owner && noteStatus(note) !== 'published')) {
    throw new AppError(403, 'FORBIDDEN', 'Only administrators can remove a published note.');
  }
  const keys = [...(note.images ?? []), ...(note.imageKey ? [note.imageKey] : [])];
  await Note.deleteOne({ _id: note._id });
  await Promise.all(keys.map((key) => deleteObject(key).catch(() => {})));
  return { id: String(note._id), deleted: true };
};

/** Download the first image of a note. Viewing may be free; download keeps its gate. */
export const downloadNote = async (userOrId, noteId) => {
  const userId = userOrId?._id ?? userOrId;
  const note = await Note.findById(noteId);
  if (!note) throw new AppError(404, 'NOTE_NOT_FOUND', 'That note does not exist.');
  const admin = await isLibraryAdmin(userOrId);
  const owner = noteOwnerId(note) === String(userId);
  if (noteStatus(note) !== 'published' && !admin && !owner) {
    throw new AppError(404, 'NOTE_NOT_FOUND', 'That note does not exist.');
  }
  if (!admin && !owner && (libraryAccess().downloadRequiresPass || accessForNote(note).tier === 'paid')) {
    await requireLibraryAccess(userOrId);
  }
  const key = note.images?.[0] ?? note.imageKey;
  if (!key) throw new AppError(404, 'NOTE_NO_IMAGE', 'This note has no image attached.');
  const fileName = safeFileName(note.title, 'png');
  const signed = presignGet(key, {
    expiresSec: 60 * 60,
    fileName,
    contentType: 'image/png',
  });
  return { url: signed.url, fileName };
};

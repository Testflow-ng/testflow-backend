import { Router } from 'express';
import * as library from '../controllers/library.controller.js';
import { authenticate } from '../middleware/authenticate.js';
import { authorize } from '../middleware/authorize.js';
import { validate } from '../middleware/validate.js';
import { sharedRateLimit } from '../middleware/rateLimit.js';
import { bookIdSchema, bookPagesSchema, createBookSchema, updateBookSchema, bookProgressSchema, listBooksSchema, listNotesSchema, noteIdSchema, createNoteSchema, noteStatusSchema } from '../validators/library.schema.js';
import { singleBookFile, noteImages } from '../middleware/uploadImage.js';

/**
 * The Library shelf, the reader, bookmarks, reading progress and the file download.
 *
 * Every route needs a session, so the check is applied at the router level. The Student Pass gate
 * is not here on purpose: it belongs to the two service functions that return content, and keeping
 * it there means the download cannot be reached without it however the route is wired.
 */
const router = Router();

router.use(authenticate);

// Downloading signs a URL, so it is limited per student and per book rather than per IP: one
// student cannot turn the reader into a signing oracle, and one book cannot be hammered.
const downloadLimiter = sharedRateLimit({
  name: 'library-download',
  windowMs: 60 * 60 * 1000,
  max: 60,
  key: (req) => `${req.user?._id ?? req.ip}:${req.params?.id ?? ''}`,
});

router.get('/books', validate(listBooksSchema), library.listBooks);
router.get('/reading', library.listReading);
router.get('/books/:id', validate(bookIdSchema), library.getBook);
router.get('/books/:id/pages', validate(bookPagesSchema), library.getBookPages);
router.post('/books/:id/bookmark', validate(bookIdSchema), library.toggleBookmark);
router.put('/books/:id/progress', validate(bookProgressSchema), library.saveProgress);
router.get('/books/:id/download', downloadLimiter, validate(bookIdSchema), library.downloadBook);
router.get('/books/:id/file', validate(bookIdSchema), library.getBookFile);
router.get('/books/:id/share', validate(bookIdSchema), library.getBookShare);

/** POST /api/library/books — create a new book (title, code, etc.) with fileKey: null and placeholder pages.
 *  Administrators only. */
router.post('/books', authorize('admin'), validate(createBookSchema), library.createBook);

/** PUT /api/library/books/:id — update book metadata (title, code, price, visibility, bookType).
 *  Administrators only. */
router.put('/books/:id', authorize('admin'), validate(updateBookSchema), library.updateBook);

/** DELETE /api/library/books/:id — remove a book from the shelf.
 *  Administrators only. */
router.delete('/books/:id', authorize('admin'), validate(bookIdSchema), library.deleteBook);

/* ------------------------------------------------------------- file upload */

/** POST /api/library/books/:id/upload — upload a PDF for the book.
 *  Validates the file starts with `%PDF-`, stores to R2, creates placeholder pages.
 *  Administrators only. */
const uploadLimiter = sharedRateLimit({
  name: 'library-upload',
  windowMs: 60 * 60 * 1000,
  max: 10,
  key: (req) => `${req.user?._id ?? req.ip}:${req.params?.id ?? ''}`,
});
router.post(
  '/books/:id/upload',
  authorize('admin'),
  uploadLimiter,
  singleBookFile(),
  validate(bookIdSchema),
  library.uploadBookFile,
);


/* ------------------------------------------------------------- notes */

/** GET /api/library/notes — paged notes, filterable by course (`subject`), level and semester.
 *  Published notes are free to view by default; paid notes keep the pass gate. */
router.get('/notes', validate(listNotesSchema), library.listNotes);

/** POST /api/library/notes — create a note; images are attached next, against the new id.
 *  Admins publish; student uploads land as moderated drafts (service-enforced). */
const noteCreateLimiter = sharedRateLimit({
  name: 'library-note-create',
  windowMs: 60 * 60 * 1000,
  max: 10,
  key: (req) => `${req.user?._id ?? req.ip}`,
});
router.post('/notes', noteCreateLimiter, validate(createNoteSchema), library.createNote);

/** POST /api/library/notes/:id/images — attach up to 10 images (2 MB each) to a note.
 *  Admins any note; owners only their unpublished note (service-enforced). */
const noteImagesLimiter = sharedRateLimit({
  name: 'library-note-images',
  windowMs: 60 * 60 * 1000,
  max: 12,
  key: (req) => `${req.user?._id ?? req.ip}:${req.params?.id ?? ''}`,
});
router.post('/notes/:id/images', noteImagesLimiter, noteImages(), validate(noteIdSchema), library.uploadNoteImages);

/** DELETE /api/library/notes/:id — remove a note and its images from the media store.
 *  Admins any note; owners only their unpublished note (service-enforced). */
router.delete('/notes/:id', validate(noteIdSchema), library.deleteNote);

/** PATCH /api/library/notes/:id/status — admin moderation: publish, draft or reject. */
router.patch('/notes/:id/status', authorize('admin'), validate(noteStatusSchema), library.setNoteStatus);

/** GET /api/library/notes/:id — note detail with short-lived URLs for its images */
router.get('/notes/:id', validate(noteIdSchema), library.getNote);

/** GET /api/library/notes/:id/share — mint (or return) the public link for this note. */
router.get('/notes/:id/share', validate(noteIdSchema), library.getNoteShare);

/** GET /api/library/notes/:id/download — download note image */
router.get('/notes/:id/download', validate(noteIdSchema), library.downloadNote);

export default router;

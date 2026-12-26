import { config } from './env.js';

/**
 * Library access policy, in one place.
 *
 * Defaults (Daniel, 2026-12-26):
 * - slides: free preview/read inline for a signed-in student; download keeps
 *   the existing Student Pass entitlement gate.
 * - notes: free to view when published and `all_students`; student uploads
 *   land as moderated drafts until an admin publishes them.
 * - textbooks / paid books: unchanged. Textbooks keep the pass gate and
 *   `visibility: 'paid'` items stay locked in public views. No price changes.
 *
 * Every flag is an env var so the policy can be tightened without a deploy
 * of new code paths. Set a flag to `false` to restore the older gate.
 */
const bool = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return String(value).trim().toLowerCase() === 'true';
};

/** Pure resolver, exported for unit tests. `source` uses env-var names. */
export const resolveLibraryAccess = (source = {}) => Object.freeze({
  slidesFreeRead: bool(source.LIBRARY_SLIDES_FREE_READ, true),
  notesFreeView: bool(source.LIBRARY_NOTES_FREE_VIEW, true),
  studentNoteUploads: bool(source.LIBRARY_STUDENT_NOTE_UPLOADS, true),
  downloadRequiresPass: bool(source.LIBRARY_DOWNLOAD_REQUIRES_PASS, true),
  publicCoursePages: bool(source.LIBRARY_PUBLIC_COURSE_PAGES, true),
});

/** Live policy from validated env config. */
export const libraryAccess = () => resolveLibraryAccess(config);

export const isPaidItem = (item) =>
  (item?.visibility ?? 'all_students') === 'paid' || Number(item?.priceMinor ?? 0) > 0;

/**
 * Access labels for a book. Vocabulary: `free` (anyone/account as noted),
 * `account` (signed-in, no pass), `pass` (Student Pass entitlement),
 * `paid` (paid visibility, locked in public views).
 */
export const accessForBook = (book, policy = libraryAccess()) => {
  const paid = isPaidItem(book);
  const slides = (book?.bookType ?? 'textbook') === 'slides';
  const freeRead = !paid && slides && policy.slidesFreeRead;
  return {
    tier: paid ? 'paid' : freeRead ? 'free' : 'pass',
    read: paid ? 'paid' : freeRead ? 'free' : 'pass',
    download: paid ? 'paid' : policy.downloadRequiresPass ? 'pass' : 'account',
    requiresAccountForRead: true,
    locked: paid || !freeRead,
  };
};

/** Access labels for a note. Draft/rejected notes are never public. */
export const accessForNote = (note, policy = libraryAccess()) => {
  const paid = (note?.visibility ?? 'all_students') === 'paid';
  const published = !note?.status || note.status === 'published';
  const freeRead = published && !paid && policy.notesFreeView;
  return {
    tier: paid ? 'paid' : freeRead ? 'free' : 'pass',
    read: paid ? 'paid' : freeRead ? 'free' : 'pass',
    download: paid ? 'paid' : policy.downloadRequiresPass ? 'pass' : 'account',
    requiresAccountForRead: true,
    locked: paid || !freeRead,
  };
};

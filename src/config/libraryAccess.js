import { config } from './env.js';

const bool = (value, fallback) => {
  if (value === undefined || value === null || value === '') return fallback;
  if (typeof value === 'boolean') return value;
  return String(value).trim().toLowerCase() === 'true';
};

export const resolveLibraryAccess = (source = {}) => Object.freeze({
  // Retain these fields in the public course response for older clients.
  slidesFreeRead: true,
  notesFreeView: true,
  downloadRequiresPass: false,
  studentNoteUploads: bool(source.LIBRARY_STUDENT_NOTE_UPLOADS, true),
  publicCoursePages: bool(source.LIBRARY_PUBLIC_COURSE_PAGES, true),
});

export const libraryAccess = () => resolveLibraryAccess(config);

export const isPaidItem = (item) =>
  item?.visibility === 'paid' || Number(item?.priceMinor ?? 0) > 0;

// A session is enough for published materials. Paid metadata only limits public sharing.
export const accountLibraryAccess = Object.freeze({
  tier: 'free',
  read: 'free',
  download: 'account',
  requiresAccountForRead: true,
  locked: false,
});

const publicMetadataOnly = Object.freeze({
  tier: 'paid',
  read: 'paid',
  download: 'paid',
  requiresAccountForRead: true,
  locked: true,
});

export const publicLibraryItemAccess = (item) =>
  isPaidItem(item) ? publicMetadataOnly : accountLibraryAccess;

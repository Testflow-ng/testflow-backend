import crypto from 'node:crypto';

/**
 * Exam access codes are shared secrets students type by hand. They are stored only as a
 * SHA-256 hash of the normalised code (trimmed, lower-cased, matching the historical
 * case-insensitive comparison), so a database read does not leak every code. The code
 * itself is never returned to the console after it is set; organisers set a new one.
 */
export const normalizeAccessCode = (code) => String(code ?? '').trim().toLowerCase();

export const hashAccessCode = (code) => {
  const normalized = normalizeAccessCode(code);
  if (!normalized) return null;
  return crypto.createHash('sha256').update(normalized).digest('hex');
};

const timingSafeEqual = (a, b) => {
  const x = Buffer.from(String(a ?? ''));
  const y = Buffer.from(String(b ?? ''));
  return x.length > 0 && x.length === y.length && crypto.timingSafeEqual(x, y);
};

/**
 * Check a provided code against an exam row. Supports legacy plaintext rows
 * (`accessCode`) so existing exams keep working; callers migrate those rows to
 * the hash after a successful check.
 */
export const accessCodeMatches = (exam, provided) => {
  const actual = normalizeAccessCode(provided);
  if (!actual) return false;
  if (exam?.accessCodeHash) return timingSafeEqual(hashAccessCode(actual), exam.accessCodeHash);
  const legacy = normalizeAccessCode(exam?.accessCode);
  return Boolean(legacy) && timingSafeEqual(actual, legacy);
};

export const examHasAccessCode = (exam) =>
  Boolean(exam?.accessCodeHash || normalizeAccessCode(exam?.accessCode));

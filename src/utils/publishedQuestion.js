/**
 * The one filter every student-facing question query uses: published and active.
 * Legacy rows without a status count as published (they predate the review lifecycle);
 * draft / in_review / rejected / archived rows never reach a student, whatever `isActive` says.
 */
export const publishedQuestionFilter = Object.freeze({
  isActive: true,
  $or: [{ status: 'published' }, { status: { $exists: false } }, { status: null }],
});

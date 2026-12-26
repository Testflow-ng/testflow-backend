import mongoose from 'mongoose';

/**
 * Missing-material demand capture from a public course page.
 *
 * A visitor (signed in or not) asks for slides/notes/questions for a course.
 * This is a demand signal for admins/MCP, not a support ticket: no raw IP is
 * stored (only a salted hash for abuse review) and contact details are
 * optional and only used to notify the requester.
 */
export const MATERIAL_TYPES = Object.freeze(['any', 'slides', 'textbook', 'notes', 'questions', 'other']);
export const MATERIAL_REQUEST_STATUSES = Object.freeze(['new', 'reviewed', 'fulfilled', 'dismissed']);

const materialRequestSchema = new mongoose.Schema(
  {
    courseCode: { type: String, required: true, trim: true, uppercase: true, index: true },
    courseSlug: { type: String, required: true, trim: true, lowercase: true },
    subject: { type: mongoose.Schema.Types.ObjectId, ref: 'Subject' },
    materialType: { type: String, enum: MATERIAL_TYPES, default: 'any' },
    topic: { type: String, trim: true, maxlength: 120, default: '' },
    message: { type: String, trim: true, maxlength: 500, default: '' },
    name: { type: String, trim: true, maxlength: 80, default: '' },
    email: { type: String, trim: true, lowercase: true, maxlength: 160, default: '' },
    source: { type: String, trim: true, maxlength: 40, default: 'course_page' },
    status: { type: String, enum: MATERIAL_REQUEST_STATUSES, default: 'new', index: true },
    requestedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    /** SHA-256 of ip + server secret. Abuse review only; never returned by the API. */
    ipHash: { type: String, select: false },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
  },
  { timestamps: true },
);

materialRequestSchema.index({ status: 1, createdAt: -1 });
materialRequestSchema.index({ courseCode: 1, status: 1, createdAt: -1 });

export const MaterialRequest = mongoose.model('MaterialRequest', materialRequestSchema);

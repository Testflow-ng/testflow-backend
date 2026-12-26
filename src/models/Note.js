import mongoose from 'mongoose';

/**
 * A student-generated class note.
 *
 * Unlike lecturer-provided `Book` PDFs, notes are crowd-sourced from students.
 * They are typically images (scanned handwriting) or short text summaries.
 * Notes can be tagged by subject and made visible to all students in that course.
 */

const noteSchema = new mongoose.Schema(
  {
    /** Link to the Subject this note covers */
    subject: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Subject',
      required: true,
    },
    /** Title given by the uploader, e.g. "Week 3 — Limits" */
    title: {
      type: String,
      required: true,
      trim: true,
      maxlength: 200,
    },
    /** Free-form description / tags, e.g. "chapter 3, limits at infinity" */
    description: {
      type: String,
      default: '',
      trim: true,
    },
    /** Legacy single image (pre multi-image notes); kept so nothing breaks. */
    imageKey: {
      type: String,
      default: null,
    },
    /** R2 keys for the note's images, in reading order (max 10, enforced in the service). */
    images: {
      type: [String],
      default: [],
    },
    /** Where the note sits in the shelf: the course level and semester it was taken in. */
    level: {
      type: Number,
      default: 100,
    },
    semester: {
      type: String,
      enum: ['first', 'second'],
      default: 'first',
    },
    /** Optional PDF if the note was typed up */
    pdfKey: {
      type: String,
      default: null,
    },
    /** Who uploaded this note */
    uploadedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },
    /**
     * Moderation status. Existing notes predate this field, so the default is
     * `published` and read queries also treat a missing status as published.
     * New student uploads are created as `draft` by the service; only an
     * admin can move a note to `published`/`rejected`.
     */
    status: {
      type: String,
      enum: ['draft', 'published', 'rejected'],
      default: 'published',
      index: true,
    },
    reviewedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    reviewedAt: { type: Date },
    publishedAt: { type: Date },
    /** Visibility: all students or paid only */
    visibility: {
      type: String,
      enum: ['all_students', 'paid'],
      default: 'all_students',
    },
    /** Book type: always 'slides' for notes, but we keep the field for consistency */
    bookType: {
      type: String,
      enum: ['slides', 'textbook'],
      default: 'slides',
    },
    /** Public share link token. Anyone holding `/s/note/:token` sees the note and its images.
     *  Absent — never null — until minted: the sparse unique index must not see it. */
    shareToken: { type: String, default: undefined },
    /** Timestamps */
    createdAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

// Indexes for fast subject + visibility lookups
noteSchema.index({ subject: 1, visibility: 1 });
noteSchema.index({ status: 1, createdAt: -1 });
noteSchema.index({ uploadedBy: 1, status: 1 });
noteSchema.index({ subject: 1, createdAt: -1 });
noteSchema.index({ level: 1, semester: 1 });
noteSchema.index({ shareToken: 1 }, { unique: true, sparse: true });

export const Note = mongoose.model('Note', noteSchema);

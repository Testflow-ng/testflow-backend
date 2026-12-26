import { z } from 'zod';
import { BOOK_COLORS, BOOK_LEVELS, BOOK_SEMESTERS } from '../models/Book.js';

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid id');

/**
 * The shelf query.
 *
 * `filter` is a free string and not an enum: an unknown value is treated as `all` by the service,
 * because it arrives from a client control and a new option must not turn the shelf into a 422.
 * The query is a `catchall` for the same reason paging is: a stray tracking parameter is dropped,
 * not refused. Only the keys below are read.
 */
export const listBooksSchema = z.object({
  query: z
    .object({
      q: z.string().trim().max(120).optional().default(''),
      page: z.coerce.number().int().min(1).optional().default(1),
      limit: z.coerce.number().int().min(1).max(50).optional().default(12),
      filter: z.string().trim().max(32).optional().default('all'),
      level: z.coerce.number().int().min(1).optional(),
      semester: z.enum([...BOOK_SEMESTERS]).optional(),
      bookType: z.enum(['textbook', 'slides']).optional(),
      subject: z.string().trim().max(24).optional(),
    })
    .catchall(z.any()),
});

/** The notes query. `subject` is the course code; unknown values match nothing rather than refuse. */
export const listNotesSchema = z.object({
  query: z
    .object({
      q: z.string().trim().max(120).optional().default(''),
      page: z.coerce.number().int().min(1).optional().default(1),
      limit: z.coerce.number().int().min(1).max(50).optional().default(12),
      subject: z.string().trim().max(24).optional(),
      level: z.coerce.number().int().min(1).optional(),
      semester: z.enum([...BOOK_SEMESTERS]).optional(),
      visibility: z.enum(['all_students', 'paid']).optional(),
      // Admin moderation queue filter; students are forced to published in the service.
      status: z.enum(['all', 'draft', 'published', 'rejected']).optional(),
      mine: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
    })
    .catchall(z.any()),
});

export const noteIdSchema = z.object({
  params: z.object({ id: objectId }),
});

export const createNoteSchema = z.object({
  body: z
    .object({
      subjectCode: z.string().trim().min(1).max(16),
      title: z.string().trim().min(1).max(200),
      description: z.string().trim().max(500).optional().default(''),
      level: z.coerce.number().int().min(1).optional(),
      semester: z.enum([...BOOK_SEMESTERS]).optional().default('first'),
      visibility: z.enum(['all_students', 'paid']).optional().default('all_students'),
      // Honoured for admins only; student uploads are forced to draft in the service.
      status: z.enum(['draft', 'published']).optional(),
    })
    .strict(),
});

export const noteStatusSchema = z.object({
  params: z.object({ id: objectId }),
  body: z.object({ status: z.enum(['draft', 'published', 'rejected']) }).strict(),
});

export const bookIdSchema = z.object({
  params: z.object({ id: objectId }),
});

/** The reader asks for one page; out-of-range values are clamped by the service, not refused. */
export const bookPagesSchema = z.object({
  params: z.object({ id: objectId }),
  query: z
    .object({ page: z.coerce.number().int().min(1).optional().default(1) })
    .catchall(z.any()),
});

/**
 * Reading progress. `percent` is accepted and deliberately ignored: the server computes it from
 * the book's own page count, so a client can send it without being believed.
 */
export const bookProgressSchema = z.object({
  params: z.object({ id: objectId }),
  body: z
    .object({
      page: z.coerce.number().int().min(1),
      percent: z.number().optional(),
    })
    .strict(),
});


const bookBody = {
  code: z.string().trim().max(24), // empty reaches service INVALID_CODE, as before
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().trim().max(200).optional(),
  description: z.string().trim().max(2000).optional(),
  color: z.enum([...BOOK_COLORS]).optional(),
  level: z.coerce.number().int().refine((v) => BOOK_LEVELS.includes(v), 'Invalid level').optional(),
  semester: z.enum([...BOOK_SEMESTERS]).optional(),
  pages: z.coerce.number().int().min(1).max(4000).optional(),
  priceMinor: z.coerce.number().int().min(0).max(100000000).optional(),
  visibility: z.enum(['all_students', 'paid']).optional(),
  bookType: z.enum(['slides', 'textbook']).optional(),
  edition: z.string().trim().max(80).optional(),
  author: z.string().trim().min(1).max(160).optional(),
  year: z.coerce.number().int().min(1900).max(2100).nullable().optional(),
  topics: z.array(z.string().trim().min(1).max(80)).max(50).optional(),
  published: z.boolean().optional(),
};

export const createBookSchema = z.object({ body: z.object(bookBody).strict() });
export const updateBookSchema = z.object({
  params: z.object({ id: objectId }),
  body: z.object({ ...bookBody, code: bookBody.code.optional(), title: bookBody.title.optional() }).strict()
    .refine((v) => Object.keys(v).length > 0, 'Send at least one field to update.'),
});

import { z } from 'zod';
import { MATERIAL_REQUEST_STATUSES, MATERIAL_TYPES } from '../models/MaterialRequest.js';

// Aliases (MTH101, mth 101) are normalised in the service; the schema only
// bounds the input so junk never reaches a query.
const slug = z.string().trim().min(3).max(24);

export const courseSlugSchema = z.object({
  params: z.object({ slug }),
});

export const requestMaterialSchema = z.object({
  params: z.object({ slug }),
  body: z
    .object({
      materialType: z.enum([...MATERIAL_TYPES]).optional().default('any'),
      topic: z.string().trim().max(120).optional().default(''),
      message: z.string().trim().max(500).optional().default(''),
      name: z.string().trim().max(80).optional().default(''),
      email: z.union([z.literal(''), z.string().trim().email().max(160)]).optional().default(''),
      source: z.string().trim().max(40).optional().default('course_page'),
      // Honeypot: real visitors never fill this; bots that do are dropped silently.
      website: z.string().max(200).optional().default(''),
    })
    .strict(),
});

export const listMaterialRequestsSchema = z.object({
  query: z
    .object({
      status: z.enum(['all', ...MATERIAL_REQUEST_STATUSES]).optional(),
      courseCode: z.string().trim().max(24).optional(),
      page: z.coerce.number().int().min(1).optional().default(1),
      limit: z.coerce.number().int().min(1).max(100).optional().default(20),
    })
    .catchall(z.any()),
});

export const materialRequestStatusSchema = z.object({
  params: z.object({ id: z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid id') }),
  body: z.object({ status: z.enum([...MATERIAL_REQUEST_STATUSES]) }).strict(),
});

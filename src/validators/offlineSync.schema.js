import { z } from 'zod';
import { EXAM_CONFIG } from '../config/exam.js';

const objectId = z.string().regex(/^[0-9a-fA-F]{24}$/, 'Invalid ID format');

export const questionBankSchema = z.object({
  params: z.object({ id: objectId }),
  query: z.object({
    meta: z.enum(['true', 'false']).optional().transform((v) => v === 'true'),
  }),
});

export const offlineAttemptSchema = z.object({
  body: z
    .object({
      clientId: z.string().trim().min(8).max(80).regex(/^[A-Za-z0-9_-]+$/),
      subject: z.string().trim().min(1).max(24),
      startedAt: z.string().datetime(),
      submittedAt: z.string().datetime(),
      durationMinutes: z
        .number()
        .int()
        .min(EXAM_CONFIG.minDurationMinutes)
        .max(EXAM_CONFIG.maxDurationMinutes),
      answers: z
        .array(
          z.object({
            questionId: z.string().trim().min(1).max(40),
            selectedOption: z.number().int().min(0).max(9).nullable(),
          }).strict(),
        )
        .min(1)
        .max(EXAM_CONFIG.maxQuestionCount),
    })
    .strict(),
});

export const pullSchema = z.object({
  query: z.object({
    since: z.string().trim().max(80).optional(),
    limit: z.coerce.number().int().min(1).max(200).default(200),
  }),
});

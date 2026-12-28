import { Router } from 'express';
import { z } from 'zod';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { optionalAuth } from '../middleware/optionalAuth.js';
import { rateLimit } from '../middleware/rateLimit.js';
import { validate } from '../middleware/validate.js';
import { ingestClientEvents } from '../services/productAnalytics.service.js';
import { captureError } from '../services/errorTracking.service.js';

const router = Router();

const eventSchema = z.object({
  name: z.string().min(1).max(64),
  anonymousId: z.string().max(80).optional(),
  sessionId: z.string().max(80).optional(),
  path: z.string().max(300).optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
});

const batchSchema = z.object({
  events: z.array(eventSchema).min(1).max(20),
});

// Generous for real browsing (page views batch), tight enough to stop stuffing.
const eventsLimiter = rateLimit({ windowMs: 60_000, max: 120 });

/**
 * POST /api/events — product analytics ingestion. Guests allowed (funnel
 * starts before signup); a signed-in session attaches the user id server-side,
 * never from the payload. Unknown event names are dropped, not stored.
 */
router.post(
  '/',
  eventsLimiter,
  optionalAuth,
  validate(z.object({ body: batchSchema })),
  asyncHandler(async (req, res) => {
    const accepted = await ingestClientEvents({ events: req.body.events, userId: req.user?._id });
    for (const event of req.body.events) {
      if (event.name === 'client_error') {
        captureError({
          error: { name: String(event.properties?.errorName ?? 'ClientError'), message: String(event.properties?.message ?? 'Client error') },
          source: 'client',
          route: event.path,
        });
      }
    }
    res.status(202).json({ accepted });
  }),
);

export default router;

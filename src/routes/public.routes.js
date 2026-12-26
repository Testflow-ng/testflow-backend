import { Router } from 'express';
import * as publicController from '../controllers/public.controller.js';
import * as publicLibrary from '../controllers/publicLibrary.controller.js';
import { validate } from '../middleware/validate.js';
import { optionalAuth } from '../middleware/optionalAuth.js';
import { rateLimit, sharedRateLimit } from '../middleware/rateLimit.js';
import { courseSlugSchema, requestMaterialSchema } from '../validators/publicLibrary.schema.js';

const router = Router();

router.get('/stats', publicController.getPublicStats);
router.get('/config', publicController.getConfig);
router.get('/live-cbt/:code', publicController.getLiveCbtLanding);

// Shareable Questions
router.get('/questions/:id', publicController.getPublicQuestion);
router.post('/questions/:id/respond', publicController.submitPublicResponse);
// The image the chat preview shows, rendered with the question and without its answer.
router.get('/questions/:id/og.png', publicController.getPublicQuestionCard);
router.get('/questions/:id/share', publicController.generateSharePage);

// Public course shelf (shareable /library/mth-101 pages). Metadata only:
// no file URLs, storage keys, share tokens or drafts ever leave these routes.
const courseReadLimiter = rateLimit({ windowMs: 60 * 1000, max: 240 });
const requestMaterialLimiter = sharedRateLimit({
  name: 'material-request',
  windowMs: 60 * 60 * 1000,
  max: 10,
  key: (req) => `${req.ip}:${req.params?.slug ?? ''}`,
});
router.get('/library/courses/:slug', courseReadLimiter, validate(courseSlugSchema), publicLibrary.getCourse);
router.post(
  '/library/courses/:slug/request-material',
  requestMaterialLimiter,
  optionalAuth,
  validate(requestMaterialSchema),
  publicLibrary.requestMaterial,
);
router.get('/library/courses/:slug/og.html', courseReadLimiter, validate(courseSlugSchema), publicLibrary.getCourseOgHtml);
router.get('/library/courses/:slug/og.png', courseReadLimiter, validate(courseSlugSchema), publicLibrary.getCourseOgImage);
// Frontend rewrites its /sitemap.xml here; the API host also serves it at the root.
router.get('/sitemap.xml', courseReadLimiter, publicLibrary.getSitemap);

export default router;

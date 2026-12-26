import { asyncHandler } from '../middleware/asyncHandler.js';
import * as publicLibrary from '../services/publicLibrary.service.js';
import { coursePageHtml } from '../utils/coursePageHtml.js';
import { libraryShareCardPng } from '../services/ogImage.service.js';
import { requestOrigin } from '../utils/requestOrigin.js';

/**
 * Public course shelf endpoints. No auth: this is the page a class WhatsApp
 * group opens. Responses are cacheable briefly; counts do not need to be
 * fresher than a minute and crawlers cache previews far longer anyway.
 */

const COURSE_CACHE = 'public, max-age=60, s-maxage=300, stale-while-revalidate=600';

/** GET /api/public/library/courses/:slug */
export const getCourse = asyncHandler(async (req, res) => {
  const payload = await publicLibrary.getPublicCourse(req.params.slug);
  res.set('Cache-Control', COURSE_CACHE).json(payload);
});

/** POST /api/public/library/courses/:slug/request-material */
export const requestMaterial = asyncHandler(async (req, res) => {
  const result = await publicLibrary.createMaterialRequest(req.params.slug, req.body, {
    user: req.user ?? null,
    ip: req.ip,
  });
  res.status(201).set('Cache-Control', 'no-store').json(result);
});

/** GET /api/public/library/courses/:slug/og.html — crawler HTML with OG tags. */
export const getCourseOgHtml = asyncHandler(async (req, res) => {
  const { course, counts } = await publicLibrary.getPublicCourse(req.params.slug);
  const origin = requestOrigin(req);
  res
    .type('html')
    .set('Cache-Control', COURSE_CACHE)
    .send(
      coursePageHtml({
        course,
        counts,
        canonicalUrl: course.canonicalUrl,
        imageUrl: `${origin}/api/public/library/courses/${course.slug}/og.png`,
      }),
    );
});

/** GET /api/public/library/courses/:slug/og.png — 1200x630 share card. */
export const getCourseOgImage = asyncHandler(async (req, res) => {
  const { course, counts } = await publicLibrary.getPublicCourse(req.params.slug);
  const meta = [
    counts.slides ? `${counts.slides} slides` : null,
    counts.notes ? `${counts.notes} notes` : null,
    counts.questions ? `${counts.questions} practice questions` : null,
  ]
    .filter(Boolean)
    .join(' · ') || 'Slides, notes and CBT practice';
  const png = await libraryShareCardPng({
    code: course.displayCode,
    title: course.title,
    meta,
    label: 'TestFlow Library',
  });
  res
    .type('png')
    .set('Cache-Control', 'public, max-age=3600, s-maxage=86400')
    .set('Cross-Origin-Resource-Policy', 'cross-origin')
    .send(png);
});

/** GET /api/public/sitemap.xml (also mounted at /sitemap.xml on the API host). */
export const getSitemap = asyncHandler(async (_req, res) => {
  const xml = await publicLibrary.getSitemapXml();
  res.type('application/xml').set('Cache-Control', COURSE_CACHE).send(xml);
});

/** GET /api/admin/library/material-requests */
export const listMaterialRequests = asyncHandler(async (req, res) => {
  res.json(await publicLibrary.listMaterialRequests(req.query));
});

/** PATCH /api/admin/library/material-requests/:id */
export const setMaterialRequestStatus = asyncHandler(async (req, res) => {
  res.json({ request: await publicLibrary.setMaterialRequestStatus(req.params.id, req.body.status, req.user) });
});

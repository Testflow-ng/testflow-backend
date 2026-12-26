/**
 * Crawler HTML for a public course page (`/library/mth-101`).
 *
 * WhatsApp/Facebook/X crawlers do not run React, so the Open Graph tags must
 * be in the first response. The frontend middleware rewrites crawler hits on
 * course paths to `GET /api/public/library/courses/:slug/og.html`; humans
 * get the React page. The body is a plain, honest summary with a link to the
 * canonical page, so a crawler (or a person who lands here) is never stuck.
 * Unlike share-link pages this one is indexable.
 */

const escapeHtml = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

export const courseDescription = ({ course, counts }) => {
  const parts = [];
  if (counts.slides) parts.push(`${counts.slides} slide${counts.slides === 1 ? '' : 's'}`);
  if (counts.textbooks) parts.push(`${counts.textbooks} textbook${counts.textbooks === 1 ? '' : 's'}`);
  if (counts.notes) parts.push(`${counts.notes} note${counts.notes === 1 ? '' : 's'}`);
  if (counts.questions) parts.push(`${counts.questions} practice question${counts.questions === 1 ? '' : 's'}`);
  const shelf = parts.length ? `${parts.join(', ')} for ${course.displayCode}` : `${course.displayCode} materials`;
  return `${shelf} on TestFlow. Slides, notes and CBT practice in one place.`;
};

export const coursePageHtml = ({ course, counts, canonicalUrl, imageUrl }) => {
  const title = `${course.displayCode} ${course.title && course.title !== `${course.displayCode} materials` ? `- ${course.title} ` : ''}| TestFlow Library`;
  const description = courseDescription({ course, counts });
  const structuredData = {
    '@context': 'https://schema.org',
    '@type': 'Course',
    name: `${course.displayCode} ${course.title ?? ''}`.trim(),
    description,
    url: canonicalUrl,
    provider: { '@type': 'Organization', name: 'TestFlow', url: new URL(canonicalUrl).origin },
  };
  // Escape `</script>` sequences inside JSON values before embedding.
  const jsonLd = JSON.stringify(structuredData).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>${escapeHtml(title)}</title>
    <meta name="description" content="${escapeHtml(description)}" />
    <meta name="robots" content="index,follow" />
    <link rel="canonical" href="${escapeHtml(canonicalUrl)}" />
    <meta property="og:type" content="website" />
    <meta property="og:site_name" content="TestFlow" />
    <meta property="og:locale" content="en_NG" />
    <meta property="og:title" content="${escapeHtml(title)}" />
    <meta property="og:description" content="${escapeHtml(description)}" />
    <meta property="og:url" content="${escapeHtml(canonicalUrl)}" />
    <meta property="og:image" content="${escapeHtml(imageUrl)}" />
    <meta property="og:image:width" content="1200" />
    <meta property="og:image:height" content="630" />
    <meta property="og:image:alt" content="${escapeHtml(`${course.displayCode} on TestFlow`)}" />
    <meta name="twitter:card" content="summary_large_image" />
    <meta name="twitter:title" content="${escapeHtml(title)}" />
    <meta name="twitter:description" content="${escapeHtml(description)}" />
    <meta name="twitter:image" content="${escapeHtml(imageUrl)}" />
    <script type="application/ld+json">${jsonLd}</script>
  </head>
  <body>
    <main>
      <p>TestFlow Library</p>
      <h1>${escapeHtml(course.displayCode)}${course.title ? ` - ${escapeHtml(course.title)}` : ''}</h1>
      <p>${escapeHtml(description)}</p>
      <p><a href="${escapeHtml(canonicalUrl)}">Open ${escapeHtml(course.displayCode)} on TestFlow</a></p>
    </main>
  </body>
</html>`;
};

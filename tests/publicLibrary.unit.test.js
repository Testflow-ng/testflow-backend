import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const {
  normalizeCourseSlug,
  courseCodeVariantRegex,
  publicBookView,
  publicNoteView,
  buildSitemapXml,
} = await import('../src/services/publicLibrary.service.js');
const { resolveLibraryAccess, accountLibraryAccess, publicLibraryItemAccess } = await import('../src/config/libraryAccess.js');
const { coursePageHtml, courseDescription } = await import('../src/utils/coursePageHtml.js');
const { requestMaterialSchema } = await import('../src/validators/publicLibrary.schema.js');

describe('course slug normalisation', () => {
  it('resolves every alias to one canonical slug', () => {
    for (const alias of ['mth-101', 'MTH101', 'mth 101', 'MTH_101', ' mth-101 ']) {
      assert.deepEqual(normalizeCourseSlug(alias), {
        code: 'MTH101',
        slug: 'mth-101',
        displayCode: 'MTH 101',
      }, alias);
    }
    assert.deepEqual(normalizeCourseSlug('gst112'), {
      code: 'GST112', slug: 'gst-112', displayCode: 'GST 112',
    });
  });

  it('matches legacy stored code variants but not other courses', () => {
    const pattern = courseCodeVariantRegex('CHM102');
    for (const stored of ['CHM102', 'CHM 102', 'chm-102', ' CHM_102 ']) assert.match(stored, pattern);
    for (const other of ['CHM101', 'CHM1020', 'PHY102']) assert.doesNotMatch(other, pattern);
    assert.equal(courseCodeVariantRegex('nope'), null);
  });

  it('rejects anything that is not a course code', () => {
    for (const bad of ['', 'mth', '101', 'mth-101-extra', '../etc', 'a1', null, undefined]) {
      assert.equal(normalizeCourseSlug(bad), null, String(bad));
    }
  });
});

describe('library access policy', () => {
  it('ignores legacy settings that could restore the pass gate', () => {
    assert.deepEqual(resolveLibraryAccess({
      LIBRARY_SLIDES_FREE_READ: 'false',
      LIBRARY_NOTES_FREE_VIEW: 'false',
      LIBRARY_DOWNLOAD_REQUIRES_PASS: 'true',
      LIBRARY_STUDENT_NOTE_UPLOADS: 'false',
    }), {
      slidesFreeRead: true,
      notesFreeView: true,
      studentNoteUploads: false,
      downloadRequiresPass: false,
      publicCoursePages: true,
    });
  });

  it('labels public materials without offering a Student Pass', () => {
    assert.deepEqual(accountLibraryAccess, {
      tier: 'free', read: 'free', download: 'account', requiresAccountForRead: true, locked: false,
    });
    for (const item of [{ bookType: 'slides' }, { bookType: 'textbook' }, { status: 'published' }]) {
      assert.deepEqual(publicLibraryItemAccess(item), accountLibraryAccess);
    }
    for (const item of [{ visibility: 'paid' }, { visibility: 'all_students', priceMinor: 100 }]) {
      assert.equal(publicLibraryItemAccess(item).tier, 'paid');
      assert.equal(publicLibraryItemAccess(item).locked, true);
    }
  });
});

describe('public views never leak storage or share data', () => {
  it('book view drops fileKey/shareToken and carries no URL', () => {
    const view = publicBookView({
      _id: '507f1f77bcf86cd799439011',
      code: 'MTH101',
      title: 'Slides',
      bookType: 'slides',
      level: 100,
      semester: 'first',
      pages: 10,
      sizeBytes: 2048,
      fileKey: 'library/secret/key.pdf',
      shareToken: 'super-secret-token',
      visibility: 'paid',
      priceMinor: 50000,
      published: true,
      updatedAt: new Date(),
    });
    const json = JSON.stringify(view);
    assert.ok(!json.includes('secret'), json);
    assert.ok(!('fileKey' in view) && !('shareToken' in view) && !('url' in view));
    assert.equal(view.hasFile, true);
    assert.equal(view.access.tier, 'paid');
    assert.equal(view.access.locked, true);
  });

  it('note view drops image keys, share token and uploader', () => {
    const view = publicNoteView({
      _id: '507f1f77bcf86cd799439012',
      title: 'Limits',
      subject: { code: 'MTH101', title: 'Maths' },
      images: ['notes/secret/a.webp'],
      imageKey: 'notes/secret/b.webp',
      shareToken: 'super-secret-token',
      uploadedBy: '507f1f77bcf86cd799439013',
      visibility: 'all_students',
      status: 'published',
      createdAt: new Date(),
    });
    const json = JSON.stringify(view);
    assert.ok(!json.includes('secret'), json);
    assert.ok(!json.includes('507f1f77bcf86cd799439013'), json);
    assert.equal(view.imageCount, 2);
    assert.equal(view.status, 'published');
  });
});

describe('sitemap and OG html', () => {
  it('builds escaped sitemap XML with lastmod', () => {
    const xml = buildSitemapXml([
      { loc: 'https://www.testflow.com.ng/' },
      { loc: 'https://www.testflow.com.ng/library/mth-101?a=1&b=2', lastmod: new Date('2026-12-26T00:00:00Z') },
    ]);
    assert.match(xml, /<loc>https:\/\/www\.testflow\.com\.ng\/<\/loc>/);
    assert.match(xml, /a=1&amp;b=2/);
    assert.match(xml, /<lastmod>2026-12-26<\/lastmod>/);
  });

  it('renders indexable OG html with escaped course data', () => {
    const course = {
      displayCode: 'MTH 101',
      title: 'Maths <script>alert(1)</script>',
      slug: 'mth-101',
    };
    const counts = { slides: 2, textbooks: 0, notes: 1, questions: 10 };
    const html = coursePageHtml({
      course,
      counts,
      canonicalUrl: 'https://www.testflow.com.ng/library/mth-101',
      imageUrl: 'https://api.example.test/api/public/library/courses/mth-101/og.png',
    });
    assert.match(html, /<meta name="robots" content="index,follow" \/>/);
    assert.match(html, /property="og:image"/);
    assert.match(html, /rel="canonical" href="https:\/\/www\.testflow\.com\.ng\/library\/mth-101"/);
    assert.ok(!html.includes('<script>alert(1)</script>'), 'course title is escaped');
    assert.match(courseDescription({ course, counts }), /2 slides, 1 note, 10 practice questions/);
  });
});

describe('material request validation', () => {
  it('accepts a minimal request and applies defaults', () => {
    const parsed = requestMaterialSchema.safeParse({ params: { slug: 'mth-101' }, body: {} });
    assert.equal(parsed.success, true);
    assert.equal(parsed.data.body.materialType, 'any');
  });

  it('rejects bad email, unknown fields and oversized messages', () => {
    assert.equal(requestMaterialSchema.safeParse({
      params: { slug: 'mth-101' }, body: { email: 'not-an-email' },
    }).success, false);
    assert.equal(requestMaterialSchema.safeParse({
      params: { slug: 'mth-101' }, body: { admin: true },
    }).success, false);
    assert.equal(requestMaterialSchema.safeParse({
      params: { slug: 'mth-101' }, body: { message: 'x'.repeat(501) },
    }).success, false);
  });
});

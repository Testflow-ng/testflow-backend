import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

const {
  normalizeCourseSlug,
  publicBookView,
  publicNoteView,
  buildSitemapXml,
} = await import('../src/services/publicLibrary.service.js');
const { resolveLibraryAccess, accessForBook, accessForNote } = await import('../src/config/libraryAccess.js');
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

  it('rejects anything that is not a course code', () => {
    for (const bad of ['', 'mth', '101', 'mth-101-extra', '../etc', 'a1', null, undefined]) {
      assert.equal(normalizeCourseSlug(bad), null, String(bad));
    }
  });
});

describe('library access policy', () => {
  it('defaults to free slides/notes, pass download, moderated uploads', () => {
    assert.deepEqual(resolveLibraryAccess({}), {
      slidesFreeRead: true,
      notesFreeView: true,
      studentNoteUploads: true,
      downloadRequiresPass: true,
      publicCoursePages: true,
    });
    assert.equal(resolveLibraryAccess({ LIBRARY_SLIDES_FREE_READ: 'false' }).slidesFreeRead, false);
  });

  it('labels slides free, textbooks pass and paid items locked', () => {
    const policy = resolveLibraryAccess({});
    assert.equal(accessForBook({ bookType: 'slides', visibility: 'all_students' }, policy).read, 'free');
    assert.equal(accessForBook({ bookType: 'slides', visibility: 'all_students' }, policy).download, 'pass');
    assert.equal(accessForBook({ bookType: 'textbook', visibility: 'all_students' }, policy).tier, 'pass');
    const paid = accessForBook({ bookType: 'slides', visibility: 'paid', priceMinor: 50000 }, policy);
    assert.equal(paid.tier, 'paid');
    assert.equal(paid.locked, true);
    // A price alone also locks the public view, whatever visibility says.
    assert.equal(accessForBook({ bookType: 'slides', visibility: 'all_students', priceMinor: 100 }, policy).tier, 'paid');
  });

  it('labels published notes free and draft/paid notes locked', () => {
    const policy = resolveLibraryAccess({});
    assert.equal(accessForNote({ status: 'published', visibility: 'all_students' }, policy).read, 'free');
    assert.equal(accessForNote({ visibility: 'all_students' }, policy).read, 'free', 'legacy note without status');
    assert.equal(accessForNote({ status: 'draft', visibility: 'all_students' }, policy).locked, true);
    assert.equal(accessForNote({ status: 'published', visibility: 'paid' }, policy).tier, 'paid');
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

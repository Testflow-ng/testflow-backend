/**
 * Public course shelf, material requests and note moderation (integration).
 * Requires MONGODB_URI_TEST pointing at a DISPOSABLE database (dropped after).
 */
process.env.NODE_ENV = 'test';
process.env.ADS_JOBS_ENABLED = 'false';
process.env.CSRF_TOKEN_MODE = 'enforce';
process.env.R2_ACCOUNT_ID = 'test-account';
process.env.R2_ACCESS_KEY_ID = 'test-access-key';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret-key';
process.env.R2_BUCKET = 'testflow-library';
process.env.R2_PUBLIC_URL = 'https://cdn.example.test';
process.env.PUBLIC_SITE_URL = 'https://www.testflow.com.ng';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const URI = process.env.MONGODB_URI_TEST;
const skip = URI ? false : 'MONGODB_URI_TEST not set';

describe('Public course pages and note moderation (integration)', { skip }, () => {
  let mongoose; let server; let base; let m;
  const pw = 'Passw0rdTest';
  const uniq = () => crypto.randomBytes(4).toString('hex');
  let n = 0;

  const client = () => {
    const jar = {};
    const absorb = (res) => {
      for (const cookie of res.headers.getSetCookie()) {
        const [pair] = cookie.split(';');
        const i = pair.indexOf('=');
        const name = pair.slice(0, i);
        const value = pair.slice(i + 1);
        if (!value || /expires=Thu, 01 Jan 1970/i.test(cookie)) delete jar[name]; else jar[name] = value;
      }
    };
    return {
      jar,
      call: async (method, path, { body } = {}) => {
        const headers = { 'X-Forwarded-For': `10.8.${(n += 1) % 250}.${Math.floor(n / 250)}` };
        const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
        if (cookie) headers.Cookie = cookie;
        if (jar.tf_csrf) headers['X-CSRF-Token'] = jar.tf_csrf;
        if (body !== undefined) headers['Content-Type'] = 'application/json';
        const res = await fetch(`${base}/api${path}`, {
          method, headers, body: body === undefined ? undefined : JSON.stringify(body),
        });
        absorb(res);
        const text = await res.text();
        return { status: res.status, headers: res.headers, text, json: text ? JSON.parse(text) : null };
      },
    };
  };

  const account = async (role = 'student') => {
    const email = `pub${uniq()}@t.test`;
    const c = client();
    const reg = await c.call('POST', '/auth/register', {
      body: { fullName: 'Public Tester', email, password: pw, confirmPassword: pw, product: 'student' },
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.json));
    if (role !== 'student') await m.User.updateOne({ email }, { $set: { role } });
    const login = await c.call('POST', '/auth/login', { body: { email, password: pw } });
    assert.equal(login.status, 200, JSON.stringify(login.json));
    const user = await m.User.findOne({ email }).lean();
    return { c, email, userId: String(user._id) };
  };

  before(async () => {
    mongoose = (await import('mongoose')).default;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    m = {
      User: (await import('../src/models/User.js')).User,
      Book: (await import('../src/models/Book.js')).Book,
      BookPage: (await import('../src/models/BookPage.js')).BookPage,
      Note: (await import('../src/models/Note.js')).Note,
      Subject: (await import('../src/models/Subject.js')).Subject,
      Question: (await import('../src/models/Question.js')).Question,
      MaterialRequest: (await import('../src/models/MaterialRequest.js')).MaterialRequest,
    };
    await Promise.all(Object.values(mongoose.models).map((mod) => mod.init()));

    const subject = await m.Subject.create({
      code: 'MTH101', title: 'Elementary Mathematics I', level: '100', department: 'Mathematics',
    });
    await m.Subject.create({ code: 'MTH102', title: 'Elementary Mathematics II', level: '100', department: 'Mathematics' });
    await m.Subject.create({ code: 'SEC999', title: 'Draft Subject', level: '100', isActive: false });

    const book = (overrides) => ({
      code: 'MTH101', subtitle: '', description: '', color: 'ink', level: 100,
      semester: 'first', pages: 10, sizeBytes: 1024, author: 'TestFlow Editorial',
      topics: ['Limits'], published: true, fileKey: null, ...overrides,
    });
    m.slides = await m.Book.create(book({
      title: 'Week 3 slides', bookType: 'slides', fileKey: 'library/secret-slides.pdf', shareToken: 'secret-token-1',
    }));
    await m.BookPage.create({ book: m.slides._id, page: 1, blocks: [{ type: 'heading', text: 'Limits' }] });
    m.textbook = await m.Book.create(book({ title: 'Course textbook', bookType: 'textbook' }));
    m.paid = await m.Book.create(book({
      title: 'Paid pack', bookType: 'slides', visibility: 'paid', priceMinor: 50000, fileKey: 'library/secret-paid.pdf',
    }));
    m.draftBook = await m.Book.create(book({ title: 'Draft slides', bookType: 'slides', published: false }));

    m.publishedNote = await m.Note.create({
      subject: subject._id, title: 'Published note', images: ['notes/secret/a.webp'],
      shareToken: 'secret-token-2', status: 'published', level: 100,
    });
    m.draftNote = await m.Note.create({
      subject: subject._id, title: 'Draft note', images: [], status: 'draft', level: 100,
    });

    m.question = await m.Question.create({
      subject: subject._id, stem: 'What is 2 + 2?', options: ['3', '4'], correctIndex: 1,
      explanation: '2 + 2 = 4.', topic: 'Limits', status: 'published', isActive: true,
    });
    await m.Question.create({
      subject: subject._id, stem: 'Draft question?', options: ['a', 'b'], correctIndex: 0,
      explanation: 'x', topic: 'Limits', status: 'draft', isActive: false,
    });

    const app = (await import('../src/app.js')).default;
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (mongoose) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  it('serves the public course shelf by alias without leaking private data', async () => {
    const anon = client();
    for (const alias of ['mth-101', 'MTH101', 'mth%20101']) {
      const res = await anon.call('GET', `/public/library/courses/${alias}`);
      assert.equal(res.status, 200, `${alias}: ${res.text}`);
      assert.equal(res.json.course.canonicalSlug, 'mth-101');
      assert.equal(res.json.course.canonicalUrl, 'https://www.testflow.com.ng/library/mth-101');
      assert.match(res.headers.get('cache-control') ?? '', /max-age=60/);
    }
    const res = await anon.call('GET', '/public/library/courses/mth-101');
    assert.deepEqual(res.json.counts, {
      slides: 2, textbooks: 1, notes: 1, materials: 4, questions: 1, topics: 1,
    });
    assert.equal(res.json.sampleQuestion.id, String(m.question._id));
    assert.equal(res.json.relatedCourses[0].slug, 'mth-102');
    const paid = res.json.materials.slides.find((b) => b.title === 'Paid pack');
    assert.equal(paid.access.tier, 'paid');
    assert.equal(paid.access.locked, true);
    const free = res.json.materials.slides.find((b) => b.title === 'Week 3 slides');
    assert.equal(free.access.read, 'free');
    assert.equal(free.access.download, 'account');
    assert.equal(res.json.materials.textbooks[0].access.read, 'free');
    assert.equal(res.json.access.downloadRequiresPass, false);
    assert.ok(!res.text.includes('secret'), 'no keys or share tokens');
    assert.ok(!res.text.includes('Draft slides') && !res.text.includes('Draft note'), 'no drafts');
    assert.ok(!res.text.includes('fileKey') && !res.text.includes('shareToken'));
  });

  it('404s unknown and draft-only courses, 400s bad slugs', async () => {
    const anon = client();
    assert.equal((await anon.call('GET', '/public/library/courses/zzz-999')).status, 404);
    assert.equal((await anon.call('GET', '/public/library/courses/sec-999')).status, 404);
    const bad = await anon.call('GET', '/public/library/courses/not-a-course');
    assert.equal(bad.status, 400);
    assert.equal(bad.json.error.code, 'INVALID_COURSE_SLUG');
  });

  it('captures material demand and exposes it to admins only', async () => {
    const anon = client();
    const created = await anon.call('POST', '/public/library/courses/mth-101/request-material', {
      body: { materialType: 'slides', topic: 'Limits', email: 'student@example.test' },
    });
    assert.equal(created.status, 201, created.text);
    assert.equal(created.json.request.courseCode, 'MTH101');
    assert.equal(created.json.request.status, 'new');

    const honeypot = await anon.call('POST', '/public/library/courses/mth-101/request-material', {
      body: { website: 'https://spam.example' },
    });
    assert.equal(honeypot.status, 201);
    assert.equal(await m.MaterialRequest.countDocuments({}), 1, 'honeypot stored nothing');

    const invalid = await anon.call('POST', '/public/library/courses/mth-101/request-material', {
      body: { email: 'nope' },
    });
    assert.equal(invalid.status, 422);

    const student = await account();
    assert.equal((await student.c.call('GET', '/admin/library/material-requests')).status, 403);
    const admin = await account('admin');
    const list = await admin.c.call('GET', '/admin/library/material-requests?status=new');
    assert.equal(list.status, 200, list.text);
    assert.equal(list.json.total, 1);
    assert.deepEqual(list.json.summary, [{ courseCode: 'MTH101', total: 1 }]);
    const patched = await admin.c.call('PATCH', `/admin/library/material-requests/${created.json.request.id}`, {
      body: { status: 'fulfilled' },
    });
    assert.equal(patched.json.request.status, 'fulfilled');
  });

  it('serves crawler OG html, OG image and a dynamic sitemap', async () => {
    const htmlRes = await fetch(`${base}/api/public/library/courses/MTH101/og.html`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /property="og:title"/);
    assert.match(html, /rel="canonical" href="https:\/\/www\.testflow\.com\.ng\/library\/mth-101"/);
    assert.match(html, /index,follow/);
    assert.ok(!html.includes('secret'));

    const pngRes = await fetch(`${base}/api/public/library/courses/mth-101/og.png`);
    assert.equal(pngRes.status, 200);
    assert.match(pngRes.headers.get('content-type') ?? '', /image\/png/);
    const png = Buffer.from(await pngRes.arrayBuffer());
    assert.ok(png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'real PNG');

    for (const path of ['/api/public/sitemap.xml', '/sitemap.xml']) {
      const res = await fetch(`${base}${path}`);
      assert.equal(res.status, 200, path);
      const xml = await res.text();
      assert.match(xml, /https:\/\/www\.testflow\.com\.ng\/library\/mth-101/);
      assert.ok(!xml.includes('sec-999'), 'draft subject stays out of the sitemap');
    }
  });

  it('lets students without a pass read and download published books and read published notes', async () => {
    const student = await account();
    for (const book of [m.slides, m.textbook, m.paid]) {
      assert.equal((await student.c.call('GET', `/library/books/${book._id}/pages?page=1`)).status, 200);
    }
    const file = await student.c.call('GET', `/library/books/${m.paid._id}/download`);
    assert.equal(file.status, 200, file.text);
    assert.ok(file.json.url);
    const notes = await student.c.call('GET', '/library/notes?subject=MTH101');
    assert.equal(notes.status, 200, notes.text);
    assert.deepEqual(notes.json.notes.map((x) => x.title), ['Published note']);
    assert.equal((await student.c.call('GET', `/library/notes/${m.publishedNote._id}`)).status, 200);
    assert.equal((await student.c.call('GET', `/library/notes/${m.draftNote._id}`)).status, 404);
  });

  it('moderates student note uploads: draft, owner images, admin publish', async () => {
    const { setR2ForTests } = await import('../src/utils/r2.js');
    const stored = new Map();
    setR2ForTests({
      putObject: async (key, body, contentType) => { stored.set(key, { body, contentType }); },
      deleteObject: async (key) => { stored.delete(key); },
    });
    try {
      const student = await account();
      const created = await student.c.call('POST', '/library/notes', {
        body: { subjectCode: 'MTH101', title: 'My limits note', status: 'published', visibility: 'paid' },
      });
      assert.equal(created.status, 201, created.text);
      assert.equal(created.json.status, 'draft', 'student status is forced to draft');
      assert.equal(created.json.visibility, 'all_students', 'student visibility is forced free');
      const noteId = created.json.id;

      const other = await account();
      assert.equal((await other.c.call('GET', `/library/notes/${noteId}`)).status, 404);
      const mine = await student.c.call('GET', '/library/notes?mine=true');
      assert.deepEqual(mine.json.notes.map((x) => x.id), [noteId]);

      // Owner attaches an image while unpublished.
      const sharp = (await import('sharp')).default;
      const png = await sharp({ create: { width: 8, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } } }).png().toBuffer();
      const fd = new FormData();
      fd.append('images', new Blob([png], { type: 'image/png' }), 'page1.png');
      const jar = student.c.jar;
      const upload = await fetch(`${base}/api/library/notes/${noteId}/images`, {
        method: 'POST',
        headers: { Cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; '), 'X-CSRF-Token': jar.tf_csrf },
        body: fd,
      });
      assert.equal(upload.status, 200, await upload.text());

      // Student cannot publish; admin can, and then everyone can view it.
      assert.equal((await student.c.call('PATCH', `/library/notes/${noteId}/status`, {
        body: { status: 'published' },
      })).status, 403);
      const admin = await account('admin');
      const queue = await admin.c.call('GET', '/library/notes?status=draft&subject=MTH101');
      assert.ok(queue.json.notes.some((x) => x.id === noteId), 'draft is in the moderation queue');
      const published = await admin.c.call('PATCH', `/library/notes/${noteId}/status`, {
        body: { status: 'published' },
      });
      assert.equal(published.status, 200, published.text);
      assert.equal(published.json.status, 'published');
      assert.equal((await other.c.call('GET', `/library/notes/${noteId}`)).status, 200);

      // Owner can no longer change or delete the published note.
      assert.equal((await student.c.call('DELETE', `/library/notes/${noteId}`)).status, 403);
      await admin.c.call('DELETE', `/library/notes/${noteId}`);
    } finally {
      setR2ForTests(null);
    }
  });
});

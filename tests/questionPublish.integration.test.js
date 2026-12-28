/**
 * Admin question Draft filter + bulk publish.
 * Run only when MONGODB_URI_TEST points at a DISPOSABLE database (it is dropped):
 *   MONGODB_URI_TEST=mongodb://127.0.0.1:27018/testflow_question_publish_test \
 *     node --env-file=.env.test --test tests/questionPublish.integration.test.js
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const URI = process.env.MONGODB_URI_TEST;
const skip = URI ? false : 'MONGODB_URI_TEST not set';

process.env.NODE_ENV = 'test';
process.env.ADS_JOBS_ENABLED = 'false';
process.env.CSRF_TOKEN_MODE = 'enforce';
process.env.TRIAL_DISABLED = 'true';

describe('Admin question publish (integration)', { skip }, () => {
  let mongoose; let server; let base; let M; let admin; let adminToken; let studentToken;
  let subject; let draft; let inReview; let publishedInactive; let legacy;
  const pw = 'Passw0rdTest';
  const uniq = () => crypto.randomBytes(4).toString('hex');
  let n = 0;

  const call = async (method, path, { token, body } = {}) => {
    n += 1;
    const h = { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.11.${n % 250}.${Math.floor(n / 250)}` };
    if (token) h.Authorization = `Bearer ${token}`;
    const res = await fetch(`${base}${path}`, {
      method, headers: h, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-json */ }
    return { status: res.status, json, text };
  };

  const mkQuestion = (over = {}) => M.Question.create({
    subject: subject._id,
    stem: `Stem ${uniq()}?`,
    options: ['A', 'B', 'C', 'D'],
    correctIndex: 0,
    ...over,
  });

  before(async () => {
    mongoose = (await import('mongoose')).default;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    M = {
      User: (await import('../src/models/User.js')).User,
      Subject: (await import('../src/models/Subject.js')).Subject,
      Question: (await import('../src/models/Question.js')).Question,
      AuditLog: (await import('../src/models/AuditLog.js')).AuditLog,
    };
    await Promise.all(Object.values(mongoose.models).map((mod) => mod.init()));
    const { signAccessToken } = await import('../src/services/token.service.js');
    admin = await M.User.create({
      fullName: 'Admin', email: 'admin@t.test', passwordHash: pw, role: 'admin',
      isEmailVerified: true, memberships: [],
    });
    const student = await M.User.create({
      fullName: 'Student', email: 'student@t.test', passwordHash: pw, role: 'student',
      isEmailVerified: true, memberships: [{ product: 'student', role: 'student' }],
    });
    adminToken = signAccessToken(admin);
    studentToken = signAccessToken(student);
    subject = await M.Subject.create({ code: 'MTH201', title: 'Maths', level: '200', isActive: true });
    draft = await mkQuestion({ status: 'draft', isActive: false });
    inReview = await mkQuestion({ status: 'in_review', isActive: false });
    publishedInactive = await mkQuestion({ status: 'published', isActive: false });
    // Legacy row predating the lifecycle: no status field at all.
    const legacyId = new mongoose.Types.ObjectId();
    await M.Question.collection.insertOne({
      _id: legacyId, subject: subject._id, stem: 'Legacy?', options: ['A', 'B'],
      correctIndex: 0, isActive: true, createdAt: new Date(), updatedAt: new Date(),
    });
    legacy = await M.Question.findById(legacyId);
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

  it('list and bulk-publish require admin auth', async () => {
    assert.equal((await call('GET', '/api/questions?status=draft')).status, 401);
    assert.equal((await call('POST', '/api/admin/questions/bulk-publish', { body: { ids: [String(draft._id)] } })).status, 401);
    assert.equal((await call('GET', '/api/questions?status=draft', { token: studentToken })).status, 403);
    assert.equal(
      (await call('POST', '/api/admin/questions/bulk-publish', { token: studentToken, body: { ids: [String(draft._id)] } })).status,
      403,
    );
  });

  it('list filters by status; published includes legacy rows without status', async () => {
    const drafts = await call('GET', '/api/questions?status=draft', { token: adminToken });
    assert.equal(drafts.status, 200, JSON.stringify(drafts.json));
    assert.deepEqual(drafts.json.items.map((q) => q.id), [String(draft._id)]);

    const published = await call('GET', '/api/questions?status=published', { token: adminToken });
    assert.equal(published.status, 200, JSON.stringify(published.json));
    assert.deepEqual(
      new Set(published.json.items.map((q) => q.id)),
      new Set([String(publishedInactive._id), String(legacy._id)]),
    );

    const bad = await call('GET', '/api/questions?status=live', { token: adminToken });
    assert.equal(bad.status, 422, JSON.stringify(bad.json));
  });

  it('bulk-toggle cannot activate a non-published question', async () => {
    const res = await call('POST', '/api/admin/questions/bulk-toggle', {
      token: adminToken,
      body: { ids: [String(draft._id), String(publishedInactive._id)], isActive: true },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal((await M.Question.findById(draft._id)).isActive, false);
    assert.equal((await M.Question.findById(publishedInactive._id)).isActive, true);
  });

  it('bulk-publish validates ids', async () => {
    for (const body of [{ ids: [] }, { ids: ['nope'] }, {}]) {
      const res = await call('POST', '/api/admin/questions/bulk-publish', { token: adminToken, body });
      assert.equal(res.status, 422, JSON.stringify(res.json));
    }
  });

  it('bulk-publish publishes, stamps reviewer, audits, and makes questions student-visible', async () => {
    const missing = String(new mongoose.Types.ObjectId());
    const res = await call('POST', '/api/admin/questions/bulk-publish', {
      token: adminToken,
      body: { ids: [String(draft._id), String(inReview._id), missing] },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.requested, 3);
    assert.equal(res.json.matched, 2);
    assert.equal(res.json.published, 2);
    assert.equal(res.json.notFound, 1);
    assert.match(res.json.message, /published 2/i);

    for (const q of [draft, inReview]) {
      const fresh = await M.Question.findById(q._id);
      assert.equal(fresh.status, 'published');
      assert.equal(fresh.isActive, true);
      assert.equal(String(fresh.reviewedBy), String(admin._id));
      assert.ok(fresh.reviewedAt instanceof Date);
    }

    const { publishedQuestionFilter } = await import('../src/utils/publishedQuestion.js');
    const visible = await M.Question.find(publishedQuestionFilter).select('_id').lean();
    const visibleIds = new Set(visible.map((q) => String(q._id)));
    assert.ok(visibleIds.has(String(draft._id)));
    assert.ok(visibleIds.has(String(inReview._id)));

    const audit = await M.AuditLog.findOne({ action: 'BULK_PUBLISH_QUESTIONS' }).lean();
    assert.ok(audit, 'audit row exists');
    assert.equal(String(audit.actor), String(admin._id));
    assert.equal(audit.metadata.count, 2);

    const drafts = await call('GET', '/api/questions?status=draft', { token: adminToken });
    assert.equal(drafts.json.total, 0);
  });
});

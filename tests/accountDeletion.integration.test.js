/**
 * POST /api/auth/delete-account and the locked PATCH /api/auth/profile, against a
 * DISPOSABLE database (dropped at the start). Run with the test database up:
 *   npm run test:db:up && npm run test:integration
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import jwt from 'jsonwebtoken';

const URI = process.env.MONGODB_URI_TEST;
const skip = URI ? false : 'MONGODB_URI_TEST not set';

process.env.NODE_ENV = 'test';
process.env.ADS_JOBS_ENABLED = 'false';
process.env.CSRF_TOKEN_MODE = 'enforce';
const AUDIENCE = 'delete-test.apps.googleusercontent.com';
process.env.GOOGLE_CLIENT_ID = AUDIENCE;

const KID = 'del-key';
const { privateKey, publicKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
const publicPem = publicKey.export({ type: 'spki', format: 'pem' });
const googleToken = (email) =>
  jwt.sign(
    { email, email_verified: true, name: 'Google Person' },
    privateKey,
    { algorithm: 'RS256', keyid: KID, audience: AUDIENCE, issuer: 'https://accounts.google.com', expiresIn: '5m' },
  );

describe('Closing your own account (integration)', { skip }, () => {
  let m; let server; let base; let realFetch;
  const pw = 'Passw0rdTest';
  let n = 0;

  const client = () => {
    const jar = {};
    const call = async (method, path, { body } = {}) => {
      const h = { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.9.${(n += 1) % 250}.${Math.floor(n / 250)}` };
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      if (cookie) h.Cookie = cookie;
      if (jar.tf_csrf) h['X-CSRF-Token'] = jar.tf_csrf;
      const res = await realFetch(`${base}/api${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(';');
        const i = pair.indexOf('=');
        jar[pair.slice(0, i)] = pair.slice(i + 1);
      }
      const text = await res.text();
      return { status: res.status, json: text ? JSON.parse(text) : null };
    };
    return { call };
  };

  const student = async () => {
    const email = `d${crypto.randomBytes(4).toString('hex')}@t.test`;
    const c = client();
    assert.equal((await c.call('POST', '/auth/register', {
      body: { fullName: 'Delete Tester', email, password: pw, confirmPassword: pw, product: 'student' },
    })).status, 201);
    assert.equal((await c.call('POST', '/auth/login', { body: { email, password: pw } })).status, 200);
    const user = await m.User.findOne({ email });
    return { c, id: user._id, email };
  };

  const seedExam = (studentId) => m.ExamSession.create({
    student: studentId,
    subject: m.subject._id,
    subjectCode: m.subject.code,
    status: 'submitted',
    durationMinutes: 10,
    startedAt: new Date(),
    submittedAt: new Date(),
    expiresAt: new Date(Date.now() + 600000),
    totalQuestions: 1,
    score: 100,
    correctCount: 1,
    questions: [{ question: m.question._id, stem: 'q', options: ['a', 'b'], correctOption: 0 }],
  });

  before(async () => {
    realFetch = globalThis.fetch;
    // Google's public keys come from here; everything else goes through.
    globalThis.fetch = async (url, opts) =>
      (String(url).includes('googleapis.com')
        ? new Response(JSON.stringify({ [KID]: publicPem }), { headers: { 'cache-control': 'max-age=3600' } })
        : realFetch(url, opts));

    const mongoose = (await import('mongoose')).default;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    m = {
      mongoose,
      User: (await import('../src/models/User.js')).User,
      Subject: (await import('../src/models/Subject.js')).Subject,
      Question: (await import('../src/models/Question.js')).Question,
      ExamSession: (await import('../src/models/ExamSession.js')).ExamSession,
      AuditLog: (await import('../src/models/AuditLog.js')).AuditLog,
    };
    await Promise.all(Object.values(mongoose.models).map((mod) => mod.init()));
    m.subject = await m.Subject.create({ code: 'MTH102', title: 'Mathematics', level: '100' });
    m.question = await m.Question.create({ subject: m.subject._id, stem: 'q', options: ['a', 'b', 'c', 'd'], correctIndex: 0 });
    (await import('../src/services/googleAuth.service.js')).resetGoogleCertCache();
    const app = (await import('../src/app.js')).default;
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    globalThis.fetch = realFetch;
    await new Promise((r) => server?.close(r));
    await m?.mongoose.disconnect();
  });

  it('deletes the account and its exams with the right password, then signs out', async () => {
    const s = await student();
    await seedExam(s.id);
    const res = await s.c.call('POST', '/auth/delete-account', { body: { password: pw } });
    assert.equal(res.status, 204);
    assert.equal(await m.User.countDocuments({ _id: s.id }), 0);
    assert.equal(await m.ExamSession.countDocuments({ student: s.id }), 0);
    assert.ok(await m.AuditLog.exists({ action: 'DELETE_OWN_ACCOUNT', targetId: s.id }));
    assert.equal((await s.c.call('GET', '/auth/me')).status, 401);
  });

  it('keeps the account when the password is wrong', async () => {
    const s = await student();
    const res = await s.c.call('POST', '/auth/delete-account', { body: { password: 'nope12345' } });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'INVALID_PASSWORD');
    assert.equal(await m.User.countDocuments({ _id: s.id }), 1);
  });

  it('accepts a fresh Google sign-in for the same email', async () => {
    const s = await student();
    const res = await s.c.call('POST', '/auth/delete-account', { body: { googleIdToken: googleToken(s.email) } });
    assert.equal(res.status, 204);
    assert.equal(await m.User.countDocuments({ _id: s.id }), 0);
  });

  it('refuses a Google sign-in for a different email', async () => {
    const s = await student();
    const res = await s.c.call('POST', '/auth/delete-account', { body: { googleIdToken: googleToken('someone@else.test') } });
    assert.equal(res.status, 400);
    assert.equal(res.json.error.code, 'GOOGLE_MISMATCH');
    assert.equal(await m.User.countDocuments({ _id: s.id }), 1);
  });

  it('needs exactly one way to confirm', async () => {
    const s = await student();
    assert.equal((await s.c.call('POST', '/auth/delete-account', { body: {} })).status, 422);
    assert.equal((await s.c.call('POST', '/auth/delete-account', {
      body: { password: pw, googleIdToken: googleToken(s.email) },
    })).status, 422);
  });

  it('refuses accounts used on other products, and staff', async () => {
    const a = await student();
    await m.User.updateOne({ _id: a.id }, { $push: { memberships: { product: 'ads', role: 'advertiser' } } });
    const res = await a.c.call('POST', '/auth/delete-account', { body: { password: pw } });
    assert.equal(res.status, 409);
    assert.equal(res.json.error.code, 'ACCOUNT_IN_USE');

    const b = await student();
    await m.User.updateOne({ _id: b.id }, { role: 'admin' });
    assert.equal((await b.c.call('POST', '/auth/delete-account', { body: { password: pw } })).status, 409);
    assert.equal(await m.User.countDocuments({ _id: { $in: [a.id, b.id] } }), 2);
  });

  it('needs a signed-in user', async () => {
    const res = await client().call('POST', '/auth/delete-account', { body: { password: pw } });
    assert.equal(res.status, 401);
  });

  it('profile update ignores a photo link and checks the name', async () => {
    const s = await student();
    const ok = await s.c.call('PATCH', '/auth/profile', {
      body: { fullName: 'New Name', avatarUrl: 'https://evil.test/x.png' },
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.user.fullName, 'New Name');
    assert.equal(ok.json.user.avatarUrl, null);
    assert.equal((await s.c.call('PATCH', '/auth/profile', { body: { fullName: 'x' } })).status, 422);
  });
});

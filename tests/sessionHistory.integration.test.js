/**
 * GET /api/exam-sessions paging and subject filter, against a DISPOSABLE database (dropped at the
 * start). Run with the test database up:
 *   npm run test:db:up && npm run test:integration
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const URI = process.env.MONGODB_URI_TEST;
const skip = URI ? false : 'MONGODB_URI_TEST not set';

process.env.NODE_ENV = 'test';
process.env.ADS_JOBS_ENABLED = 'false';
process.env.CSRF_TOKEN_MODE = 'enforce';

describe('Exam history paging (integration)', { skip }, () => {
  let m; let server; let base;
  const pw = 'Passw0rdTest';
  let n = 0;

  const client = () => {
    const jar = {};
    const call = async (method, path, { body } = {}) => {
      const h = { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.7.${(n += 1) % 250}.${Math.floor(n / 250)}` };
      const cookie = Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');
      if (cookie) h.Cookie = cookie;
      if (jar.tf_csrf) h['X-CSRF-Token'] = jar.tf_csrf;
      const res = await fetch(`${base}/api${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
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
    const email = `h${crypto.randomBytes(4).toString('hex')}@t.test`;
    const c = client();
    assert.equal((await c.call('POST', '/auth/register', {
      body: { fullName: 'History Tester', email, password: pw, confirmPassword: pw, product: 'student' },
    })).status, 201);
    assert.equal((await c.call('POST', '/auth/login', { body: { email, password: pw } })).status, 200);
    const user = await m.User.findOne({ email });
    return { c, id: user._id };
  };

  /** `count` submitted sessions, one minute apart, newest last. */
  const seed = async (studentId, subject, count, startMinute = 0) => {
    const rows = [];
    for (let i = 0; i < count; i += 1) {
      const at = new Date(Date.UTC(2026, 10, 1, 8, startMinute + i));
      rows.push({
        student: studentId,
        subject: subject._id,
        subjectCode: subject.code,
        status: 'submitted',
        durationMinutes: 10,
        startedAt: at,
        submittedAt: at,
        expiresAt: new Date(at.getTime() + 600000),
        createdAt: at,
        totalQuestions: 1,
        score: 100,
        correctCount: 1,
        questions: [{ question: m.question._id, stem: 'q', options: ['a', 'b'], correctOption: 0 }],
      });
    }
    await m.ExamSession.insertMany(rows);
  };

  before(async () => {
    const mongoose = (await import('mongoose')).default;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    m = {
      mongoose,
      User: (await import('../src/models/User.js')).User,
      Subject: (await import('../src/models/Subject.js')).Subject,
      Question: (await import('../src/models/Question.js')).Question,
      ExamSession: (await import('../src/models/ExamSession.js')).ExamSession,
    };
    await Promise.all(Object.values(mongoose.models).map((mod) => mod.init()));
    m.mth = await m.Subject.create({ code: 'MTH102', title: 'Mathematics', level: '100' });
    m.chm = await m.Subject.create({ code: 'CHM102', title: 'Chemistry', level: '100' });
    m.question = await m.Question.create({
      subject: m.mth._id, stem: 'q', options: ['a', 'b', 'c', 'd'], correctIndex: 0,
    });
    const app = (await import('../src/app.js')).default;
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((r) => server?.close(r));
    await m?.mongoose.disconnect();
  });

  it('pages newest first with hasMore, and pages never overlap', async () => {
    const s = await student();
    await seed(s.id, m.mth, 25);

    const p1 = await s.c.call('GET', '/exam-sessions?page=1&limit=10');
    const p2 = await s.c.call('GET', '/exam-sessions?page=2&limit=10');
    const p3 = await s.c.call('GET', '/exam-sessions?page=3&limit=10');
    assert.equal(p1.status, 200);
    assert.deepEqual([p1.json.sessions.length, p2.json.sessions.length, p3.json.sessions.length], [10, 10, 5]);
    assert.deepEqual([p1.json.hasMore, p2.json.hasMore, p3.json.hasMore], [true, true, false]);
    assert.equal(p2.json.page, 2);

    const ids = [...p1.json.sessions, ...p2.json.sessions, ...p3.json.sessions].map((x) => x.id);
    assert.equal(new Set(ids).size, 25);
    const times = p1.json.sessions.map((x) => Date.parse(x.startedAt));
    assert.deepEqual(times, [...times].sort((a, b) => b - a));
  });

  it('filters by subject code, any case', async () => {
    const s = await student();
    await seed(s.id, m.mth, 4);
    await seed(s.id, m.chm, 3, 10);

    const res = await s.c.call('GET', '/exam-sessions?subject=chm102');
    assert.equal(res.status, 200);
    assert.equal(res.json.sessions.length, 3);
    assert.ok(res.json.sessions.every((x) => x.subjectCode === 'CHM102'));
  });

  it('with no paging sent, returns up to 50 like before (the website relies on it)', async () => {
    const s = await student();
    await seed(s.id, m.mth, 55);
    const res = await s.c.call('GET', '/exam-sessions');
    assert.equal(res.json.sessions.length, 50);
    assert.equal(res.json.hasMore, true);
  });

  it("never shows another student's exams", async () => {
    const a = await student();
    const b = await student();
    await seed(a.id, m.mth, 3);
    const res = await b.c.call('GET', '/exam-sessions');
    assert.equal(res.json.sessions.length, 0);
    assert.equal(res.json.hasMore, false);
  });

  it('refuses a page size over 50', async () => {
    const s = await student();
    const res = await s.c.call('GET', '/exam-sessions?limit=500');
    assert.equal(res.status, 422);
  });
});

/**
 * The offline-first endpoints, against a DISPOSABLE database (dropped at the start):
 * question-bank download, offline paper upload, and the sync pull.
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

describe('Offline-first endpoints (integration)', { skip }, () => {
  let m; let server; let base;
  const pw = 'Passw0rdTest';
  let n = 0;

  const client = () => {
    const jar = {};
    const call = async (method, path, { body } = {}) => {
      const h = { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.8.${(n += 1) % 250}.${Math.floor(n / 250)}` };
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

  const student = async ({ pin = true, verified = true } = {}) => {
    const email = `o${crypto.randomBytes(4).toString('hex')}@t.test`;
    const c = client();
    assert.equal((await c.call('POST', '/auth/register', {
      body: { fullName: 'Offline Tester', email, password: pw, confirmPassword: pw, product: 'student' },
    })).status, 201);
    await m.User.updateOne({ email }, { isEmailVerified: verified, ...(pin ? { pinnedSubjects: [m.mth._id] } : {}) });
    assert.equal((await c.call('POST', '/auth/login', { body: { email, password: pw } })).status, 200);
    const user = await m.User.findOne({ email });
    return { c, id: user._id };
  };

  const paper = (overrides = {}) => {
    const startedAt = new Date(Date.now() - 20 * 60 * 1000);
    return {
      clientId: `local-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
      subject: 'mth102',
      startedAt: startedAt.toISOString(),
      submittedAt: new Date(startedAt.getTime() + 10 * 60 * 1000).toISOString(),
      durationMinutes: 15,
      answers: m.questions.map((q, i) => ({ questionId: String(q._id), selectedOption: i < 3 ? q.correctIndex : (q.correctIndex + 1) % 4 })),
      ...overrides,
    };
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
    m.questions = await m.Question.insertMany(
      Array.from({ length: 5 }, (_, i) => ({ subject: m.mth._id, stem: `Q${i}`, options: ['a', 'b', 'c', 'd'], correctIndex: i % 4, explanation: `because ${i}` })),
    );
    await m.Question.create({ subject: m.mth._id, stem: 'retired', options: ['a', 'b'], correctIndex: 0, isActive: false });
    m.chemQ = await m.Question.create({ subject: m.chm._id, stem: 'chem', options: ['a', 'b'], correctIndex: 1 });
    const app = (await import('../src/app.js')).default;
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    await new Promise((r) => server?.close(r));
    await m?.mongoose.disconnect();
  });

  it('downloads a picked subject with its answer key, active questions only', async () => {
    const s = await student();
    const res = await s.c.call('GET', `/subjects/${m.mth._id}/question-bank`);
    assert.equal(res.status, 200);
    const { bank } = res.json;
    assert.equal(bank.subjectCode, 'MTH102');
    assert.equal(bank.questions.length, 5);
    assert.equal(bank.count, 5);
    assert.ok(bank.questions.every((q) => typeof q.correctIndex === 'number'));
    assert.ok(bank.version.length >= 8);

    const meta = await s.c.call('GET', `/subjects/${m.mth._id}/question-bank?meta=true`);
    assert.deepEqual(meta.json.bank, { version: bank.version, count: 5 });
  });

  it('changes the version when a question changes', async () => {
    const s = await student();
    const before = (await s.c.call('GET', `/subjects/${m.mth._id}/question-bank?meta=true`)).json.bank.version;
    await new Promise((r) => setTimeout(r, 5));
    await m.Question.updateOne({ _id: m.questions[0]._id }, { stem: 'Q0 edited' });
    const after = (await s.c.call('GET', `/subjects/${m.mth._id}/question-bank?meta=true`)).json.bank.version;
    assert.notEqual(before, after);
  });

  it("refuses subjects the student hasn't picked", async () => {
    const s = await student({ pin: false });
    const res = await s.c.call('GET', `/subjects/${m.mth._id}/question-bank`);
    assert.equal(res.status, 403);
    assert.equal(res.json.error.code, 'NOT_PICKED');
  });

  it('marks an offline paper on the server and ignores the phone score', async () => {
    const s = await student();
    const body = paper();
    const res = await s.c.call('POST', '/exam-sessions/offline', { body });
    assert.equal(res.status, 201);
    assert.equal(res.json.session.correctCount, 3);
    assert.equal(res.json.session.score, 60);
    assert.equal(res.json.session.status, 'submitted');
    assert.equal(res.json.session.clientId, body.clientId);
  });

  it('stores a retried upload once', async () => {
    const s = await student();
    const body = paper();
    const first = await s.c.call('POST', '/exam-sessions/offline', { body });
    const again = await s.c.call('POST', '/exam-sessions/offline', { body });
    assert.equal(first.status, 201);
    assert.equal(again.status, 200);
    assert.equal(again.json.session.id, first.json.session.id);
    assert.equal(await m.ExamSession.countDocuments({ student: s.id, clientId: body.clientId }), 1);
  });

  it('rejects impossible timings, foreign questions and duplicates', async () => {
    const s = await student();
    const now = Date.now();
    const cases = [
      [paper({ startedAt: new Date(now - 60 * 60 * 1000).toISOString(), submittedAt: new Date(now).toISOString(), durationMinutes: 10 }), 'BAD_TIMES'],
      [paper({ submittedAt: new Date(now + 60 * 60 * 1000).toISOString() }), 'BAD_TIMES'],
      [paper({ answers: [{ questionId: String(m.chemQ._id), selectedOption: 1 }] }), 'UNKNOWN_QUESTION'],
      [paper({ answers: [{ questionId: String(m.questions[0]._id), selectedOption: 0 }, { questionId: String(m.questions[0]._id), selectedOption: 0 }] }), 'DUPLICATE_QUESTION'],
    ];
    for (const [body, code] of cases) {
      const res = await s.c.call('POST', '/exam-sessions/offline', { body });
      assert.equal(res.status, 422, code);
      assert.equal(res.json.error.code, code);
    }
    assert.equal(await m.ExamSession.countDocuments({ student: s.id }), 0);
  });

  it('pulls changes page by page without gaps or repeats', async () => {
    const s = await student();
    for (let i = 0; i < 5; i += 1) {
      assert.equal((await s.c.call('POST', '/exam-sessions/offline', { body: paper() })).status, 201);
    }
    const seen = [];
    let cursor;
    let pages = 0;
    for (;;) {
      const q = cursor ? `?limit=2&since=${encodeURIComponent(cursor)}` : '?limit=2';
      const res = await s.c.call('GET', `/sync/pull${q}`);
      assert.equal(res.status, 200);
      seen.push(...res.json.sessions.map((x) => x.id));
      cursor = res.json.cursor;
      pages += 1;
      if (!res.json.hasMore) break;
    }
    assert.equal(pages, 3);
    assert.equal(new Set(seen).size, 5);

    const nothing = await s.c.call('GET', `/sync/pull?since=${encodeURIComponent(cursor)}`);
    assert.equal(nothing.json.sessions.length, 0);
    assert.equal(nothing.json.cursor, cursor);
  });

  it("never pulls another student's papers", async () => {
    const a = await student();
    const b = await student();
    await a.c.call('POST', '/exam-sessions/offline', { body: paper() });
    const res = await b.c.call('GET', '/sync/pull');
    assert.equal(res.json.sessions.length, 0);
  });
});

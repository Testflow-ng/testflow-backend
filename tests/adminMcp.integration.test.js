/**
 * Admin MCP: bearer ApiToken auth, scoped tools/list, read tools, draft writes
 * with idempotency, and no storage-key leakage. Disposable DB only.
 */
process.env.NODE_ENV = 'test';
process.env.ADS_JOBS_ENABLED = 'false';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const URI = process.env.MONGODB_URI_TEST;
const skip = URI ? false : 'MONGODB_URI_TEST not set';

describe('Admin MCP (integration)', { skip }, () => {
  let mongoose; let server; let base; let token; let readToken; let adminId;
  const uniq = () => crypto.randomBytes(3).toString('hex').toUpperCase();

  const rpc = async (method, params, bearer = token) => {
    const res = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    });
    const text = await res.text();
    return { status: res.status, json: text ? JSON.parse(text) : null };
  };
  const call = (name, args, bearer) => rpc('tools/call', { name, arguments: args }, bearer);

  before(async () => {
    mongoose = (await import('mongoose')).default;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    const { User } = await import('../src/models/User.js');
    const { Subject } = await import('../src/models/Subject.js');
    const { Book } = await import('../src/models/Book.js');
    await Promise.all(Object.values(mongoose.models).map((mod) => mod.init()));
    const admin = await User.create({
      fullName: 'MCP Admin', email: `mcp${uniq().toLowerCase()}@t.test`,
      passwordHash: 'Passw0rdTest', role: 'admin', isEmailVerified: true,
    });
    adminId = admin._id;
    await Subject.create({ code: 'MTH201', title: 'Mathematical Methods', level: '200', isActive: true });
    await Book.create({
      code: 'MTH201', title: 'MTH201 Slides', level: 200, semester: 'first', pages: 10,
      published: true, fileKey: 'library/secret-key.pdf', shareToken: 'secret-share-token',
    });
    const { createApiToken } = await import('../src/services/apiToken.service.js');
    token = (await createApiToken({
      name: 'test manager', ownerId: adminId, createdBy: adminId,
      scopes: ['subjects:read', 'subjects:write', 'library:read', 'library:draft', 'questions:read', 'questions:draft', 'reports:read', 'audit:read'],
    })).token;
    readToken = (await createApiToken({
      name: 'test reader', ownerId: adminId, createdBy: adminId, scopes: ['subjects:read'],
    })).token;
    const app = (await import('../src/app.js')).default;
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (mongoose) { await mongoose.connection.dropDatabase(); await mongoose.disconnect(); }
  });

  it('rejects missing and bad tokens', async () => {
    assert.equal((await rpc('initialize', {}, null)).status, 401);
    assert.equal((await rpc('initialize', {}, 'tf_mcp_nope.bad')).status, 401);
  });

  it('initializes and lists only scoped tools', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    assert.equal(init.json.result.protocolVersion, '2025-06-18');
    const listed = await rpc('tools/list', {});
    const names = listed.json.result.tools.map((t) => t.name);
    assert.ok(names.includes('testflow_list_subjects'));
    assert.ok(names.includes('testflow_create_question_draft_batch'));
    const readListed = await rpc('tools/list', {}, readToken);
    assert.deepEqual(readListed.json.result.tools.map((t) => t.name), ['testflow_list_subjects', 'testflow_get_subject', 'testflow_list_subject_topics']);
  });

  it('reads subjects and books without leaking keys', async () => {
    const subjects = await call('testflow_list_subjects', {});
    assert.match(subjects.json.result.content[0].text, /MTH201/);
    const books = await call('testflow_list_library_books', {});
    const text = books.json.result.content[0].text;
    assert.match(text, /MTH201 Slides/);
    assert.doesNotMatch(text, /secret-key|secret-share-token|fileKey|shareToken/);
  });

  it('creates draft subject/book/question batch idempotently', async () => {
    const code = `CSC${uniq().slice(0, 3)}`;
    const first = await call('testflow_create_subject_draft', { code, title: 'Draft Course', level: '200', idempotencyKey: 'subject-draft-1' });
    const again = await call('testflow_create_subject_draft', { code, title: 'Draft Course', level: '200', idempotencyKey: 'subject-draft-1' });
    assert.equal(first.json.result.structuredContent.id, again.json.result.structuredContent.id);
    assert.equal(first.json.result.structuredContent.isActive, false);

    const book = await call('testflow_create_book_draft', { code: 'MTH201', title: 'Draft Slides', level: 200, idempotencyKey: 'book-draft-1' });
    assert.equal(book.json.result.structuredContent.published, false);

    const batch = await call('testflow_create_question_draft_batch', {
      subjectCode: 'MTH201', sourceName: 'slides.pdf', pageRange: '1-3', idempotencyKey: 'batch-1',
      questions: [
        { stem: 'What is 2 + 2?', options: ['3', '4'], correctIndex: 1, explanation: '2 + 2 = 4.', topic: 'Arithmetic', sourcePages: '1' },
        { stem: 'What is 2 + 2?', options: ['3', '4'], correctIndex: 1, explanation: 'Duplicate.', topic: 'Arithmetic' },
      ],
    });
    const batchResult = batch.json.result.structuredContent;
    assert.equal(batchResult.status, 'draft');
    assert.equal(batchResult.counts.valid, 1);
    assert.equal(batchResult.counts.duplicate, 1);

    const { Question } = await import('../src/models/Question.js');
    const draft = await Question.findOne({ sourceBatch: batchResult.id }).lean();
    assert.equal(draft.status, 'draft');
    assert.equal(draft.isActive, false, 'draft questions never reach students');
  });

  it('refuses writes outside token scope', async () => {
    const res = await call('testflow_create_book_draft', { code: 'MTH201', title: 'Nope', idempotencyKey: 'nope-12345' }, readToken);
    assert.equal(res.json.result.isError, true);
    assert.match(res.json.result.content[0].text, /scope/);
  });
});

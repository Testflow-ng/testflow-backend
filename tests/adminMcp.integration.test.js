/**
 * Admin MCP: bearer ApiToken auth, scoped tools/list, read tools, draft writes
 * with idempotency, and no storage-key leakage. Disposable DB only.
 */
process.env.NODE_ENV = 'test';
process.env.ADS_JOBS_ENABLED = 'false';
process.env.R2_ACCOUNT_ID = 'test-account';
process.env.R2_ACCESS_KEY_ID = 'test-access';
process.env.R2_SECRET_ACCESS_KEY = 'test-secret';
process.env.R2_BUCKET = 'test-bucket';
process.env.R2_PUBLIC_URL = 'https://cdn.example.test';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const URI = process.env.MONGODB_URI_TEST;
const skip = URI ? false : 'MONGODB_URI_TEST not set';

describe('Admin MCP (integration)', { skip }, () => {
  let mongoose; let server; let base; let token; let readToken; let adminId; let fullToken; let superToken; const r2Store = new Map();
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
    const superAdmin = await User.create({
      fullName: 'MCP Super', email: `super${uniq().toLowerCase()}@t.test`,
      passwordHash: 'Passw0rdTest', role: 'super_admin', isEmailVerified: true,
    });
    const { API_TOKEN_SCOPES } = await import('../src/models/ApiToken.js');
    fullToken = (await createApiToken({
      name: 'full manager', ownerId: adminId, createdBy: adminId, scopes: [...API_TOKEN_SCOPES],
    })).token;
    superToken = (await createApiToken({
      name: 'super manager', ownerId: superAdmin._id, createdBy: superAdmin._id, scopes: [...API_TOKEN_SCOPES],
    })).token;
    const { setR2ForTests } = await import('../src/utils/r2.js');
    setR2ForTests({
      putObject: async (key, body) => { r2Store.set(key, Buffer.from(body)); },
      getObjectBuffer: async (key) => {
        if (!r2Store.has(key)) { const e = new Error('not found'); e.status = 404; throw e; }
        return { buffer: r2Store.get(key), contentType: 'application/pdf' };
      },
      deleteObject: async (key) => { r2Store.delete(key); },
    });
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
      subjectCode: 'MTH201', sourceName: 'slides.pdf', pageRange: '1-3', idempotencyKey: 'batch-001',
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

  it('uploads, publishes and deletes a book file', async () => {
    const book = await call('testflow_create_book_draft', { code: 'MTH201', title: 'Upload Slides', level: 200, idempotencyKey: 'upload-book-1' }, fullToken);
    const bookId = book.json.result.structuredContent.id;
    const pdf = Buffer.from('%PDF-1.4\n1 0 obj\n<<>>\nendobj\ntrailer\n<<>>\n%%EOF\n');
    const sha256 = crypto.createHash('sha256').update(pdf).digest('hex');

    // Signed upload flow: mint URL, PUT bytes to staging, complete.
    const mint = await call('testflow_create_book_upload', { bookId, fileName: 'slides.pdf' }, fullToken);
    const { uploadKey, uploadUrl } = mint.json.result.structuredContent;
    assert.match(uploadUrl, /X-Amz-Signature=/);
    r2Store.set(uploadKey, pdf);
    const done = await call('testflow_complete_book_upload', { bookId, uploadKey, sha256, sizeBytes: pdf.length, publish: true, idempotencyKey: 'complete-1' }, fullToken);
    assert.equal(done.json.result.isError, false, done.json.result.content[0].text);
    assert.equal(done.json.result.structuredContent.book.published, true);
    assert.equal(done.json.result.structuredContent.hasFile, true);
    assert.equal(r2Store.has(uploadKey), false, 'staging object cleaned up');

    // Base64 upload replaces the file on the published book.
    const again = await call('testflow_upload_book_file_base64', { bookId, fileBase64: pdf.toString('base64'), sha256, idempotencyKey: 'b64-0001' }, fullToken);
    assert.equal(again.json.result.isError, false, again.json.result.content[0].text);

    // Delete needs confirm, then works.
    const noConfirm = await call('testflow_delete_book', { id: bookId, idempotencyKey: 'del-book-0' }, fullToken);
    assert.equal(noConfirm.json.result.isError, true);
    const del = await call('testflow_delete_book', { id: bookId, confirm: true, idempotencyKey: 'del-book-1' }, fullToken);
    assert.equal(del.json.result.structuredContent.deleted, true);
    const gone = await call('testflow_get_library_book', { id: bookId }, fullToken);
    assert.equal(gone.json.result.isError, true);
  });

  it('manages subjects and questions end to end', async () => {
    const code = `PHY${uniq().slice(0, 3)}`;
    const subject = await call('testflow_create_subject', { code, title: 'Physics', level: '100', idempotencyKey: 'subj-full-1' }, fullToken);
    const subjectId = subject.json.result.structuredContent.id;
    assert.equal(subject.json.result.structuredContent.isActive, true);

    const q = await call('testflow_create_question', {
      subject: code, stem: 'Unit of force?', options: ['Newton', 'Joule'], correctIndex: 0,
      explanation: 'Newton.', topic: 'Mechanics', idempotencyKey: 'q-full-1',
    }, fullToken);
    const qId = q.json.result.structuredContent.id;
    const upd = await call('testflow_update_question', { id: qId, isActive: false, idempotencyKey: 'q-full-2' }, fullToken);
    assert.equal(upd.json.result.structuredContent.isActive, false);
    const delQ = await call('testflow_delete_question', { id: qId, confirm: true, idempotencyKey: 'q-full-3' }, fullToken);
    assert.equal(delQ.json.result.structuredContent.deleted, true);

    const delS = await call('testflow_delete_subject', { id: subjectId, confirm: true, idempotencyKey: 'subj-full-2' }, fullToken);
    assert.equal(delS.json.result.structuredContent.deleted, true);
  });

  it('exposes the wider admin surface with role and scope checks', async () => {
    const listed = await rpc('tools/list', {}, fullToken);
    const names = listed.json.result.tools.map((t) => t.name);
    assert.ok(names.length >= 100, `expected 100+ tools, got ${names.length}`);
    for (const name of ['testflow_delete_book', 'testflow_list_students', 'testflow_broadcast_announcement', 'testflow_billing_refund', 'testflow_suspend_organization']) {
      assert.ok(names.includes(name), name);
    }

    const students = await call('testflow_list_students', { query: { page: 1, limit: 5 } }, fullToken);
    assert.equal(students.json.result.isError, false, students.json.result.content[0].text);
    assert.doesNotMatch(students.json.result.content[0].text, /passwordHash/);

    const settings = await call('testflow_get_settings', {}, fullToken);
    assert.equal(settings.json.result.isError, false, settings.json.result.content[0].text);

    // Token creation returns plaintext once; the audit row must not store it.
    const created = await call('testflow_create_api_token', {
      body: { name: 'minted via mcp', scopes: ['library:read'] }, confirm: true, idempotencyKey: 'token-mint-1',
    }, fullToken);
    assert.equal(created.json.result.isError, false, created.json.result.content[0].text);
    const plaintext = created.json.result.structuredContent.token;
    assert.match(plaintext, /^tf_mcp_/);
    const { AdminAction } = await import('../src/models/AdminAction.js');
    const audit = await AdminAction.findOne({ tool: 'testflow_create_api_token' }).lean();
    assert.ok(audit);
    assert.ok(!JSON.stringify(audit.result).includes(plaintext), 'audit must not store token plaintext');

    // delete_user is super-admin only even with the scope.
    const victim = await call('testflow_create_student', {
      body: { fullName: 'Victim', email: `victim${uniq().toLowerCase()}@t.test`, password: 'Passw0rdTest' },
      idempotencyKey: 'victim-1',
    }, fullToken);
    assert.equal(victim.json.result.isError, false, victim.json.result.content[0].text);
    const victimId = victim.json.result.structuredContent.user.id ?? victim.json.result.structuredContent.user._id;
    const refused = await call('testflow_delete_user', { params: { id: String(victimId) }, confirm: true, idempotencyKey: 'del-user-1' }, fullToken);
    assert.equal(refused.json.result.isError, true);
    const deleted = await call('testflow_delete_user', { params: { id: String(victimId) }, confirm: true, idempotencyKey: 'del-user-2' }, superToken);
    assert.equal(deleted.json.result.isError, false, deleted.json.result.content[0].text);
  });
});

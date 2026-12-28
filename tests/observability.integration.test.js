/**
 * Observability batch: events ingestion + admin funnel, deep health,
 * error capture, Paystack fee capture on student purchase settlement.
 * Run only against a DISPOSABLE database:
 *   MONGODB_URI_TEST=mongodb://127.0.0.1:27019/testflow_observability_test \
 *     node --env-file=.env.test --test tests/observability.integration.test.js
 */
process.env.NODE_ENV = 'test';
process.env.ADS_JOBS_ENABLED = 'false';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const URI = process.env.MONGODB_URI_TEST;
const skip = URI ? false : 'MONGODB_URI_TEST not set';

describe('observability batch (integration)', { skip }, () => {
  let mongoose; let server; let base; let M; let signAccessToken; let applyVerifiedPayment;
  const uniq = () => crypto.randomBytes(4).toString('hex');

  const call = async (method, path, { token, body } = {}) => {
    const headers = { 'Content-Type': 'application/json' };
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetch(`${base}${path}`, {
      method, headers, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* csv etc */ }
    return { status: res.status, json, text, headers: res.headers };
  };

  before(async () => {
    mongoose = (await import('mongoose')).default;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    const app = (await import('../src/app.js')).default;
    await new Promise((resolve) => { server = app.listen(0, resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
    M = {
      User: (await import('../src/models/User.js')).User,
      ProductEvent: (await import('../src/models/ProductEvent.js')).ProductEvent,
      ErrorEvent: (await import('../src/models/ErrorEvent.js')).ErrorEvent,
      StudentPurchase: (await import('../src/models/StudentPurchase.js')).StudentPurchase,
    };
    signAccessToken = (await import('../src/services/token.service.js')).signAccessToken;
    applyVerifiedPayment = (await import('../src/services/studentPurchase.service.js')).applyVerifiedPayment;
  });

  after(async () => {
    server?.close();
    await mongoose?.disconnect();
  });

  it('health and deep health answer with release and db status', async () => {
    const health = await call('GET', '/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');
    const deep = await call('GET', '/health/deep');
    assert.equal(deep.status, 200);
    assert.equal(deep.json.db, 'ok');
    assert.ok(deep.headers.get('x-request-id'));
  });

  it('ingests allow-listed client events, drops unknown and PII', async () => {
    const res = await call('POST', '/api/events', {
      body: {
        events: [
          { name: 'page_view', anonymousId: 'anon_test_1', path: '/library?token=x', properties: { email: 'a@b.c', surface: 'home' } },
          { name: 'register_started', anonymousId: 'anon_test_1', path: '/register' },
          { name: 'not_a_real_event', anonymousId: 'anon_test_1' },
          { name: 'page_view' },
        ],
      },
    });
    assert.equal(res.status, 202);
    assert.equal(res.json.accepted, 2);
    const rows = await M.ProductEvent.find({}).lean();
    assert.equal(rows.length, 2);
    assert.equal(rows[0].path, '/library');
    assert.equal(rows[0].properties.email, undefined);
  });

  it('admin funnel counts actors and conversion; non-admin is refused', async () => {
    const admin = await M.User.create({
      fullName: 'Admin', email: `admin${uniq()}@t.test`, passwordHash: 'Passw0rdTest',
      role: 'admin', isEmailVerified: true, memberships: [{ product: 'student', role: 'student' }],
    });
    const student = await M.User.create({
      fullName: 'Student', email: `stu${uniq()}@t.test`, passwordHash: 'Passw0rdTest',
      role: 'student', isEmailVerified: true, memberships: [{ product: 'student', role: 'student' }],
    });
    const adminToken = signAccessToken(admin);
    const studentToken = signAccessToken(student);

    const denied = await call('GET', '/api/admin/command/funnel?days=30', { token: studentToken });
    assert.ok([401, 403].includes(denied.status));

    const res = await call('GET', '/api/admin/command/funnel?days=30', { token: adminToken });
    assert.equal(res.status, 200);
    const steps = Object.fromEntries(res.json.funnel.steps.map((s) => [s.name, s]));
    assert.equal(steps.page_view.actors, 1);
    assert.equal(steps.register_started.actors, 1);
    assert.equal(steps.register_started.conversionFromPrevious, 1);

    const errors = await call('GET', '/api/admin/command/errors', { token: adminToken });
    assert.equal(errors.status, 200);
    assert.equal(errors.json.sentryConfigured, false);
  });

  it('client_error events land in error tracking', async () => {
    await call('POST', '/api/events', {
      body: { events: [{ name: 'client_error', anonymousId: 'anon_test_1', path: '/exam', properties: { errorName: 'TypeError', message: 'boom client' } }] },
    });
    // capture is fire-and-forget; poll for the upsert
    let row = null;
    for (let i = 0; i < 50 && !row; i += 1) {
      row = await M.ErrorEvent.findOne({ source: 'client' }).lean();
      if (!row) await new Promise((resolve) => setTimeout(resolve, 200));
    }
    assert.ok(row);
    assert.equal(row.message, 'boom client');
    assert.ok(row.count >= 1);
  });

  it('student purchase settlement captures the Paystack fee', async () => {
    const user = await M.User.create({
      fullName: 'Buyer', email: `buy${uniq()}@t.test`, passwordHash: 'Passw0rdTest',
      role: 'student', isEmailVerified: true, memberships: [{ product: 'student', role: 'student' }],
    });
    const purchase = await M.StudentPurchase.create({
      reference: `TFS-${uniq()}${uniq()}`,
      user: user._id,
      planKey: 'plus_30d',
      planSnapshot: { name: 'Plus', priceMinor: 50000, currency: 'NGN', durationDays: 30, entitlementKeys: [] },
      amountKobo: 50000,
      currency: 'NGN',
      status: 'initialized',
      provider: 'paystack',
    });
    const settled = await applyVerifiedPayment({
      purchase,
      payment: { status: 'success', amountKobo: 50000, currency: 'NGN', transactionId: '123', channel: 'card', fees: 750 },
    });
    assert.equal(settled.status, 'paid');
    assert.equal(settled.providerFeeKobo, 750);
  });
});

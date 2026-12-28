/**
 * P1 batch 2 guards (audit slices 1-2): webhook ORG- dispatch + signature,
 * payment atomic claims / terminal resurrection / paid-but-not-granted heal,
 * withdrawal double-pay guard, tenant auth + access-code limits and hashing,
 * org session revocation/binding, resume-before-gates, atomic autosave,
 * exam edit side doors, foreign question ids, payout leak, owner-only money,
 * examiner access.
 * Run only against a DISPOSABLE database:
 *   MONGODB_URI_TEST=mongodb://127.0.0.1:27018/testflow_p1batch2_test \
 *     node --env-file=.env.test --test tests/p1Batch2.integration.test.js
 */
process.env.NODE_ENV = 'test';
process.env.ADS_JOBS_ENABLED = 'false';
process.env.CSRF_TOKEN_MODE = 'enforce';
process.env.TRIAL_DISABLED = 'true';
process.env.PAYSTACK_SECRET_KEY = 'sk_test_p1batch2_only';

import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

const URI = process.env.MONGODB_URI_TEST;
const skip = URI ? false : 'MONGODB_URI_TEST not set';
const sign = (raw) => crypto.createHmac('sha512', process.env.PAYSTACK_SECRET_KEY).update(raw).digest('hex');

describe('P1 batch 2 guards (integration)', { skip }, () => {
  let mongoose; let server; let base; let M; let signAccessToken;
  const pw = 'Passw0rdTest';
  const uniq = () => crypto.randomBytes(4).toString('hex');
  let n = 0;

  const call = async (method, path, { token, body, host, cookie, headers } = {}) => {
    n += 1;
    const h = { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.7.${n % 250}.${Math.floor(n / 250)}`, ...headers };
    if (token) h.Authorization = `Bearer ${token}`;
    if (host) h['X-Tenant-Host'] = host;
    if (cookie) h.Cookie = cookie;
    const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* ignore */ }
    return { status: res.status, json, text, setCookie: res.headers.getSetCookie() };
  };

  const jarFrom = (setCookie) => Object.fromEntries(
    setCookie.map((c) => c.split(';')[0].split(/=(.*)/s).slice(0, 2)),
  );
  const cookieHeader = (jar) => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join('; ');

  const mkUser = (over = {}) => M.User.create({
    fullName: 'Test Person', email: `u${uniq()}@t.test`, passwordHash: pw,
    role: 'student', isEmailVerified: true,
    memberships: [{ product: 'student', role: 'student' }],
    ...over,
  });

  const mkOrg = async (over = {}) => {
    const owner = await mkUser({ memberships: [{ product: 'everybody', role: 'organizer' }] });
    const org = await M.Organization.create({
      name: `Academy ${uniq()}`, slug: `acad-${uniq()}`, ownerUser: owner._id,
      payout: { status: 'active', bankCode: '058', accountNumber: '0123456789', accountName: 'Academy', subaccountCode: 'ACCT_test', platformPercent: 5 },
      ...over,
    });
    await M.OrgMembership.create({ organization: org._id, user: owner._id, role: 'owner', status: 'active' });
    const { ensureFreeSubscription } = await import('../src/services/entitlements.js');
    await ensureFreeSubscription(org._id);
    return { owner, org, ownerToken: signAccessToken(owner) };
  };

  const addMember = async (org, role) => {
    const user = await mkUser();
    await M.OrgMembership.create({ organization: org._id, user: user._id, role, status: 'active' });
    return { user, token: signAccessToken(user) };
  };

  const mkExam = async (org, over = {}) => {
    const q = await M.OrgQuestion.create({
      organization: org._id, stem: '2+2?', options: [{ text: '3' }, { text: '4' }], correctIndex: 1,
    });
    const exam = await M.OrgExam.create({
      organization: org._id, title: `Exam ${uniq()}`, durationMinutes: 30,
      questionIds: [q._id], status: 'published', ...over,
    });
    return { exam, q };
  };

  const tenantLogin = async (org, user) => {
    const res = await call('POST', '/api/v1/public/auth/login', {
      host: `${org.slug}.testflow.com.ng`, body: { email: user.email, password: pw },
    });
    assert.equal(res.status, 200, JSON.stringify(res.json));
    return jarFrom(res.setCookie);
  };

  before(async () => {
    mongoose = (await import('mongoose')).default;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    M = {
      User: (await import('../src/models/User.js')).User,
      Organization: (await import('../src/models/Organization.js')).Organization,
      OrgMembership: (await import('../src/models/OrgMembership.js')).OrgMembership,
      OrgExam: (await import('../src/models/OrgExam.js')).OrgExam,
      OrgQuestion: (await import('../src/models/OrgQuestion.js')).OrgQuestion,
      OrgAttempt: (await import('../src/models/OrgAttempt.js')).OrgAttempt,
      OrgPayment: (await import('../src/models/OrgPayment.js')).OrgPayment,
      OrgWithdrawal: (await import('../src/models/OrgWithdrawal.js')).OrgWithdrawal,
      StudentPurchase: (await import('../src/models/StudentPurchase.js')).StudentPurchase,
      StudentEntitlement: (await import('../src/models/StudentEntitlement.js')).StudentEntitlement,
      Subscription: (await import('../src/models/Subscription.js')).Subscription,
      SubscriptionPayment: (await import('../src/models/SubscriptionPayment.js')).SubscriptionPayment,
    };
    await Promise.all(Object.values(mongoose.models).map((mod) => mod.init()));
    const { seedPlans } = await import('../src/scripts/seed-plans.js');
    await seedPlans();
    ({ signAccessToken } = await import('../src/services/token.service.js'));
    const { setOrgPaystackForTests } = await import('../src/services/orgPaystack.service.js');
    setOrgPaystackForTests({
      initialize: async ({ reference }) => ({ reference, authorizationUrl: `https://pay.test/${reference}` }),
      verify: async (reference) => {
        const payment = await M.OrgPayment.findOne({ reference }).lean()
          ?? await M.SubscriptionPayment.findOne({ reference }).lean();
        return { status: 'success', amountKobo: payment?.grossKobo ?? payment?.amountKobo ?? 0, currency: 'NGN', transactionId: `tx_${reference}`, paidAt: new Date() };
      },
      fetch: async (reference) => {
        const payment = await M.SubscriptionPayment.findOne({ reference }).lean();
        return { status: 'success', amountKobo: payment?.amountKobo ?? 0, currency: 'NGN', transactionId: `tx_${reference}`, paidAt: new Date() };
      },
      refund: async () => ({ refundId: 'ref_test', status: 'processed' }),
      verifyWebhookSignature: (raw, sig) => sig === sign(raw),
      parseWebhook: (body) => (body?.event && body?.data?.reference
        ? { type: body.event, reference: body.data.reference, eventId: body.data.id ? String(body.data.id) : null }
        : null),
    });
    const app = (await import('../src/app.js')).default;
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('central webhook dispatches ORG- and rejects unsigned unknown references', async () => {
    const { org } = await mkOrg();
    const student = await mkUser();
    const payment = await M.OrgPayment.create({
      organization: org._id, student: student._id, item: 'exam', reference: `ORG-TEST-${uniq()}`,
      grossKobo: 50000, currency: 'NGN', status: 'failed', failureReason: 'provider_failed',
    });
    const payload = { event: 'charge.success', data: { id: 11, reference: payment.reference, amount: 50000, currency: 'NGN' } };
    const raw = JSON.stringify(payload);
    const res = await fetch(`${base}/api/webhooks/paystack`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sign(raw) }, body: raw,
    });
    const json = await res.json();
    assert.equal(res.status, 200, JSON.stringify(json));
    assert.equal(json.source, 'org_student_payment');
    // Failed row resurrects on verified success.
    assert.equal((await M.OrgPayment.findById(payment._id)).status, 'paid');

    const unknown = JSON.stringify({ event: 'charge.success', data: { id: 12, reference: 'ZZZ-unknown', amount: 1, currency: 'NGN' } });
    const unsigned = await fetch(`${base}/api/webhooks/paystack`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': 'bad' }, body: unknown,
    });
    assert.equal(unsigned.status, 401);
    const signed = await fetch(`${base}/api/webhooks/paystack`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'x-paystack-signature': sign(unknown) }, body: unknown,
    });
    assert.equal(signed.status, 200);
    assert.equal((await signed.json()).ignored, true);
  });

  it('student pass: atomic claim, abandoned resurrection, paid-but-not-granted heal', async () => {
    const { applyVerifiedPayment, healPaidPurchase } = await import('../src/services/studentPurchase.service.js');
    const user = await mkUser();
    const purchase = await M.StudentPurchase.create({
      reference: `TFS-${uniq()}`, user: user._id, planKey: 'pass_30d',
      planSnapshot: { name: 'Plus', priceMinor: 50000, currency: 'NGN', durationDays: 30, entitlementKeys: ['ad_free'] },
      amountKobo: 50000, currency: 'NGN', status: 'abandoned', provider: 'paystack',
    });
    const payment = { status: 'success', amountKobo: 50000, currency: 'NGN', transactionId: 'tx1', paidAt: new Date() };
    const [a, b] = await Promise.all([
      applyVerifiedPayment({ purchase, payment }),
      applyVerifiedPayment({ purchase: await M.StudentPurchase.findById(purchase._id), payment }),
    ]);
    assert.equal(a.status, 'paid');
    assert.equal(b.status, 'paid');
    const rows = await M.StudentEntitlement.find({ user: user._id, key: 'ad_free' });
    assert.equal(rows.length, 1);
    const expiry1 = rows[0].expiresAt.getTime();
    assert.ok(expiry1 - Date.now() < 31 * 24 * 3600 * 1000, 'duration granted once, not stacked twice');

    // Simulate crash after paid: clear stamp + entitlement, heal restores once.
    await M.StudentPurchase.updateOne({ _id: purchase._id }, { $set: { entitlementsGrantedAt: null, grantClaimedAt: null } });
    await M.StudentEntitlement.deleteMany({ user: user._id });
    const healed = await healPaidPurchase(await M.StudentPurchase.findById(purchase._id));
    assert.ok(healed.entitlementsGrantedAt);
    assert.equal(await M.StudentEntitlement.countDocuments({ user: user._id, key: 'ad_free' }), 1);

    // Refunded never resurrects.
    await M.StudentPurchase.updateOne({ _id: purchase._id }, { $set: { status: 'refunded' } });
    const after = await applyVerifiedPayment({ purchase: await M.StudentPurchase.findById(purchase._id), payment });
    assert.equal(after.status, 'refunded');
  });

  it('subscription: abandoned resurrects, failed event does not mask success, activation once', async () => {
    const { org } = await mkOrg();
    const sub = await M.Subscription.findOne({ organization: org._id });
    const payment = await M.SubscriptionPayment.create({
      reference: `SUB-${uniq()}`, organization: org._id, subscription: sub._id,
      kind: 'new', planKey: 'pro', amountKobo: 100000, currency: 'NGN', status: 'abandoned', provider: 'paystack',
    });
    const { handleSubscriptionWebhook } = await import('../src/services/orgSubscription.service.js');
    const failedBody = { event: 'charge.failed', data: { id: 99, reference: payment.reference, amount: 100000, currency: 'NGN' } };
    await handleSubscriptionWebhook(Buffer.from(JSON.stringify(failedBody)), sign(JSON.stringify(failedBody)), failedBody);
    const okBody = { event: 'charge.success', data: { id: 99, reference: payment.reference, amount: 100000, currency: 'NGN', paid_at: new Date().toISOString() } };
    const res = await handleSubscriptionWebhook(Buffer.from(JSON.stringify(okBody)), sign(JSON.stringify(okBody)), okBody);
    assert.equal(res.status, 'paid');
    const after = await M.Subscription.findById(sub._id);
    assert.equal(after.planKey, 'pro');
    assert.equal(after.status, 'active');
    const end1 = after.currentPeriodEnd.getTime();
    const dup = await handleSubscriptionWebhook(Buffer.from(JSON.stringify(okBody)), sign(JSON.stringify(okBody)), okBody);
    assert.equal(dup.duplicate, true);
    assert.equal((await M.Subscription.findById(sub._id)).currentPeriodEnd.getTime(), end1);
  });

  it('withdrawal unknown outcome holds balance; webhook/reconcile settle; mode stays off', async () => {
    const { requestWithdrawal, handleTransferWebhook, reconcileWithdrawals } = await import('../src/services/orgWithdrawal.service.js');
    const { setPayoutModeForTests } = await import('../src/config/payoutMode.js');
    const { setTransferProviderForTests } = await import('../src/services/orgPaystack.service.js');
    const { org, owner } = await mkOrg();
    await M.OrgPayment.create({
      organization: org._id, student: owner._id, item: 'exam', reference: `ORG-W-${uniq()}`,
      grossKobo: 1000000, orgShareKobo: 950000, currency: 'NGN', status: 'paid', settledTo: 'wallet',
    });
    // Mode off by default: refused before anything moves.
    await assert.rejects(() => requestWithdrawal(org._id, owner._id, { amountKobo: 200000 }), /nothing to withdraw/);

    setPayoutModeForTests('wallet');
    try {
      setTransferProviderForTests({
        createRecipient: async () => ({ recipientCode: 'RCP_test' }),
        transfer: async () => { throw new Error('socket timeout'); },
        fetchTransfer: async () => ({ status: 'success', transferCode: 'TRF_test' }),
      });
      await assert.rejects(
        () => requestWithdrawal(org._id, owner._id, { amountKobo: 200000 }),
        (e) => e.code === 'TRANSFER_UNKNOWN',
      );
      const held = await M.OrgWithdrawal.findOne({ organization: org._id });
      assert.equal(held.status, 'processing');
      assert.equal(held.needsReconciliation, true);
      // Balance stays debited: a second withdrawal of the same funds is refused by balance.
      const { getWallet } = await import('../src/services/orgWithdrawal.service.js');
      assert.equal((await getWallet(org._id)).availableKobo, 950000 - 200000);

      const summary = await reconcileWithdrawals();
      assert.equal(summary.success, 1);
      assert.equal((await M.OrgWithdrawal.findById(held._id)).status, 'success');

      // Success webhook settles a locally-failed row.
      const failed = await M.OrgWithdrawal.create({
        organization: org._id, requestedBy: owner._id, reference: `WD-${uniq()}`,
        amountKobo: 100000, feeKobo: 1000, netKobo: 99000, status: 'failed',
      });
      const body = { event: 'transfer.success', data: { reference: failed.reference, transfer_code: 'TRF_2' } };
      const raw = JSON.stringify(body);
      const res = await handleTransferWebhook(Buffer.from(raw), sign(raw), body);
      assert.equal(res.status, 'success');
      assert.equal((await M.OrgWithdrawal.findById(failed._id)).status, 'success');
    } finally {
      setPayoutModeForTests('direct');
      setTransferProviderForTests(null);
    }
  });

  it('payout details leak fix and owner-only money/domain; examiner exam access', async () => {
    const { org, ownerToken } = await mkOrg();
    const admin = await addMember(org, 'admin');
    const examiner = await addMember(org, 'examiner');
    const student = await addMember(org, 'student');

    const asStudent = await call('GET', `/api/v1/everybody/organizations/${org._id}`, { token: student.token });
    assert.equal(asStudent.status, 200);
    assert.ok(!JSON.stringify(asStudent.json).includes('0123456789'));
    assert.equal(asStudent.json.organization.payout.accountNumber, undefined);
    const asAdmin = await call('GET', `/api/v1/everybody/organizations/${org._id}`, { token: admin.token });
    assert.equal(asAdmin.json.organization.payout.accountNumber, '****6789');
    const asOwner = await call('GET', `/api/v1/everybody/organizations/${org._id}`, { token: ownerToken });
    assert.equal(asOwner.json.organization.payout.accountNumber, '0123456789');

    for (const path of ['earnings', 'wallet', 'payments', 'withdrawals']) {
      const res = await call('GET', `/api/v1/everybody/organizations/${org._id}/${path}`, { token: admin.token });
      assert.equal(res.status, 403, `${path} admin should be owner-only`);
    }
    const payoutSave = await call('PUT', `/api/v1/everybody/organizations/${org._id}/payout`, {
      token: admin.token, body: { bankCode: '058', accountNumber: '9999999999' },
    });
    assert.equal(payoutSave.status, 403);
    const domainAdd = await call('POST', `/api/v1/everybody/organizations/${org._id}/domains`, {
      token: admin.token, body: { hostname: 'school.example.com', type: 'custom' },
    });
    assert.equal(domainAdd.status, 403);

    // Examiner can work exams, not students/money.
    const exams = await call('GET', `/api/v1/everybody/organizations/${org._id}/exams`, { token: examiner.token });
    assert.equal(exams.status, 200, JSON.stringify(exams.json));
    const created = await call('POST', `/api/v1/everybody/organizations/${org._id}/exams`, {
      token: examiner.token, body: { title: 'Examiner paper', durationMinutes: 20 },
    });
    assert.equal(created.status, 201, JSON.stringify(created.json));
    const students = await call('GET', `/api/v1/everybody/organizations/${org._id}/students`, { token: examiner.token });
    assert.equal(students.status, 403);
  });

  it('foreign/duplicate question ids rejected; side doors locked after sitting', async () => {
    const { org, ownerToken } = await mkOrg();
    const other = await mkOrg();
    const foreign = await M.OrgQuestion.create({
      organization: other.org._id, stem: 'Foreign?', options: [{ text: 'a' }, { text: 'b' }], correctIndex: 0,
    });
    const badCreate = await call('POST', `/api/v1/everybody/organizations/${org._id}/exams`, {
      token: ownerToken, body: { title: 'Bad ids', durationMinutes: 10, questionIds: [String(foreign._id)] },
    });
    assert.equal(badCreate.status, 422, JSON.stringify(badCreate.json));

    const { exam, q } = await mkExam(org);
    const student = await addMember(org, 'student');
    const jar = await tenantLogin(org, student.user);
    const start = await call('POST', `/api/v1/public/exams/${exam._id}/start`, {
      host: `${org.slug}.testflow.com.ng`, cookie: cookieHeader(jar),
      headers: { 'X-CSRF-Token': jar.tfo_csrf }, body: {},
    });
    assert.equal(start.status, 201, JSON.stringify(start.json));

    // Side doors: add question into sat exam, edit its question, change price.
    const addQ = await call('POST', `/api/v1/everybody/organizations/${org._id}/questions`, {
      token: ownerToken,
      body: { stem: 'Late?', options: ['a', 'b'], correctIndex: 0, examId: String(exam._id) },
    });
    assert.equal(addQ.status, 409, JSON.stringify(addQ.json));
    const editQ = await call('PATCH', `/api/v1/everybody/organizations/${org._id}/questions/${q._id}`, {
      token: ownerToken, body: { correctIndex: 0 },
    });
    assert.equal(editQ.status, 409, JSON.stringify(editQ.json));
    const price = await call('PATCH', `/api/v1/everybody/organizations/${org._id}/exams/${exam._id}`, {
      token: ownerToken, body: { priceMinor: 1000 },
    });
    assert.equal(price.status, 409, JSON.stringify(price.json));
    // Unchanged resend still saves.
    const title = await call('PATCH', `/api/v1/everybody/organizations/${org._id}/exams/${exam._id}`, {
      token: ownerToken, body: { title: 'Renamed', durationMinutes: 30, questionIds: [String(q._id)] },
    });
    assert.equal(title.status, 200, JSON.stringify(title.json));
  });

  it('resume before gates, atomic autosave, access code hashed + throttled', async () => {
    const { org, ownerToken } = await mkOrg();
    const { exam } = await mkExam(org, { access: 'code' });
    // Set code through the console: stored hashed, never returned.
    const setCode = await call('PATCH', `/api/v1/everybody/organizations/${org._id}/exams/${exam._id}`, {
      token: ownerToken, body: { accessCode: 'Secret42' },
    });
    assert.equal(setCode.status, 200, JSON.stringify(setCode.json));
    assert.equal(setCode.json.exam.accessCode, '');
    assert.equal(setCode.json.exam.hasAccessCode, true);
    const raw = await M.OrgExam.collection.findOne({ _id: exam._id });
    assert.ok(raw.accessCodeHash);
    assert.ok(!JSON.stringify(raw).includes('Secret42'));

    const student = await addMember(org, 'student');
    const jar = await tenantLogin(org, student.user);
    const host = `${org.slug}.testflow.com.ng`;
    const start = await call('POST', `/api/v1/public/exams/${exam._id}/start`, {
      host, cookie: cookieHeader(jar), headers: { 'X-CSRF-Token': jar.tfo_csrf },
      body: { accessCode: 'secret42' },
    });
    assert.equal(start.status, 201, JSON.stringify(start.json));
    const attemptId = start.json.attempt.id;
    const questionId = start.json.attempt.questions[0].id;

    // Resume without the code (refresh) returns the same paper.
    const resume = await call('POST', `/api/v1/public/exams/${exam._id}/start`, {
      host, cookie: cookieHeader(jar), headers: { 'X-CSRF-Token': jar.tfo_csrf }, body: {},
    });
    assert.equal(resume.status, 201, JSON.stringify(resume.json));
    assert.equal(resume.json.attempt.id, attemptId);

    // Autosave then submit; save after submit is refused.
    const save = await call('PATCH', `/api/v1/public/attempts/${attemptId}/answers`, {
      host, cookie: cookieHeader(jar), headers: { 'X-CSRF-Token': jar.tfo_csrf },
      body: { questionId, selectedIndex: 1 },
    });
    assert.equal(save.status, 200, JSON.stringify(save.json));
    const submit = await call('POST', `/api/v1/public/attempts/${attemptId}/submit`, {
      host, cookie: cookieHeader(jar), headers: { 'X-CSRF-Token': jar.tfo_csrf }, body: {},
    });
    assert.equal(submit.status, 200, JSON.stringify(submit.json));
    assert.equal(submit.json.result.scorePercent, 100);
    const lateSave = await call('PATCH', `/api/v1/public/attempts/${attemptId}/answers`, {
      host, cookie: cookieHeader(jar), headers: { 'X-CSRF-Token': jar.tfo_csrf },
      body: { questionId, selectedIndex: 0 },
    });
    assert.equal(lateSave.status, 409);
  });

  it('org session bound to org, revoked by password change, refresh checks membership', async () => {
    const a = await mkOrg();
    const b = await mkOrg();
    const student = await addMember(a.org, 'student');
    const jar = await tenantLogin(a.org, student.user);
    // Same cookie on another tenant is rejected.
    const cross = await call('GET', '/api/v1/public/auth/me', {
      host: `${b.org.slug}.testflow.com.ng`, cookie: cookieHeader(jar),
    });
    assert.equal(cross.status, 401);
    // Refresh works while a member.
    const refresh = await call('POST', '/api/v1/public/auth/refresh', {
      host: `${a.org.slug}.testflow.com.ng`, cookie: cookieHeader(jar),
      headers: { 'X-CSRF-Token': jar.tfo_csrf }, body: {},
    });
    assert.equal(refresh.status, 200, JSON.stringify(refresh.json));
    const jar2 = { ...jar, ...jarFrom(refresh.setCookie) };
    // Removed member cannot refresh.
    await M.OrgMembership.updateOne({ organization: a.org._id, user: student.user._id }, { $set: { status: 'removed' } });
    const refreshRemoved = await call('POST', '/api/v1/public/auth/refresh', {
      host: `${a.org.slug}.testflow.com.ng`, cookie: cookieHeader(jar2),
      headers: { 'X-CSRF-Token': jar2.tfo_csrf }, body: {},
    });
    assert.equal(refreshRemoved.status, 403);
    await M.OrgMembership.updateOne({ organization: a.org._id, user: student.user._id }, { $set: { status: 'active' } });
    // Password change revokes org sessions.
    const { changePassword } = await import('../src/services/auth.service.js');
    await changePassword(student.user._id, { currentPassword: pw, newPassword: 'NewPassw0rd1' });
    const me = await call('GET', '/api/v1/public/auth/me', {
      host: `${a.org.slug}.testflow.com.ng`, cookie: cookieHeader(jar2),
    });
    assert.equal(me.status, 401);
  });

  it('tenant login is rate limited per IP+email', async () => {
    const { org } = await mkOrg();
    const student = await addMember(org, 'student');
    let last;
    for (let i = 0; i < 12; i += 1) {
      last = await fetch(`${base}/api/v1/public/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Tenant-Host': `${org.slug}.testflow.com.ng`, 'X-Forwarded-For': '10.99.99.99' },
        body: JSON.stringify({ email: student.user.email, password: 'wrong-password' }),
      });
    }
    assert.equal(last.status, 429);
  });

  it('CORS: https subdomains only', async () => {
    const { isAllowedOrigin } = await import('../src/utils/origins.js');
    assert.equal(isAllowedOrigin('https://tedu.testflow.com.ng'), true);
    assert.equal(isAllowedOrigin('http://tedu.testflow.com.ng'), false);
    assert.equal(isAllowedOrigin('https://evil.example.com'), false);
  });
});

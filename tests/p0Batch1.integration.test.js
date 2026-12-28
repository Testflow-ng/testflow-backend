/**
 * P0 batch 1 guards (complete audit Top 20 #1-4, #7, #15).
 * Run only when MONGODB_URI_TEST points at a DISPOSABLE database (it is dropped):
 *   MONGODB_URI_TEST=mongodb://127.0.0.1:27018/testflow_p0batch1_test \
 *     node --env-file=.env.test --test tests/p0Batch1.integration.test.js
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

describe('P0 batch 1 guards (integration)', { skip }, () => {
  let mongoose; let server; let base; let M; let tokens;
  const pw = 'Passw0rdTest';
  const uniq = () => crypto.randomBytes(4).toString('hex');
  let n = 0;

  const call = async (method, path, { token, body, host, cookie } = {}) => {
    n += 1;
    const h = { 'Content-Type': 'application/json', 'X-Forwarded-For': `10.9.${n % 250}.${Math.floor(n / 250)}` };
    if (token) h.Authorization = `Bearer ${token}`;
    if (host) h['X-Tenant-Host'] = host;
    if (cookie) h.Cookie = cookie;
    const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* csv */ }
    return { status: res.status, json, text, setCookie: res.headers.getSetCookie() };
  };

  const mkUser = (over = {}) => M.User.create({
    fullName: 'Test Person', email: `u${uniq()}@t.test`, passwordHash: pw,
    role: 'student', isEmailVerified: true,
    memberships: [{ product: 'student', role: 'student' }],
    ...over,
  });

  const mkOrg = async (over = {}) => {
    const owner = await mkUser({ memberships: [{ product: 'everybody', role: 'organizer' }] });
    const org = await M.Organization.create({ name: `Academy ${uniq()}`, slug: `acad-${uniq()}`, ownerUser: owner._id, ...over });
    await M.OrgMembership.create({ organization: org._id, user: owner._id, role: 'owner', status: 'active' });
    return { owner, org };
  };

  before(async () => {
    mongoose = (await import('mongoose')).default;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();
    M = {
      User: (await import('../src/models/User.js')).User,
      Organization: (await import('../src/models/Organization.js')).Organization,
      OrgMembership: (await import('../src/models/OrgMembership.js')).OrgMembership,
      OrgInvitation: (await import('../src/models/OrgInvitation.js')).OrgInvitation,
      OrgDomain: (await import('../src/models/OrgDomain.js')).OrgDomain,
      Subscription: (await import('../src/models/Subscription.js')).Subscription,
      Subject: (await import('../src/models/Subject.js')).Subject,
      Question: (await import('../src/models/Question.js')).Question,
    };
    await Promise.all(Object.values(mongoose.models).map((mod) => mod.init()));
    const { signAccessToken } = await import('../src/services/token.service.js');
    const superAdmin = await mkUser({ email: 'super@t.test', role: 'super_admin', memberships: [] });
    const super2 = await mkUser({ email: 'super2@t.test', role: 'super_admin', memberships: [] });
    const admin = await mkUser({ email: 'admin@t.test', role: 'admin', memberships: [] });
    const admin2 = await mkUser({ email: 'admin2@t.test', role: 'admin', memberships: [] });
    const student = await mkUser({ email: 'student@t.test' });
    tokens = {
      superAdmin, super2, admin, admin2, student,
      superToken: signAccessToken(superAdmin), adminToken: signAccessToken(admin),
      studentToken: signAccessToken(student),
    };
    const app = (await import('../src/app.js')).default;
    await new Promise((r) => { server = app.listen(0, r); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    await mongoose.connection.dropDatabase();
    await mongoose.disconnect();
  });

  it('admin cannot reset admin/super_admin passwords; super_admin cannot reset another super_admin', async () => {
    for (const target of [tokens.superAdmin, tokens.admin2]) {
      const res = await call('PATCH', `/api/admin/students/${target._id}/reset-password`, { token: tokens.adminToken, body: { password: 'NewPassw0rd1' } });
      assert.equal(res.status, 403, JSON.stringify(res.json));
    }
    const other = await call('PATCH', `/api/admin/students/${tokens.super2._id}/reset-password`, { token: tokens.superToken, body: { password: 'NewPassw0rd1' } });
    assert.equal(other.status, 403, JSON.stringify(other.json));
    const short = await call('PATCH', `/api/admin/students/${tokens.student._id}/reset-password`, { token: tokens.adminToken, body: { password: 'x' } });
    assert.equal(short.status, 422, JSON.stringify(short.json));
    const ok = await call('PATCH', `/api/admin/students/${tokens.student._id}/reset-password`, { token: tokens.adminToken, body: { password: 'NewPassw0rd1' } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
  });

  it('settings/prices/bank are super_admin only and validated', async () => {
    const denied = await call('PATCH', '/api/admin/settings', { token: tokens.adminToken, body: { paymentAccountNumber: '999', platformPercent: 0 } });
    assert.equal(denied.status, 403, JSON.stringify(denied.json));
    const badPrice = await call('PATCH', '/api/admin/settings', { token: tokens.superToken, body: { studentPlans: [{ key: 'pass_30d', name: 'Plus', priceMinor: -5, durationDays: 30 }] } });
    assert.equal(badPrice.status, 422, JSON.stringify(badPrice.json));
    const unknown = await call('PATCH', '/api/admin/settings', { token: tokens.superToken, body: { evilField: true } });
    assert.equal(unknown.status, 422, JSON.stringify(unknown.json));
    const ok = await call('PATCH', '/api/admin/settings', { token: tokens.superToken, body: { isLibraryOpen: true } });
    assert.equal(ok.status, 200, JSON.stringify(ok.json));
  });

  it('suspend is a real control: sessions, login and refresh die; unsuspend restores login', async () => {
    const victim = await mkUser({ email: `victim${uniq()}@t.test` });
    const { signAccessToken } = await import('../src/services/token.service.js');
    const liveToken = signAccessToken(victim);
    assert.equal((await call('GET', '/api/auth/me', { token: liveToken })).status, 200);

    const suspended = await call('PATCH', `/api/admin/students/${victim._id}/toggle-status`, { token: tokens.adminToken, body: {} });
    assert.equal(suspended.status, 200, JSON.stringify(suspended.json));
    assert.equal(suspended.json.user.status, 'suspended');
    assert.equal((await M.User.findById(victim._id)).isEmailVerified, true, 'email flag untouched');

    assert.ok([401, 403].includes((await call('GET', '/api/auth/me', { token: liveToken })).status), 'live session dies');
    const login = await call('POST', '/api/auth/login', { body: { email: victim.email, password: pw } });
    assert.equal(login.status, 403, JSON.stringify(login.json));
    assert.equal(login.json.error.code, 'ACCOUNT_SUSPENDED');

    // A normal admin cannot suspend staff; a super_admin cannot suspend a super_admin.
    assert.equal((await call('PATCH', `/api/admin/students/${tokens.admin2._id}/toggle-status`, { token: tokens.adminToken, body: {} })).status, 403);
    assert.equal((await call('PATCH', `/api/admin/students/${tokens.super2._id}/toggle-status`, { token: tokens.superToken, body: {} })).status, 403);

    const back = await call('PATCH', `/api/admin/students/${victim._id}/toggle-status`, { token: tokens.adminToken, body: {} });
    assert.equal(back.json.user.status, 'active');
    assert.equal((await call('POST', '/api/auth/login', { body: { email: victim.email, password: pw } })).status, 200);
  });

  it('paid entitlements respect period end (grace bounded) and lifecycle expires them', async () => {
    const { entitlementsFor, subscriptionWritable } = await import('../src/services/entitlements.js');
    const { org } = await mkOrg();
    const snapshot = { priceMinor: 700000, currency: 'NGN', entitlements: { paidExams: true, liveCbt: true, maxStudents: 500 } };
    const sub = await M.Subscription.create({
      organization: org._id, planKey: 'studio', status: 'active', provider: 'paystack',
      currentPeriodStart: new Date(Date.now() - 40 * 86400000),
      currentPeriodEnd: new Date(Date.now() - 10 * 86400000), // ended 10 days ago: past 7-day grace
      planSnapshot: snapshot,
    });
    const ent = await entitlementsFor(org._id);
    assert.equal(ent.planKey, 'free', JSON.stringify(ent));
    assert.equal(ent.paidExams, false);
    // Free fallback stays writable for Free work; paid features gate on entitlements.
    assert.equal(await subscriptionWritable(org._id), true);
    const { requireFeature } = await import('../src/services/entitlements.js');
    await assert.rejects(() => requireFeature(org._id, 'paid_exams'), (e) => e.statusCode === 402);

    const { runSubscriptionLifecycle } = await import('../src/services/subscriptionLifecycle.service.js');
    await runSubscriptionLifecycle();
    assert.equal((await M.Subscription.findById(sub._id)).status, 'expired');
    // Idempotent second run.
    await runSubscriptionLifecycle();
    assert.equal((await M.Subscription.findById(sub._id)).status, 'expired');

    // Inside grace (ended yesterday): paid plan still resolves as past_due.
    const { org: org2 } = await mkOrg();
    await M.Subscription.create({
      organization: org2._id, planKey: 'studio', status: 'active', provider: 'paystack',
      currentPeriodEnd: new Date(Date.now() - 86400000), planSnapshot: snapshot,
    });
    const grace = await entitlementsFor(org2._id);
    assert.equal(grace.planKey, 'studio');
    assert.equal(grace.subscriptionStatus, 'past_due');
  });

  it('tenant join is invite/approval only; removed stays removed; cap enforced', async () => {
    const { org } = await mkOrg();
    const host = `${org.slug}.testflow.com.ng`;

    // Walk-in register and login are refused, and no account/membership is created.
    const walkEmail = `walk${uniq()}@t.test`;
    const reg = await call('POST', '/api/v1/public/auth/register', { host, body: { fullName: 'Walk In', email: walkEmail, password: pw } });
    assert.equal(reg.status, 403, JSON.stringify(reg.json));
    assert.equal(reg.json.error.code, 'INVITE_REQUIRED');
    assert.equal(await M.User.countDocuments({ email: walkEmail }), 0);

    const outsider = await mkUser();
    const login = await call('POST', '/api/v1/public/auth/login', { host, body: { email: outsider.email, password: pw } });
    assert.equal(login.status, 403, JSON.stringify(login.json));
    assert.equal(await M.OrgMembership.countDocuments({ organization: org._id, user: outsider._id }), 0);

    // Invited by email: login activates the membership once.
    await M.OrgInvitation.create({
      organization: org._id, email: outsider.email, role: 'student',
      tokenHash: crypto.createHash('sha256').update(uniq()).digest('hex'),
      expiresAt: new Date(Date.now() + 86400000), invitedBy: org.ownerUser,
    });
    assert.equal((await call('POST', '/api/v1/public/auth/login', { host, body: { email: outsider.email, password: pw } })).status, 200);
    assert.equal((await M.OrgMembership.findOne({ organization: org._id, user: outsider._id })).status, 'active');

    // Removed stays removed on login and register.
    await M.OrgMembership.updateOne({ organization: org._id, user: outsider._id }, { $set: { status: 'removed' } });
    const again = await call('POST', '/api/v1/public/auth/login', { host, body: { email: outsider.email, password: pw } });
    assert.equal(again.status, 403, JSON.stringify(again.json));
    assert.equal((await M.OrgMembership.findOne({ organization: org._id, user: outsider._id })).status, 'removed');

    // Cap: studio snapshot holds 1 student, already full, invited second is refused.
    const { org: capped } = await mkOrg();
    await M.Subscription.create({
      organization: capped._id, planKey: 'studio', status: 'active', provider: 'paystack',
      currentPeriodEnd: new Date(Date.now() + 86400000),
      planSnapshot: { priceMinor: 1, currency: 'NGN', entitlements: { maxStudents: 1 } },
    });
    const first = await mkUser();
    await M.OrgMembership.create({ organization: capped._id, user: first._id, role: 'student', status: 'active' });
    const second = await mkUser();
    await M.OrgInvitation.create({
      organization: capped._id, email: second.email, role: 'student',
      tokenHash: crypto.createHash('sha256').update(uniq()).digest('hex'),
      expiresAt: new Date(Date.now() + 86400000), invitedBy: capped.ownerUser,
    });
    const cappedLogin = await call('POST', '/api/v1/public/auth/login', { host: `${capped.slug}.testflow.com.ng`, body: { email: second.email, password: pw } });
    assert.equal(cappedLogin.status, 402, JSON.stringify(cappedLogin.json));
  });

  it('domain resolution is verified+active only; slug namespace cannot be claimed', async () => {
    const { findSiteByHostname } = await import('../src/services/orgSite.service.js');
    const { addDomain, checkSubdomain } = await import('../src/services/orgDomain.service.js');
    const { org } = await mkOrg();
    const { org: other } = await mkOrg();

    await M.OrgDomain.create({ organization: org._id, hostname: 'pending.example.com', type: 'custom', status: 'pending' });
    assert.equal(await findSiteByHostname('pending.example.com'), null);
    await M.OrgDomain.create({ organization: org._id, hostname: 'failed.example.com', type: 'custom', status: 'failed', verifiedAt: new Date() });
    assert.equal(await findSiteByHostname('failed.example.com'), null);
    await M.OrgDomain.create({ organization: org._id, hostname: 'unverified.example.com', type: 'custom', status: 'active' });
    assert.equal(await findSiteByHostname('unverified.example.com'), null, 'active without verification must not resolve');
    await M.OrgDomain.create({ organization: org._id, hostname: 'live.example.com', type: 'custom', status: 'active', verifiedAt: new Date() });
    assert.equal(String((await findSiteByHostname('live.example.com.')).org._id), String(org._id));

    // Another org cannot claim this org's slug as its subdomain, nor platform hosts as custom.
    assert.equal((await checkSubdomain(org.slug, other._id)).available, false);
    await assert.rejects(() => addDomain(other, { type: 'subdomain', hostname: `${org.slug}.testflow.com.ng` }), (e) => e.statusCode === 409);
    await assert.rejects(() => addDomain(other, { type: 'custom', hostname: 'www.testflow.com.ng' }), (e) => e.statusCode === 422);
    await assert.rejects(() => addDomain(other, { type: 'custom', hostname: 'testflow.com.ng' }), (e) => e.statusCode === 422);
  });

  it('platform sampling serves published questions only', async () => {
    const subject = await M.Subject.create({ code: `P0${uniq().slice(0, 4).toUpperCase()}`, title: 'P0 Subject', level: '100', isActive: true });
    const mkQ = (status, stem) => M.Question.create({
      subject: subject._id, stem, options: ['a', 'b'], correctIndex: 0, isActive: true, status,
    });
    await mkQ('published', 'published stem');
    await mkQ('draft', 'draft stem');
    await mkQ('in_review', 'review stem');
    await mkQ('rejected', 'rejected stem');
    const { startSession } = await import('../src/services/examSession.service.js');
    const student = await mkUser();
    const view = await startSession(student._id, { subject: subject.code, questionCount: 10 });
    const stems = (view.questions ?? view.items ?? []).map((q) => q.stem);
    assert.deepEqual(stems, ['published stem'], JSON.stringify(view).slice(0, 400));
  });
});

/**
 * Admin command centre — database-backed tests. Run only when MONGODB_URI_TEST
 * points at a DISPOSABLE database (it is dropped):
 *   MONGODB_URI_TEST=mongodb://127.0.0.1:27019/testflow_admin_command_test \
 *     node --test tests/adminCommand.integration.test.js
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";

const URI = process.env.MONGODB_URI_TEST;
const skip = URI ? false : "MONGODB_URI_TEST not set";

process.env.NODE_ENV = "test";
process.env.ADS_JOBS_ENABLED = "false";

describe("Admin command centre (integration)", { skip }, () => {
  let mongoose;
  let server;
  let base;
  let adminToken;
  let studentToken;
  let ids = {};

  const call = async (path, token = adminToken) => {
    const res = await fetch(`${base}/api/admin/command${path}`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      /* CSV */
    }
    return { status: res.status, json, text, headers: res.headers };
  };

  before(async () => {
    mongoose = (await import("mongoose")).default;
    await mongoose.connect(URI);
    await mongoose.connection.dropDatabase();

    const { User } = await import("../src/models/User.js");
    const { Organization } = await import("../src/models/Organization.js");
    const { OrgMembership } = await import("../src/models/OrgMembership.js");
    const { OrgDomain } = await import("../src/models/OrgDomain.js");
    const { OrgExam } = await import("../src/models/OrgExam.js");
    const { OrgAttempt } = await import("../src/models/OrgAttempt.js");
    const { ExamSession } = await import("../src/models/ExamSession.js");
    const { Subject } = await import("../src/models/Subject.js");
    const { Book } = await import("../src/models/Book.js");
    const { StudentPurchase } =
      await import("../src/models/StudentPurchase.js");
    const { StudentEntitlement } =
      await import("../src/models/StudentEntitlement.js");
    const { Subscription } = await import("../src/models/Subscription.js");
    const { SubscriptionPayment } =
      await import("../src/models/SubscriptionPayment.js");
    const { PlanDefinition } = await import("../src/models/PlanDefinition.js");
    const { OrgPayment } = await import("../src/models/OrgPayment.js");
    const { OrgWithdrawal } = await import("../src/models/OrgWithdrawal.js");
    const { AdPayment } = await import("../src/models/AdPayment.js");
    const { AuditLog } = await import("../src/models/AuditLog.js");
    const { AdminAction } = await import("../src/models/AdminAction.js");
    const { JobRun } = await import("../src/models/JobRun.js");
    const { signAccessToken } =
      await import("../src/services/token.service.js");

    const now = new Date();
    const hoursAgo = (h) => new Date(now.getTime() - h * 3600 * 1000);

    const mkUser = (over) =>
      User.create({
        fullName: "Test Person",
        email: `${Math.random().toString(36).slice(2)}@t.test`,
        passwordHash: "Passw0rdTest",
        memberships: [{ product: "student", role: "student", joinedAt: now }],
        lastActiveAt: hoursAgo(2),
        ...over,
      });

    const admin = await mkUser({
      fullName: "Ada Admin",
      email: "admin@t.test",
      role: "admin",
      memberships: [],
    });
    const individual = await mkUser({
      fullName: "Indi Student",
      email: "indi@t.test",
    });
    const orgStudent = await mkUser({
      fullName: "Org Student",
      email: "orgstudent@t.test",
    });
    const owner = await mkUser({
      fullName: "Ola Owner",
      email: "owner@t.test",
      memberships: [{ product: "everybody", role: "organizer", joinedAt: now }],
    });
    const advertiser = await mkUser({
      fullName: "Ads Person",
      email: "ads@t.test",
      memberships: [{ product: "ads", role: "advertiser", joinedAt: now }],
    });

    const org = await Organization.create({
      name: "Bright Academy",
      slug: "bright-academy",
      ownerUser: owner._id,
      contactEmail: "hello@bright.test",
      payout: {
        bankCode: "058",
        accountNumber: "0123456789",
        accountName: "Bright Academy",
        status: "active",
        subaccountCode: "ACCT_secretcode",
        platformPercent: 5,
      },
    });
    await OrgMembership.create([
      {
        organization: org._id,
        user: owner._id,
        role: "owner",
        status: "active",
      },
      {
        organization: org._id,
        user: orgStudent._id,
        role: "student",
        status: "active",
      },
    ]);
    await OrgDomain.create({
      organization: org._id,
      hostname: "bright.test",
      type: "custom",
      status: "active",
      isPrimary: true,
      verifiedAt: now,
      verification: { token: "dns-secret-token", method: "dns", failures: 0 },
    });

    await PlanDefinition.create([
      { key: "free", name: "Free", priceMinor: 0, sortOrder: 0 },
      { key: "pro", name: "Pro", priceMinor: 700000, sortOrder: 1 },
      { key: "studio", name: "Studio", priceMinor: 2000000, sortOrder: 2 },
    ]);
    const sub = await Subscription.create({
      organization: org._id,
      planKey: "pro",
      status: "active",
      currentPeriodStart: hoursAgo(24),
      currentPeriodEnd: new Date(now.getTime() + 10 * 24 * 3600 * 1000),
      planSnapshot: { priceMinor: 700000, currency: "NGN", entitlements: {} },
    });
    // A stale Free row beside the paid one: current plan must still be Pro.
    await Subscription.create({
      organization: org._id,
      planKey: "free",
      status: "active",
      currentPeriodEnd: null,
      planSnapshot: { priceMinor: 0, currency: "NGN", entitlements: {} },
    });

    const exam = await OrgExam.create({
      organization: org._id,
      title: "Maths Mock",
      durationMinutes: 60,
      status: "published",
      priceMinor: 100000,
      createdBy: owner._id,
    });
    await OrgAttempt.create({
      organization: org._id,
      exam: exam._id,
      student: orgStudent._id,
      status: "submitted",
      scorePercent: 80,
      startedAt: hoursAgo(3),
      endsAt: hoursAgo(2),
      submittedAt: hoursAgo(2),
    });

    const subject = await Subject.create({
      code: "MTH201",
      title: "Maths",
      level: "200",
    });
    await ExamSession.create({
      student: individual._id,
      subject: subject._id,
      subjectCode: "MTH201",
      status: "submitted",
      durationMinutes: 30,
      startedAt: hoursAgo(5),
      expiresAt: hoursAgo(4),
      submittedAt: hoursAgo(4),
      questions: [],
      totalQuestions: 10,
      correctCount: 7,
      score: 70,
    });
    await Book.create({
      code: "MTH201",
      title: "Maths Slides",
      level: 200,
      semester: "first",
      pages: 10,
      published: true,
      downloadCount: 4,
      viewCount: 9,
    });

    // Finance: one paid + one pending + one refunded across the streams.
    await StudentPurchase.create([
      {
        reference: "TFS-paid1",
        user: individual._id,
        planKey: "plus",
        planSnapshot: {
          name: "Plus",
          priceMinor: 50000,
          currency: "NGN",
          durationDays: 30,
        },
        amountKobo: 50000,
        status: "paid",
        paidAt: hoursAgo(6),
        authorizationUrl: "https://pay.example/secret-link",
      },
      {
        reference: "TFS-pending1",
        user: individual._id,
        planKey: "plus",
        planSnapshot: {
          name: "Plus",
          priceMinor: 50000,
          currency: "NGN",
          durationDays: 30,
        },
        amountKobo: 50000,
        status: "initialized",
      },
      {
        reference: "TFS-refunded1",
        user: individual._id,
        planKey: "plus",
        planSnapshot: {
          name: "Plus",
          priceMinor: 50000,
          currency: "NGN",
          durationDays: 30,
        },
        amountKobo: 50000,
        status: "refunded",
        paidAt: hoursAgo(72),
        refundedAt: hoursAgo(24),
      },
    ]);
    await SubscriptionPayment.create({
      reference: "SUB-paid1",
      organization: org._id,
      subscription: sub._id,
      kind: "new",
      planKey: "pro",
      amountKobo: 700000,
      status: "paid",
      paidAt: hoursAgo(24),
    });
    await OrgPayment.create({
      organization: org._id,
      student: orgStudent._id,
      item: "exam",
      itemRef: exam._id,
      itemTitle: "Maths Mock",
      reference: "ORG-paid1",
      grossKobo: 100000,
      platformFeeKobo: 5000,
      orgShareKobo: 95000,
      status: "paid",
      paidAt: hoursAgo(3),
    });
    await AdPayment.create({
      reference: "AD-paid1",
      advertiser: advertiser._id,
      items: [
        {
          campaign: new mongoose.Types.ObjectId(),
          days: 2,
          amountKobo: 200000,
        },
      ],
      amountKobo: 200000,
      provider: "paystack",
      status: "paid",
      paidAt: hoursAgo(8),
    });
    await OrgWithdrawal.create({
      organization: org._id,
      requestedBy: owner._id,
      reference: "WD-1",
      amountKobo: 90000,
      feeKobo: 2500,
      netKobo: 87500,
      status: "success",
      bankCode: "058",
      accountNumber: "0123456789",
      accountName: "Bright Academy",
      completedAt: hoursAgo(1),
    });
    await StudentEntitlement.create({
      user: individual._id,
      key: "library",
      active: true,
      source: "purchase",
      planKey: "plus",
      startsAt: hoursAgo(6),
      expiresAt: new Date(now.getTime() + 30 * 24 * 3600 * 1000),
    });

    await AuditLog.create({
      actor: admin._id,
      action: "PROMOTE_ADMIN",
      targetType: "User",
      targetId: individual._id,
      metadata: { secretNote: "do-not-leak" },
      ip: "1.2.3.4",
    });
    await AdminAction.create({
      actor: admin._id,
      tool: "testflow_update_question",
      action: "update",
      targetType: "Question",
      targetId: String(subject._id),
      idempotencyKey: "key-1",
      before: { stem: "before-secret" },
      after: { stem: "after-secret" },
    });
    await JobRun.create({
      job: "ads-lifecycle",
      startedAt: hoursAgo(1),
      finishedAt: hoursAgo(1),
      status: "succeeded",
      counts: { expired: 2 },
      failures: [],
    });

    // allSettled: OrgDomain's pre-existing partial index uses $ne, which MongoDB
    // rejects in partialFilterExpression, so that one index never builds.
    await Promise.allSettled(
      Object.values(mongoose.models).map((m) => m.init()),
    );

    ids = {
      org: String(org._id),
      individual: String(individual._id),
      admin: String(admin._id),
    };
    adminToken = signAccessToken(admin, null);
    studentToken = signAccessToken(individual, "student");

    const app = (await import("../src/app.js")).default;
    await new Promise((r) => {
      server = app.listen(0, r);
    });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  after(async () => {
    if (server) await new Promise((r) => server.close(r));
    if (mongoose) {
      await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  });

  it("rejects anonymous and non-admin callers on every endpoint", async () => {
    for (const path of ["/overview", "/finance", "/users", "/system"]) {
      assert.equal((await call(path, null)).status, 401, path);
      assert.equal((await call(path, studentToken)).status, 403, path);
    }
  });

  it("overview separates individual from org-associated users and labels activity", async () => {
    const { status, json } = await call("/overview");
    assert.equal(status, 200);
    const u = json.data.users;
    assert.equal(u.total, 5);
    assert.equal(u.orgAssociated, 2); // owner + org student, distinct
    assert.equal(u.orgStudents, 1);
    assert.equal(u.orgStaff, 1);
    assert.equal(u.individual, 3);
    assert.equal(u.admins, 1);
    assert.equal(u.registrations.today, 5);
    assert.ok(u.activity.dau >= 4);
    assert.match(json.meta.definitions.dauWauMau, /Proxy/);
    assert.equal(json.data.organizations.byCurrentPlan.pro, 1);
    assert.equal(json.data.library.books.published, 1);
    // Platform revenue: 50k pass + 700k sub + 200k ads + 5k platform fee.
    assert.equal(json.data.finance.allTime.platformRevenueKobo, 955000);
    assert.equal(json.data.finance.allTime.orgShareKobo, 95000);
  });

  it("trends returns zero-filled daily series", async () => {
    const { status, json } = await call("/trends?range=7d");
    assert.equal(status, 200);
    assert.equal(json.data.series.users.length, 7);
    assert.equal(json.data.totals.users, 5);
    assert.equal(json.data.totals.platformRevenueKobo, 955000);
    assert.equal((await call("/trends?range=fortnight")).status, 400);
  });

  it("finance reports four streams, pending, refunds, split and payouts", async () => {
    const { status, json } = await call("/finance");
    assert.equal(status, 200);
    const byStream = Object.fromEntries(
      json.data.streams.map((s) => [s.stream, s]),
    );
    assert.equal(byStream.student_pass.paid.amountKobo, 50000);
    assert.equal(byStream.student_pass.pendingInitialized.count, 1);
    assert.equal(byStream.student_pass.refunded.amountKobo, 50000);
    assert.equal(byStream.org_subscription.paid.amountKobo, 700000);
    assert.equal(byStream.org_student.paid.platformFeeKobo, 5000);
    assert.equal(byStream.ads.paid.amountKobo, 200000);
    assert.equal(json.data.totals.platformRevenueKobo, 955000);
    assert.equal(json.data.orgSplit.orgShareKobo, 95000);
    assert.equal(json.data.payouts.byStatus.success.netKobo, 87500);
    assert.ok(json.meta.definitions.grossPaid);
    assert.ok(json.meta.definitions.adsense);
  });

  it("transactions paginate, filter, search and mask account numbers", async () => {
    const all = await call("/finance/transactions?limit=3&page=1");
    assert.equal(all.status, 200);
    assert.equal(all.json.data.length, 3);
    assert.equal(all.json.meta.pagination.total, 7); // 3 pass + sub + org + ads + payout
    assert.equal(all.json.meta.pagination.pages, 3);

    const paid = await call("/finance/transactions?status=paid");
    assert.equal(paid.json.meta.pagination.total, 4);

    const searched = await call("/finance/transactions?q=Bright");
    assert.ok(searched.json.meta.pagination.total >= 2);
    assert.ok(
      searched.json.data.every(
        (t) => t.organization?.name === "Bright Academy",
      ),
    );

    const payout = await call("/finance/transactions?stream=payout");
    assert.equal(payout.json.data[0].accountNumberMasked, "****6789");
    assert.ok(!JSON.stringify(payout.json).includes("0123456789"));

    const bad = await call("/finance/transactions?stream=nope");
    assert.equal(bad.status, 400);
  });

  it("CSV export has kobo and naira columns and no secrets", async () => {
    const { status, text, headers } = await call(
      "/finance/transactions.csv?status=paid",
    );
    assert.equal(status, 200);
    assert.match(headers.get("content-type"), /text\/csv/);
    const lines = text.trimEnd().split("\r\n");
    assert.match(lines[0], /amount_kobo,amount_ngn/);
    assert.equal(lines.length, 5); // header + 4 paid
    assert.ok(!text.includes("0123456789"));
    assert.ok(!text.includes("secret-link"));
  });

  it("organisations directory and detail resolve plan, counts and masked payout", async () => {
    const list = await call("/organizations?q=bright&plan=pro");
    assert.equal(list.status, 200);
    assert.equal(list.json.meta.pagination.total, 1);
    const org = list.json.data[0];
    assert.equal(org.currentPlan, "pro");
    assert.equal(org.members.activeStudents, 1);
    assert.equal(org.members.activeStaff, 1);
    assert.equal(org.exams.published, 1);
    assert.equal(org.attempts.submitted, 1);
    assert.equal(org.revenue.grossKobo, 100000);
    assert.equal(org.payout.accountNumberMasked, "****6789");
    assert.ok(!JSON.stringify(list.json).includes("ACCT_secretcode"));
    assert.ok(!JSON.stringify(list.json).includes("0123456789"));

    const detail = await call(`/organizations/${ids.org}`);
    assert.equal(detail.status, 200);
    assert.equal(detail.json.data.memberList.length, 2);
    assert.equal(detail.json.data.domains[0].hostname, "bright.test");
    assert.equal(
      detail.json.data.withdrawals[0].accountNumberMasked,
      "****6789",
    );
    assert.equal((await call("/organizations/not-an-id")).status, 400);
  });

  it("domains directory never returns the verification token", async () => {
    const { status, json } = await call("/domains?status=active");
    assert.equal(status, 200);
    assert.equal(json.meta.pagination.total, 1);
    assert.equal(json.data[0].organization.name, "Bright Academy");
    assert.ok(!JSON.stringify(json).includes("dns-secret-token"));
  });

  it("users directory filters by type and detail shows history without secrets", async () => {
    const individual = await call("/users?type=individual");
    assert.equal(individual.json.meta.pagination.total, 3);
    const orgUsers = await call("/users?type=org");
    assert.equal(orgUsers.json.meta.pagination.total, 2);
    const searched = await call("/users?q=indi@");
    assert.equal(searched.json.meta.pagination.total, 1);
    assert.ok(!JSON.stringify(searched.json).includes("passwordHash"));

    const detail = await call(`/users/${ids.individual}`);
    assert.equal(detail.status, 200);
    assert.equal(
      detail.json.data.examHistory.studentSessionsByStatus.submitted.count,
      1,
    );
    assert.equal(
      detail.json.data.payments.studentPassByStatus.paid.amountKobo,
      50000,
    );
    assert.equal(detail.json.data.entitlements[0].live, true);
    assert.ok(!JSON.stringify(detail.json).includes("passwordHash"));
    assert.equal((await call("/users?type=nope")).status, 400);
  });

  it("exams, subscriptions, everybody and system report their slices", async () => {
    const exams = await call("/exams?range=30d");
    assert.equal(exams.status, 200);
    assert.equal(exams.json.data.orgExams.published, 1);
    assert.equal(exams.json.data.popularOrgExams[0].attempts, 1);
    assert.equal(exams.json.data.popularSubjects[0].subjectCode, "MTH201");
    assert.equal(exams.json.data.trend.daily.length, 30);

    const subs = await call("/subscriptions");
    assert.equal(subs.status, 200);
    assert.equal(subs.json.data.organizationsByCurrentPlan.pro, 1);
    assert.equal(subs.json.data.mrr.mrrKobo, 700000);
    assert.equal(subs.json.data.pipeline.expiringWithin30Days.length, 1);
    assert.equal(subs.json.data.liveStudentEntitlements[0].key, "library");

    const everybody = await call("/everybody");
    assert.equal(everybody.status, 200);
    // Individual students: only Indi (org student excluded, owner/ads not students).
    assert.equal(everybody.json.data.individualStudents.total, 1);
    assert.equal(everybody.json.data.examSessionsByStatus.submitted.count, 1);
    assert.equal(
      everybody.json.data.studentPassByStatus.paid.amountKobo,
      50000,
    );

    const system = await call("/system");
    assert.equal(system.status, 200);
    assert.equal(system.json.data.health.database.state, "connected");
    assert.ok(
      system.json.data.collections.some((c) => c.collection === "users"),
    );
    assert.equal(system.json.data.jobs.latestByJob[0].job, "ads-lifecycle");
    assert.ok(system.json.data.missingInstrumentation.length >= 10);
  });

  it("activity merges AuditLog and AdminAction without payloads", async () => {
    const all = await call("/activity");
    assert.equal(all.status, 200);
    assert.equal(all.json.meta.pagination.total, 2);
    const sources = all.json.data.map((r) => r.source).sort();
    assert.deepEqual(sources, ["admin_action", "audit"]);
    assert.ok(!JSON.stringify(all.json).includes("do-not-leak"));
    assert.ok(!JSON.stringify(all.json).includes("before-secret"));
    assert.ok(!JSON.stringify(all.json).includes("1.2.3.4"));

    const auditOnly = await call("/activity?source=audit&action=PROMOTE_ADMIN");
    assert.equal(auditOnly.json.meta.pagination.total, 1);
    assert.equal(auditOnly.json.data[0].actor.email, "admin@t.test");
    const searched = await call("/activity?q=Ada");
    assert.equal(searched.json.meta.pagination.total, 2);
  });
});

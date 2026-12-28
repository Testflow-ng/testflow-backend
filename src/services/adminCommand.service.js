import mongoose from "mongoose";
import { User } from "../models/User.js";
import { Organization } from "../models/Organization.js";
import { OrgMembership } from "../models/OrgMembership.js";
import { OrgDomain } from "../models/OrgDomain.js";
import { OrgExam } from "../models/OrgExam.js";
import { OrgAttempt } from "../models/OrgAttempt.js";
import { OrgPayment } from "../models/OrgPayment.js";
import { OrgWithdrawal } from "../models/OrgWithdrawal.js";
import { ExamSession } from "../models/ExamSession.js";
import { PostUtmeSession } from "../models/PostUtmeSession.js";
import { LiveExam } from "../models/LiveExam.js";
import { LiveParticipant } from "../models/LiveParticipant.js";
import { Book } from "../models/Book.js";
import { Note } from "../models/Note.js";
import { BookBookmark } from "../models/BookBookmark.js";
import { BookReadingProgress } from "../models/BookReadingProgress.js";
import { MaterialRequest } from "../models/MaterialRequest.js";
import { StudentPurchase } from "../models/StudentPurchase.js";
import { StudentEntitlement } from "../models/StudentEntitlement.js";
import { Subscription } from "../models/Subscription.js";
import { SubscriptionPayment } from "../models/SubscriptionPayment.js";
import { PlanDefinition } from "../models/PlanDefinition.js";
import { TrialClaim } from "../models/TrialClaim.js";
import { AdPayment } from "../models/AdPayment.js";
import { Campaign } from "../models/Campaign.js";
import { AuditLog } from "../models/AuditLog.js";
import { AdminAction } from "../models/AdminAction.js";
import { JobRun } from "../models/JobRun.js";
import { Feedback } from "../models/Feedback.js";
import { QuestionFlag } from "../models/QuestionFlag.js";
import { OrgQuestionFlag } from "../models/OrgQuestionFlag.js";
import { VerificationRequest } from "../models/VerificationRequest.js";
import { Subject } from "../models/Subject.js";
import { Question } from "../models/Question.js";
import { AppError } from "../utils/AppError.js";
import { STUDENT_FILTER } from "../utils/identity.js";
import { payoutMode } from "../config/payoutMode.js";
import {
  COMMAND_TIMEZONE,
  dateRangeMatch,
  fillDailySeries,
  maskAccountNumber,
  paginationMeta,
  parseDateRange,
  parsePagination,
  parseRange,
  searchRegex,
  startOfLagosDay,
  startOfLagosMonth,
  startOfLagosWeek,
  startOfLagosYear,
} from "../utils/adminCommand.js";

/**
 * Admin command centre read models.
 *
 * Everything here is aggregation over the existing collections; nothing is
 * written. Definitions follow the backend audit (section 5.3 in particular):
 * revenue is dated by paidAt, refunds by refundedAt (SubscriptionPayment has
 * none, so updatedAt, labelled approximate), pending/failed by createdAt.
 * Amounts are integer kobo. Secrets never leave: user projections are explicit
 * allowlists, bank account numbers are masked, provider tokens/authorization
 * URLs/transfer instructions are never projected.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

const meta = (definitions = {}) => ({
  generatedAt: new Date().toISOString(),
  timezone: COMMAND_TIMEZONE,
  currencyUnit: "kobo (100 kobo = 1 NGN); amounts are integers",
  definitions,
});

const requireObjectId = (id, label = "id") => {
  if (!mongoose.isValidObjectId(id)) {
    throw new AppError(400, "INVALID_ID", `${label} must be a valid id.`);
  }
  return new mongoose.Types.ObjectId(id);
};

const groupCount = async (model, match, field) => {
  const rows = await model.aggregate([
    ...(Object.keys(match).length ? [{ $match: match }] : []),
    { $group: { _id: `$${field}`, count: { $sum: 1 } } },
    { $sort: { count: -1 } },
  ]);
  return Object.fromEntries(rows.map((r) => [r._id ?? "unknown", r.count]));
};

/** Safe user projection used everywhere a person is shown. */
const USER_SAFE = {
  _id: 0,
  id: "$_id",
  fullName: 1,
  email: 1,
  username: 1,
  matricNumber: 1,
  role: 1,
  memberships: 1,
  level: 1,
  department: 1,
  isPostUtmePaid: 1,
  postUtmeStatus: 1,
  isEmailVerified: 1,
  streakCount: 1,
  lastActiveAt: 1,
  lastLoginAt: 1,
  createdAt: 1,
};

/**
 * Aggregation stages that resolve an organisation's CURRENT plan the same way
 * entitlementsFor does: highest-ranked active subscription (expired trials
 * excluded), else a past_due subscription inside its grace window, else Free.
 * Input documents are organisations; adds currentSubscription/currentPlan.
 * Read-only: unlike entitlementsFor it never backfills a Free row.
 */
const planRank = (path) => ({
  $switch: {
    branches: [
      { case: { $eq: [path, "studio"] }, then: 2 },
      { case: { $eq: [path, "pro"] }, then: 1 },
    ],
    default: 0,
  },
});

const bestSubscription = (input) => ({
  $reduce: {
    input,
    initialValue: null,
    in: {
      $cond: [
        {
          $or: [
            { $eq: ["$$value", null] },
            { $gt: [planRank("$$this.planKey"), planRank("$$value.planKey")] },
          ],
        },
        "$$this",
        "$$value",
      ],
    },
  },
});

const currentPlanStages = (now = new Date()) => [
  {
    $lookup: {
      from: Subscription.collection.name,
      localField: "_id",
      foreignField: "organization",
      as: "_subs",
    },
  },
  {
    $addFields: {
      _activeSubs: {
        $filter: {
          input: "$_subs",
          as: "s",
          cond: {
            $and: [
              { $eq: ["$$s.status", "active"] },
              {
                $not: [
                  {
                    $and: [
                      { $eq: ["$$s.isTrial", true] },
                      { $ne: ["$$s.trialEndsAt", null] },
                      { $lte: ["$$s.trialEndsAt", now] },
                    ],
                  },
                ],
              },
            ],
          },
        },
      },
      _pastDueSubs: {
        $filter: {
          input: "$_subs",
          as: "s",
          cond: {
            $and: [
              { $eq: ["$$s.status", "past_due"] },
              { $gt: ["$$s.graceEndsAt", now] },
            ],
          },
        },
      },
    },
  },
  {
    $addFields: {
      _bestActive: bestSubscription("$_activeSubs"),
      _bestPastDue: bestSubscription("$_pastDueSubs"),
    },
  },
  {
    $addFields: {
      currentSubscription: {
        $cond: [
          { $ne: ["$_bestActive", null] },
          "$_bestActive",
          "$_bestPastDue",
        ],
      },
    },
  },
  {
    $addFields: {
      currentPlan: { $ifNull: ["$currentSubscription.planKey", "free"] },
      subscriptionStatus: {
        $ifNull: ["$currentSubscription.status", "active"],
      },
      isTrial: { $ifNull: ["$currentSubscription.isTrial", false] },
    },
  },
  {
    $unset: [
      "_subs",
      "_activeSubs",
      "_pastDueSubs",
      "_bestActive",
      "_bestPastDue",
    ],
  },
];

const orgsByCurrentPlan = async (match = {}) => {
  const rows = await Organization.aggregate([
    ...(Object.keys(match).length ? [{ $match: match }] : []),
    ...currentPlanStages(),
    { $group: { _id: "$currentPlan", count: { $sum: 1 } } },
  ]);
  const out = { free: 0, pro: 0, studio: 0 };
  for (const r of rows) out[r._id] = r.count;
  return out;
};

/* ------------------------------------------------------------------ finance */

export const FINANCE_STREAMS = Object.freeze({
  student_pass: {
    label: "Student pass",
    model: () => StudentPurchase,
    amountField: "amountKobo",
    feeField: "providerFeeKobo",
    payerField: "user",
    orgField: null,
  },
  org_subscription: {
    label: "Organisation subscriptions",
    model: () => SubscriptionPayment,
    amountField: "amountKobo",
    feeField: "providerFeeKobo",
    payerField: null,
    orgField: "organization",
  },
  org_student: {
    label: "Organisation student payments",
    model: () => OrgPayment,
    amountField: "grossKobo",
    feeField: "paystackFeeKobo",
    payerField: "student",
    orgField: "organization",
  },
  ads: {
    label: "Ads marketplace",
    model: () => AdPayment,
    amountField: "amountKobo",
    feeField: "providerFeeKobo",
    payerField: "advertiser",
    orgField: null,
  },
  payout: {
    label: "Organisation payouts (withdrawals)",
    model: () => OrgWithdrawal,
    amountField: "amountKobo",
    payerField: "requestedBy",
    orgField: "organization",
  },
});

const FINANCE_DEFINITIONS = Object.freeze({
  grossPaid:
    "Sum of the gross amount where status=paid, dated by paidAt. Refunded rows have left paid, so this is already net of completed refunds.",
  pendingInitialized:
    "status=initialized checkouts (created, not settled), dated by createdAt. Not revenue.",
  failedCancelled:
    "status in failed/abandoned/refunding, dated by createdAt. Funnel outcomes, not revenue or refunds.",
  refunded:
    "status=refunded, full gross amount (no partial-refund amount is stored), dated by refundedAt; org_subscription has no refundedAt so updatedAt is used and is approximate.",
  platformRevenue:
    "student_pass + org_subscription + ads gross paid, plus the platformFeeKobo share of org_student. Provider (Paystack) fees are captured at verification from data.fees on every stream from 2026-12-28; historic rows have no fee, so net-of-fees is exact only where providerFeeKnownCount equals paidCount.",
  orgSplit:
    "org_student gross split at source: platformFeeKobo to TestFlow, orgShareKobo settled to the organisation. Payout mode is direct, so org share is settled, not a payable; OrgWithdrawal rows are wallet-mode artefacts unless wallet mode is enabled.",
  manualPostUtme:
    "Manual Post-UTME bank transfers store no amount and are excluded from every total; only the verified headcount is reportable.",
  adsense:
    "Google AdSense reporting is not implemented; it is absent, not zero.",
});

/**
 * One stream's status buckets in a single $facet aggregation. Paid is dated by
 * paidAt, refunded by refundedAt (updatedAt fallback), everything else by
 * createdAt. Extra sum fields (the org split) ride along on the paid bucket.
 */
const streamSummary = async (streamKey, range, extraSumFields = []) => {
  const def = FINANCE_STREAMS[streamKey];
  const model = def.model();
  const amount = `$${def.amountField}`;
  const fee = def.feeField ? `$${def.feeField}` : null;
  const sums = {
    count: { $sum: 1 },
    amountKobo: { $sum: amount },
    ...(fee
      ? {
          providerFeeKobo: { $sum: { $ifNull: [fee, 0] } },
          providerFeeKnownCount: { $sum: { $cond: [{ $ne: [{ $ifNull: [fee, null] }, null] }, 1, 0] } },
        }
      : {}),
  };
  for (const f of extraSumFields) sums[f] = { $sum: `$${f}` };

  const bucket = (statuses, dateField) => [
    {
      $match: {
        status: { $in: statuses },
        ...(dateField === "refundedAt"
          ? range.from || range.to
            ? {
                $expr: {
                  $and: [
                    ...(range.from
                      ? [
                          {
                            $gte: [
                              { $ifNull: ["$refundedAt", "$updatedAt"] },
                              range.from,
                            ],
                          },
                        ]
                      : []),
                    ...(range.to
                      ? [
                          {
                            $lt: [
                              { $ifNull: ["$refundedAt", "$updatedAt"] },
                              range.to,
                            ],
                          },
                        ]
                      : []),
                  ],
                },
              }
            : {}
          : dateRangeMatch(dateField, range)),
      },
    },
    { $group: { _id: null, ...sums } },
  ];

  const [result] = await model.aggregate([
    {
      $facet: {
        paid: bucket(["paid"], "paidAt"),
        pendingInitialized: bucket(["initialized"], "createdAt"),
        failed: bucket(["failed"], "createdAt"),
        cancelled: bucket(["abandoned", "refunding"], "createdAt"),
        refunded: bucket(["refunded"], "refundedAt"),
        paidByCurrency: [
          { $match: { status: "paid", ...dateRangeMatch("paidAt", range) } },
          {
            $group: {
              _id: { $ifNull: ["$currency", "NGN"] },
              count: { $sum: 1 },
              amountKobo: { $sum: amount },
            },
          },
          { $sort: { amountKobo: -1 } },
        ],
      },
    },
  ]);

  const pick = (rows) => {
    const row = rows?.[0] ?? { count: 0, amountKobo: 0 };
    const out = {
      count: row.count ?? 0,
      amountKobo: row.amountKobo ?? 0,
      providerFeeKobo: row.providerFeeKobo ?? 0,
      providerFeeKnownCount: row.providerFeeKnownCount ?? 0,
    };
    for (const f of extraSumFields) out[f] = row[f] ?? 0;
    return out;
  };

  return {
    stream: streamKey,
    label: def.label,
    paid: pick(result.paid),
    pendingInitialized: pick(result.pendingInitialized),
    failed: pick(result.failed),
    cancelled: pick(result.cancelled),
    refunded: pick(result.refunded),
    paidByCurrency: result.paidByCurrency.map((r) => ({
      currency: r._id,
      count: r.count,
      amountKobo: r.amountKobo,
    })),
  };
};

const payoutSummary = async (range) => {
  const rows = await OrgWithdrawal.aggregate([
    { $match: { ...dateRangeMatch("createdAt", range) } },
    {
      $group: {
        _id: "$status",
        count: { $sum: 1 },
        amountKobo: { $sum: "$amountKobo" },
        feeKobo: { $sum: "$feeKobo" },
        netKobo: { $sum: "$netKobo" },
      },
    },
  ]);
  const byStatus = Object.fromEntries(
    ["pending", "processing", "success", "failed"].map((s) => [
      s,
      { count: 0, amountKobo: 0, feeKobo: 0, netKobo: 0 },
    ]),
  );
  for (const r of rows) {
    byStatus[r._id] = {
      count: r.count,
      amountKobo: r.amountKobo,
      feeKobo: r.feeKobo,
      netKobo: r.netKobo,
    };
  }
  return { mode: payoutMode(), byStatus };
};

export const financeSummary = async (range) => {
  const [studentPass, orgSubscription, orgStudent, ads, payouts] =
    await Promise.all([
      streamSummary("student_pass", range),
      streamSummary("org_subscription", range),
      streamSummary("org_student", range, [
        "platformFeeKobo",
        "orgShareKobo",
        "paystackFeeKobo",
      ]),
      streamSummary("ads", range),
      payoutSummary(range),
    ]);
  const streams = [studentPass, orgSubscription, orgStudent, ads];
  const platformRevenueKobo =
    studentPass.paid.amountKobo +
    orgSubscription.paid.amountKobo +
    ads.paid.amountKobo +
    orgStudent.paid.platformFeeKobo;
  const refundsKobo = streams.reduce(
    (sum, s) => sum + s.refunded.amountKobo,
    0,
  );
  return {
    streams,
    totals: {
      grossPaidKobo: streams.reduce((sum, s) => sum + s.paid.amountKobo, 0),
      platformRevenueKobo,
      orgShareKobo: orgStudent.paid.orgShareKobo,
      platformFeeKobo: orgStudent.paid.platformFeeKobo,
      pendingInitializedKobo: streams.reduce(
        (sum, s) => sum + s.pendingInitialized.amountKobo,
        0,
      ),
      pendingInitializedCount: streams.reduce(
        (sum, s) => sum + s.pendingInitialized.count,
        0,
      ),
      providerFeeKobo: streams.reduce((sum, s) => sum + (s.paid.providerFeeKobo ?? 0), 0),
      providerFeeKnownCount: streams.reduce((sum, s) => sum + (s.paid.providerFeeKnownCount ?? 0), 0),
      paidCount: streams.reduce((sum, s) => sum + s.paid.count, 0),
      // Net of captured provider fees only; rows without a captured fee
      // (historic) make this a floor, not exact net. See definitions.
      platformRevenueNetOfCapturedFeesKobo:
        platformRevenueKobo -
        streams.reduce((sum, s) => sum + (s.paid.providerFeeKobo ?? 0), 0),
      refundedKobo: refundsKobo,
      refundedCount: streams.reduce((sum, s) => sum + s.refunded.count, 0),
    },
    orgSplit: {
      grossKobo: orgStudent.paid.amountKobo,
      platformFeeKobo: orgStudent.paid.platformFeeKobo,
      orgShareKobo: orgStudent.paid.orgShareKobo,
      paystackFeeKobo: orgStudent.paid.paystackFeeKobo,
      paystackFeeNote:
        "paystackFeeKobo is captured from the Paystack verify/webhook fees field at settlement; rows settled before capture existed stay 0.",
    },
    payouts,
  };
};

export const getFinance = async (query) => {
  const range = parseDateRange(query);
  const data = await financeSummary(range);
  return {
    data: {
      range: { from: range.from, to: range.to },
      ...data,
    },
    meta: meta(FINANCE_DEFINITIONS),
  };
};

/** Normalised transaction projection per stream; allowlist only, no secrets. */
const transactionPipeline = (streamKey, match) => {
  const def = FINANCE_STREAMS[streamKey];
  return [
    { $match: match },
    {
      $project: {
        _id: 0,
        id: "$_id",
        stream: { $literal: streamKey },
        reference: 1,
        status: 1,
        currency: { $ifNull: ["$currency", "NGN"] },
        amountKobo: `$${def.amountField}`,
        platformFeeKobo:
          streamKey === "org_student" ? "$platformFeeKobo" : null,
        orgShareKobo: streamKey === "org_student" ? "$orgShareKobo" : null,
        feeKobo: streamKey === "payout" ? "$feeKobo" : null,
        providerFeeKobo:
          streamKey === "org_student"
            ? "$paystackFeeKobo"
            : streamKey === "payout"
              ? null
              : { $ifNull: ["$providerFeeKobo", null] },
        netKobo: streamKey === "payout" ? "$netKobo" : null,
        detail: {
          $ifNull: [
            "$planKey",
            { $ifNull: ["$itemTitle", { $ifNull: ["$item", null] }] },
          ],
        },
        kind: { $ifNull: ["$kind", null] },
        paymentMethod: { $ifNull: ["$paymentMethod", null] },
        failureReason: { $ifNull: ["$failureReason", null] },
        accountNumberMasked:
          streamKey === "payout"
            ? {
                $cond: [
                  {
                    $gt: [
                      { $strLenCP: { $ifNull: ["$accountNumber", ""] } },
                      4,
                    ],
                  },
                  {
                    $concat: [
                      "****",
                      {
                        $substrCP: [
                          "$accountNumber",
                          { $subtract: [{ $strLenCP: "$accountNumber" }, 4] },
                          4,
                        ],
                      },
                    ],
                  },
                  "****",
                ],
              }
            : null,
        _payerId: def.payerField ? `$${def.payerField}` : null,
        _orgId: def.orgField ? `$${def.orgField}` : null,
        paidAt: { $ifNull: ["$paidAt", null] },
        refundedAt: { $ifNull: ["$refundedAt", null] },
        completedAt:
          streamKey === "payout" ? { $ifNull: ["$completedAt", null] } : null,
        createdAt: 1,
        updatedAt: 1,
        effectiveDate: { $ifNull: ["$paidAt", "$createdAt"] },
      },
    },
  ];
};

const transactionMatch = async (streamKey, { status, q, range }) => {
  const def = FINANCE_STREAMS[streamKey];
  const match = {};
  if (status) match.status = status;
  // Date filter applies to the effective date: paidAt when settled, else createdAt.
  if (range.from || range.to) {
    match.$expr = {
      $and: [
        ...(range.from
          ? [{ $gte: [{ $ifNull: ["$paidAt", "$createdAt"] }, range.from] }]
          : []),
        ...(range.to
          ? [{ $lt: [{ $ifNull: ["$paidAt", "$createdAt"] }, range.to] }]
          : []),
      ],
    };
  }
  if (q) {
    const or = [{ reference: searchRegex(q) }];
    if (streamKey === "org_student") or.push({ itemTitle: searchRegex(q) });
    // Search also matches payer/organisation names and emails, resolved to ids
    // first (bounded) so the union pipeline stays a plain indexed match.
    const [users, orgs] = await Promise.all([
      def.payerField
        ? User.find({
            $or: [{ fullName: searchRegex(q) }, { email: searchRegex(q) }],
          })
            .select("_id")
            .limit(200)
            .lean()
        : [],
      def.orgField
        ? Organization.find({
            $or: [{ name: searchRegex(q) }, { slug: searchRegex(q) }],
          })
            .select("_id")
            .limit(200)
            .lean()
        : [],
    ]);
    if (users.length)
      or.push({ [def.payerField]: { $in: users.map((u) => u._id) } });
    if (orgs.length)
      or.push({ [def.orgField]: { $in: orgs.map((o) => o._id) } });
    match.$or = or;
  }
  return match;
};

const buildTransactionsPipeline = async (query) => {
  const range = parseDateRange(query);
  const status = query.status ? String(query.status) : null;
  const q = query.q ? String(query.q).trim() : null;
  let streamKeys = Object.keys(FINANCE_STREAMS);
  if (query.stream) {
    if (!FINANCE_STREAMS[query.stream]) {
      throw new AppError(
        400,
        "INVALID_STREAM",
        `stream must be one of ${Object.keys(FINANCE_STREAMS).join(", ")}.`,
      );
    }
    streamKeys = [query.stream];
  }
  const pipelines = await Promise.all(
    streamKeys.map(async (key) => ({
      key,
      pipeline: transactionPipeline(
        key,
        await transactionMatch(key, { status, q, range }),
      ),
    })),
  );
  const [first, ...rest] = pipelines;
  const pipeline = [
    ...first.pipeline,
    ...rest.map(({ key, pipeline: p }) => ({
      $unionWith: {
        coll: FINANCE_STREAMS[key].model().collection.name,
        pipeline: p,
      },
    })),
    {
      $lookup: {
        from: User.collection.name,
        localField: "_payerId",
        foreignField: "_id",
        as: "_payer",
        pipeline: [
          { $project: { _id: 0, id: "$_id", fullName: 1, email: 1, role: 1 } },
        ],
      },
    },
    {
      $lookup: {
        from: Organization.collection.name,
        localField: "_orgId",
        foreignField: "_id",
        as: "_org",
        pipeline: [
          { $project: { _id: 0, id: "$_id", name: 1, slug: 1, status: 1 } },
        ],
      },
    },
    {
      $addFields: {
        payer: { $ifNull: [{ $first: "$_payer" }, null] },
        organization: { $ifNull: [{ $first: "$_org" }, null] },
      },
    },
    { $unset: ["_payer", "_org", "_payerId", "_orgId"] },
    { $sort: { effectiveDate: -1, id: -1 } },
  ];
  return { pipeline, firstKey: first.key };
};

export const listTransactions = async (query) => {
  const { page, limit, skip } = parsePagination(query);
  const { pipeline, firstKey } = await buildTransactionsPipeline(query);
  const [result] = await FINANCE_STREAMS[firstKey].model().aggregate([
    ...pipeline,
    {
      $facet: {
        data: [{ $skip: skip }, { $limit: limit }],
        total: [{ $count: "count" }],
      },
    },
  ]);
  const total = result.total[0]?.count ?? 0;
  return {
    data: result.data,
    meta: {
      ...meta({
        effectiveDate:
          "paidAt when settled, otherwise createdAt; the from/to filter and sort use it.",
        search:
          "Matches reference, item title, payer name/email and organisation name/slug.",
        accountNumber:
          "Payout account numbers are masked to the last four digits.",
      }),
      pagination: paginationMeta({ page, limit }, total),
    },
  };
};

export const TRANSACTIONS_CSV_COLUMNS = Object.freeze([
  { key: "effectiveDate", label: "effective_date" },
  { key: "stream", label: "stream" },
  { key: "reference", label: "reference" },
  { key: "status", label: "status" },
  { key: "currency", label: "currency" },
  { key: "amountKobo", label: "amount_kobo" },
  { key: "amountNaira", label: "amount_ngn" },
  { key: "platformFeeKobo", label: "platform_fee_kobo" },
  { key: "orgShareKobo", label: "org_share_kobo" },
  { key: "detail", label: "detail" },
  { key: "payerName", label: "payer_name" },
  { key: "payerEmail", label: "payer_email" },
  { key: "organizationName", label: "organization" },
  { key: "accountNumberMasked", label: "account_number_masked" },
  { key: "paidAt", label: "paid_at" },
  { key: "refundedAt", label: "refunded_at" },
  { key: "createdAt", label: "created_at" },
]);

export const exportTransactionsCsvRows = async (query) => {
  const { pipeline, firstKey } = await buildTransactionsPipeline(query);
  const rows = await FINANCE_STREAMS[firstKey]
    .model()
    .aggregate([...pipeline, { $limit: 10000 }]);
  return rows.map((r) => ({
    ...r,
    amountNaira: r.amountKobo == null ? null : (r.amountKobo / 100).toFixed(2),
    payerName: r.payer?.fullName ?? null,
    payerEmail: r.payer?.email ?? null,
    organizationName: r.organization?.name ?? null,
  }));
};

/* ----------------------------------------------------------------- overview */

export const getOverview = async () => {
  const now = new Date();
  const dayStart = startOfLagosDay(now);
  const weekStart = startOfLagosWeek(now);
  const monthStart = startOfLagosMonth(now);
  const yearStart = startOfLagosYear(now);
  const last30 = { from: new Date(now.getTime() - 30 * DAY_MS), to: null };

  const [
    userFacet,
    membershipProducts,
    orgAssociated,
    orgsByStatus,
    orgsByPlan,
    domainsByStatus,
    domainsByType,
    orgExamsByStatus,
    orgAttemptsByStatus,
    examSessionsByStatus,
    liveExamsByStatus,
    booksFacet,
    notesByStatus,
    bookBookmarks,
    readingFacet,
    materialByStatus,
    financeAllTime,
    financeLast30,
    feedbackOpen,
    questionFlagsOpen,
    orgQuestionFlagsOpen,
    verificationsPending,
    campaignsPendingReview,
    subjectsTotal,
    questionsLive,
  ] = await Promise.all([
    User.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          admins: {
            $sum: {
              $cond: [{ $in: ["$role", ["admin", "super_admin"]] }, 1, 0],
            },
          },
          superAdmins: {
            $sum: { $cond: [{ $eq: ["$role", "super_admin"] }, 1, 0] },
          },
          emailVerified: { $sum: { $cond: ["$isEmailVerified", 1, 0] } },
          postUtmePaid: { $sum: { $cond: ["$isPostUtmePaid", 1, 0] } },
          registeredToday: {
            $sum: { $cond: [{ $gte: ["$createdAt", dayStart] }, 1, 0] },
          },
          registeredThisWeek: {
            $sum: { $cond: [{ $gte: ["$createdAt", weekStart] }, 1, 0] },
          },
          registeredThisMonth: {
            $sum: { $cond: [{ $gte: ["$createdAt", monthStart] }, 1, 0] },
          },
          registeredThisYear: {
            $sum: { $cond: [{ $gte: ["$createdAt", yearStart] }, 1, 0] },
          },
          dau: {
            $sum: {
              $cond: [
                { $gte: ["$lastActiveAt", new Date(now - DAY_MS)] },
                1,
                0,
              ],
            },
          },
          wau: {
            $sum: {
              $cond: [
                { $gte: ["$lastActiveAt", new Date(now - 7 * DAY_MS)] },
                1,
                0,
              ],
            },
          },
          mau: {
            $sum: {
              $cond: [
                { $gte: ["$lastActiveAt", new Date(now - 30 * DAY_MS)] },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),
    User.aggregate([
      { $unwind: "$memberships" },
      { $group: { _id: "$memberships.product", count: { $sum: 1 } } },
    ]),
    OrgMembership.aggregate([
      { $match: { status: "active" } },
      {
        $group: {
          _id: "$user",
          roles: { $addToSet: "$role" },
          orgs: { $sum: 1 },
        },
      },
      {
        $group: {
          _id: null,
          distinctUsers: { $sum: 1 },
          students: { $sum: { $cond: [{ $in: ["student", "$roles"] }, 1, 0] } },
          staff: {
            $sum: {
              $cond: [
                {
                  $gt: [
                    {
                      $size: {
                        $setIntersection: [
                          "$roles",
                          ["owner", "admin", "examiner"],
                        ],
                      },
                    },
                    0,
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),
    groupCount(Organization, {}, "status"),
    orgsByCurrentPlan(),
    groupCount(OrgDomain, {}, "status"),
    groupCount(OrgDomain, {}, "type"),
    groupCount(OrgExam, {}, "status"),
    groupCount(OrgAttempt, {}, "status"),
    groupCount(ExamSession, {}, "status"),
    groupCount(LiveExam, {}, "status"),
    Book.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          published: { $sum: { $cond: ["$published", 1, 0] } },
          downloads: { $sum: { $ifNull: ["$downloadCount", 0] } },
          views: { $sum: { $ifNull: ["$viewCount", 0] } },
          sizeBytes: { $sum: { $ifNull: ["$sizeBytes", 0] } },
        },
      },
    ]),
    groupCount(Note, {}, "status"),
    BookBookmark.estimatedDocumentCount(),
    BookReadingProgress.aggregate([
      {
        $group: {
          _id: null,
          readers: { $addToSet: "$user" },
          rows: { $sum: 1 },
          finished: { $sum: { $cond: [{ $gte: ["$percent", 100] }, 1, 0] } },
        },
      },
      {
        $project: {
          _id: 0,
          distinctReaders: { $size: "$readers" },
          rows: 1,
          finished: 1,
        },
      },
    ]),
    groupCount(MaterialRequest, {}, "status"),
    financeSummary({ from: null, to: null }),
    financeSummary(last30),
    Feedback.countDocuments({ status: "open" }),
    QuestionFlag.countDocuments({ status: "open" }),
    OrgQuestionFlag.countDocuments({ status: "open" }),
    VerificationRequest.countDocuments({ status: "pending" }),
    Campaign.countDocuments({ status: "pending_review" }),
    Subject.estimatedDocumentCount(),
    Question.countDocuments({ status: "published", isActive: true }),
  ]);

  const users = userFacet[0] ?? {};
  const orgUsers = orgAssociated[0] ?? {
    distinctUsers: 0,
    students: 0,
    staff: 0,
  };
  const byProduct = Object.fromEntries(
    membershipProducts.map((r) => [r._id, r.count]),
  );

  return {
    data: {
      users: {
        total: users.total ?? 0,
        // Distinct people: org-associated = at least one active OrgMembership.
        orgAssociated: orgUsers.distinctUsers,
        orgStudents: orgUsers.students,
        orgStaff: orgUsers.staff,
        individual: (users.total ?? 0) - orgUsers.distinctUsers,
        admins: users.admins ?? 0,
        superAdmins: users.superAdmins ?? 0,
        byProduct: {
          student: byProduct.student ?? 0,
          ads: byProduct.ads ?? 0,
          everybody: byProduct.everybody ?? 0,
        },
        emailVerified: users.emailVerified ?? 0,
        postUtmePaid: users.postUtmePaid ?? 0,
        registrations: {
          today: users.registeredToday ?? 0,
          thisWeek: users.registeredThisWeek ?? 0,
          thisMonth: users.registeredThisMonth ?? 0,
          thisYear: users.registeredThisYear ?? 0,
        },
        activity: {
          dau: users.dau ?? 0,
          wau: users.wau ?? 0,
          mau: users.mau ?? 0,
          basis: "lastActiveAt within 24h / 7d / 30d",
        },
      },
      organizations: {
        total: Object.values(orgsByStatus).reduce((a, b) => a + b, 0),
        byStatus: orgsByStatus,
        byCurrentPlan: orgsByPlan,
      },
      domains: { byStatus: domainsByStatus, byType: domainsByType },
      exams: {
        orgExamsByStatus,
        orgAttemptsByStatus,
        studentSessionsByStatus: examSessionsByStatus,
        liveExamsByStatus,
      },
      library: {
        books: booksFacet[0] ?? {
          total: 0,
          published: 0,
          downloads: 0,
          views: 0,
          sizeBytes: 0,
        },
        notesByStatus,
        bookBookmarks,
        reading: readingFacet[0] ?? {
          distinctReaders: 0,
          rows: 0,
          finished: 0,
        },
        materialRequestsByStatus: materialByStatus,
        subjects: subjectsTotal,
        liveQuestions: questionsLive,
      },
      finance: {
        allTime: financeAllTime.totals,
        last30Days: financeLast30.totals,
      },
      queues: {
        feedbackOpen,
        questionFlagsOpen,
        orgQuestionFlagsOpen,
        verificationsPending,
        campaignsPendingReview,
        domainsPendingOrFailed:
          (domainsByStatus.pending ?? 0) + (domainsByStatus.failed ?? 0),
      },
    },
    meta: meta({
      individualVsOrg:
        "orgAssociated counts distinct users with at least one active OrgMembership (student or staff); individual is everyone else. A person in several orgs counts once.",
      registrations:
        "Calendar periods in Africa/Lagos: today, Monday-start week, month and year to date, by User.createdAt.",
      dauWauMau:
        "Proxy only: lastActiveAt is refreshed on GET /auth/me and exam submission, not on library, org or ads activity. Read as recently seen, not true active users. No historical DAU exists.",
      byProduct:
        "Counts memberships rows per product; legacy accounts without memberships are not counted here.",
      currentPlan:
        "Resolved per organisation like entitlementsFor: highest active plan (expired trials excluded), else past_due in grace, else free.",
      finance: FINANCE_DEFINITIONS.platformRevenue,
      libraryCounters:
        "Book download/view counters are undated lifetime totals. Book.bookmarkCount is not maintained and is not reported; bookmarks come from BookBookmark rows.",
    }),
  };
};

/* ------------------------------------------------------------------- trends */

const dailyCounts = async (model, match, dateField, from) =>
  model.aggregate([
    { $match: { ...match, [dateField]: { $gte: from } } },
    {
      $group: {
        _id: {
          $dateToString: {
            format: "%Y-%m-%d",
            date: `$${dateField}`,
            timezone: COMMAND_TIMEZONE,
          },
        },
        count: { $sum: 1 },
      },
    },
    { $project: { _id: 0, day: "$_id", count: 1 } },
  ]);

const dailyRevenue = async (streamKey, from) => {
  const def = FINANCE_STREAMS[streamKey];
  return def.model().aggregate([
    { $match: { status: "paid", paidAt: { $gte: from } } },
    {
      $group: {
        _id: {
          $dateToString: {
            format: "%Y-%m-%d",
            date: "$paidAt",
            timezone: COMMAND_TIMEZONE,
          },
        },
        count: { $sum: 1 },
        grossKobo: { $sum: `$${def.amountField}` },
        ...(streamKey === "org_student"
          ? { platformFeeKobo: { $sum: "$platformFeeKobo" } }
          : {}),
      },
    },
    {
      $project: {
        _id: 0,
        day: "$_id",
        count: 1,
        grossKobo: 1,
        platformFeeKobo: 1,
      },
    },
  ]);
};

export const getTrends = async (query) => {
  const { days, from, to } = parseRange(query, 30);
  const [
    users,
    orgs,
    orgAttempts,
    studentSessions,
    revStudent,
    revSub,
    revOrg,
    revAds,
  ] = await Promise.all([
    dailyCounts(User, {}, "createdAt", from),
    dailyCounts(Organization, {}, "createdAt", from),
    dailyCounts(OrgAttempt, {}, "startedAt", from),
    dailyCounts(ExamSession, {}, "createdAt", from),
    dailyRevenue("student_pass", from),
    dailyRevenue("org_subscription", from),
    dailyRevenue("org_student", from),
    dailyRevenue("ads", from),
  ]);

  const merge = (...series) => {
    const byDay = new Map();
    for (const rows of series) {
      for (const row of rows) {
        const cur = byDay.get(row.day) ?? { day: row.day };
        for (const [k, v] of Object.entries(row)) {
          if (k !== "day") cur[k] = (cur[k] ?? 0) + (v ?? 0);
        }
        byDay.set(row.day, cur);
      }
    }
    return [...byDay.values()];
  };

  // Platform revenue per day: full gross of the three TestFlow streams plus
  // only the platform fee of org student payments.
  const platformByDay = new Map();
  for (const row of [...revStudent, ...revSub, ...revAds]) {
    platformByDay.set(
      row.day,
      (platformByDay.get(row.day) ?? 0) + row.grossKobo,
    );
  }
  for (const row of revOrg) {
    platformByDay.set(
      row.day,
      (platformByDay.get(row.day) ?? 0) + (row.platformFeeKobo ?? 0),
    );
  }
  const revenueRows = merge(revStudent, revSub, revOrg, revAds).map((r) => ({
    day: r.day,
    transactions: r.count,
    grossKobo: r.grossKobo,
    platformRevenueKobo: platformByDay.get(r.day) ?? 0,
  }));

  const series = {
    users: fillDailySeries(from, to, users, ["count"]),
    organizations: fillDailySeries(from, to, orgs, ["count"]),
    exams: fillDailySeries(
      from,
      to,
      merge(
        orgAttempts.map((r) => ({ day: r.day, orgAttempts: r.count })),
        studentSessions.map((r) => ({ day: r.day, studentSessions: r.count })),
      ),
      ["orgAttempts", "studentSessions"],
    ),
    revenue: fillDailySeries(from, to, revenueRows, [
      "transactions",
      "grossKobo",
      "platformRevenueKobo",
    ]),
  };
  const totals = {
    users: series.users.reduce((a, r) => a + r.count, 0),
    organizations: series.organizations.reduce((a, r) => a + r.count, 0),
    orgAttempts: series.exams.reduce((a, r) => a + r.orgAttempts, 0),
    studentSessions: series.exams.reduce((a, r) => a + r.studentSessions, 0),
    grossKobo: series.revenue.reduce((a, r) => a + r.grossKobo, 0),
    platformRevenueKobo: series.revenue.reduce(
      (a, r) => a + r.platformRevenueKobo,
      0,
    ),
  };

  return {
    data: { range: { days, from, to }, series, totals },
    meta: meta({
      days: "Africa/Lagos calendar days including today; missing days are zero-filled.",
      revenue:
        "Paid transactions dated by paidAt across the four streams. grossKobo includes the full org-student gross; platformRevenueKobo counts only TestFlow share.",
      exams:
        "Org attempts by startedAt; student sessions by createdAt (all statuses).",
    }),
  };
};

/* ------------------------------------------------------------- organisations */

const orgDirectoryStages = () => [
  ...currentPlanStages(),
  {
    $lookup: {
      from: User.collection.name,
      localField: "ownerUser",
      foreignField: "_id",
      as: "_owner",
      pipeline: [
        {
          $project: { _id: 0, id: "$_id", fullName: 1, email: 1, username: 1 },
        },
      ],
    },
  },
  {
    $lookup: {
      from: OrgMembership.collection.name,
      localField: "_id",
      foreignField: "organization",
      as: "_members",
      pipeline: [
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            active: { $sum: { $cond: [{ $eq: ["$status", "active"] }, 1, 0] } },
            activeStudents: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "active"] },
                      { $eq: ["$role", "student"] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
            activeStaff: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $eq: ["$status", "active"] },
                      { $in: ["$role", ["owner", "admin", "examiner"]] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ],
    },
  },
  {
    $lookup: {
      from: OrgExam.collection.name,
      localField: "_id",
      foreignField: "organization",
      as: "_exams",
      pipeline: [
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            published: {
              $sum: { $cond: [{ $eq: ["$status", "published"] }, 1, 0] },
            },
            paid: { $sum: { $cond: [{ $gt: ["$priceMinor", 0] }, 1, 0] } },
          },
        },
      ],
    },
  },
  {
    $lookup: {
      from: OrgAttempt.collection.name,
      localField: "_id",
      foreignField: "organization",
      as: "_attempts",
      pipeline: [
        {
          $group: {
            _id: null,
            total: { $sum: 1 },
            submitted: {
              $sum: {
                $cond: [{ $in: ["$status", ["submitted", "timed_out"]] }, 1, 0],
              },
            },
            lastSubmittedAt: { $max: "$submittedAt" },
          },
        },
      ],
    },
  },
  {
    $lookup: {
      from: OrgPayment.collection.name,
      localField: "_id",
      foreignField: "organization",
      as: "_revenue",
      pipeline: [
        { $match: { status: "paid" } },
        {
          $group: {
            _id: null,
            transactions: { $sum: 1 },
            grossKobo: { $sum: "$grossKobo" },
            platformFeeKobo: { $sum: "$platformFeeKobo" },
            orgShareKobo: { $sum: "$orgShareKobo" },
            lastPaidAt: { $max: "$paidAt" },
          },
        },
      ],
    },
  },
  {
    $lookup: {
      from: OrgDomain.collection.name,
      localField: "_id",
      foreignField: "organization",
      as: "_domains",
      pipeline: [
        { $sort: { isPrimary: -1, createdAt: 1 } },
        {
          $project: {
            _id: 0,
            id: "$_id",
            hostname: 1,
            type: 1,
            status: 1,
            isPrimary: 1,
            verifiedAt: 1,
            createdAt: 1,
          },
        },
      ],
    },
  },
  {
    $project: {
      _id: 0,
      id: "$_id",
      name: 1,
      slug: 1,
      status: 1,
      contactEmail: 1,
      timezone: 1,
      createdAt: 1,
      updatedAt: 1,
      owner: { $ifNull: [{ $first: "$_owner" }, null] },
      currentPlan: 1,
      subscriptionStatus: 1,
      isTrial: 1,
      subscription: {
        $cond: [
          { $eq: ["$currentSubscription", null] },
          null,
          {
            id: "$currentSubscription._id",
            planKey: "$currentSubscription.planKey",
            status: "$currentSubscription.status",
            isTrial: "$currentSubscription.isTrial",
            trialEndsAt: "$currentSubscription.trialEndsAt",
            currentPeriodStart: "$currentSubscription.currentPeriodStart",
            currentPeriodEnd: "$currentSubscription.currentPeriodEnd",
            cancelAtPeriodEnd: "$currentSubscription.cancelAtPeriodEnd",
            pendingPlanKey: "$currentSubscription.pendingPlanKey",
            graceEndsAt: "$currentSubscription.graceEndsAt",
            priceMinor: "$currentSubscription.planSnapshot.priceMinor",
          },
        ],
      },
      payout: {
        status: { $ifNull: ["$payout.status", "none"] },
        platformPercent: { $ifNull: ["$payout.platformPercent", null] },
        bankCode: { $ifNull: ["$payout.bankCode", null] },
        accountName: { $ifNull: ["$payout.accountName", null] },
        businessName: { $ifNull: ["$payout.businessName", null] },
        accountNumberMasked: {
          $cond: [
            {
              $gt: [
                { $strLenCP: { $ifNull: ["$payout.accountNumber", ""] } },
                4,
              ],
            },
            {
              $concat: [
                "****",
                {
                  $substrCP: [
                    "$payout.accountNumber",
                    { $subtract: [{ $strLenCP: "$payout.accountNumber" }, 4] },
                    4,
                  ],
                },
              ],
            },
            null,
          ],
        },
        hasSubaccount: {
          $gt: [{ $strLenCP: { $ifNull: ["$payout.subaccountCode", ""] } }, 0],
        },
      },
      members: {
        $ifNull: [
          { $first: "$_members" },
          { total: 0, active: 0, activeStudents: 0, activeStaff: 0 },
        ],
      },
      exams: {
        $ifNull: [{ $first: "$_exams" }, { total: 0, published: 0, paid: 0 }],
      },
      attempts: {
        $ifNull: [
          { $first: "$_attempts" },
          { total: 0, submitted: 0, lastSubmittedAt: null },
        ],
      },
      revenue: {
        $ifNull: [
          { $first: "$_revenue" },
          {
            transactions: 0,
            grossKobo: 0,
            platformFeeKobo: 0,
            orgShareKobo: 0,
            lastPaidAt: null,
          },
        ],
      },
      domains: "$_domains",
    },
  },
  // The grouped lookup rows carry _id: null; drop it for a clean shape.
  { $unset: ["members._id", "exams._id", "attempts._id", "revenue._id"] },
];

export const listOrganizations = async (query) => {
  const { page, limit, skip } = parsePagination(query);
  const match = {};
  if (query.status) match.status = String(query.status);
  if (query.q) {
    const q = String(query.q).trim();
    match.$or = [
      { name: searchRegex(q) },
      { slug: searchRegex(q) },
      { contactEmail: searchRegex(q) },
    ];
  }
  const planMatch = query.plan
    ? [{ $match: { currentPlan: String(query.plan) } }]
    : [];
  const [result] = await Organization.aggregate([
    { $match: match },
    ...orgDirectoryStages(),
    ...planMatch,
    { $sort: { createdAt: -1, id: -1 } },
    {
      $facet: {
        data: [{ $skip: skip }, { $limit: limit }],
        total: [{ $count: "count" }],
      },
    },
  ]);
  const total = result.total[0]?.count ?? 0;
  return {
    data: result.data,
    meta: {
      ...meta({
        members:
          "Active students and staff are split by OrgMembership role; suspended/removed count only in total.",
        revenue: "Paid OrgPayment rows only, dated by paidAt for lastPaidAt.",
        accountNumber:
          "Masked to the last four digits; subaccount/recipient codes are never returned.",
      }),
      pagination: paginationMeta({ page, limit }, total),
    },
  };
};

export const getOrganization = async (id) => {
  const orgId = requireObjectId(id, "organization id");
  const [org] = await Organization.aggregate([
    { $match: { _id: orgId } },
    ...orgDirectoryStages(),
  ]);
  if (!org) throw new AppError(404, "NOT_FOUND", "Organisation not found.");

  const [members, subscriptionPayments, recentPayments, exams, withdrawals] =
    await Promise.all([
      OrgMembership.aggregate([
        { $match: { organization: orgId } },
        { $sort: { joinedAt: -1 } },
        { $limit: 100 },
        {
          $lookup: {
            from: User.collection.name,
            localField: "user",
            foreignField: "_id",
            as: "_user",
            pipeline: [
              {
                $project: {
                  _id: 0,
                  id: "$_id",
                  fullName: 1,
                  email: 1,
                  username: 1,
                },
              },
            ],
          },
        },
        {
          $project: {
            _id: 0,
            id: "$_id",
            role: 1,
            status: 1,
            studentRef: 1,
            joinedAt: 1,
            user: { $ifNull: [{ $first: "$_user" }, null] },
          },
        },
      ]),
      SubscriptionPayment.find({ organization: orgId })
        .sort({ createdAt: -1 })
        .limit(20)
        .select(
          "reference kind planKey amountKobo currency status paymentMethod paidAt createdAt",
        )
        .lean(),
      OrgPayment.find({ organization: orgId })
        .sort({ createdAt: -1 })
        .limit(20)
        .select(
          "reference item itemTitle grossKobo platformFeeKobo orgShareKobo currency status paidAt refundedAt createdAt student",
        )
        .populate("student", "fullName email")
        .lean(),
      OrgExam.aggregate([
        { $match: { organization: orgId } },
        { $sort: { createdAt: -1 } },
        { $limit: 50 },
        {
          $lookup: {
            from: OrgAttempt.collection.name,
            localField: "_id",
            foreignField: "exam",
            as: "_attempts",
            pipeline: [
              {
                $group: {
                  _id: null,
                  attempts: { $sum: 1 },
                  submitted: {
                    $sum: {
                      $cond: [
                        { $in: ["$status", ["submitted", "timed_out"]] },
                        1,
                        0,
                      ],
                    },
                  },
                  avgScorePercent: { $avg: "$scorePercent" },
                },
              },
            ],
          },
        },
        {
          $project: {
            _id: 0,
            id: "$_id",
            title: 1,
            mode: 1,
            status: 1,
            access: 1,
            priceMinor: 1,
            currency: 1,
            startsAt: 1,
            durationMinutes: 1,
            createdAt: 1,
            attempts: { $ifNull: [{ $first: "$_attempts.attempts" }, 0] },
            submitted: { $ifNull: [{ $first: "$_attempts.submitted" }, 0] },
            avgScorePercent: {
              $ifNull: [{ $first: "$_attempts.avgScorePercent" }, null],
            },
          },
        },
      ]),
      OrgWithdrawal.find({ organization: orgId })
        .sort({ createdAt: -1 })
        .limit(20)
        .select(
          "reference amountKobo feeKobo netKobo currency status bankCode accountNumber accountName completedAt createdAt",
        )
        .lean(),
    ]);

  return {
    data: {
      ...org,
      memberList: members,
      memberListLimit: 100,
      subscriptionPayments: subscriptionPayments.map(({ _id, ...rest }) => ({
        id: _id,
        ...rest,
      })),
      recentOrgPayments: recentPayments.map(({ _id, student, ...rest }) => ({
        id: _id,
        ...rest,
        student: student
          ? {
              id: student._id,
              fullName: student.fullName,
              email: student.email,
            }
          : null,
      })),
      examList: exams,
      examListLimit: 50,
      withdrawals: withdrawals.map(({ _id, accountNumber, ...rest }) => ({
        id: _id,
        ...rest,
        accountNumberMasked: maskAccountNumber(accountNumber),
      })),
    },
    meta: meta({
      lists:
        "memberList capped at 100, examList at 50, payment lists at 20 most recent; counts on the organisation are complete.",
    }),
  };
};

/* ------------------------------------------------------------------ domains */

export const listDomains = async (query) => {
  const { page, limit, skip } = parsePagination(query);
  const match = {};
  if (query.status) match.status = String(query.status);
  if (query.type) match.type = String(query.type);
  if (query.organizationId)
    match.organization = requireObjectId(
      query.organizationId,
      "organizationId",
    );
  if (query.q) match.hostname = searchRegex(String(query.q).trim());

  const [result, byStatus] = await Promise.all([
    OrgDomain.aggregate([
      { $match: match },
      {
        $lookup: {
          from: Organization.collection.name,
          localField: "organization",
          foreignField: "_id",
          as: "_org",
          pipeline: [
            { $project: { _id: 0, id: "$_id", name: 1, slug: 1, status: 1 } },
          ],
        },
      },
      {
        $project: {
          _id: 0,
          id: "$_id",
          hostname: 1,
          type: 1,
          status: 1,
          isPrimary: 1,
          verifiedAt: 1,
          createdAt: 1,
          updatedAt: 1,
          verification: {
            method: "$verification.method",
            expiresAt: "$verification.expiresAt",
            lastCheckedAt: "$verification.lastCheckedAt",
            failures: "$verification.failures",
          },
          organization: { $ifNull: [{ $first: "$_org" }, null] },
        },
      },
      { $sort: { createdAt: -1, id: -1 } },
      {
        $facet: {
          data: [{ $skip: skip }, { $limit: limit }],
          total: [{ $count: "count" }],
        },
      },
    ]),
    groupCount(OrgDomain, {}, "status"),
  ]);
  const total = result[0].total[0]?.count ?? 0;
  return {
    data: result[0].data,
    summary: { byStatus },
    meta: {
      ...meta({
        verificationToken:
          "The DNS verification token is a secret and is never returned.",
      }),
      pagination: paginationMeta({ page, limit }, total),
    },
  };
};

/* -------------------------------------------------------------------- users */

const USER_TYPES = [
  "all",
  "individual",
  "org",
  "student",
  "ads",
  "everybody",
  "admin",
];

export const listUsers = async (query) => {
  const { page, limit, skip } = parsePagination(query);
  const range = parseDateRange(query);
  const type = query.type ? String(query.type) : "all";
  if (!USER_TYPES.includes(type)) {
    throw new AppError(
      400,
      "INVALID_TYPE",
      `type must be one of ${USER_TYPES.join(", ")}.`,
    );
  }
  const match = { ...dateRangeMatch("createdAt", range) };
  if (query.q) {
    const q = String(query.q).trim();
    match.$or = [
      { fullName: searchRegex(q) },
      { email: searchRegex(q) },
      { username: searchRegex(q) },
      { matricNumber: searchRegex(q) },
    ];
  }
  if (type === "admin") match.role = { $in: ["admin", "super_admin"] };
  if (type === "student") Object.assign(match, STUDENT_FILTER);
  if (type === "ads" || type === "everybody")
    match["memberships.product"] = type;

  const orgId = query.organizationId
    ? requireObjectId(query.organizationId, "organizationId")
    : null;

  const [result] = await User.aggregate([
    { $match: match },
    {
      $lookup: {
        from: OrgMembership.collection.name,
        localField: "_id",
        foreignField: "user",
        as: "_orgMemberships",
        pipeline: [
          { $match: { status: "active" } },
          { $project: { _id: 0, organization: 1, role: 1 } },
        ],
      },
    },
    {
      $addFields: {
        orgCount: { $size: "$_orgMemberships" },
        orgRoles: "$_orgMemberships.role",
      },
    },
    ...(type === "individual" ? [{ $match: { orgCount: 0 } }] : []),
    ...(type === "org" ? [{ $match: { orgCount: { $gt: 0 } } }] : []),
    ...(orgId ? [{ $match: { "_orgMemberships.organization": orgId } }] : []),
    { $sort: { createdAt: -1, _id: -1 } },
    {
      $facet: {
        data: [
          { $skip: skip },
          { $limit: limit },
          { $project: { ...USER_SAFE, orgCount: 1, orgRoles: 1 } },
        ],
        total: [{ $count: "count" }],
      },
    },
  ]);
  const total = result.total[0]?.count ?? 0;
  return {
    data: result.data,
    meta: {
      ...meta({
        types:
          "individual = no active OrgMembership; org = at least one; student uses the membership filter with legacy-role fallback; ads/everybody by product membership; admin by global role.",
        dates: "from/to filter User.createdAt.",
      }),
      pagination: paginationMeta({ page, limit }, total),
    },
  };
};

const paymentTotals = async (model, match, amountField) => {
  const rows = await model.aggregate([
    { $match: match },
    {
      $group: {
        _id: "$status",
        count: { $sum: 1 },
        amountKobo: { $sum: `$${amountField}` },
      },
    },
  ]);
  return Object.fromEntries(
    rows.map((r) => [r._id, { count: r.count, amountKobo: r.amountKobo }]),
  );
};

export const getUser = async (id) => {
  const userId = requireObjectId(id, "user id");
  const user = await User.findById(userId)
    .select(
      "fullName email username matricNumber role memberships level department isPostUtmePaid postUtmeStatus isEmailVerified streakCount lastActiveAt lastLoginAt createdAt updatedAt avatarUrl",
    )
    .lean();
  if (!user) throw new AppError(404, "NOT_FOUND", "User not found.");

  const [
    memberships,
    examSessions,
    postUtmeSessions,
    orgAttempts,
    liveParticipation,
    studentPurchases,
    purchaseTotals,
    orgPaymentTotals,
    adPaymentTotals,
    entitlements,
    ownedOrgs,
  ] = await Promise.all([
    OrgMembership.aggregate([
      { $match: { user: userId } },
      {
        $lookup: {
          from: Organization.collection.name,
          localField: "organization",
          foreignField: "_id",
          as: "_org",
          pipeline: [
            { $project: { _id: 0, id: "$_id", name: 1, slug: 1, status: 1 } },
          ],
        },
      },
      {
        $project: {
          _id: 0,
          id: "$_id",
          role: 1,
          status: 1,
          studentRef: 1,
          joinedAt: 1,
          organization: { $ifNull: [{ $first: "$_org" }, null] },
        },
      },
      { $sort: { joinedAt: -1 } },
    ]),
    ExamSession.aggregate([
      { $match: { student: userId } },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          avgScore: { $avg: "$score" },
          lastSubmittedAt: { $max: "$submittedAt" },
        },
      },
    ]),
    groupCount(PostUtmeSession, { student: userId }, "status"),
    OrgAttempt.aggregate([
      { $match: { student: userId } },
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          avgScorePercent: { $avg: "$scorePercent" },
          lastSubmittedAt: { $max: "$submittedAt" },
        },
      },
    ]),
    groupCount(LiveParticipant, { user: userId }, "attemptStatus"),
    StudentPurchase.find({ user: userId })
      .sort({ createdAt: -1 })
      .limit(20)
      .select(
        "reference planKey amountKobo currency status paymentMethod paidAt refundedAt createdAt",
      )
      .lean(),
    paymentTotals(StudentPurchase, { user: userId }, "amountKobo"),
    paymentTotals(OrgPayment, { student: userId }, "grossKobo"),
    paymentTotals(AdPayment, { advertiser: userId }, "amountKobo"),
    StudentEntitlement.find({ user: userId })
      .select(
        "key active source planKey startsAt expiresAt revokedAt revokedReason createdAt",
      )
      .lean(),
    Organization.find({ ownerUser: userId })
      .select("name slug status createdAt")
      .lean(),
  ]);

  const byStatus = (rows) =>
    Object.fromEntries(rows.map(({ _id, ...rest }) => [_id, rest]));
  const now = new Date();

  return {
    data: {
      ...user,
      id: user._id,
      _id: undefined,
      orgMemberships: memberships,
      ownedOrganizations: ownedOrgs.map(({ _id, ...rest }) => ({
        id: _id,
        ...rest,
      })),
      examHistory: {
        studentSessionsByStatus: byStatus(examSessions),
        postUtmeSessionsByStatus: postUtmeSessions,
        orgAttemptsByStatus: byStatus(orgAttempts),
        liveParticipationByAttemptStatus: liveParticipation,
      },
      payments: {
        studentPassByStatus: purchaseTotals,
        orgStudentByStatus: orgPaymentTotals,
        adsByStatus: adPaymentTotals,
        recentStudentPurchases: studentPurchases.map(({ _id, ...rest }) => ({
          id: _id,
          ...rest,
        })),
      },
      entitlements: entitlements.map(({ _id, ...rest }) => ({
        id: _id,
        ...rest,
        live:
          rest.active &&
          !rest.revokedAt &&
          (!rest.expiresAt || new Date(rest.expiresAt) > now),
      })),
    },
    meta: meta({
      secrets:
        "Password hashes, verification/reset tokens, token version and verification code are never returned.",
      avgScore:
        "Averaged over all sessions in the status bucket; submitted is the meaningful one.",
    }),
  };
};

/* -------------------------------------------------------------------- exams */

export const getExams = async (query) => {
  const { days, from, to } = parseRange(query, 30);
  const [
    orgExamsFacet,
    orgAttemptsFacet,
    popularOrgExams,
    studentFacet,
    popularSubjects,
    postUtmeByStatus,
    liveByStatus,
    liveParticipants,
    attemptTrend,
    sessionTrend,
  ] = await Promise.all([
    OrgExam.aggregate([
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          published: {
            $sum: { $cond: [{ $eq: ["$status", "published"] }, 1, 0] },
          },
          draft: { $sum: { $cond: [{ $eq: ["$status", "draft"] }, 1, 0] } },
          archived: {
            $sum: { $cond: [{ $eq: ["$status", "archived"] }, 1, 0] },
          },
          paid: { $sum: { $cond: [{ $gt: ["$priceMinor", 0] }, 1, 0] } },
          liveMode: { $sum: { $cond: [{ $eq: ["$mode", "live"] }, 1, 0] } },
          organizations: { $addToSet: "$organization" },
        },
      },
      {
        $project: {
          _id: 0,
          total: 1,
          published: 1,
          draft: 1,
          archived: 1,
          paid: 1,
          liveMode: 1,
          distinctOrganizations: { $size: "$organizations" },
        },
      },
    ]),
    OrgAttempt.aggregate([
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          avgScorePercent: { $avg: "$scorePercent" },
          students: { $addToSet: "$student" },
        },
      },
      {
        $project: {
          _id: 0,
          status: "$_id",
          count: 1,
          avgScorePercent: 1,
          distinctStudents: { $size: "$students" },
        },
      },
    ]),
    OrgAttempt.aggregate([
      {
        $group: {
          _id: "$exam",
          attempts: { $sum: 1 },
          submitted: {
            $sum: {
              $cond: [{ $in: ["$status", ["submitted", "timed_out"]] }, 1, 0],
            },
          },
          avgScorePercent: { $avg: "$scorePercent" },
        },
      },
      { $sort: { attempts: -1 } },
      { $limit: 10 },
      {
        $lookup: {
          from: OrgExam.collection.name,
          localField: "_id",
          foreignField: "_id",
          as: "_exam",
          pipeline: [
            {
              $project: {
                _id: 0,
                id: "$_id",
                title: 1,
                status: 1,
                priceMinor: 1,
                organization: 1,
              },
            },
          ],
        },
      },
      {
        $lookup: {
          from: Organization.collection.name,
          localField: "_exam.organization",
          foreignField: "_id",
          as: "_org",
          pipeline: [{ $project: { _id: 0, id: "$_id", name: 1, slug: 1 } }],
        },
      },
      {
        $project: {
          _id: 0,
          exam: { $ifNull: [{ $first: "$_exam" }, null] },
          organization: { $ifNull: [{ $first: "$_org" }, null] },
          attempts: 1,
          submitted: 1,
          avgScorePercent: 1,
        },
      },
    ]),
    ExamSession.aggregate([
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          avgScore: { $avg: "$score" },
          students: { $addToSet: "$student" },
        },
      },
      {
        $project: {
          _id: 0,
          status: "$_id",
          count: 1,
          avgScore: 1,
          distinctStudents: { $size: "$students" },
        },
      },
    ]),
    ExamSession.aggregate([
      { $match: { status: "submitted" } },
      {
        $group: {
          _id: "$subjectCode",
          sessions: { $sum: 1 },
          avgScore: { $avg: "$score" },
          students: { $addToSet: "$student" },
        },
      },
      { $sort: { sessions: -1 } },
      { $limit: 10 },
      {
        $project: {
          _id: 0,
          subjectCode: "$_id",
          sessions: 1,
          avgScore: 1,
          distinctStudents: { $size: "$students" },
        },
      },
    ]),
    groupCount(PostUtmeSession, {}, "status"),
    groupCount(LiveExam, {}, "status"),
    groupCount(LiveParticipant, {}, "attemptStatus"),
    dailyCounts(OrgAttempt, {}, "startedAt", from),
    dailyCounts(ExamSession, {}, "createdAt", from),
  ]);

  const toStatusMap = (rows) =>
    Object.fromEntries(rows.map(({ status, ...rest }) => [status, rest]));

  return {
    data: {
      orgExams: orgExamsFacet[0] ?? {
        total: 0,
        published: 0,
        draft: 0,
        archived: 0,
        paid: 0,
        liveMode: 0,
        distinctOrganizations: 0,
      },
      orgAttemptsByStatus: toStatusMap(orgAttemptsFacet),
      popularOrgExams,
      studentSessionsByStatus: toStatusMap(studentFacet),
      popularSubjects,
      postUtmeSessionsByStatus: postUtmeByStatus,
      liveExamsByStatus: liveByStatus,
      liveParticipantsByAttemptStatus: liveParticipants,
      trend: {
        range: { days, from, to },
        daily: fillDailySeries(
          from,
          to,
          [
            ...attemptTrend.map((r) => ({ day: r.day, orgAttempts: r.count })),
            ...sessionTrend.map((r) => ({
              day: r.day,
              studentSessions: r.count,
            })),
          ].reduce((acc, row) => {
            const existing = acc.find((r) => r.day === row.day);
            if (existing) Object.assign(existing, row);
            else acc.push({ ...row });
            return acc;
          }, []),
          ["orgAttempts", "studentSessions"],
        ),
      },
    },
    meta: meta({
      popular:
        "Top 10 by attempts (org exams, all statuses) and submitted sessions (subjects).",
      retention:
        "Abandoned student/Post-UTME sessions are deleted after 30 days, so long-range abandonment rates decay.",
      avgScore:
        "ExamSession.score and OrgAttempt.scorePercent are percentages.",
    }),
  };
};

/* ------------------------------------------------------------- subscriptions */

export const getSubscriptions = async () => {
  const now = new Date();
  const in30Days = new Date(now.getTime() + 30 * DAY_MS);
  const [
    byPlanStatus,
    byCurrentPlan,
    mrrRows,
    expiring,
    trialFacet,
    trialConversion,
    paymentRows,
    entitlementRows,
    plans,
  ] = await Promise.all([
    Subscription.aggregate([
      {
        $group: {
          _id: { planKey: "$planKey", status: "$status" },
          count: { $sum: 1 },
        },
      },
      { $sort: { "_id.planKey": 1, "_id.status": 1 } },
    ]),
    orgsByCurrentPlan(),
    Organization.aggregate([
      ...currentPlanStages(now),
      {
        $match: {
          currentPlan: { $in: ["pro", "studio"] },
          "currentSubscription.status": "active",
          "currentSubscription.isTrial": { $ne: true },
        },
      },
      {
        $lookup: {
          from: PlanDefinition.collection.name,
          localField: "currentPlan",
          foreignField: "key",
          as: "_plan",
          pipeline: [
            { $project: { _id: 0, priceMinor: 1, currency: 1, interval: 1 } },
          ],
        },
      },
      {
        $group: {
          _id: "$currentPlan",
          organizations: { $sum: 1 },
          mrrKobo: { $sum: { $ifNull: [{ $first: "$_plan.priceMinor" }, 0] } },
        },
      },
    ]),
    Subscription.aggregate([
      {
        $match: {
          status: { $in: ["active", "past_due"] },
          $or: [
            { currentPeriodEnd: { $gte: now, $lte: in30Days } },
            { isTrial: true, trialEndsAt: { $gte: now, $lte: in30Days } },
          ],
        },
      },
      { $sort: { currentPeriodEnd: 1 } },
      { $limit: 50 },
      {
        $lookup: {
          from: Organization.collection.name,
          localField: "organization",
          foreignField: "_id",
          as: "_org",
          pipeline: [
            { $project: { _id: 0, id: "$_id", name: 1, slug: 1, status: 1 } },
          ],
        },
      },
      {
        $project: {
          _id: 0,
          id: "$_id",
          planKey: 1,
          status: 1,
          isTrial: 1,
          trialEndsAt: 1,
          currentPeriodEnd: 1,
          cancelAtPeriodEnd: 1,
          pendingPlanKey: 1,
          graceEndsAt: 1,
          priceMinor: "$planSnapshot.priceMinor",
          organization: { $ifNull: [{ $first: "$_org" }, null] },
        },
      },
    ]),
    Subscription.aggregate([
      {
        $group: {
          _id: null,
          activeTrials: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $eq: ["$isTrial", true] },
                    { $eq: ["$status", "active"] },
                    { $gt: ["$trialEndsAt", now] },
                  ],
                },
                1,
                0,
              ],
            },
          },
          pastDue: {
            $sum: { $cond: [{ $eq: ["$status", "past_due"] }, 1, 0] },
          },
          cancelAtPeriodEnd: {
            $sum: {
              $cond: [
                {
                  $and: ["$cancelAtPeriodEnd", { $eq: ["$status", "active"] }],
                },
                1,
                0,
              ],
            },
          },
        },
      },
    ]),
    TrialClaim.aggregate([
      { $group: { _id: "$organization" } },
      {
        $lookup: {
          from: SubscriptionPayment.collection.name,
          localField: "_id",
          foreignField: "organization",
          as: "_payments",
          pipeline: [
            { $match: { status: "paid" } },
            { $limit: 1 },
            { $project: { _id: 1 } },
          ],
        },
      },
      {
        $group: {
          _id: null,
          trialOrganizations: { $sum: 1 },
          convertedOrganizations: {
            $sum: { $cond: [{ $gt: [{ $size: "$_payments" }, 0] }, 1, 0] },
          },
        },
      },
    ]),
    SubscriptionPayment.aggregate([
      {
        $group: {
          _id: { kind: "$kind", planKey: "$planKey", status: "$status" },
          count: { $sum: 1 },
          amountKobo: { $sum: "$amountKobo" },
        },
      },
      { $sort: { "_id.kind": 1, "_id.planKey": 1, "_id.status": 1 } },
    ]),
    StudentEntitlement.aggregate([
      {
        $match: {
          active: true,
          revokedAt: null,
          $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
        },
      },
      {
        $group: {
          _id: { key: "$key", source: "$source" },
          count: { $sum: 1 },
          permanent: { $sum: { $cond: [{ $eq: ["$expiresAt", null] }, 1, 0] } },
          expiringWithin7Days: {
            $sum: {
              $cond: [
                {
                  $and: [
                    { $ne: ["$expiresAt", null] },
                    {
                      $lte: [
                        "$expiresAt",
                        new Date(now.getTime() + 7 * DAY_MS),
                      ],
                    },
                  ],
                },
                1,
                0,
              ],
            },
          },
        },
      },
      { $sort: { "_id.key": 1, "_id.source": 1 } },
    ]),
    PlanDefinition.find({})
      .sort({ sortOrder: 1 })
      .select("key name priceMinor currency interval available")
      .lean(),
  ]);

  const mrrKobo = mrrRows.reduce((a, r) => a + r.mrrKobo, 0);
  return {
    data: {
      plans: plans.map(({ _id, ...rest }) => ({ id: _id, ...rest })),
      organizationsByCurrentPlan: byCurrentPlan,
      subscriptionRowsByPlanStatus: byPlanStatus.map((r) => ({
        planKey: r._id.planKey,
        status: r._id.status,
        count: r.count,
      })),
      mrr: {
        mrrKobo,
        arrKobo: mrrKobo * 12,
        byPlan: Object.fromEntries(
          mrrRows.map((r) => [
            r._id,
            { organizations: r.organizations, mrrKobo: r.mrrKobo },
          ]),
        ),
      },
      pipeline: {
        activeTrials: trialFacet[0]?.activeTrials ?? 0,
        pastDue: trialFacet[0]?.pastDue ?? 0,
        cancelAtPeriodEnd: trialFacet[0]?.cancelAtPeriodEnd ?? 0,
        expiringWithin30Days: expiring,
      },
      trials: {
        trialOrganizations: trialConversion[0]?.trialOrganizations ?? 0,
        convertedOrganizations: trialConversion[0]?.convertedOrganizations ?? 0,
      },
      paymentsByKindPlanStatus: paymentRows.map((r) => ({
        kind: r._id.kind,
        planKey: r._id.planKey,
        status: r._id.status,
        count: r.count,
        amountKobo: r.amountKobo,
      })),
      liveStudentEntitlements: entitlementRows.map((r) => ({
        key: r._id.key,
        source: r._id.source,
        count: r.count,
        permanent: r.permanent,
        expiringWithin7Days: r.expiringWithin7Days,
      })),
    },
    meta: meta({
      mrr: "Current-plan organisations on active, non-trial Pro/Studio, priced from the live PlanDefinition row (monthly). Past-due-in-grace and trials are excluded; they are not paid-up MRR.",
      rowsVsOrganizations:
        "subscriptionRowsByPlanStatus counts Subscription rows (an org can hold several); organizationsByCurrentPlan counts each org once.",
      trialConversion:
        "Trial organisations (TrialClaim) that have at least one paid SubscriptionPayment. Refused trials leave no row.",
      lifecycle:
        "Org subscription lifecycle is a manual script, not a scheduled job; statuses can be stale if it has not run.",
      entitlements:
        "Live = active, not revoked, expiresAt null or future. Permanent admin grants are counted in permanent.",
    }),
  };
};

/* ----------------------------------------------------------------- activity */

export const listActivity = async (query) => {
  const { page, limit, skip } = parsePagination(query);
  const range = parseDateRange(query);
  const source = query.source ? String(query.source) : "all";
  if (!["all", "audit", "admin_action"].includes(source)) {
    throw new AppError(
      400,
      "INVALID_SOURCE",
      "source must be all, audit or admin_action.",
    );
  }
  const action = query.action ? String(query.action) : null;
  const q = query.q ? String(query.q).trim() : null;

  const dateMatch = dateRangeMatch("createdAt", range);
  // Actor name/email search is resolved to ids up front so the per-ledger
  // pre-filter does not discard rows before the actor lookup runs.
  const actorIds = q
    ? (
        await User.find({
          $or: [{ fullName: searchRegex(q) }, { email: searchRegex(q) }],
        })
          .select("_id")
          .limit(200)
          .lean()
      ).map((u) => u._id)
    : [];
  const auditPipeline = [
    {
      $match: {
        ...dateMatch,
        ...(action ? { action } : {}),
        ...(q
          ? {
              $or: [
                { action: searchRegex(q) },
                { targetType: searchRegex(q) },
                ...(actorIds.length ? [{ actor: { $in: actorIds } }] : []),
              ],
            }
          : {}),
      },
    },
    {
      $project: {
        _id: 0,
        id: "$_id",
        source: { $literal: "audit" },
        action: 1,
        tool: null,
        scopes: [],
        targetType: { $ifNull: ["$targetType", null] },
        targetId: { $cond: ["$targetId", { $toString: "$targetId" }, null] },
        _actorId: "$actor",
        createdAt: 1,
      },
    },
  ];
  const adminActionPipeline = [
    {
      $match: {
        ...dateMatch,
        ...(action ? { $or: [{ action }, { tool: action }] } : {}),
        ...(q
          ? {
              $or: [
                { action: searchRegex(q) },
                { tool: searchRegex(q) },
                { targetType: searchRegex(q) },
                ...(actorIds.length ? [{ actor: { $in: actorIds } }] : []),
              ],
            }
          : {}),
      },
    },
    {
      $project: {
        _id: 0,
        id: "$_id",
        source: { $literal: "admin_action" },
        action: 1,
        tool: 1,
        scopes: { $ifNull: ["$scopes", []] },
        targetType: { $ifNull: ["$targetType", null] },
        targetId: { $ifNull: ["$targetId", null] },
        _actorId: "$actor",
        undone: { $cond: ["$undoneBy", true, false] },
        createdAt: 1,
      },
    },
  ];

  let baseModel;
  let pipeline;
  if (source === "audit") {
    baseModel = AuditLog;
    pipeline = auditPipeline;
  } else if (source === "admin_action") {
    baseModel = AdminAction;
    pipeline = adminActionPipeline;
  } else {
    baseModel = AuditLog;
    pipeline = [
      ...auditPipeline,
      {
        $unionWith: {
          coll: AdminAction.collection.name,
          pipeline: adminActionPipeline,
        },
      },
    ];
  }

  // Actor search runs after the union so both ledgers match the same way.
  const actorSearch = q
    ? [
        {
          $match: {
            $or: [
              { action: searchRegex(q) },
              { tool: searchRegex(q) },
              { targetType: searchRegex(q) },
              { "actor.fullName": searchRegex(q) },
              { "actor.email": searchRegex(q) },
            ],
          },
        },
      ]
    : [];

  const [result] = await baseModel.aggregate([
    ...pipeline,
    {
      $lookup: {
        from: User.collection.name,
        localField: "_actorId",
        foreignField: "_id",
        as: "_actor",
        pipeline: [
          { $project: { _id: 0, id: "$_id", fullName: 1, email: 1, role: 1 } },
        ],
      },
    },
    { $addFields: { actor: { $ifNull: [{ $first: "$_actor" }, null] } } },
    { $unset: ["_actor", "_actorId"] },
    ...actorSearch,
    { $sort: { createdAt: -1, id: -1 } },
    {
      $facet: {
        data: [{ $skip: skip }, { $limit: limit }],
        total: [{ $count: "count" }],
      },
    },
  ]);
  const total = result.total[0]?.count ?? 0;
  return {
    data: result.data,
    meta: {
      ...meta({
        sources:
          "AuditLog (product/admin events) merged with AdminAction (MCP mutation ledger). They overlap in purpose and neither references the other.",
        omitted:
          "Audit metadata, AdminAction before/after/result, IP and user-agent are not returned; they can carry sensitive payloads.",
        reliability:
          "Some AuditLog call sites use actions missing from the enum and those rows silently never land; absence is not proof nothing happened.",
      }),
      pagination: paginationMeta({ page, limit }, total),
    },
  };
};

/* ---------------------------------------------------------------- everybody */

/**
 * Stages keeping only rows whose person (in `userField`) has no active
 * OrgMembership: the "individual student" population, as opposed to students
 * who belong to an organisation.
 */
const individualOnlyStages = (userField) => [
  {
    $lookup: {
      from: OrgMembership.collection.name,
      localField: userField,
      foreignField: "user",
      as: "_activeOrgMemberships",
      pipeline: [
        { $match: { status: "active" } },
        { $limit: 1 },
        { $project: { _id: 1 } },
      ],
    },
  },
  { $match: { "_activeOrgMemberships.0": { $exists: false } } },
  { $unset: "_activeOrgMemberships" },
];

export const getEverybody = async () => {
  const now = new Date();
  const [
    studentFacet,
    sessionsByStatus,
    postUtmeByStatus,
    purchases,
    entitlements,
    reading,
    feedbackRows,
    flagsOpen,
    liveHosted,
  ] = await Promise.all([
    User.aggregate([
      { $match: STUDENT_FILTER },
      ...individualOnlyStages("_id"),
      {
        $group: {
          _id: null,
          total: { $sum: 1 },
          registeredToday: {
            $sum: {
              $cond: [{ $gte: ["$createdAt", startOfLagosDay(now)] }, 1, 0],
            },
          },
          registeredThisWeek: {
            $sum: {
              $cond: [{ $gte: ["$createdAt", startOfLagosWeek(now)] }, 1, 0],
            },
          },
          registeredThisMonth: {
            $sum: {
              $cond: [{ $gte: ["$createdAt", startOfLagosMonth(now)] }, 1, 0],
            },
          },
          dau: {
            $sum: {
              $cond: [
                { $gte: ["$lastActiveAt", new Date(now - DAY_MS)] },
                1,
                0,
              ],
            },
          },
          wau: {
            $sum: {
              $cond: [
                { $gte: ["$lastActiveAt", new Date(now - 7 * DAY_MS)] },
                1,
                0,
              ],
            },
          },
          mau: {
            $sum: {
              $cond: [
                { $gte: ["$lastActiveAt", new Date(now - 30 * DAY_MS)] },
                1,
                0,
              ],
            },
          },
          postUtmePaid: { $sum: { $cond: ["$isPostUtmePaid", 1, 0] } },
          emailVerified: { $sum: { $cond: ["$isEmailVerified", 1, 0] } },
          avgStreak: { $avg: "$streakCount" },
        },
      },
    ]),
    ExamSession.aggregate([
      ...individualOnlyStages("student"),
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          avgScore: { $avg: "$score" },
          students: { $addToSet: "$student" },
        },
      },
      {
        $project: {
          _id: 0,
          status: "$_id",
          count: 1,
          avgScore: 1,
          distinctStudents: { $size: "$students" },
        },
      },
    ]),
    PostUtmeSession.aggregate([
      ...individualOnlyStages("student"),
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
    StudentPurchase.aggregate([
      ...individualOnlyStages("user"),
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          amountKobo: { $sum: "$amountKobo" },
          buyers: { $addToSet: "$user" },
        },
      },
      {
        $project: {
          _id: 0,
          status: "$_id",
          count: 1,
          amountKobo: 1,
          distinctBuyers: { $size: "$buyers" },
        },
      },
    ]),
    StudentEntitlement.aggregate([
      {
        $match: {
          active: true,
          revokedAt: null,
          $or: [{ expiresAt: null }, { expiresAt: { $gt: now } }],
        },
      },
      ...individualOnlyStages("user"),
      {
        $group: {
          _id: "$key",
          count: { $sum: 1 },
          users: { $addToSet: "$user" },
        },
      },
      {
        $project: {
          _id: 0,
          key: "$_id",
          count: 1,
          distinctUsers: { $size: "$users" },
        },
      },
    ]),
    BookReadingProgress.aggregate([
      ...individualOnlyStages("user"),
      {
        $group: {
          _id: null,
          readers: { $addToSet: "$user" },
          rows: { $sum: 1 },
          finished: { $sum: { $cond: [{ $gte: ["$percent", 100] }, 1, 0] } },
        },
      },
      {
        $project: {
          _id: 0,
          distinctReaders: { $size: "$readers" },
          rows: 1,
          finished: 1,
        },
      },
    ]),
    Feedback.aggregate([
      ...individualOnlyStages("student"),
      {
        $group: {
          _id: "$status",
          count: { $sum: 1 },
          avgRating: { $avg: "$rating" },
        },
      },
    ]),
    QuestionFlag.aggregate([
      { $match: { status: "open" } },
      ...individualOnlyStages("student"),
      { $count: "count" },
    ]),
    LiveExam.aggregate([
      ...individualOnlyStages("host"),
      { $group: { _id: "$status", count: { $sum: 1 } } },
    ]),
  ]);

  const students = studentFacet[0] ?? {};
  return {
    data: {
      individualStudents: {
        total: students.total ?? 0,
        registrations: {
          today: students.registeredToday ?? 0,
          thisWeek: students.registeredThisWeek ?? 0,
          thisMonth: students.registeredThisMonth ?? 0,
        },
        activity: {
          dau: students.dau ?? 0,
          wau: students.wau ?? 0,
          mau: students.mau ?? 0,
          basis: "lastActiveAt within 24h / 7d / 30d (proxy, see definitions)",
        },
        postUtmePaid: students.postUtmePaid ?? 0,
        emailVerified: students.emailVerified ?? 0,
        avgStreak: students.avgStreak ?? 0,
      },
      examSessionsByStatus: Object.fromEntries(
        sessionsByStatus.map(({ status, ...rest }) => [status, rest]),
      ),
      postUtmeSessionsByStatus: Object.fromEntries(
        postUtmeByStatus.map((r) => [r._id, r.count]),
      ),
      studentPassByStatus: Object.fromEntries(
        purchases.map(({ status, ...rest }) => [status, rest]),
      ),
      liveEntitlementsByKey: Object.fromEntries(
        entitlements.map(({ key, ...rest }) => [key, rest]),
      ),
      libraryReading: reading[0] ?? {
        distinctReaders: 0,
        rows: 0,
        finished: 0,
      },
      feedbackByStatus: Object.fromEntries(
        feedbackRows.map((r) => [
          r._id,
          { count: r.count, avgRating: r.avgRating },
        ]),
      ),
      openQuestionFlags: flagsOpen[0]?.count ?? 0,
      liveExamsHostedByStatus: Object.fromEntries(
        liveHosted.map((r) => [r._id, r.count]),
      ),
    },
    meta: meta({
      population:
        "Individual students: student-product accounts (legacy-role fallback included) with no active OrgMembership. Organisation students are reported under organisations/exams, not here. A student who later joins an org leaves this population, including their history.",
      dauWauMau:
        "Proxy only: lastActiveAt moves on GET /auth/me and exam submission, not on library or other activity.",
    }),
  };
};

/* ------------------------------------------------------------------- system */

export const MISSING_INSTRUMENTATION = Object.freeze([
  "Provider (Paystack) fees are captured at verification from 2026-12-28; historic paid rows have no captured fee, so net-of-fees for older ranges needs Paystack settlement reports.",
  "No partial-refund amount anywhere; SubscriptionPayment has no refundedAt/refundId, so its refund dating uses updatedAt and is approximate.",
  "Manual Post-UTME payments store no amount or payment date; revenue for that stream cannot be reconstructed, only verified headcount.",
  "Google AdSense reporting is not implemented; there is no AdSense revenue data (absent, not zero).",
  "lastActiveAt only moves on GET /auth/me and exam submission; there is no daily activity table, so historical DAU/WAU/MAU cannot be reconstructed.",
  "No signup source/UTM, device or platform on User; no session registry, so active sessions cannot be reported.",
  "AuditLog call sites using actions missing from the enum silently never land (house ads, retake grants, subscription checkout cancel, retention sweep).",
  "Retention deletes abandoned sessions/purchases after 30 days, purges campaigns about 7 days after expiry, TTL-deletes invitations and JobRuns; long-range funnels decay without rollups.",
  "Book view/download counters are undated lifetime totals; Book.bookmarkCount is never maintained. OrgBook/OrgPost/SiteConfig have no usage or traffic counters.",
  "No Paystack reconciliation or settlement ingestion, no failed-webhook log, no finance snapshot/rollup.",
  "Subscription and organisation status transitions store no timestamps or reasons (no cancelledAt/expiredAt/suspendedAt), so churn timing is approximate.",
  "StudentEntitlement re-grants overwrite the unique (user, key) row; grant/revoke history exists only in AuditLog.",
]);

export const getSystem = async () => {
  const now = new Date();
  const db = mongoose.connection.db;
  let dbPing = null;
  let collections = [];
  if (db) {
    try {
      const started = Date.now();
      await db.admin().ping();
      dbPing = { ok: true, latencyMs: Date.now() - started };
    } catch (err) {
      dbPing = { ok: false, error: err.message };
    }
    const infos = await db.listCollections({}, { nameOnly: true }).toArray();
    collections = await Promise.all(
      infos
        .map((i) => i.name)
        .filter((name) => !name.startsWith("system."))
        .sort()
        .map(async (name) => ({
          collection: name,
          estimatedCount: await db.collection(name).estimatedDocumentCount(),
        })),
    );
  }

  const [latestJobRuns, recentJobRuns, jobStatus7d] = await Promise.all([
    JobRun.aggregate([
      { $sort: { startedAt: -1 } },
      {
        $group: {
          _id: "$job",
          startedAt: { $first: "$startedAt" },
          finishedAt: { $first: "$finishedAt" },
          status: { $first: "$status" },
          counts: { $first: "$counts" },
          failureCount: { $first: { $size: { $ifNull: ["$failures", []] } } },
        },
      },
      { $sort: { _id: 1 } },
    ]),
    JobRun.find({})
      .sort({ startedAt: -1 })
      .limit(20)
      .select("job startedAt finishedAt status counts failures")
      .lean(),
    JobRun.aggregate([
      { $match: { startedAt: { $gte: new Date(now.getTime() - 7 * DAY_MS) } } },
      {
        $group: { _id: { job: "$job", status: "$status" }, count: { $sum: 1 } },
      },
      { $sort: { "_id.job": 1, "_id.status": 1 } },
    ]),
  ]);

  const readyStates = [
    "disconnected",
    "connected",
    "connecting",
    "disconnecting",
  ];
  const memory = process.memoryUsage();

  return {
    data: {
      health: {
        status: dbPing?.ok ? "ok" : "degraded",
        database: {
          state: readyStates[mongoose.connection.readyState] ?? "unknown",
          ping: dbPing,
          name: mongoose.connection.name ?? null,
        },
        process: {
          nodeVersion: process.version,
          uptimeSeconds: Math.round(process.uptime()),
          memoryRssBytes: memory.rss,
          memoryHeapUsedBytes: memory.heapUsed,
          environment: process.env.NODE_ENV ?? "development",
        },
        payoutMode: payoutMode(),
      },
      collections,
      jobs: {
        latestByJob: latestJobRuns.map(({ _id, ...rest }) => ({
          job: _id,
          ...rest,
        })),
        recent: recentJobRuns.map(({ _id, failures, ...rest }) => ({
          id: _id,
          ...rest,
          failureCount: failures?.length ?? 0,
          failures: (failures ?? []).slice(0, 5),
        })),
        last7DaysByJobStatus: jobStatus7d.map((r) => ({
          job: r._id.job,
          status: r._id.status,
          count: r.count,
        })),
        knownJobs: [
          "ads-lifecycle",
          "ads-retention",
          "subscription-expiry-reminder",
          "system-data-retention",
        ],
        unscheduled: [
          "org subscription lifecycle (manual script, writes no JobRun)",
          "initialized OrgPayment/SubscriptionPayment abandonment sweep",
          "domain verification rechecks",
          "Paystack reconciliation",
        ],
      },
      missingInstrumentation: MISSING_INSTRUMENTATION,
    },
    meta: meta({
      collectionCounts:
        "estimatedDocumentCount per collection (metadata estimate, not a full count).",
      jobRetention:
        "JobRun rows are swept after about 30 days; older job history is gone.",
    }),
  };
};

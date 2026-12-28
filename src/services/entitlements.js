import { Subscription } from '../models/Subscription.js';
import { PlanDefinition } from '../models/PlanDefinition.js';
import { AppError } from '../utils/AppError.js';
import { PLAN_ENTITLEMENTS, PLAN_KEYS, planEntitlements } from '../config/planFeatures.js';

/**
 * The plan an organisation is on, and what that plan allows.
 *
 * Every organisation always has a subscription. New ones are created on Free, and an organisation
 * that predates the Free plan is backfilled the first time anything asks. That keeps the console
 * from having to branch on "no subscription" everywhere, and it means a paid feature can be
 * refused with one clear rule instead of a pile of null checks.
 */


export const SUBSCRIPTION_GRACE_DAYS = 7;
const GRACE_MS = SUBSCRIPTION_GRACE_DAYS * 24 * 60 * 60 * 1000;

/**
 * The status a subscription is effectively in at `now`, whether or not the lifecycle job has
 * run yet. A paid period that has ended is `past_due` for a bounded 7-day grace (from the
 * period end, never from whenever a job happens to run) and `expired` after that, so a missed
 * job can never grant a paid plan forever. Free never expires.
 */
export const effectiveSubscriptionStatus = (sub, now = new Date()) => {
  if (!sub) return 'expired';
  if (sub.planKey === 'free') return sub.status ?? 'active';
  const t = now.getTime();
  if (sub.status === 'active') {
    if (!sub.currentPeriodEnd) return 'active';
    const end = new Date(sub.currentPeriodEnd).getTime();
    if (end > t) return 'active';
    return end + GRACE_MS > t ? 'past_due' : 'expired';
  }
  if (sub.status === 'past_due') {
    const graceEnd = sub.graceEndsAt
      ? new Date(sub.graceEndsAt).getTime()
      : sub.currentPeriodEnd
        ? new Date(sub.currentPeriodEnd).getTime() + GRACE_MS
        : 0;
    return graceEnd > t ? 'past_due' : 'expired';
  }
  return sub.status ?? 'expired';
};

const freeSnapshot = () => ({
  priceMinor: 0,
  currency: 'NGN',
  entitlements: { ...PLAN_ENTITLEMENTS.free },
});

/** Idempotently give an organisation its Free subscription. */
export async function ensureFreeSubscription(orgId) {
  const existing = await Subscription.findOne({ organization: orgId, planKey: 'free' }).sort({ createdAt: -1 });
  if (existing) {
    if (existing.status !== 'active' || existing.currentPeriodEnd) {
      existing.status = 'active';
      existing.currentPeriodEnd = null;
      existing.planSnapshot = freeSnapshot();
      await existing.save();
    }
    return existing.toObject();
  }
  const created = await Subscription.create({
    organization: orgId,
    planKey: 'free',
    status: 'active',
    currentPeriodEnd: null,
    planSnapshot: freeSnapshot(),
    provider: 'none',
  });
  return created.toObject();
}

/**
 * Return the entitlements that an org currently has, based on its active subscription and the
 * plan definition stored in PlanDefinition. The config defaults fill in any field a plan row
 * predates, so an older database still gets an answer for the newer features.
 *
 * `past_due` (grace period) keeps the paid plan's entitlements. `expired`/terminal states fall
 * back to Free entitlements for feature gating while the workspace remains readable.
 */
export async function entitlementsFor(orgId) {
  const now = new Date();
  const rank = (k) => PLAN_KEYS.indexOf(k);
  let actives = await Subscription.find({ organization: orgId, status: 'active' }).sort({ createdAt: -1 }).lean();
  // A trial past its end is finished: close it so the organisation falls back to Free.
  const over = actives.filter((a) => a.isTrial && a.trialEndsAt && new Date(a.trialEndsAt) <= now);
  if (over.length) {
    await Subscription.updateMany({ _id: { $in: over.map((o) => o._id) } }, { $set: { status: 'expired' } });
    actives = actives.filter((a) => !over.includes(a));
  }
  // Time-aware: an active paid row past its period end + grace grants nothing, job or no job.
  const live = actives.filter((a) => ['active', 'past_due'].includes(effectiveSubscriptionStatus(a, now)));
  // A paid plan always outranks a Free row, whatever order they were created in.
  let best = live.reduce((a, b) => (a && rank(a.planKey) >= rank(b.planKey) ? a : b), null);
  if (!best || best.planKey === 'free') {
    try {
      const { healPaidSubscription } = await import('./orgSubscription.service.js');
      const healed = await healPaidSubscription(orgId);
      if (healed && ['active', 'past_due'].includes(effectiveSubscriptionStatus(healed.toObject(), now))) {
        best = healed.toObject();
      }
    } catch {
      // Healing must never break a request.
    }
  }
  let sub = best;
  if (!sub || sub.planKey === 'free') {
    // A paid plan in its grace window outranks the Free fallback row.
    const pastDue = await Subscription.find({ organization: orgId, status: 'past_due' })
      .sort({ createdAt: -1 })
      .lean();
    sub = pastDue.find((a) => effectiveSubscriptionStatus(a, now) === 'past_due') ?? sub;
  }
  if (!sub) sub = await ensureFreeSubscription(orgId);
  const planKey = PLAN_KEYS.includes(sub.planKey) ? sub.planKey : 'free';
  const effectiveStatus = effectiveSubscriptionStatus(sub, now);
  const effectivePlanKey = effectiveStatus === 'expired' || effectiveStatus === 'cancelled' ? 'free' : planKey;
  const planDef = await PlanDefinition.findOne({ key: effectivePlanKey }).lean();

  // Defaults, then what was purchased, then the live plan row: a corrected plan definition wins
  // over a stale snapshot, while a deleted plan row still leaves the snapshot usable.
  const merged = {
    ...planEntitlements(effectivePlanKey),
    ...(effectivePlanKey === planKey ? sub.planSnapshot?.entitlements ?? {} : {}),
    ...(planDef?.entitlements ?? {}),
  };

  return {
    planKey: effectivePlanKey,
    subscriptionStatus: effectiveStatus,
    trial: sub.isTrial && sub.trialEndsAt
      ? { active: true, endsAt: sub.trialEndsAt, daysLeft: Math.max(0, Math.ceil((new Date(sub.trialEndsAt).getTime() - now.getTime()) / 86400000)) }
      : null,
    adsEnabled: Boolean(merged.adsEnabled),
    maxExams: merged.maxExams ?? null,
    questionBanks: Boolean(merged.questionBanks),
    announcements: Boolean(merged.announcements),
    reports: Boolean(merged.reports),
    paidExams: Boolean(merged.paidExams),
    liveCbt: Boolean(merged.liveCbt),
    maxStudents: merged.maxStudents ?? null,
    maxActiveExams: merged.maxActiveExams ?? null,
    maxExamsPerMonth: merged.maxExamsPerMonth ?? null,
    customDomain: Boolean(merged.customDomain),
    storageMb: merged.storageMb ?? null,
    maxImages: merged.maxImages ?? null,
    communityEnabled: Boolean(merged.communityEnabled),
  };
}

/** The plan a feature needs, for a 402's `details`. */
const requiredPlanFor = (feature) =>
  feature === 'paid_exams' || feature === 'live_cbt' ? 'studio' : 'pro';

const FEATURE_KEY_MAP = Object.freeze({
  paid_exams: 'paidExams',
  live_cbt: 'liveCbt',
  question_banks: 'questionBanks',
  announcements: 'announcements',
  reports: 'reports',
  custom_domain: 'customDomain',
  community_enabled: 'communityEnabled',
});

/**
 * Refuse a console action the organisation's plan does not include.
 *
 * The frontend hides and dims these, but the rule has to live here too: a direct call must not
 * reach a feature the plan never bought.
 */
export async function requireFeature(orgId, feature, message) {
  const ent = await entitlementsFor(orgId);
  const key = FEATURE_KEY_MAP[feature] ?? feature;
  if (ent[key] || ent[feature]) return ent;
  const requiredPlan = requiredPlanFor(feature);
  const error = new AppError(
    402,
    'PLAN_REQUIRED',
    message ?? `This feature is part of the ${requiredPlan === 'studio' ? 'Studio' : 'Pro'} plan.`,
  );
  error.details = { feature, requiredPlan };
  throw error;
}

/**
 * True when the org can perform subscription-gated mutations (create/publish/sell/start new attempts).
 * Active or `past_due` within grace is writable; expired/cancelled/none falls to read-only for paid features.
 */
export async function subscriptionWritable(orgId) {
  const now = new Date();
  const subs = await Subscription.find({
    organization: orgId,
    status: { $in: ['active', 'past_due'] },
  })
    .sort({ createdAt: -1 })
    .lean();
  return subs.some((sub) => ['active', 'past_due'].includes(effectiveSubscriptionStatus(sub, now)));
}

export async function requireWritableSubscription(orgId) {
  // Writable under the effective plan (Free fallback included); paid features are gated
  // separately by requireFeature against the time-aware entitlements above.
  if (await subscriptionWritable(orgId)) return;
  const latest = await Subscription.findOne({ organization: orgId, planKey: { $ne: 'free' } })
    .sort({ createdAt: -1 })
    .lean();
  if (!latest) return; // never had paid subscription
  if (effectiveSubscriptionStatus(latest) === 'expired') {
    const err = new AppError(402, 'SUBSCRIPTION_EXPIRED', 'Your subscription has expired. Renew to continue making changes; you can still view and export your data.');
    err.details = { subscriptionStatus: 'expired' };
    throw err;
  }
}

export default entitlementsFor;

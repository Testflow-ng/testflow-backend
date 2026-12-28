import { Subscription } from '../models/Subscription.js';
import { recordAction } from './audit.service.js';
import { applyScheduledDowngrades, enforcePlanForOrgs } from './orgSubscription.service.js';
import { SUBSCRIPTION_GRACE_DAYS } from './entitlements.js';

const GRACE_MS = SUBSCRIPTION_GRACE_DAYS * 24 * 60 * 60 * 1000;

/**
 * Subscription lifecycle transitions. Idempotent and safe to run on a schedule from every
 * API instance (the job wrapper takes a lease lock; the transitions themselves are
 * state-guarded updates, so a double run changes nothing the second time).
 *
 * Grace is anchored to the period end, not to whenever this runs: an organisation that
 * lapsed months ago expires in this run instead of receiving a fresh grace week.
 */
export const runSubscriptionLifecycle = async (now = new Date()) => {
  // 0. Scheduled downgrades first, so a plan that waited for period end to drop is never
  //    mistaken for an unpaid one.
  const downgradedOrgs = await applyScheduledDowngrades(now);

  // 1. active -> past_due once the paid period has ended, grace ending 7 days after period end.
  const lapsing = await Subscription.find(
    { status: 'active', planKey: { $ne: 'free' }, currentPeriodEnd: { $lt: now } },
    { organization: 1 },
  ).lean();
  const pastDueResult = await Subscription.updateMany(
    { status: 'active', planKey: { $ne: 'free' }, currentPeriodEnd: { $lt: now } },
    [
      {
        $set: {
          status: 'past_due',
          graceEndsAt: { $add: ['$currentPeriodEnd', GRACE_MS] },
        },
      },
    ],
  );
  if (pastDueResult.modifiedCount > 0) {
    await recordAction({
      actorId: 'system', action: 'SUBSCRIPTION_EXPIRE', targetType: 'Organization',
      metadata: { expiredCount: pastDueResult.modifiedCount },
    });
  }

  // 2. past_due -> expired once grace has ended (including rows step 1 just moved whose
  //    grace was already over).
  const expiredResult = await Subscription.updateMany(
    { status: 'past_due', graceEndsAt: { $lt: now } },
    { status: 'expired' },
  );
  if (expiredResult.modifiedCount > 0) {
    await recordAction({
      actorId: 'system', action: 'SUBSCRIPTION_LIFECYCLE', targetType: 'Organization',
      metadata: { fromPastDueToExpired: expiredResult.modifiedCount },
    });
  }

  // 3. Clean up abandoned initialized subscriptions older than 30 days.
  const staleResult = await Subscription.deleteMany({
    status: 'initialized',
    createdAt: { $lt: new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000) },
  });
  if (staleResult.deletedCount > 0) {
    await recordAction({
      actorId: 'system', action: 'SUBSCRIPTION_CLEANUP', targetType: 'Organization',
      metadata: { deletedStale: staleResult.deletedCount },
    });
  }

  // 4. Unpublish the live and paid exams a lapsed/downgraded plan no longer allows.
  const touched = [...downgradedOrgs, ...lapsing.map((sub) => sub.organization)];
  const enforced = await enforcePlanForOrgs(touched);

  const summary = {
    downgrades: downgradedOrgs.length,
    activeToPastDue: pastDueResult.modifiedCount,
    pastDueToExpired: expiredResult.modifiedCount,
    staleDeleted: staleResult.deletedCount,
    orgsEnforced: enforced.orgs,
    liveUnpublished: enforced.liveUnpublished,
    paidUnpublished: enforced.paidUnpublished,
  };
  console.log(
    `Lifecycle: downgrades=${summary.downgrades}, active→past_due=${summary.activeToPastDue}, ` +
      `past_due→expired=${summary.pastDueToExpired}, stale_init_delete=${summary.staleDeleted}, ` +
      `orgs_enforced=${summary.orgsEnforced}, live_unpublished=${summary.liveUnpublished}, paid_unpublished=${summary.paidUnpublished}`,
  );
  return summary;
};

export default runSubscriptionLifecycle;

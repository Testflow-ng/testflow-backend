import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';
import { runLifecycle } from './lifecycle.job.js';
import { runRetention } from './retention.job.js';
import { runSubscriptionReminderJob } from './subscriptionReminder.job.js';
import { runDataRetentionJob } from './dataRetention.job.js';
import { runSubscriptionLifecycleJob } from './subscriptionLifecycle.job.js';
import { runWithdrawalReconcileJob } from './withdrawalReconcile.job.js';

const timers = [];

/**
 * In-process scheduler (the project has no queue/worker infrastructure). Each
 * tick takes a Mongo lease lock, so running multiple API instances is safe.
 */
export const startAdsScheduler = () => {
  if (config.ADS_JOBS_ENABLED !== 'true' || config.isTest) return;
  const safe = (fn, name) => () => fn().catch((e) => logger.error(`[job:${name}] tick error`, e));
  timers.push(setInterval(safe(runLifecycle, 'ads-lifecycle'), 60 * 1000));
  timers.push(setInterval(safe(runRetention, 'ads-retention'), 60 * 60 * 1000));
  // First pass shortly after boot catches anything missed while the server was down.
  timers.push(setTimeout(safe(runLifecycle, 'ads-lifecycle'), 5_000));
  timers.push(setTimeout(safe(runRetention, 'ads-retention'), 30_000));
  timers.forEach((t) => t.unref());
  logger.info('Ads scheduler started (lifecycle: 1m, retention: 1h)');
};

export const startSubscriptionScheduler = () => {
  if (config.isTest) return;
  const safe = (fn, name) => () => fn().catch((e) => logger.error(`[job:${name}] tick error`, e));
  // Run subscription expiry reminder check once every hour
  timers.push(setInterval(safe(runSubscriptionReminderJob, 'subscription-expiry-reminder'), 60 * 60 * 1000));
  // Initial check 15 seconds after server startup
  timers.push(setTimeout(safe(runSubscriptionReminderJob, 'subscription-expiry-reminder'), 15_000));
  // Lifecycle transitions (active -> past_due -> expired, scheduled downgrades) hourly under
  // a lease lock; first pass shortly after boot catches anything missed while down.
  // Off with the rest of Testflow for Everyone: it emails organisers about plans they now have on Studio.
  if (config.EVERYONE_ENABLED === 'true') timers.push(setInterval(safe(runSubscriptionLifecycleJob, 'subscription-lifecycle'), 60 * 60 * 1000));
  if (config.EVERYONE_ENABLED === 'true') timers.push(setTimeout(safe(runSubscriptionLifecycleJob, 'subscription-lifecycle'), 20_000));
  // Withdrawal reconciliation (unknown provider outcomes) every 15 minutes.
  timers.push(setInterval(safe(runWithdrawalReconcileJob, 'withdrawal-reconcile'), 15 * 60 * 1000));
  timers.push(setTimeout(safe(runWithdrawalReconcileJob, 'withdrawal-reconcile'), 25_000));
  timers.forEach((t) => t.unref());
  logger.info('Subscription scheduler started (reminders + lifecycle: 1h)');
};

export const startDataRetentionScheduler = () => {
  if (config.isTest) return;
  const safe = (fn, name) => () => fn().catch((e) => logger.error(`[job:${name}] tick error`, e));
  // Run data retention sweep every 6 hours
  timers.push(setInterval(safe(runDataRetentionJob, 'data-retention'), 6 * 60 * 60 * 1000));
  // Initial sweep 45 seconds after server startup
  timers.push(setTimeout(safe(runDataRetentionJob, 'data-retention'), 45_000));
  timers.forEach((t) => t.unref());
  logger.info('Data retention scheduler started (frequency: 6h)');
};

export const stopAdsScheduler = () => timers.splice(0).forEach((t) => { clearInterval(t); clearTimeout(t); });

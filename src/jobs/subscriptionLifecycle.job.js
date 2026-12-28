import { runJob } from './runner.js';
import { runSubscriptionLifecycle } from '../services/subscriptionLifecycle.service.js';

/**
 * Scheduled subscription lifecycle under the shared lease lock, so multiple API instances
 * cannot run it at once. Entitlements are time-aware regardless; this keeps stored state,
 * downgrades and exam enforcement in step.
 */
export const runSubscriptionLifecycleJob = () =>
  runJob('subscription-lifecycle', async (ctx) => {
    const summary = await runSubscriptionLifecycle();
    for (const [key, value] of Object.entries(summary)) ctx.count(key, value);
  }, { lockTtlMs: 10 * 60 * 1000 });

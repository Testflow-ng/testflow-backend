import { runJob } from './runner.js';
import { reconcileWithdrawals } from '../services/orgWithdrawal.service.js';

/**
 * Unknown-outcome withdrawals are settled from provider truth on a schedule,
 * under the shared lease lock. Wallet mode stays off (direct splits) until
 * this has run clean against Paystack test mode; the sweep is harmless while
 * off because there are no in-flight rows to reconcile.
 */
export const runWithdrawalReconcileJob = () =>
  runJob('withdrawal-reconcile', async (ctx) => {
    const summary = await reconcileWithdrawals();
    for (const [key, value] of Object.entries(summary)) ctx.count(key, value);
  }, { lockTtlMs: 10 * 60 * 1000 });

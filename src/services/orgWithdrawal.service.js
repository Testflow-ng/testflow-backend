import crypto from 'node:crypto';
import mongoose from 'mongoose';
import { payoutMode, walletMode } from '../config/payoutMode.js';
import { AppError } from '../utils/AppError.js';
import { Organization } from '../models/Organization.js';
import { OrgPayment } from '../models/OrgPayment.js';
import { OrgWithdrawal } from '../models/OrgWithdrawal.js';
import { User } from '../models/User.js';
import { createTransferRecipient, initiateTransfer, fetchTransferStatus, transfersAvailable, verifyPaystackSignature } from './orgPaystack.service.js';
import { sendWithdrawalEmail } from './email.service.js';
import { logger } from '../utils/logger.js';

/**
 * The organisation wallet and withdrawals.
 *
 * Payments for an organisation's exams land in Testflow's own Paystack balance (`settledTo: 'wallet'`).
 * The organisation's share is credited to its wallet, and the owner moves it to the saved bank account
 * with a withdrawal, which is a Paystack transfer from that balance.
 *
 * The balance is never stored; it is computed: shares earned, minus withdrawals that are pending,
 * processing or successful. A failed withdrawal therefore gives the money back by itself. Older
 * payments that Paystack already settled straight to the bank (`settledTo: 'subaccount'`) are not counted.
 */

export const MIN_WITHDRAWAL_KOBO = 100_000; // N1,000
export const WITHDRAWAL_PREFIX = 'WD-';
const LOCK_MS = 30_000;
const IN_FLIGHT = ['pending', 'processing'];

/** Paystack's NGN transfer fee, taken out of the withdrawal: N10 up to N5,000, N25 up to N50,000, else N50. */
export const transferFeeKobo = (amountKobo) => (amountKobo <= 500_000 ? 1000 : amountKobo <= 5_000_000 ? 2500 : 5000);

const view = (w) => ({
  id: String(w._id),
  reference: w.reference,
  status: w.status,
  currency: w.currency,
  amountKobo: w.amountKobo,
  feeKobo: w.feeKobo,
  netKobo: w.netKobo,
  accountName: w.accountName ?? null,
  accountLast4: w.accountNumber ? String(w.accountNumber).slice(-4) : null,
  failureReason: w.status === 'failed' ? (w.failureReason ?? null) : null,
  needsReconciliation: Boolean(w.needsReconciliation),
  requestedAt: w.createdAt,
  completedAt: w.completedAt ?? null,
});

const balances = async (orgId) => {
  const oid = new mongoose.Types.ObjectId(String(orgId));
  const [earned, spent] = await Promise.all([
    OrgPayment.aggregate([
      { $match: { organization: oid, status: 'paid', settledTo: 'wallet' } },
      { $group: { _id: null, total: { $sum: '$orgShareKobo' } } },
    ]),
    OrgWithdrawal.aggregate([
      { $match: { organization: oid, status: { $in: ['pending', 'processing', 'success'] } } },
      { $group: { _id: '$status', total: { $sum: '$amountKobo' } } },
    ]),
  ]);
  const earnedKobo = earned[0]?.total ?? 0;
  const byStatus = Object.fromEntries(spent.map((row) => [row._id, row.total]));
  const withdrawnKobo = byStatus.success ?? 0;
  const pendingKobo = (byStatus.pending ?? 0) + (byStatus.processing ?? 0);
  return { earnedKobo, withdrawnKobo, pendingKobo, availableKobo: Math.max(0, earnedKobo - withdrawnKobo - pendingKobo) };
};

export const getWallet = async (orgId) => {
  const org = await Organization.findById(orgId).select('payout').lean();
  const payout = org?.payout ?? {};
  const b = await balances(orgId);
  return {
    mode: payoutMode(),
    currency: 'NGN',
    ...b,
    minimumKobo: MIN_WITHDRAWAL_KOBO,
    payoutReady: payout.status === 'active',
    account: payout.status === 'active'
      ? { accountName: payout.accountName ?? null, last4: payout.accountNumber ? String(payout.accountNumber).slice(-4) : null, bankCode: payout.bankCode ?? null }
      : null,
  };
};

export const listWithdrawals = async (orgId, { page = 1, limit = 20 } = {}) => {
  const [rows, total] = await Promise.all([
    OrgWithdrawal.find({ organization: orgId }).sort({ createdAt: -1 }).skip((page - 1) * limit).limit(limit).lean(),
    OrgWithdrawal.countDocuments({ organization: orgId }),
  ]);
  return { items: rows.map(view), page, limit, total };
};

const notify = async (orgId, kind, withdrawal) => {
  try {
    const org = await Organization.findById(orgId).select('name ownerUser').lean();
    const owner = org?.ownerUser ? await User.findById(org.ownerUser).select('email fullName').lean() : null;
    await sendWithdrawalEmail({ to: owner?.email, name: owner?.fullName, orgName: org?.name, kind, withdrawal });
  } catch (error) {
    logger.warn?.({ err: error }, 'withdrawal email failed');
  }
};

const settleAs = async (reference, from, set) =>
  OrgWithdrawal.findOneAndUpdate({ reference, status: { $in: from } }, { $set: set }, { new: true });

/** Take the money out of the wallet and start the bank transfer. Owner only (enforced by the route). */
export const requestWithdrawal = async (orgId, userId, { amountKobo }) => {
  if (!walletMode()) throw new AppError(409, 'WITHDRAWALS_OFF', 'Your earnings are paid straight to your bank account, so there is nothing to withdraw.');
  if (!Number.isInteger(amountKobo) || amountKobo < MIN_WITHDRAWAL_KOBO) {
    throw new AppError(422, 'AMOUNT_TOO_SMALL', `The smallest withdrawal is ₦${MIN_WITHDRAWAL_KOBO / 100}.`);
  }
  if (!transfersAvailable()) throw new AppError(503, 'PAYMENT_NOT_CONFIGURED', 'Withdrawals are not available yet.');

  const now = new Date();
  const locked = await Organization.findOneAndUpdate(
    { _id: orgId, $or: [{ withdrawLockUntil: null }, { withdrawLockUntil: { $lt: now } }] },
    { $set: { withdrawLockUntil: new Date(now.getTime() + LOCK_MS) } },
    { new: true },
  );
  if (!locked) throw new AppError(409, 'WITHDRAWAL_BUSY', 'Another withdrawal is being processed. Try again in a moment.');

  let row;
  try {
    const payout = locked.payout ?? {};
    if (payout.status !== 'active' || !payout.accountNumber || !payout.bankCode) {
      throw new AppError(422, 'PAYOUT_REQUIRED', 'Add your bank account before you withdraw.');
    }
    const { availableKobo } = await balances(orgId);
    if (amountKobo > availableKobo) {
      throw new AppError(422, 'INSUFFICIENT_BALANCE', 'That is more than your available balance.');
    }
    const feeKobo = transferFeeKobo(amountKobo);
    row = await OrgWithdrawal.create({
      organization: orgId,
      requestedBy: userId,
      reference: `${WITHDRAWAL_PREFIX}${crypto.randomBytes(10).toString('hex')}`,
      amountKobo,
      feeKobo,
      netKobo: amountKobo - feeKobo,
      status: 'pending',
      bankCode: payout.bankCode,
      accountNumber: payout.accountNumber,
      accountName: payout.accountName,
    });
  } finally {
    await Organization.updateOne({ _id: orgId }, { $set: { withdrawLockUntil: null } });
  }

  let transferStarted = false;
  try {
    let recipientCode = locked.payout.transferRecipientCode;
    if (!recipientCode) {
      ({ recipientCode } = await createTransferRecipient({ name: row.accountName || locked.name, bankCode: row.bankCode, accountNumber: row.accountNumber }));
      await Organization.updateOne({ _id: orgId }, { $set: { 'payout.transferRecipientCode': recipientCode } });
    }
    transferStarted = true;
    const sent = await initiateTransfer({ reference: row.reference, amountKobo: row.netKobo, recipientCode, reason: `Testflow payout for ${locked.name}` });
    if (sent.status === 'otp') {
      // A transfer exists provider-side awaiting OTP: never mark failed/refund.
      logger.error?.({ reference: row.reference }, 'Paystack wants an OTP for transfers: turn it off for API transfers');
      const held = await settleAs(row.reference, ['pending'], {
        status: 'processing', needsReconciliation: true, transferCode: sent.transferCode ?? null,
        failureReason: 'Provider requires OTP; awaiting reconciliation.',
      });
      if (held) await notify(orgId, 'requested', held);
      throw new AppError(503, 'TRANSFER_UNAVAILABLE', 'Withdrawals are temporarily unavailable. Please contact support.');
    }
    const done = sent.status === 'success';
    const updated = await settleAs(row.reference, ['pending'], {
      status: done ? 'success' : 'processing',
      transferCode: sent.transferCode,
      needsReconciliation: false,
      ...(done ? { completedAt: new Date() } : {}),
    });
    await notify(orgId, done ? 'success' : 'requested', updated ?? row);
    return view(updated ?? row);
  } catch (error) {
    if (error?.code === 'TRANSFER_UNAVAILABLE') throw error;
    // Ambiguous outcome (timeout, network, provider 5xx): the transfer may have
    // been accepted. Keep the row processing so the balance stays debited and
    // reconciliation/webhook settles from provider truth. Only a definitive
    // rejection refunds by marking failed.
    const definitive = !transferStarted || (error?.code === 'TRANSFER_FAILED' && !error?.ambiguous);
    if (!definitive) {
      const held = await settleAs(row.reference, ['pending'], {
        status: 'processing', needsReconciliation: true,
        failureReason: `Outcome unknown: ${error.message?.slice(0, 160) ?? 'provider error'}`,
      });
      if (held) await notify(orgId, 'requested', held);
      throw new AppError(503, 'TRANSFER_UNKNOWN', 'We could not confirm the transfer. Your balance is held while we check with the provider; do not retry yet.');
    }
    const failed = await settleAs(row.reference, ['pending'], { status: 'failed', needsReconciliation: false, failureReason: error.message?.slice(0, 200) ?? 'Transfer failed', completedAt: new Date() });
    if (failed) await notify(orgId, 'failed', failed);
    throw error;
  }
};

/** Paystack's transfer.success / transfer.failed / transfer.reversed. Safe to receive twice. */
export const handleTransferWebhook = async (rawBody, signature, body) => {
  if (!verifyPaystackSignature(rawBody, signature)) throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid payment signature.');
  const type = body?.event;
  const reference = body?.data?.reference;
  if (!reference || !String(type).startsWith('transfer.')) return { ignored: true };

  if (type === 'transfer.success') {
    // Provider truth beats local state: even a locally-failed row settles to
    // success, closing the double-pay window instead of ignoring the webhook.
    const w = await settleAs(reference, [...IN_FLIGHT, 'failed'], {
      status: 'success', completedAt: new Date(), failureReason: null, needsReconciliation: false,
      ...(body.data.transfer_code ? { transferCode: body.data.transfer_code } : {}),
    });
    if (w) {
      if (w.needsReconciliation) logger.error?.({ reference }, 'withdrawal settled by webhook after unknown outcome');
      await notify(w.organization, 'success', w);
    }
    return { handled: true, status: w ? 'success' : 'unchanged' };
  }
  if (type === 'transfer.failed' || type === 'transfer.reversed') {
    const reason = String(body.data.reason ?? body.data.gateway_response ?? 'The bank did not accept the transfer.').slice(0, 200);
    const w = await settleAs(reference, [...IN_FLIGHT, 'success'], { status: 'failed', failureReason: reason, completedAt: new Date(), needsReconciliation: false });
    if (w) await notify(w.organization, 'failed', w);
    return { handled: true, status: w ? 'failed' : 'unchanged' };
  }
  return { ignored: true };
};

/**
 * Reconciliation sweep for unknown-outcome withdrawals: re-query the provider
 * by reference and settle from its answer. Safe to run repeatedly; rows the
 * provider has never heard of (not_found, older than the grace window) are
 * marked failed so the balance is released. Wallet mode stays off until this
 * has run clean in test mode.
 */
export const reconcileWithdrawals = async ({ limit = 50, graceMs = 30 * 60_000 } = {}) => {
  const rows = await OrgWithdrawal.find({
    $or: [
      { status: 'processing', needsReconciliation: true },
      { status: 'pending', createdAt: { $lt: new Date(Date.now() - graceMs) } },
    ],
  }).sort({ createdAt: 1 }).limit(limit);
  const summary = { checked: 0, success: 0, failed: 0, stillProcessing: 0 };
  for (const row of rows) {
    summary.checked += 1;
    let provider;
    try {
      provider = await fetchTransferStatus(row.reference);
    } catch {
      summary.stillProcessing += 1;
      continue;
    }
    if (provider.status === 'success') {
      const w = await settleAs(row.reference, [...IN_FLIGHT, 'failed'], {
        status: 'success', completedAt: new Date(), failureReason: null,
        needsReconciliation: false, transferCode: provider.transferCode ?? row.transferCode,
      });
      if (w) { summary.success += 1; await notify(w.organization, 'success', w); }
    } else if (['failed', 'reversed', 'abandoned'].includes(provider.status)
      || (provider.status === 'not_found' && Date.now() - new Date(row.createdAt).getTime() > graceMs)) {
      const w = await settleAs(row.reference, IN_FLIGHT, {
        status: 'failed', completedAt: new Date(), needsReconciliation: false,
        failureReason: provider.status === 'not_found' ? 'Provider has no transfer for this reference.' : 'The bank did not accept the transfer.',
      });
      if (w) { summary.failed += 1; await notify(w.organization, 'failed', w); }
    } else {
      summary.stillProcessing += 1;
    }
  }
  return summary;
};

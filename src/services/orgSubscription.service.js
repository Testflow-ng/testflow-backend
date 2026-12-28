import crypto from 'node:crypto';
import { config } from '../config/env.js';
import { Subscription } from '../models/Subscription.js';
import { SubscriptionPayment } from '../models/SubscriptionPayment.js';
import { PlanDefinition } from '../models/PlanDefinition.js';
import { OrgMembership } from '../models/OrgMembership.js';
import { Organization } from '../models/Organization.js';
import { OrgExam } from '../models/OrgExam.js';
import { User } from '../models/User.js';
import { AppError } from '../utils/AppError.js';
import { recordAction } from './audit.service.js';
import { extractProviderFeeKobo } from '../utils/paystackFee.js';
import { trackServerEvent } from './productAnalytics.service.js';
import { entitlementsFor, requireWritableSubscription } from './entitlements.js';
import { sendPlanChangeEmail } from './email.service.js';
import {
  orgPaystackConfigured,
  initializeOrgTransaction,
  verifyOrgTransaction,
  fetchOrgTransaction,
  normalizePaystackTransferInstructions,
} from './orgPaystack.service.js';

/**
 * Plan checkout, upgrades and renewals.
 *
 * Prices come from `PlanDefinition`, never the request. An upgrade charges only the prorated
 * difference for the days left in the current period; a downgrade is scheduled for the period end
 * and charges nothing now. A payment activates the subscription only after the provider confirms
 * it, and re-verifying or re-delivering the webhook never extends the pass twice.
 */

const PLAN_RANK = Object.freeze({ free: 0, pro: 1, studio: 2 });
const PERIOD_MS = 30 * 24 * 60 * 60 * 1000;

const referenceFor = () => `SUB-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;

const requireProvider = () => {
  if (!orgPaystackConfigured()) {
    throw new AppError(503, 'PAYMENT_NOT_CONFIGURED', 'Payments are not configured yet.');
  }
};

const transferView = (instructions) => {
  if (!instructions) return null;
  const src = typeof instructions.toObject === 'function' ? instructions.toObject() : instructions;
  const view = {
    bankName: src.bankName ?? null,
    accountName: src.accountName ?? null,
    accountNumber: src.accountNumber ?? null,
    amountKobo: src.amountKobo ?? null,
    currency: src.currency ?? null,
    expiresAt: src.expiresAt ?? null,
    displayText: src.displayText ?? null,
    transferReference: src.transferReference ?? null,
    channel: src.channel ?? null,
  };
  return Object.values(view).some((v) => v != null) ? view : null;
};

export const paymentView = (payment) => {
  const method = payment.paymentMethod ?? (payment.transferInstructions ? 'paystack_bank_transfer' : 'paystack_checkout');
  return {
    id: String(payment._id),
    reference: payment.reference,
    kind: payment.kind,
    planKey: payment.planKey,
    amountKobo: payment.amountKobo,
    currency: payment.currency,
    status: payment.status,
    paymentMethod: method,
    provider: payment.provider ?? null,
    authorizationUrl: payment.authorizationUrl ?? null,
    transferInstructions: transferView(payment.transferInstructions),
    providerChannel: payment.providerChannel ?? null,
    paidAt: payment.paidAt ?? null,
    verifiedAt: payment.verifiedAt ?? null,
  };
};

const planOrThrow = async (planKey) => {
  const plan = await PlanDefinition.findOne({ key: planKey, available: { $ne: false } }).lean();
  if (!plan) throw new AppError(400, 'PLAN_UNAVAILABLE', `Plan "${planKey}" is not available.`);
  return plan;
};

const proratedAmount = (sub, targetPlan) => {
  const currentPrice = Number(sub.planSnapshot?.priceMinor ?? 0);
  if (sub.isTrial || sub.status !== 'active' || !sub.currentPeriodEnd) return targetPlan.priceMinor;
  const remainingMs = new Date(sub.currentPeriodEnd).getTime() - Date.now();
  if (remainingMs <= 0) return targetPlan.priceMinor;
  const daysLeft = remainingMs / (24 * 60 * 60 * 1000);
  const difference = Math.round(((targetPlan.priceMinor - currentPrice) * daysLeft) / 30);
  return Math.max(0, difference);
};

const checkoutShape = (payment) => ({
  paymentId: String(payment._id),
  reference: payment.reference,
  amountKobo: payment.amountKobo,
  currency: payment.currency,
  authorizationUrl: payment.authorizationUrl ?? null,
  paymentMethod: payment.paymentMethod ?? 'paystack_checkout',
  transferInstructions: transferView(payment.transferInstructions),
  payment: paymentView(payment),
});

const applyProviderInit = (payment, initialized) => {
  if (!initialized) return;
  if (initialized.authorizationUrl != null) payment.authorizationUrl = initialized.authorizationUrl;
  if (initialized.transferInstructions) payment.transferInstructions = initialized.transferInstructions;
  if (initialized.channel) payment.providerChannel = initialized.channel;
  if (initialized.transactionId) payment.providerTransactionId = initialized.transactionId;
  if (initialized.reference && !payment.reference) payment.reference = initialized.reference;
};

/**
 * Create a provider checkout for `sub`. Reusing the idempotency key returns the first payment.
 * For an existing initialized payment, this never creates a duplicate provider transaction: it
 * returns the stored pending payment (and may refresh missing transfer instructions) so refreshes
 * and retries are safe.
 */
const startCheckout = async ({ org, user, sub, planKey, kind, amountKobo, idempotencyKey, paymentMethod = 'paystack_bank_transfer' }) => {
  const plan = await planOrThrow(planKey);
  if (idempotencyKey) {
    const existing = await SubscriptionPayment.findOne({ organization: org._id, idempotencyKey });
    if (existing) {
      if (String(existing.subscription) !== String(sub._id)) {
        throw new AppError(409, 'IDEMPOTENCY_CONFLICT', 'That payment reference belongs to another subscription.');
      }
      // Idempotent recovery: pending/paid/failed outcomes are returned, never re-initialized.
      return { ...checkoutShape(existing), reused: true, status: existing.status };
    }
  }
  requireProvider();

  // Native bank transfer is the default for subscription payments. Keep checkout redirect support
  // only as an explicit compatibility path; student paid-exam flows still use checkout redirect.
  const useBankTransfer = paymentMethod === 'paystack_bank_transfer';
  const payment = await SubscriptionPayment.create({
    reference: referenceFor(),
    organization: org._id,
    subscription: sub._id,
    kind,
    planKey,
    amountKobo,
    currency: plan.currency ?? 'NGN',
    status: 'initialized',
    provider: 'paystack',
    paymentMethod: useBankTransfer ? 'paystack_bank_transfer' : 'paystack_checkout',
    // Omit the key entirely when absent: a unique+sparse index still indexes an explicit null, so
    // two keyless checkouts would collide.
    ...(idempotencyKey ? { idempotencyKey } : {}),
  });

  const callbackUrl = `${config.CLIENT_URL}/workspace/billing/complete`;
  let initialized;
  try {
    initialized = await initializeOrgTransaction({
      reference: payment.reference,
      email: user.email,
      amountKobo: payment.amountKobo,
      currency: payment.currency,
      callbackUrl,
      ...(useBankTransfer ? { channels: ['bank_transfer'] } : {}),
      metadata: {
        kind: 'subscription',
        paymentMethod: payment.paymentMethod,
        organizationId: String(org._id),
        subscriptionId: String(sub._id),
        planKey,
      },
    });
  } catch (error) {
    await SubscriptionPayment.updateOne({ _id: payment._id }, { $set: { status: 'failed' } });
    throw error;
  }
  applyProviderInit(payment, initialized);
  await payment.save();
  return { ...checkoutShape(payment), reused: false, status: payment.status };
};

export const startSubscriptionCheckout = async ({ org, user, sub, planKey, paymentMethod, idempotencyKey }) => {
  await requireWritableSubscription(org._id);
  // From Free or a trial, the plan being bought comes from the request (never its price).
  if ((sub.planKey === 'free' || sub.isTrial) && planKey && planKey !== 'free') {
    const target = await planOrThrow(planKey);
    return startCheckout({ org, user, sub, planKey: target.key, kind: 'new', amountKobo: target.priceMinor, idempotencyKey, paymentMethod });
  }
  if (sub.planKey === 'free') throw new AppError(422, 'PLAN_UNAVAILABLE', 'The Free plan has nothing to check out.');
  const plan = await planOrThrow(sub.planKey);
  return startCheckout({ org, user, sub, planKey: plan.key, kind: 'renewal', amountKobo: plan.priceMinor, idempotencyKey, paymentMethod });
};

export const upgradeSubscription = async ({ org, user, sub, planKey, idempotencyKey, paymentMethod }) => {
  await requireWritableSubscription(org._id);
  const target = await planOrThrow(planKey);
  // A trial is not a purchase: choosing any paid plan during it (even Studio itself) is a full-price checkout.
  if (sub.isTrial) {
    return startCheckout({ org, user, sub, planKey: target.key, kind: 'new', amountKobo: target.priceMinor, idempotencyKey, paymentMethod });
  }
  if (target.key === sub.planKey) return { noop: true };

  if (PLAN_RANK[target.key] <= PLAN_RANK[sub.planKey]) {
    // A downgrade is scheduled, not charged: access continues until the current period ends.
    sub.pendingPlanKey = target.key;
    await sub.save();
    return { downgrade: true };
  }

  const amountKobo = proratedAmount(sub, target);
  return startCheckout({ org, user, sub, planKey: target.key, kind: 'upgrade', amountKobo, idempotencyKey, paymentMethod });
};

export const renewSubscription = async ({ org, user, sub, idempotencyKey, paymentMethod }) => {
  await requireWritableSubscription(org._id);
  if (sub.planKey === 'free') throw new AppError(422, 'PLAN_UNAVAILABLE', 'The Free plan has nothing to renew.');
  const plan = await planOrThrow(sub.planKey);
  return startCheckout({ org, user, sub, planKey: plan.key, kind: 'renewal', amountKobo: plan.priceMinor, idempotencyKey, paymentMethod });
};

const cancelOtherActive = (organizationId, keepId) =>
  Subscription.updateMany(
    { organization: organizationId, _id: { $ne: keepId }, status: 'active' },
    { $set: { status: 'cancelled' } },
  );

const activate = async (payment) => {
  // A plan made unavailable after payment must not strand activation: money was
  // taken at the snapshot terms, so availability is a checkout gate, not here.
  const plan = await PlanDefinition.findOne({ key: payment.planKey }).lean()
    ?? { key: payment.planKey, priceMinor: payment.amountKobo, currency: payment.currency, entitlements: {} };
  const sub = await Subscription.findById(payment.subscription);
  if (!sub) throw new AppError(404, 'NOT_FOUND', 'Subscription not found.');
  // The paid period runs from when the provider took the money, not from when
  // a heal happens to run, so late activation never gifts a fresh 30 days.
  const now = payment.paidAt ? new Date(payment.paidAt) : new Date();
  const isRenewalAfterActive =
    payment.kind === 'renewal' && !sub.isTrial && sub.currentPeriodEnd && new Date(sub.currentPeriodEnd).getTime() > now.getTime()
    && sub.lastPaymentId !== String(payment._id);
  const endsAt = isRenewalAfterActive
    ? new Date(new Date(sub.currentPeriodEnd).getTime() + PERIOD_MS)
    : new Date(now.getTime() + PERIOD_MS);

  sub.planKey = plan.key;
  sub.status = 'active';
  sub.planSnapshot = {
    priceMinor: plan.priceMinor,
    currency: plan.currency,
    entitlements: plan.entitlements,
  };
  sub.currentPeriodStart = now;
  sub.currentPeriodEnd = endsAt;
  sub.pendingPlanKey = undefined;
  // Paying ends the trial; the paid period starts from now.
  sub.isTrial = false;
  sub.trialEndsAt = undefined;
  sub.provider = 'paystack';
  sub.providerReference = payment.reference;
  sub.lastPaymentId = String(payment._id);
  await sub.save();
  await cancelOtherActive(payment.organization, sub._id);
  return sub;
};

/**
 * Safety net for "paid but still on Free". A payment is marked paid before the subscription is
 * changed, so a failure in between (or an old build) leaves money taken and the plan unchanged.
 * This finds the organisation's latest paid payment still inside its 30-day period and, when the
 * subscription does not already reflect it, runs the activation again. Safe to call repeatedly.
 */
const ACTIVATION_LEASE_MS = 2 * 60_000;

/** Activate a paid payment exactly once, under a short lease on the payment row. */
const activateOnce = async (payment) => {
  const current = await SubscriptionPayment.findById(payment._id);
  if (!current || current.status !== 'paid') return Subscription.findById(payment.subscription);
  if (current.activatedAt) return Subscription.findById(payment.subscription);
  // Legacy paid rows predate the activation stamp and were activated by the old flow.
  const raw = await SubscriptionPayment.collection.findOne(
    { _id: current._id }, { projection: { activatedAt: 1 } },
  ).catch(() => null);
  if (raw && !('activatedAt' in raw)) {
    const sub = await Subscription.findById(payment.subscription);
    if (sub?.lastPaymentId === String(payment._id) && sub.status === 'active') {
      await SubscriptionPayment.updateOne({ _id: current._id }, { $set: { activatedAt: current.paidAt ?? new Date() } });
      return sub;
    }
  }
  const now = new Date();
  const stale = new Date(now.getTime() - ACTIVATION_LEASE_MS);
  const claimed = await SubscriptionPayment.findOneAndUpdate(
    {
      _id: current._id, status: 'paid', activatedAt: null,
      $or: [{ activationClaimedAt: null }, { activationClaimedAt: { $exists: false } }, { activationClaimedAt: { $lt: stale } }],
    },
    { $set: { activationClaimedAt: now } },
    { new: true },
  );
  if (!claimed) return Subscription.findById(payment.subscription);
  try {
    const sub = await activate(claimed);
    await SubscriptionPayment.updateOne(
      { _id: claimed._id, status: 'paid' },
      { $set: { activatedAt: now, activationClaimedAt: null } },
    );
    return sub;
  } catch (error) {
    await SubscriptionPayment.updateOne({ _id: claimed._id }, { $set: { activationClaimedAt: null } }).catch(() => {});
    throw error;
  }
};

export const healPaidSubscription = async (organizationId) => {
  const since = new Date(Date.now() - PERIOD_MS);
  const payment = await SubscriptionPayment.findOne({
    organization: organizationId,
    status: 'paid',
    planKey: { $ne: 'free' },
    paidAt: { $gte: since },
  }).sort({ paidAt: -1 });
  if (!payment) return null;
  const sub = await Subscription.findById(payment.subscription);
  if (sub && sub.status === 'active' && sub.planKey === payment.planKey && sub.lastPaymentId === String(payment._id)) {
    if (!payment.activatedAt) await activateOnce(payment).catch(() => null);
    return null;
  }
  // A later payment already moved the subscription on (renewal/upgrade): nothing to repair.
  if (sub && sub.lastPaymentId && sub.lastPaymentId !== String(payment._id)) {
    const last = await SubscriptionPayment.findById(sub.lastPaymentId).lean();
    if (last && last.paidAt && payment.paidAt && new Date(last.paidAt) >= new Date(payment.paidAt) && sub.status === 'active') return null;
  }
  return activateOnce(payment);
};

const settlePaid = async (payment, { amountKobo, currency, paidAt, transferInstructions, channel, transactionId, providerFeeKobo, fees, raw }) => {
  const capturedFeeKobo = extractProviderFeeKobo({ providerFeeKobo, fees, raw });
  if (Number(amountKobo) !== Number(payment.amountKobo) || String(currency).toUpperCase() !== String(payment.currency).toUpperCase()) {
    await SubscriptionPayment.updateOne(
      { _id: payment._id, status: { $in: ['initialized', 'failed', 'abandoned'] } },
      { $set: { status: 'failed' } },
    );
    throw new AppError(409, 'PAYMENT_MISMATCH', 'The amount or currency confirmed by the provider does not match this payment.');
  }
  const claimed = await SubscriptionPayment.findOneAndUpdate(
    { _id: payment._id, status: { $in: ['initialized', 'failed', 'abandoned'] } },
    {
      $set: {
        status: 'paid',
        paidAt: paidAt ?? new Date(),
        verifiedAt: new Date(),
        activatedAt: null,
        activationClaimedAt: null,
        ...(transferInstructions ? { transferInstructions } : {}),
        ...(channel ? { providerChannel: channel } : {}),
        ...(transactionId ? { providerTransactionId: String(transactionId) } : {}),
        ...(capturedFeeKobo != null ? { providerFeeKobo: capturedFeeKobo } : {}),
      },
    },
    { new: true },
  );
  if (!claimed) {
    const current = await SubscriptionPayment.findById(payment._id);
    await healPaidSubscription(payment.organization).catch(() => null);
    const sub = await Subscription.findById(payment.subscription);
    return { status: 'paid', duplicate: true, payment: current, subscription: sub };
  }
  const sub = await activateOnce(claimed);
  trackServerEvent('subscription_verified', { organizationId: claimed.organization, properties: { planKey: claimed.planKey, stream: 'org_subscription', amountKobo: claimed.amountKobo } });
  return { status: 'paid', duplicate: false, payment: claimed, subscription: sub };
};

/** Membership gate for a payment reference: only owner or admin of the paying org. */
export const assertPaymentAccess = async (userId, payment) => {
  const membership = await OrgMembership.findOne({
    organization: payment.organization,
    user: userId,
    role: { $in: ['owner', 'admin'] },
    status: 'active',
  }).lean();
  if (!membership) throw new AppError(404, 'NOT_FOUND', 'Payment not found.');
};

export const verifySubscriptionPayment = async (userId, reference) => {
  const result = await getSubscriptionPaymentStatus(userId, { reference, refresh: true });

  // Preserve historical verify shape while including normalized payment.
  return result;
};

/** HMAC over the exact bytes, using the project's Paystack secret. */
const signatureValid = (rawBody, signature) => {
  if (!rawBody || !signature || !config.PAYSTACK_SECRET_KEY) return false;
  const expected = crypto.createHmac('sha512', config.PAYSTACK_SECRET_KEY).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(String(signature));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

export const handleSubscriptionWebhook = async (rawBody, signature, body) => {
  if (!signatureValid(rawBody, signature)) {
    throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid payment signature.');
  }
  const type = body?.event;
  const reference = body?.data?.reference;
  // Dedupe key includes the event type: charge.failed must never mask a later
  // charge.success for the same transaction.
  const eventId = body?.data?.id != null ? `${type}:${body.data.id}` : null;
  if (!type || !reference) return { ignored: true };

  const payment = await SubscriptionPayment.findOne({ reference });
  if (!payment) return { ignored: true };
  if (eventId && payment.processedEventIds?.includes(eventId)) {
    if (payment.status === 'paid') await healPaidSubscription(payment.organization).catch(() => null);
    return { handled: true, duplicate: true, status: payment.status };
  }

  const transferInstructions = body?.data ? normalizePaystackTransferInstructions(body.data) : null;
  // Persist transfer details without marking the event processed: the event is
  // only recorded after its handler succeeds, so a throwing settle is retried
  // by the provider instead of answered "duplicate" forever.
  const meta = {};
  if (transferInstructions && !payment.transferInstructions) meta.transferInstructions = transferInstructions;
  if (body?.data?.channel) meta.providerChannel = String(body.data.channel);
  if (Object.keys(meta).length) await SubscriptionPayment.updateOne({ _id: payment._id }, { $set: meta });

  const markProcessed = async () => {
    if (eventId) await SubscriptionPayment.updateOne({ _id: payment._id }, { $addToSet: { processedEventIds: eventId } });
  };

  if (type === 'charge.failed') {
    const failed = await SubscriptionPayment.findOneAndUpdate(
      { _id: payment._id, status: 'initialized' },
      { $set: { status: 'failed' } },
      { new: true },
    );
    await markProcessed();
    return { handled: true, status: failed?.status ?? payment.status };
  }
  if (type === 'refund.processed' || type === 'refund.success') {
    const refunded = await SubscriptionPayment.findOneAndUpdate(
      { _id: payment._id, status: 'paid' },
      { $set: { status: 'refunded' } },
      { new: true },
    );
    await markProcessed();
    return { handled: true, status: refunded?.status ?? payment.status };
  }
  if (type !== 'charge.success') return { ignored: true };

  const result = await settlePaid(payment, {
    amountKobo: body.data.amount,
    currency: body.data.currency,
    paidAt: body.data.paid_at ? new Date(body.data.paid_at) : new Date(),
    transferInstructions,
    channel: body?.data?.channel,
    transactionId: body?.data?.id,
    providerFeeKobo: body?.data?.fees ?? null,
  });
  await markProcessed();
  return { handled: true, duplicate: result.duplicate, status: result.status };
};

const assertPaymentInOrg = (payment, orgId) => {
  if (String(payment.organization) !== String(orgId)) {
    throw new AppError(404, 'NOT_FOUND', 'Payment not found.');
  }
};

/**
 * Status/refresh for a subscription payment. Safe to poll/refresh: returns the stored state,
 * optionally re-checking the provider for initialized payments and persisting any newly available
 * transfer instructions without creating a duplicate transaction.
 */
export const getSubscriptionPaymentStatus = async (userId, { orgId, reference, refresh = true }) => {
  const payment = await SubscriptionPayment.findOne({ reference });
  if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'That payment does not exist.');
  await assertPaymentAccess(userId, payment);
  if (orgId) assertPaymentInOrg(payment, orgId);

  if (payment.status === 'paid') {
    await healPaidSubscription(payment.organization).catch(() => null);
    const sub = await Subscription.findById(payment.subscription);
    return { status: 'paid', duplicate: true, payment, subscription: sub, refreshed: false };
  }
  if (payment.status === 'refunded') {
    const sub = await Subscription.findById(payment.subscription);
    return { status: payment.status, payment, subscription: sub, refreshed: false };
  }
  // failed/abandoned fall through to a provider re-check: a late bank transfer
  // resurrects them through settlePaid's atomic claim.

  if (!refresh) {
    const sub = await Subscription.findById(payment.subscription);
    return { status: 'pending', payment, subscription: sub, refreshed: false };
  }

  requireProvider();
  const provider = await (fetchOrgTransaction ? fetchOrgTransaction(reference) : verifyOrgTransaction(reference));
  if (provider.transferInstructions && !payment.transferInstructions) payment.transferInstructions = provider.transferInstructions;
  if (provider.channel) payment.providerChannel = provider.channel;
  if (provider.transactionId) payment.providerTransactionId = provider.transactionId;
  if (payment.isModified()) await payment.save();

  if (provider.status === 'success') {
    return { ...(await settlePaid(payment, provider)), refreshed: true };
  }
  if (provider.status === 'failed') {
    const failed = await SubscriptionPayment.findOneAndUpdate(
      { _id: payment._id, status: { $in: ['initialized', 'failed', 'abandoned'] } },
      { $set: { status: 'failed' } },
      { new: true },
    );
    const sub = await Subscription.findById(payment.subscription);
    return { status: 'failed', payment: failed ?? payment, subscription: sub, refreshed: true };
  }
  const sub = await Subscription.findById(payment.subscription);
  return { status: 'pending', payment, subscription: sub, refreshed: true, providerStatus: provider.rawStatus ?? null };
};

/**
 * Cancel a checkout the owner no longer wants to pay. Only an unpaid payment can be cancelled, and
 * the provider is asked first: money that already arrived is activated, never cancelled.
 */
export const cancelSubscriptionPayment = async (userId, { orgId, reference }) => {
  const payment = await SubscriptionPayment.findOne({ reference });
  if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'That payment does not exist.');
  await assertPaymentAccess(userId, payment);
  assertPaymentInOrg(payment, orgId);
  if (payment.status === 'initialized') {
    try {
      const provider = await (fetchOrgTransaction ? fetchOrgTransaction(reference) : verifyOrgTransaction(reference));
      if (provider.status === 'success') {
        const settled = await settlePaid(payment, provider);
        return { ...settled, cancelled: false };
      }
    } catch { /* provider unreachable: nothing was confirmed, so cancelling is safe */ }
    await SubscriptionPayment.updateOne({ _id: payment._id, status: 'initialized' }, { $set: { status: 'abandoned' } });
    return { status: 'abandoned', cancelled: true, reference };
  }
  if (payment.status === 'paid') return { status: 'paid', cancelled: false, reference };
  return { status: payment.status, cancelled: payment.status === 'abandoned', reference };
};

/** Checkout recovery by payment reference (org-scoped). Never creates a new provider transaction. */
export const getCheckoutByReference = async (userId, { orgId, reference }) => {
  await requireWritableSubscription(orgId);
  const payment = await SubscriptionPayment.findOne({ reference });
  if (!payment) throw new AppError(404, 'PAYMENT_NOT_FOUND', 'That payment does not exist.');
  await assertPaymentAccess(userId, payment);
  if (orgId) assertPaymentInOrg(payment, orgId);
  return { ...checkoutShape(payment), status: payment.status, reused: true };
};

/* -------------------------------------------------- plan transitions (cron) */

/**
 * Apply every downgrade whose period has ended. The subscription stays `active` (so the org keeps
 * the plan it paid for until the last day) but carries the new plan from that morning onward.
 */
export const applyScheduledDowngrades = async (now = new Date()) => {
  const due = await Subscription.find({
    status: 'active',
    pendingPlanKey: { $ne: null },
    currentPeriodEnd: { $lte: now },
  });
  const touched = [];
  for (const sub of due) {
    const plan = await PlanDefinition.findOne({ key: sub.pendingPlanKey }).lean();
    const applied = sub.pendingPlanKey;
    sub.planKey = applied;
    sub.pendingPlanKey = undefined;
    if (plan) {
      sub.planSnapshot = {
        priceMinor: plan.priceMinor,
        currency: plan.currency,
        entitlements: plan.entitlements,
      };
    }
    await sub.save();
    touched.push(String(sub.organization));
    await recordAction({
      actorId: 'system',
      action: 'SUBSCRIPTION_DOWNGRADE_APPLIED',
      targetType: 'Organization',
      targetId: sub.organization,
      metadata: { planKey: applied },
    });
  }
  return touched;
};

const PLAN_NAMES = { free: 'Free', pro: 'Pro', studio: 'Studio' };

/**
 * Unpublish what a downgraded plan no longer allows, then tell the organiser.
 *
 * Nothing is deleted: a live exam that has not started becomes a draft it can publish again after
 * an upgrade, and a paid exam becomes a draft so no new student is charged for it. Money already
 * earned and sittings already in progress are untouched.
 */
export const enforcePlanForOrgs = async (orgIds) => {
  const unique = [...new Set((orgIds ?? []).map(String).filter(Boolean))];
  const summary = { orgs: 0, liveUnpublished: 0, paidUnpublished: 0 };
  const now = new Date();
  for (const orgId of unique) {
    const ent = await entitlementsFor(orgId);
    let live = 0;
    let paid = 0;
    if (!ent.liveCbt) {
      const res = await OrgExam.updateMany(
        { organization: orgId, mode: 'live', status: 'published', startsAt: { $gt: now } },
        { $set: { status: 'draft' } },
      );
      live = res.modifiedCount;
    }
    if (!ent.paidExams) {
      const res = await OrgExam.updateMany(
        { organization: orgId, status: 'published', priceMinor: { $gt: 0 } },
        { $set: { status: 'draft' } },
      );
      paid = res.modifiedCount;
    }
    if (!live && !paid) continue;
    summary.orgs += 1;
    summary.liveUnpublished += live;
    summary.paidUnpublished += paid;

    const org = await Organization.findById(orgId).select('name ownerUser contactEmail').lean();
    const owner = org?.ownerUser
      ? await User.findById(org.ownerUser).select('email fullName').lean()
      : null;
    const to = org?.contactEmail || owner?.email;
    if (to) {
      await sendPlanChangeEmail({
        to,
        name: owner?.fullName ?? org?.name ?? 'there',
        orgName: org?.name ?? 'your organisation',
        planName: PLAN_NAMES[ent.planKey] ?? 'Free',
        liveUnpublished: live,
        paidUnpublished: paid,
      }).catch(() => {});
    }
    await recordAction({
      actorId: 'system',
      action: 'ORG_PLAN_ENFORCED',
      targetType: 'Organization',
      targetId: orgId,
      metadata: { planKey: ent.planKey, liveUnpublished: live, paidUnpublished: paid },
    });
  }
  return summary;
};

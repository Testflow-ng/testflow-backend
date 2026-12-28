import { Router } from 'express';
import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../utils/AppError.js';
import { logger } from '../utils/logger.js';
import * as studentPurchases from '../services/studentPurchase.service.js';
import * as orgSubs from '../services/orgSubscription.service.js';
import * as orgPayments from '../services/orgStudentPayments.service.js';
import { handleTransferWebhook, WITHDRAWAL_PREFIX } from '../services/orgWithdrawal.service.js';
import { verifyPaystackSignature } from '../services/orgPaystack.service.js';
import { REFERENCE_PREFIX } from '../services/studentPurchase.service.js';

const router = Router();

export const ORG_PAYMENT_PREFIX = 'ORG-';

/**
 * Central Paystack webhook (Test/Live uses one webhook URL per environment in dashboard).
 * Raw-body capture happens in app.js; every handler verifies the HMAC signature over the
 * exact bytes before settling, and unknown references are signature-checked too, so an
 * unsigned probe is rejected (401) instead of acknowledged as ignored.
 *
 * Dispatch by reference prefix:
 * - TFS-*  => student plan/Plus purchases
 * - SUB-*  => TestFlow for Everyone org subscriptions (Pro/Studio)
 * - ORG-*  => organisation student payments (paid exams and books)
 * - WD-*   => organisation withdrawals (transfer.success / failed / reversed)
 */
router.post(
  '/paystack',
  asyncHandler(async (req, res) => {
    const signature = req.get('x-paystack-signature');
    const body = req.body;
    const reference = body?.data?.reference;

    if (!reference) {
      // Student handler validates payload shape/signature semantics consistently.
      const result = await studentPurchases.handleWebhook({ rawBody: req.rawBody, signature, body });
      return res.json({ endpoint: 'paystack', ...result });
    }

    const ref = String(reference);
    if (ref.startsWith(REFERENCE_PREFIX)) {
      const result = await studentPurchases.handleWebhook({ rawBody: req.rawBody, signature, body });
      return res.json({ endpoint: 'paystack', source: 'student_subscription', ...result });
    }

    if (ref.startsWith('SUB-')) {
      const result = await orgSubs.handleSubscriptionWebhook(req.rawBody, signature, body);
      return res.json({ endpoint: 'paystack', source: 'org_subscription', ...result });
    }

    if (ref.startsWith(ORG_PAYMENT_PREFIX)) {
      const result = await orgPayments.handleOrgPaymentWebhook(req.rawBody, signature, body);
      return res.json({ endpoint: 'paystack', source: 'org_student_payment', ...result });
    }

    if (ref.startsWith(WITHDRAWAL_PREFIX)) {
      const result = await handleTransferWebhook(req.rawBody, signature, body);
      return res.json({ endpoint: 'paystack', source: 'org_withdrawal', ...result });
    }

    // Unknown reference (ads and other flows may share the dashboard URL): only a
    // correctly signed event is acknowledged, and it is logged so a misconfigured
    // dispatcher is visible instead of silently swallowed.
    if (!verifyPaystackSignature(req.rawBody, signature)) {
      throw new AppError(401, 'INVALID_SIGNATURE', 'Invalid webhook signature.');
    }
    logger.warn(`[webhook] signed event with unknown reference prefix ignored: ${ref.slice(0, 12)}`);
    return res.json({ endpoint: 'paystack', ignored: true, reference });
  }),
);

export default router;

import { asyncHandler } from '../middleware/asyncHandler.js';
import { AppError } from '../utils/AppError.js';
import { getEmailConfigStatus, sendAdminTestEmail } from '../services/email.service.js';

/**
 * Super-admin email diagnostics (see docs/email-setup.md).
 *
 * GET  /api/admin/email/status  dry-run config check, sends nothing.
 * POST /api/admin/email/test    one test message to the requesting
 *                               super admin's own address only. Any
 *                               recipient in the request body is ignored,
 *                               so this can never be used to mail others.
 */

const TEST_COOLDOWN_MS = 60 * 1000;
const lastTestAt = new Map(); // userId -> timestamp; process-local, resets on restart

/** Test hook: clear the per-admin test-send cooldown. */
export const resetEmailTestCooldownForTests = () => lastTestAt.clear();

export const getEmailStatus = asyncHandler(async (_req, res) => {
  res.json({ email: getEmailConfigStatus() });
});

export const sendEmailTest = asyncHandler(async (req, res) => {
  const to = req.user?.email;
  if (!to) {
    throw new AppError(400, 'NO_ADMIN_EMAIL', 'Your account has no email address to send the test to.');
  }

  const now = Date.now();
  const previous = lastTestAt.get(String(req.user._id));
  if (previous && now - previous < TEST_COOLDOWN_MS) {
    const retryAfterSeconds = Math.ceil((TEST_COOLDOWN_MS - (now - previous)) / 1000);
    throw new AppError(
      429,
      'EMAIL_TEST_COOLDOWN',
      `A test email was just sent. Try again in ${retryAfterSeconds}s.`,
    );
  }
  // Record before sending so a failing provider cannot be hammered either.
  lastTestAt.set(String(req.user._id), now);

  let result;
  try {
    result = await sendAdminTestEmail(to);
  } catch (err) {
    throw new AppError(502, 'EMAIL_SEND_FAILED', `Test email failed: ${err.message}`);
  }

  res.json({
    sent: !result.suppressed,
    suppressed: result.suppressed,
    to,
    provider: getEmailConfigStatus().provider,
    messageId: result.id,
    sentAt: result.sentAt,
  });
});

import { randomUUID } from 'node:crypto';
// DB/model modules are imported dynamically AFTER the env gate passes, so a
// refused run never loads app config or opens a database connection.
import {
  PROMOTE_USAGE,
  parsePromoteArgs,
  validatePromoteRequest,
  assertPromotableUser,
  planPromotion,
  buildPromotionAudit,
} from './superAdminRecovery.js';

/**
 * Safe super-admin recovery. Runbook: docs/super-admin-recovery.md
 *
 *   PROMOTE_SUPER_ADMIN_EMAIL=<email> CONFIRM_PROMOTE_SUPER_ADMIN=yes \
 *     node src/scripts/promote-super-admin.js <email>           # dry run
 *   PROMOTE_SUPER_ADMIN_EMAIL=<email> CONFIRM_PROMOTE_SUPER_ADMIN=yes \
 *     node src/scripts/promote-super-admin.js <email> --apply   # write
 *
 * Guards (all enforced before/without trusting the operator's memory):
 * env email must match the CLI email, explicit confirmation, dry-run by
 * default, only an existing admin/super_admin account is promotable
 * (students are refused, accounts are never created), tokenVersion is
 * bumped to sign out every existing session, and an AdminAction audit
 * record is written for every applied promotion.
 */
const run = async () => {
  let parsed;
  try {
    parsed = parsePromoteArgs(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  if (parsed.help) {
    console.log(PROMOTE_USAGE);
    return;
  }

  // Env gate first: a failed guard must not even open a database connection.
  let email;
  try {
    ({ email } = validatePromoteRequest({ cliEmail: parsed.email, env: process.env }));
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }

  const { connectDB, disconnectDB } = await import('../config/db.js');
  const { User } = await import('../models/User.js');
  const { AdminAction } = await import('../models/AdminAction.js');
  await connectDB();
  try {
    const user = await User.findOne({ email }).select('+tokenVersion');
    assertPromotableUser(user, email);
    const plan = planPromotion(user);

    console.log(`Account:        ${email} (${user._id})`);
    console.log(`Current role:   ${plan.before.role}${plan.alreadySuperAdmin ? ' (already super_admin)' : ''}`);
    console.log(`New role:       ${plan.after.role}`);
    console.log(`tokenVersion:   ${plan.before.tokenVersion} -> ${plan.after.tokenVersion} (signs out all existing sessions)`);

    if (!parsed.apply) {
      console.log('\nDRY RUN: nothing was written. Re-run with --apply to promote.');
      return;
    }

    // Conditional update: if role/tokenVersion changed since the read above,
    // someone else is acting on this account; stop instead of overwriting.
    const updated = await User.updateOne(
      { _id: user._id, role: plan.before.role, tokenVersion: plan.before.tokenVersion },
      { $set: { role: 'super_admin' }, $inc: { tokenVersion: 1 } },
    );
    if (updated.modifiedCount !== 1) {
      throw new Error(
        'Promotion aborted: the account changed while this script was running. ' +
          'Re-run the dry run and check the account state before applying again.',
      );
    }

    let audit;
    try {
      audit = await AdminAction.create(
        buildPromotionAudit({
          user,
          email,
          before: plan.before,
          after: plan.after,
          idempotencyKey: `promote-super-admin:${randomUUID()}`,
          tool: 'promote-super-admin',
          action: 'promote_super_admin',
        }),
      );
    } catch (auditError) {
      // The promotion is live but unaudited. Say so loudly with everything
      // needed to write the audit record by hand (see the runbook).
      console.error(
        `\nPROMOTION APPLIED BUT AUDIT WRITE FAILED: ${auditError.message}\n` +
          `${email} is now super_admin with tokenVersion ${plan.after.tokenVersion}. ` +
          'Insert the AdminAction record manually per docs/super-admin-recovery.md before doing anything else.',
      );
      process.exitCode = 1;
      return;
    }

    console.log(`\nPromoted ${email} to super_admin. Audit record: ${audit._id}`);
    console.log('All existing sessions for this account are signed out; log in again to use super_admin access.');
  } finally {
    await disconnectDB();
  }
};

run().catch((error) => {
  console.error(`\n${error.message}`);
  process.exit(1);
});

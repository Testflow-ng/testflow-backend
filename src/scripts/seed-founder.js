import { randomUUID } from 'node:crypto';
// DB/model modules are imported dynamically AFTER env validation passes, so
// a refused run never loads app config or opens a database connection.
import { validateSeedFounderEnv, planPromotion, buildPromotionAudit } from './superAdminRecovery.js';

/**
 * Create (or promote) the founder super_admin account from environment
 * variables only. Refuses to run when they are missing; no credential is
 * stored in this repository. Runbook: docs/super-admin-recovery.md
 *
 *   FOUNDER_EMAIL=<email> FOUNDER_PASSWORD=<new strong password> \
 *     node src/scripts/seed-founder.js
 *   # optional: FOUNDER_FULL_NAME=<name>
 *
 * If the account already exists its password is NOT changed (use the
 * forgot-password flow for that); it is promoted to super_admin, its
 * tokenVersion is bumped, and an AdminAction audit record is written.
 * Prefer promote-super-admin.js for recovery of an existing admin account.
 */
const run = async () => {
  // Refuse before opening a database connection when env is incomplete.
  let founder;
  try {
    founder = validateSeedFounderEnv(process.env);
  } catch (error) {
    console.error(error.message);
    process.exit(1);
  }
  const { fullName, email, password } = founder;

  const { connectDB, disconnectDB } = await import('../config/db.js');
  const { User } = await import('../models/User.js');
  const { AdminAction } = await import('../models/AdminAction.js');
  await connectDB();
  try {
    let user = await User.findOne({ email }).select('+tokenVersion');
    let before;
    if (user) {
      before = planPromotion(user).before;
      const updated = await User.updateOne(
        { _id: user._id, role: before.role, tokenVersion: before.tokenVersion },
        { $set: { role: 'super_admin', isEmailVerified: true }, $inc: { tokenVersion: 1 } },
      );
      if (updated.modifiedCount !== 1) {
        throw new Error('Aborted: the account changed while this script was running. Re-check and re-run.');
      }
      console.log(`Existing account ${email} promoted to super_admin. Password unchanged.`);
    } else {
      before = { role: null, tokenVersion: null };
      // passwordHash holds the plaintext only until the model pre-save hook hashes it.
      user = await User.create({
        fullName,
        email,
        passwordHash: password,
        role: 'super_admin',
        isEmailVerified: true,
      });
      console.log(`Created super_admin account ${email}.`);
    }

    const after = { role: 'super_admin', tokenVersion: (before.tokenVersion ?? 0) + (before.role === null ? 0 : 1) };
    const audit = await AdminAction.create(
      buildPromotionAudit({
        user,
        email,
        before,
        after,
        idempotencyKey: `seed-founder:${randomUUID()}`,
        tool: 'seed-founder',
        action: before.role === null ? 'create_super_admin' : 'promote_super_admin',
      }),
    );
    console.log(`Audit record: ${audit._id}`);
  } finally {
    await disconnectDB();
  }
};

run().catch((error) => {
  console.error(`\nSeeding failed: ${error.message}`);
  process.exit(1);
});

/**
 * Pure guard logic for super-admin recovery / founder seeding.
 *
 * Kept free of database and environment imports so every refusal path can be
 * unit tested without touching MongoDB. The CLI scripts
 * (promote-super-admin.js, seed-founder.js) are thin wrappers around these
 * functions. See docs/super-admin-recovery.md for the operator runbook.
 *
 * There is deliberately no HTTP endpoint for any of this: recovery requires
 * shell access to the host (or the production MONGODB_URI), which is the
 * credential that proves operator control.
 */

export const PROMOTABLE_ROLES = Object.freeze(['admin', 'super_admin']);

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export const normalizeEmail = (value) => {
  if (typeof value !== 'string') return null;
  const email = value.trim().toLowerCase();
  return email.length > 0 && email.length <= 254 && EMAIL_RE.test(email) ? email : null;
};

export const PROMOTE_USAGE = [
  'Usage: node src/scripts/promote-super-admin.js <email> [--apply]',
  '',
  'Promotes an existing admin (or super_admin) account to super_admin.',
  'Dry-run by default: prints what would change and writes nothing.',
  'Pass --apply to perform the promotion.',
  '',
  'Required environment (both, even for a dry run):',
  '  PROMOTE_SUPER_ADMIN_EMAIL   must exactly match the <email> argument',
  '  CONFIRM_PROMOTE_SUPER_ADMIN must be exactly "yes"',
].join('\n');

/** Parse CLI args for promote-super-admin.js. Throws on anything unexpected. */
export const parsePromoteArgs = (argv) => {
  const positional = [];
  let apply = false;
  for (const arg of argv) {
    if (arg === '--apply') apply = true;
    else if (arg === '--dry-run') apply = false;
    else if (arg === '--help' || arg === '-h') return { help: true, apply: false, email: null };
    else if (arg.startsWith('-')) throw new Error(`Unknown flag "${arg}".\n${PROMOTE_USAGE}`);
    else positional.push(arg);
  }
  if (positional.length !== 1) {
    throw new Error(`Expected exactly one <email> argument, got ${positional.length}.\n${PROMOTE_USAGE}`);
  }
  return { help: false, apply, email: positional[0] };
};

/**
 * Env gate: the operator must name the target twice (CLI arg + env var) and
 * explicitly confirm. Returns the normalized email or throws before any
 * database connection is opened.
 */
export const validatePromoteRequest = ({ cliEmail, env = {} }) => {
  const email = normalizeEmail(cliEmail);
  if (!email) throw new Error(`"${cliEmail}" is not a valid email address.\n${PROMOTE_USAGE}`);

  const envEmailRaw = env.PROMOTE_SUPER_ADMIN_EMAIL;
  if (!envEmailRaw || !String(envEmailRaw).trim()) {
    throw new Error(
      'Refusing: PROMOTE_SUPER_ADMIN_EMAIL is not set. ' +
        'Set it to the exact email of the existing admin account to promote.',
    );
  }
  const envEmail = normalizeEmail(String(envEmailRaw));
  if (!envEmail) throw new Error('Refusing: PROMOTE_SUPER_ADMIN_EMAIL is not a valid email address.');
  if (envEmail !== email) {
    throw new Error(
      'Refusing: PROMOTE_SUPER_ADMIN_EMAIL does not match the email argument. ' +
        'Both must name the same account; check for a typo before retrying.',
    );
  }
  if (env.CONFIRM_PROMOTE_SUPER_ADMIN !== 'yes') {
    throw new Error(
      'Refusing: CONFIRM_PROMOTE_SUPER_ADMIN must be set to exactly "yes" ' +
        '(it is required for dry runs too, so a dry run proves the apply command).',
    );
  }
  return { email };
};

/**
 * Only an account that already holds admin-level access may be promoted.
 * A student (or legacy advertiser) account is refused outright: recovery
 * restores a known operator, it never mints privilege from a normal signup.
 */
export const assertPromotableUser = (user, email) => {
  if (!user) {
    throw new Error(
      `Refusing: no account exists for ${email}. This script never creates accounts; ` +
        'check the email, or create the admin first (see docs/super-admin-recovery.md).',
    );
  }
  if (!PROMOTABLE_ROLES.includes(user.role)) {
    throw new Error(
      `Refusing: ${email} has role "${user.role}". Only an existing admin or ` +
        'super_admin account can be promoted; student/advertiser accounts are never promoted by recovery.',
    );
  }
  return user;
};

/** Before/after snapshot. tokenVersion always bumps so every existing session is signed out. */
export const planPromotion = (user) => {
  const tokenVersion = user.tokenVersion ?? 0;
  return {
    alreadySuperAdmin: user.role === 'super_admin',
    before: { role: user.role, tokenVersion },
    after: { role: 'super_admin', tokenVersion: tokenVersion + 1 },
  };
};

/**
 * AdminAction audit document for a CLI promotion. `actor` is the target
 * account itself: there is no logged-in operator in a shell recovery, and
 * inventing one would falsify the record. The approval note says so plainly.
 */
export const buildPromotionAudit = ({ user, email, before, after, idempotencyKey, tool, action }) => ({
  actor: user._id,
  tool,
  scopes: [],
  action,
  targetType: 'User',
  targetId: String(user._id),
  idempotencyKey,
  before: { email, ...before },
  after: { email, ...after },
  result: { email, role: after.role, tokenVersion: after.tokenVersion },
  approvalNote:
    'CLI super-admin recovery by an operator with host/database access; ' +
    'actor recorded as the target account because no session exists in shell recovery.',
});

// Mirrors the password policy in src/validators/auth.schema.js.
const validateSeedPassword = (password) => {
  if (typeof password !== 'string' || password.length < 8 || password.length > 72) {
    throw new Error('Refusing: FOUNDER_PASSWORD must be 8-72 characters.');
  }
  if (!/[A-Za-z]/.test(password) || !/\d/.test(password)) {
    throw new Error('Refusing: FOUNDER_PASSWORD must include a letter and a number.');
  }
};

/**
 * seed-founder.js takes every value from the environment and refuses to run
 * when any required value is missing. No credential may live in this repo.
 */
export const validateSeedFounderEnv = (env = {}) => {
  const email = normalizeEmail(env.FOUNDER_EMAIL ?? '');
  if (!email) {
    throw new Error('Refusing: FOUNDER_EMAIL is not set to a valid email address. Nothing was written.');
  }
  if (!env.FOUNDER_PASSWORD) {
    throw new Error('Refusing: FOUNDER_PASSWORD is not set. Nothing was written.');
  }
  validateSeedPassword(env.FOUNDER_PASSWORD);
  const fullName = String(env.FOUNDER_FULL_NAME ?? '').trim() || 'Founder';
  if (fullName.length < 2 || fullName.length > 120) {
    throw new Error('Refusing: FOUNDER_FULL_NAME must be 2-120 characters.');
  }
  return { fullName, email, password: env.FOUNDER_PASSWORD };
};

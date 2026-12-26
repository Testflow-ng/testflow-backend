import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

process.env.NODE_ENV = 'test';

const {
  parsePromoteArgs,
  validatePromoteRequest,
  assertPromotableUser,
  planPromotion,
  buildPromotionAudit,
  validateSeedFounderEnv,
} = await import('../src/scripts/superAdminRecovery.js');

const EMAIL = 'operator@example.com';
const goodEnv = { PROMOTE_SUPER_ADMIN_EMAIL: EMAIL, CONFIRM_PROMOTE_SUPER_ADMIN: 'yes' };

describe('parsePromoteArgs', () => {
  it('defaults to dry-run', () => {
    assert.deepEqual(parsePromoteArgs([EMAIL]), { help: false, apply: false, email: EMAIL });
    assert.equal(parsePromoteArgs([EMAIL, '--dry-run']).apply, false);
  });

  it('only --apply enables writes', () => {
    assert.equal(parsePromoteArgs(['--apply', EMAIL]).apply, true);
    assert.equal(parsePromoteArgs([EMAIL, '--apply']).apply, true);
  });

  it('refuses unknown flags and wrong positional counts', () => {
    assert.throws(() => parsePromoteArgs([EMAIL, '--force']), /Unknown flag/);
    assert.throws(() => parsePromoteArgs([]), /exactly one/);
    assert.throws(() => parsePromoteArgs([EMAIL, 'other@example.com']), /exactly one/);
  });

  it('supports --help without an email', () => {
    assert.equal(parsePromoteArgs(['--help']).help, true);
  });
});

describe('validatePromoteRequest env gate', () => {
  it('accepts matching email (case/space-insensitive) with exact confirmation', () => {
    const result = validatePromoteRequest({
      cliEmail: ' Operator@Example.com ',
      env: { PROMOTE_SUPER_ADMIN_EMAIL: EMAIL, CONFIRM_PROMOTE_SUPER_ADMIN: 'yes' },
    });
    assert.equal(result.email, EMAIL);
  });

  it('refuses when PROMOTE_SUPER_ADMIN_EMAIL is missing or blank', () => {
    assert.throws(
      () => validatePromoteRequest({ cliEmail: EMAIL, env: { CONFIRM_PROMOTE_SUPER_ADMIN: 'yes' } }),
      /PROMOTE_SUPER_ADMIN_EMAIL is not set/,
    );
    assert.throws(
      () => validatePromoteRequest({ cliEmail: EMAIL, env: { ...goodEnv, PROMOTE_SUPER_ADMIN_EMAIL: '  ' } }),
      /is not set/,
    );
  });

  it('refuses when env email does not match the CLI email', () => {
    assert.throws(
      () =>
        validatePromoteRequest({
          cliEmail: EMAIL,
          env: { PROMOTE_SUPER_ADMIN_EMAIL: 'someone-else@example.com', CONFIRM_PROMOTE_SUPER_ADMIN: 'yes' },
        }),
      /does not match/,
    );
  });

  it('refuses without CONFIRM_PROMOTE_SUPER_ADMIN exactly "yes"', () => {
    for (const confirm of [undefined, '', 'YES', 'true', ' yes']) {
      assert.throws(
        () => validatePromoteRequest({ cliEmail: EMAIL, env: { ...goodEnv, CONFIRM_PROMOTE_SUPER_ADMIN: confirm } }),
        /CONFIRM_PROMOTE_SUPER_ADMIN/,
        String(confirm),
      );
    }
  });

  it('refuses malformed emails on either side', () => {
    assert.throws(() => validatePromoteRequest({ cliEmail: 'not-an-email', env: goodEnv }), /not a valid email/);
    assert.throws(
      () => validatePromoteRequest({ cliEmail: EMAIL, env: { ...goodEnv, PROMOTE_SUPER_ADMIN_EMAIL: 'nope' } }),
      /not a valid email/,
    );
  });
});

describe('assertPromotableUser', () => {
  it('accepts existing admin and super_admin accounts', () => {
    assert.equal(assertPromotableUser({ role: 'admin' }, EMAIL).role, 'admin');
    assert.equal(assertPromotableUser({ role: 'super_admin' }, EMAIL).role, 'super_admin');
  });

  it('refuses student and advertiser accounts', () => {
    assert.throws(() => assertPromotableUser({ role: 'student' }, EMAIL), /Only an existing admin/);
    assert.throws(() => assertPromotableUser({ role: 'advertiser' }, EMAIL), /Only an existing admin/);
  });

  it('refuses a missing account and never creates one', () => {
    assert.throws(() => assertPromotableUser(null, EMAIL), /no account exists/);
    assert.throws(() => assertPromotableUser(undefined, EMAIL), /never creates accounts/);
  });
});

describe('planPromotion', () => {
  it('promotes admin and bumps tokenVersion to force re-login', () => {
    const plan = planPromotion({ role: 'admin', tokenVersion: 3 });
    assert.equal(plan.alreadySuperAdmin, false);
    assert.deepEqual(plan.before, { role: 'admin', tokenVersion: 3 });
    assert.deepEqual(plan.after, { role: 'super_admin', tokenVersion: 4 });
  });

  it('treats a missing tokenVersion as 0 and still bumps for super_admin', () => {
    const plan = planPromotion({ role: 'super_admin' });
    assert.equal(plan.alreadySuperAdmin, true);
    assert.deepEqual(plan.after, { role: 'super_admin', tokenVersion: 1 });
  });
});

describe('buildPromotionAudit', () => {
  it('records actor, target, tool, idempotency key and before/after', () => {
    const user = { _id: 'user-id-1', role: 'admin', tokenVersion: 2 };
    const plan = planPromotion(user);
    const audit = buildPromotionAudit({
      user,
      email: EMAIL,
      before: plan.before,
      after: plan.after,
      idempotencyKey: 'promote-super-admin:test-key',
      tool: 'promote-super-admin',
      action: 'promote_super_admin',
    });
    assert.equal(audit.actor, 'user-id-1');
    assert.equal(audit.targetType, 'User');
    assert.equal(audit.targetId, 'user-id-1');
    assert.equal(audit.tool, 'promote-super-admin');
    assert.equal(audit.action, 'promote_super_admin');
    assert.equal(audit.idempotencyKey, 'promote-super-admin:test-key');
    assert.deepEqual(audit.before, { email: EMAIL, role: 'admin', tokenVersion: 2 });
    assert.deepEqual(audit.after, { email: EMAIL, role: 'super_admin', tokenVersion: 3 });
    assert.match(audit.approvalNote, /CLI super-admin recovery/);
  });
});

describe('validateSeedFounderEnv', () => {
  it('refuses when email or password env is missing', () => {
    assert.throws(() => validateSeedFounderEnv({}), /FOUNDER_EMAIL/);
    assert.throws(() => validateSeedFounderEnv({ FOUNDER_EMAIL: EMAIL }), /FOUNDER_PASSWORD is not set/);
    assert.throws(
      () => validateSeedFounderEnv({ FOUNDER_EMAIL: 'nope', FOUNDER_PASSWORD: 'StrongPass1' }),
      /FOUNDER_EMAIL/,
    );
  });

  it('refuses weak passwords per the app password policy', () => {
    for (const password of ['short1', 'onlyletters', '12345678', 'a1'.repeat(40)]) {
      assert.throws(
        () => validateSeedFounderEnv({ FOUNDER_EMAIL: EMAIL, FOUNDER_PASSWORD: password }),
        /FOUNDER_PASSWORD/,
        password,
      );
    }
  });

  it('accepts env-only founder details and normalizes the email', () => {
    const founder = validateSeedFounderEnv({
      FOUNDER_EMAIL: ' Founder@Example.com ',
      FOUNDER_PASSWORD: 'StrongPass1',
    });
    assert.deepEqual(founder, { fullName: 'Founder', email: 'founder@example.com', password: 'StrongPass1' });
  });
});

describe('recovery scripts carry no hardcoded credentials', () => {
  const scriptsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'scripts');
  for (const file of ['promote-super-admin.js', 'seed-founder.js', 'superAdminRecovery.js']) {
    it(`${file} contains no email literal or password literal`, () => {
      const source = readFileSync(path.join(scriptsDir, file), 'utf8');
      assert.doesNotMatch(source, /[\w.+-]+@[\w-]+\.[\w.]+/, 'no hardcoded email');
      assert.doesNotMatch(source, /passwordHash:\s*['"`]/, 'no hardcoded password');
    });
  }
});

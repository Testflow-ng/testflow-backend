import { Organization } from '../models/Organization.js';
import { OrgMembership } from '../models/OrgMembership.js';
import { OrgInvitation } from '../models/OrgInvitation.js';
import { User } from '../models/User.js';
import { AppError } from '../utils/AppError.js';
import { assertNotSuspended } from '../utils/accountStatus.js';
import { entitlementsFor } from './entitlements.js';

/**
 * The tenant join gate. An organisation's roster belongs to the organisation:
 *
 * - an existing active member signs in;
 * - a suspended member is refused, a removed member stays removed (only staff can
 *   reinstate them from the console, never a sign-in);
 * - a person with a live invitation for their email joins with the invited role;
 * - walk-ins join only when the organisation explicitly set joinPolicy 'open';
 * - the plan student cap applies to every new student membership, whichever door.
 */

export const assertStudentCap = async (orgId) => {
  const ent = await entitlementsFor(orgId);
  if (ent.maxStudents == null) return;
  const current = await OrgMembership.countDocuments({ organization: orgId, role: 'student', status: 'active' });
  if (current >= ent.maxStudents) {
    const error = new AppError(402, 'PLAN_REQUIRED', `This organisation's plan holds up to ${ent.maxStudents} students.`);
    error.details = { feature: 'max_students', limit: ent.maxStudents, current };
    throw error;
  }
};

const loadOrg = async (orgOrId) => {
  if (orgOrId && typeof orgOrId === 'object' && orgOrId._id) return orgOrId;
  const org = await Organization.findById(orgOrId).select('name slug status joinPolicy ownerUser').lean();
  if (!org) throw new AppError(404, 'TENANT_NOT_FOUND', 'This site is not set up yet.');
  return org;
};

const pendingInvitation = (orgId, email) =>
  OrgInvitation.findOne({
    organization: orgId,
    email: String(email ?? '').toLowerCase(),
    acceptedAt: { $exists: false },
    expiresAt: { $gt: new Date() },
  }).sort({ createdAt: -1 });

// Operator lever for tests/migration only: TENANT_SELF_SIGNUP=true opens every tenant.
// Unset in production, where each organisation's joinPolicy decides.
const selfSignupOpen = (org) => org.joinPolicy === 'open' || process.env.TENANT_SELF_SIGNUP === 'true';

const inviteRequired = () =>
  new AppError(403, 'INVITE_REQUIRED', 'This organisation adds its own students. Ask them to add your email address, then sign in.');

/**
 * Pre-check for tenant registration, before an account is created: the email must be invited
 * (or the org open), and a removed/suspended member must not register their way back in.
 */
export const assertTenantRegistrationAllowed = async (orgOrId, email) => {
  const org = await loadOrg(orgOrId);
  const existingUser = await User.findOne({ email: String(email ?? '').toLowerCase() }).select('_id status').lean();
  if (existingUser) {
    assertNotSuspended(existingUser);
    const membership = await OrgMembership.findOne({ organization: org._id, user: existingUser._id }).select('status').lean();
    if (membership?.status === 'removed') {
      throw new AppError(403, 'MEMBERSHIP_REMOVED', 'Your access to this organisation has been removed. Contact them for help.');
    }
    if (membership?.status === 'suspended') {
      throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Your access to this organisation has been suspended. Contact them for help.');
    }
  }
  if (selfSignupOpen(org)) {
    await assertStudentCap(org._id);
    return org;
  }
  const invitation = await pendingInvitation(org._id, email);
  if (!invitation) throw inviteRequired();
  if (invitation.role === 'student') await assertStudentCap(org._id);
  return org;
};

/** Resolve sign-in to a membership, creating one only through the gate above. */
export const ensureTenantMembership = async (orgOrId, user) => {
  assertNotSuspended(user);
  const org = await loadOrg(orgOrId);
  const existing = await OrgMembership.findOne({ organization: org._id, user: user._id });
  if (existing) {
    if (existing.status === 'active') return existing;
    if (existing.status === 'suspended') {
      throw new AppError(403, 'ACCOUNT_SUSPENDED', 'Your access to this organisation has been suspended. Contact them for help.');
    }
    throw new AppError(403, 'MEMBERSHIP_REMOVED', 'Your access to this organisation has been removed. Contact them for help.');
  }

  const invitation = await pendingInvitation(org._id, user.email);
  if (invitation) {
    if (invitation.role === 'student') await assertStudentCap(org._id);
    let membership;
    try {
      membership = await OrgMembership.create({
        organization: org._id, user: user._id, role: invitation.role, status: 'active', invitedBy: invitation.invitedBy,
      });
    } catch (e) {
      if (e?.code === 11000) {
        // Concurrent sign-in created it; re-resolve through the existing-member rules.
        return ensureTenantMembership(org, user);
      }
      throw e;
    }
    invitation.acceptedAt = new Date();
    invitation.useCount = (invitation.useCount ?? 0) + 1;
    await invitation.save().catch(() => {});
    return membership;
  }

  if (selfSignupOpen(org)) {
    await assertStudentCap(org._id);
    try {
      return await OrgMembership.create({ organization: org._id, user: user._id, role: 'student', status: 'active' });
    } catch (e) {
      if (e?.code === 11000) return ensureTenantMembership(org, user);
      throw e;
    }
  }

  throw inviteRequired();
};

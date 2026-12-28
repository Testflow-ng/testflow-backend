import { OrgMembership } from '../models/OrgMembership.js';

/** Roles that may open the organisation console. Examiners manage exams/questions/results only. */
export const ORG_STAFF_ROLES = ['owner', 'admin', 'examiner'];

/**
 * `Organization.ownerUser` is the source of truth for ownership. Older or
 * partially repaired data can leave that user with a missing, suspended, or
 * non-staff membership, which locked the real owner out of their workspace.
 * Repair the membership in place and return it. Returns null for non-owners.
 */
export const ensureOwnerMembership = async (org, userId) => {
  if (!org?.ownerUser || String(org.ownerUser) !== String(userId)) return null;
  try {
    return await OrgMembership.findOneAndUpdate(
      { organization: org._id, user: userId },
      { $set: { role: 'owner', status: 'active' }, $setOnInsert: { joinedAt: new Date() } },
      { upsert: true, new: true, runValidators: true },
    ).lean();
  } catch (e) {
    // Another active owner row exists (stale transfer data). ownerUser still
    // wins for access; do not fail the request over the repair write.
    if (e?.code !== 11000) throw e;
    return {
      _id: null,
      organization: org._id,
      user: userId,
      role: 'owner',
      status: 'active',
    };
  }
};

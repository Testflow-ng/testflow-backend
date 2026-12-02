import bcrypt from 'bcryptjs';
import { AppError } from '../utils/AppError.js';
import { User } from '../models/User.js';
import { ExamSession } from '../models/ExamSession.js';
import { PostUtmeSession } from '../models/PostUtmeSession.js';
import { QuestionBookmark } from '../models/QuestionBookmark.js';
import { BookBookmark } from '../models/BookBookmark.js';
import { BookReadingProgress } from '../models/BookReadingProgress.js';
import { DeviceToken } from '../models/DeviceToken.js';
import { LiveParticipant } from '../models/LiveParticipant.js';
import { OauthConsent } from '../models/OauthConsent.js';
import { AuthCode } from '../models/AuthCode.js';
import { OrgMembership } from '../models/OrgMembership.js';
import * as google from './googleAuth.service.js';
import { deleteAvatar } from './avatar.service.js';

/**
 * A student closing their own account from the app.
 *
 * Deletes the account and everything that is only theirs: exams, bookmarks,
 * reading progress, device tokens, sign-in codes and the uploaded photo.
 * Payment, subscription and trial records stay (money and abuse checks need
 * them), as do audit logs and moderation reports.
 *
 * Accounts that are also used elsewhere (ads, Everybody, an organisation, or
 * staff) are refused: closing them here would break something the student
 * can't see from the app, so support handles those.
 */
export const deleteOwnAccount = async (userId, { password, googleIdToken }) => {
  const user = await User.findById(userId).select('+passwordHash');
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found.');

  if (password) {
    if (!(await bcrypt.compare(password, user.passwordHash))) {
      throw new AppError(400, 'INVALID_PASSWORD', 'That password is wrong.');
    }
  } else {
    const profile = await google.profileFromIdToken(googleIdToken);
    if (profile.email?.toLowerCase() !== user.email) {
      throw new AppError(400, 'GOOGLE_MISMATCH', 'That Google account is not the one you signed in with.');
    }
  }

  const otherProducts = (user.memberships ?? []).some((m) => m.product !== 'student');
  const staff = user.role === 'admin' || user.role === 'super_admin';
  if (staff || otherProducts || (await OrgMembership.exists({ user: user._id }))) {
    throw new AppError(409, 'ACCOUNT_IN_USE', 'This account is used on other TestFlow services. Contact support to close it.');
  }

  await deleteAvatar(user).catch(() => {});
  const mine = { student: user._id };
  const owned = { user: user._id };
  await Promise.all([
    ExamSession.deleteMany(mine),
    PostUtmeSession.deleteMany(mine),
    QuestionBookmark.deleteMany(mine),
    BookBookmark.deleteMany(owned),
    BookReadingProgress.deleteMany(owned),
    DeviceToken.deleteMany(owned),
    LiveParticipant.deleteMany(owned),
    OauthConsent.deleteMany(owned),
    AuthCode.deleteMany(owned),
  ]);
  await User.deleteOne({ _id: user._id });
  return user;
};

import mongoose from 'mongoose';
import bcrypt from 'bcryptjs';

const BCRYPT_COST = 12;

const userSchema = new mongoose.Schema(
  {
    fullName: { type: String, required: true, trim: true, maxlength: 120 },
    username: { type: String, unique: true, sparse: true, trim: true, lowercase: true, minlength: 3, maxlength: 20 },
    email: { type: String, required: true, unique: true, lowercase: true, trim: true },
    avatarUrl: { type: String, trim: true, default: null },
    // Students only; sparse+unique so admins (no matric) don't collide on null.
    matricNumber: { type: String, unique: true, sparse: true, uppercase: true, trim: true },
    passwordHash: { type: String, required: true, select: false },
    // Global account level. Product access is decided by `memberships`, not by this field.
    // ('advertiser' is a legacy value that the memberships migration converts to 'student'.)
    role: { type: String, enum: ['student', 'advertiser', 'admin', 'super_admin'], default: 'student' },
    // One entry per product this person uses (see utils/identity.js).
    memberships: {
      type: [{
        _id: false,
        product: { type: String, enum: ['student', 'ads', 'everybody'], required: true },
        role: { type: String, required: true },
        joinedAt: { type: Date, default: Date.now },
      }],
      default: [],
    },

    // Post-UTME specific fields
    isPostUtmePaid: { type: Boolean, default: false },
    postUtmeStatus: { type: String, enum: ['unpaid', 'pending', 'verified'], default: 'unpaid' },
    verificationCode: { type: String, unique: true, sparse: true, uppercase: true },
    hasMigrated: { type: Boolean, default: false },
    utmeData: {
      jambScore: { type: Number, min: 0, max: 400, default: 0 },
      oLevelPoints: { type: Number, min: 0, max: 10, default: 0 },
      departmentChoice: { type: String, trim: true },
    },

    level: { type: String, enum: ['100', '200', '300', '400', '500'] },
    department: { type: String, trim: true },

    streakCount: { type: Number, default: 0 },
    lastActiveAt: { type: Date },
    pinnedSubjects: [{ type: mongoose.Schema.Types.ObjectId, ref: 'Subject' }],
    showOnLeaderboard: { type: Boolean, default: true },

    notificationPreferences: {
      exam_reminders: { type: Boolean, default: true },
      live_cbt: { type: Boolean, default: true },
      achievements: { type: Boolean, default: true },
      ai_suggestions: { type: Boolean, default: true },
      streak: { type: Boolean, default: true },
    },

    isEmailVerified: { type: Boolean, default: false },

    // Platform suspension, set only by an admin toggle. Auth checks this on every session,
    // login and refresh; it is never overloaded onto isEmailVerified again.
    status: { type: String, enum: ['active', 'suspended'], default: 'active', index: true },
    suspendedAt: { type: Date, default: null },

    // Hashed, single-use, expiring tokens (never store the plaintext token).
    emailVerifyTokenHash: { type: String, select: false },
    emailVerifyExpires: { type: Date, select: false },
    passwordResetTokenHash: { type: String, select: false },
    passwordResetExpires: { type: Date, select: false },

    // Bumped on logout / password reset to invalidate all outstanding JWTs.
    tokenVersion: { type: Number, default: 0, select: false },
    // Separate revocation counter for organisation-site sessions. Bumped on password
    // change/reset and suspension, but NOT on a main-site logout, so the two session
    // families stay independent while both remain revocable.
    orgTokenVersion: { type: Number, default: 0, select: false },
    lastLoginAt: { type: Date },
  },
  { timestamps: true },
);

// Supports admin roster queries (filter by role, then department/level).
userSchema.index({ role: 1, department: 1, level: 1 });
userSchema.index({ role: 1, createdAt: -1 });
userSchema.index({ 'memberships.product': 1, createdAt: -1 });
userSchema.index({ role: 1, isPostUtmePaid: 1 });

userSchema.pre('save', async function hashPassword() {
  if (!this.isModified('passwordHash')) {
    return;
  }
  this.passwordHash = await bcrypt.hash(this.passwordHash, BCRYPT_COST);
});

userSchema.methods.comparePassword = function comparePassword(plainPassword) {
  return bcrypt.compare(plainPassword, this.passwordHash);
};

// Strip sensitive fields from every serialized response; expose `id`, not `_id`.
userSchema.set('toJSON', {
  virtuals: true,
  versionKey: false,
  transform(_doc, ret) {
    delete ret._id;
    delete ret.passwordHash;
    delete ret.emailVerifyTokenHash;
    delete ret.emailVerifyExpires;
    delete ret.passwordResetTokenHash;
    delete ret.passwordResetExpires;
    delete ret.tokenVersion;
    delete ret.orgTokenVersion;
    return ret;
  },
});

// Admin command centre reporting indexes (status/date aggregations).
userSchema.index({ createdAt: -1 });
userSchema.index({ lastActiveAt: -1 });

export const User = mongoose.model('User', userSchema);

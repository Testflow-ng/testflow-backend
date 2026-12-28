import { User } from '../models/User.js';
import { studentQuery } from '../utils/identity.js';
import { Subject } from '../models/Subject.js';
import { Question } from '../models/Question.js';
import { ExamSession } from '../models/ExamSession.js';
import { Settings } from '../models/Settings.js';
import { PlanDefinition } from '../models/PlanDefinition.js';
import { syncStudentPlansCache } from '../config/plans.js';
import { AuditLog } from '../models/AuditLog.js';
import { PublicResponse } from '../models/PublicResponse.js';
import * as auditService from '../services/audit.service.js';
import * as feedbackService from '../services/feedback.service.js';
import * as questionFlagService from '../services/questionFlag.service.js';
import * as dataRetentionService from '../services/dataRetention.service.js';
import { AppError } from '../utils/AppError.js';
import { asyncHandler } from '../middleware/asyncHandler.js';
import mongoose from 'mongoose';
import { z } from 'zod';
import { clampPageLimit, clampLimit, escapeRegex, csvRow } from '../utils/pagination.js';

/**
 * Staff-target guard for account actions (password reset, suspend, Post-UTME verify).
 * A normal admin may only act on students. A super_admin may act on admins and students,
 * but never on a super_admin through the API: that account recovers through the runbook,
 * so one compromised staff session cannot take over the platform.
 */
const assertCanActOnUser = (actor, target) => {
  if (target.role === 'super_admin') {
    throw new AppError(403, 'FORBIDDEN', 'Super admin accounts cannot be changed through this endpoint.');
  }
  if (target.role === 'admin' && actor?.role !== 'super_admin') {
    throw new AppError(403, 'FORBIDDEN', 'Only a super admin can change an admin account.');
  }
};

const assertSuperAdmin = (actor) => {
  if (actor?.role !== 'super_admin') {
    throw new AppError(403, 'FORBIDDEN', 'Only a super admin can change platform settings.');
  }
};

export const getDashboardStats = asyncHandler(async (req, res) => {
  const now = new Date();
  const todayStart = new Date(now.setHours(0, 0, 0, 0));
  const yesterdayStart = new Date(new Date(todayStart).setDate(todayStart.getDate() - 1));
  const weekAgoStart = new Date(new Date(todayStart).setDate(todayStart.getDate() - 7));
  const prevWeekAgoStart = new Date(new Date(weekAgoStart).setDate(weekAgoStart.getDate() - 7));
  const monthAgoStart = new Date(new Date(todayStart).setMonth(todayStart.getMonth() - 1));
  const prevMonthAgoStart = new Date(new Date(monthAgoStart).setMonth(monthAgoStart.getMonth() - 1));

  const [
    totalStudents,
    totalAdmins,
    totalPostUtmePaid,
    totalSubjects,
    totalQuestions,
    totalSessions,
    completedSessions,
    recentUsers,
    activeSessionsCount,
    avgScoreResult,
    topSubjectResult,
    levelStats,
    dau,
    wau,
    mau,
    newStudentsToday,
    newStudentsYesterday,
    newStudentsWeek,
    newStudentsPrevWeek,
    newStudentsMonth,
    newStudentsPrevMonth
  ] = await Promise.all([
    User.countDocuments(studentQuery()),
    User.countDocuments({ role: 'admin' }),
    User.countDocuments(studentQuery({ isPostUtmePaid: true })),
    Subject.countDocuments(),
    Question.countDocuments(),
    ExamSession.countDocuments(),
    ExamSession.countDocuments({ status: 'submitted' }),
    User.find(studentQuery()).sort({ createdAt: -1 }).limit(5).lean(),
    // Sessions started in the last hour and still in progress
    ExamSession.countDocuments({
      status: 'in_progress',
      createdAt: { $gt: new Date(Date.now() - 60 * 60 * 1000) }
    }),
    ExamSession.aggregate([
      { $match: { status: 'submitted' } },
      { $group: { _id: null, avg: { $avg: '$score' } } }
    ]),
    ExamSession.aggregate([
      { $group: { _id: '$subjectCode', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 1 }
    ]),
    Subject.aggregate([
      { $group: { _id: '$level', count: { $sum: 1 } } }
    ]),
    User.countDocuments(studentQuery({ lastActiveAt: { $gt: new Date(Date.now() - 24 * 60 * 60 * 1000) } })),
    User.countDocuments(studentQuery({ lastActiveAt: { $gt: weekAgoStart } })),
    User.countDocuments(studentQuery({ lastActiveAt: { $gt: monthAgoStart } })),

    // Growth metrics
    User.countDocuments(studentQuery({ createdAt: { $gte: todayStart } })),
    User.countDocuments(studentQuery({ createdAt: { $gte: yesterdayStart, $lt: todayStart } })),
    User.countDocuments(studentQuery({ createdAt: { $gte: weekAgoStart } })),
    User.countDocuments(studentQuery({ createdAt: { $gte: prevWeekAgoStart, $lt: weekAgoStart } })),
    User.countDocuments(studentQuery({ createdAt: { $gte: monthAgoStart } })),
    User.countDocuments(studentQuery({ createdAt: { $gte: prevMonthAgoStart, $lt: monthAgoStart } }))
  ]);

  const calculateGrowth = (current, previous) => {
    if (previous === 0) return current > 0 ? 100 : 0;
    return Math.round(((current - previous) / previous) * 100);
  };

  res.json({
    stats: {
      users: {
        total: totalStudents + totalAdmins,
        students: totalStudents,
        postUtmePaid: totalPostUtmePaid,
        uniStudents: totalStudents - totalPostUtmePaid,
        admins: totalAdmins,
        activity: {
          daily: dau,
          weekly: wau,
          monthly: mau
        },
        growth: {
          today: newStudentsToday,
          yesterday: newStudentsYesterday,
          todayPercent: calculateGrowth(newStudentsToday, newStudentsYesterday),

          week: newStudentsWeek,
          prevWeek: newStudentsPrevWeek,
          weekPercent: calculateGrowth(newStudentsWeek, newStudentsPrevWeek),

          month: newStudentsMonth,
          prevMonth: newStudentsPrevMonth,
          monthPercent: calculateGrowth(newStudentsMonth, newStudentsPrevMonth)
        }
      },
      content: {
        subjects: totalSubjects,
        questions: totalQuestions,
        levels: levelStats.reduce((acc, curr) => ({ ...acc, [curr._id || 'Unleveled']: curr.count }), {})
      },
      usage: {
        totalSessions,
        completedSessions,
        activeNow: activeSessionsCount,
        averageScore: avgScoreResult[0]?.avg ? Math.round(avgScoreResult[0].avg) : 0,
        topSubject: topSubjectResult[0]?._id || 'N/A'
      }
    },
    recentUsers
  });
});

export const listStudents = asyncHandler(async (req, res) => {
  const { page, limit } = clampPageLimit(req.query);
  const search = typeof req.query.search === 'string' ? req.query.search.slice(0, 100) : '';
  const filter = studentQuery();

  if (search) {
    const pattern = escapeRegex(search);
    filter.$or = [
      { fullName: { $regex: pattern, $options: 'i' } },
      { email: { $regex: pattern, $options: 'i' } },
      { matricNumber: { $regex: pattern, $options: 'i' } }
    ];
  }

  const total = await User.countDocuments(filter);
  const pages = Math.max(1, Math.ceil(total / limit));
  const safePage = Math.min(page, pages);

  const items = await User.find(filter)
    .sort({ createdAt: -1 })
    .skip((safePage - 1) * limit)
    .limit(limit);

  res.json({ items, total, page: safePage, limit, pages });
});

export const createStudent = asyncHandler(async (req, res) => {
  const { fullName, email, matricNumber, password } = req.body;

  const existing = await User.findOne({
    $or: [{ email }, ...(matricNumber ? [{ matricNumber }] : [])]
  });

  if (existing) {
    throw new AppError(409, 'CONFLICT', 'User with this email or matric number already exists.');
  }

  const user = await User.create({
    fullName,
    email,
    matricNumber,
    passwordHash: password,
    role: 'student',
    memberships: [{ product: 'student', role: 'student' }],
    isEmailVerified: true
  });

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'CREATE_STUDENT',
    targetId: user._id,
    targetType: 'User',
    req
  });

  res.status(201).json({ user });
});

export const createAdmin = asyncHandler(async (req, res) => {
  const { fullName, email, password } = req.body;

  const existing = await User.findOne({ email });
  if (existing) {
    throw new AppError(409, 'CONFLICT', 'User with this email already exists.');
  }

  const user = await User.create({
    fullName,
    email,
    passwordHash: password,
    role: 'admin',
    isEmailVerified: true // Admins created by super admin are verified by default
  });

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'CREATE_ADMIN',
    targetId: user._id,
    targetType: 'User',
    req
  });

  res.status(201).json({ user });
});

export const listAdmins = asyncHandler(async (req, res) => {
  const admins = await User.find({ role: { $in: ['admin', 'super_admin'] } }).sort({ role: 1, fullName: 1 });
  res.json({ admins });
});

export const promoteToAdmin = asyncHandler(async (req, res) => {
  const { email } = req.body;
  if (!email) {
    throw new AppError(400, 'INVALID_INPUT', 'Email is required.');
  }

  const user = await User.findOne({ email }).select('+tokenVersion');
  if (!user) {
    throw new AppError(404, 'USER_NOT_FOUND', 'User not found with that email.');
  }

  if (user.role !== 'student') {
    throw new AppError(400, 'ALREADY_STAFF', 'This user is already an admin or super admin.');
  }

  user.role = 'admin';
  user.tokenVersion = (user.tokenVersion ?? 0) + 1; // force logout to pick up new role
  await user.save();

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'PROMOTE_ADMIN',
    targetId: user._id,
    targetType: 'User',
    metadata: { email: user.email },
    req
  });

  res.json({ user });
});

export const demoteAdmin = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id).select('+tokenVersion');
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found.');

  if (user.role === 'super_admin') {
    throw new AppError(403, 'FORBIDDEN', 'Super Admins cannot be demoted.');
  }

  user.role = 'student';
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  await user.save();

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'DEMOTE_ADMIN',
    targetId: user._id,
    targetType: 'User',
    metadata: { email: user.email },
    req
  });

  res.json({ user });
});

export const deleteUser = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id);
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found.');

  if (user.role === 'super_admin') {
    throw new AppError(403, 'FORBIDDEN', 'Super Admins cannot be deleted.');
  }

  // Also cleanup their exam sessions
  await ExamSession.deleteMany({ student: user._id });
  await User.findByIdAndDelete(req.params.id);

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'DELETE_USER',
    targetId: user._id,
    targetType: 'User',
    metadata: { email: user.email, role: user.role },
    req
  });

  res.status(204).send();
});

export const resetUserPassword = asyncHandler(async (req, res) => {
  const { password } = req.body ?? {};
  if (typeof password !== 'string' || password.length < 8 || password.length > 200) {
    throw new AppError(422, 'INVALID_INPUT', 'Password must be at least 8 characters.');
  }

  const user = await User.findById(req.params.id).select('+tokenVersion +orgTokenVersion');
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found.');
  assertCanActOnUser(req.user, user);

  user.passwordHash = password; // pre-save hook hashes it
  user.tokenVersion = (user.tokenVersion ?? 0) + 1; // invalidate all sessions
  user.orgTokenVersion = (user.orgTokenVersion ?? 0) + 1; // org-site sessions too
  await user.save();

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'RESET_PASSWORD',
    targetId: user._id,
    targetType: 'User',
    req
  });

  res.json({ message: 'Password reset successfully.' });
});

export const toggleUserStatus = asyncHandler(async (req, res) => {
  const user = await User.findById(req.params.id).select('+tokenVersion +orgTokenVersion');
  if (!user) throw new AppError(404, 'USER_NOT_FOUND', 'User not found.');
  assertCanActOnUser(req.user, user);

  // Real suspension: auth checks `status` on session, login, refresh, tenant and MCP paths.
  // Bumping tokenVersion also kills every outstanding main-app token immediately.
  const suspending = user.status !== 'suspended';
  user.status = suspending ? 'suspended' : 'active';
  user.suspendedAt = suspending ? new Date() : null;
  user.tokenVersion = (user.tokenVersion ?? 0) + 1;
  user.orgTokenVersion = (user.orgTokenVersion ?? 0) + 1;
  await user.save();

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'TOGGLE_USER_STATUS',
    targetId: user._id,
    targetType: 'User',
    metadata: { status: user.status },
    req
  });

  res.json({ user });
});

export const verifyPostUtme = asyncHandler(async (req, res) => {
  const { verificationCode } = req.body ?? {};
  if (!verificationCode) {
    throw new AppError(400, 'INVALID_INPUT', 'Verification code is required.');
  }

  const user = await User.findOne({ verificationCode: String(verificationCode).toUpperCase() });
  if (!user) {
    throw new AppError(404, 'USER_NOT_FOUND', 'No user found with this verification code.');
  }
  assertCanActOnUser(req.user, user);

  if (user.isPostUtmePaid) {
    throw new AppError(400, 'ALREADY_PAID', 'This user is already verified for Post-UTME.');
  }

  user.isPostUtmePaid = true;
  await user.save();

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'VERIFY_POST_UTME',
    targetId: user._id,
    targetType: 'User',
    metadata: { code: verificationCode, email: user.email },
    req
  });

  res.json({ user });
});

export const getSettings = asyncHandler(async (req, res) => {
  const settings = await Settings.getInstance();
  const orgPlans = await PlanDefinition.find().sort({ sortOrder: 1 }).lean();
  const sObj = settings.toObject ? settings.toObject() : { ...settings };
  sObj.orgPlans = orgPlans;
  res.json({ settings: sObj });
});

// Settings carry prices, the platform cut and the public payment bank account: super_admin
// only, allow-listed fields, prices never negative. Unknown keys are refused, not assigned.
const updateSettingsSchema = z.object({
  isPostUtmeActive: z.boolean().optional(),
  isLibraryOpen: z.boolean().optional(),
  postUtmePrice: z.number().finite().min(0).optional(),
  paymentAccountNumber: z.string().trim().min(1).max(34).optional(),
  paymentBankName: z.string().trim().min(1).max(80).optional(),
  paymentAccountName: z.string().trim().min(1).max(120).optional(),
  platformPercent: z.number().finite().min(0).max(50).optional(),
  studentPlans: z.array(z.object({
    key: z.string().trim().min(1).max(40),
    name: z.string().trim().min(1).max(80),
    description: z.string().max(300).optional(),
    priceMinor: z.number().int().min(0),
    currency: z.string().trim().length(3).optional(),
    durationDays: z.number().int().min(1).max(3650),
    available: z.boolean().optional(),
    comingSoon: z.boolean().optional(),
  }).strict()).max(20).optional(),
  orgPlans: z.array(z.object({
    key: z.string().trim().min(1).max(40),
    priceMinor: z.number().int().min(0).optional(),
    available: z.boolean().optional(),
  }).strict()).max(20).optional(),
}).strict();

export const updateSettings = asyncHandler(async (req, res) => {
  assertSuperAdmin(req.user);
  const parsed = updateSettingsSchema.safeParse(req.body ?? {});
  if (!parsed.success) {
    throw new AppError(422, 'VALIDATION_ERROR', 'Settings payload is not valid.');
  }
  const { orgPlans, studentPlans, ...rest } = parsed.data;
  const settings = await Settings.getInstance();
  Object.assign(settings, rest);
  if (studentPlans) {
    settings.studentPlans = studentPlans;
    syncStudentPlansCache(studentPlans);
  }
  await settings.save();

  if (orgPlans) {
    for (const op of orgPlans) {
      if (op.priceMinor !== undefined || op.available !== undefined) {
        await PlanDefinition.findOneAndUpdate(
          { key: op.key },
          {
            $set: {
              ...(op.priceMinor !== undefined ? { priceMinor: op.priceMinor } : {}),
              ...(op.available !== undefined ? { available: op.available } : {}),
            },
          },
        );
      }
    }
  }

  const updatedOrgPlans = await PlanDefinition.find().sort({ sortOrder: 1 }).lean();
  const sObj = settings.toObject ? settings.toObject() : { ...settings };
  sObj.orgPlans = updatedOrgPlans;

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'UPDATE_SETTINGS',
    targetId: settings._id,
    targetType: 'Settings',
    metadata: { fields: Object.keys(parsed.data) },
    req,
  });

  res.json({ settings: sObj });
});

export const exportResults = asyncHandler(async (req, res) => {
  await auditService.recordAction({
    actorId: req.user._id,
    action: 'EXPORT_RESULTS',
    req
  });

  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename=testflow-results.csv');
  res.write(`${csvRow(['Full Name', 'Email', 'Matric Number', 'Subject', 'Score (%)', 'Correct', 'Total', 'Date'])}\n`);

  // Streamed cursor: memory stays flat however many sessions exist. The
  // explicit maxTimeMS overrides the global query ceiling for this export.
  const cursor = ExamSession.find({ status: 'submitted' })
    .populate('student', 'fullName email matricNumber')
    .sort({ submittedAt: -1 })
    .lean()
    .maxTimeMS(120000)
    .cursor();
  for await (const s of cursor) {
    const line = csvRow([
      s.student?.fullName || 'Unknown',
      s.student?.email || 'N/A',
      s.student?.matricNumber || 'N/A',
      s.subjectCode,
      s.score,
      s.correctCount,
      s.totalQuestions,
      s.submittedAt?.toISOString()
    ]);
    if (!res.write(`${line}\n`)) await new Promise((resolve) => res.once('drain', resolve));
  }
  res.end();
});

export const getPostUtmeRankings = asyncHandler(async (req, res) => {
  const limit = clampLimit(req.query.limit, { defaultLimit: 100, maxLimit: 500 });

  const rankings = await User.aggregate([
    { $match: studentQuery() },
    {
      $lookup: {
        from: 'examsessions',
        let: { userId: '$_id' },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ['$student', '$$userId'] },
                  { $eq: ['$status', 'submitted'] }
                ]
              }
            }
          }
        ],
        as: 'mockSessions'
      }
    },
    {
      $addFields: {
        avgMockScore: {
          $cond: {
            if: { $gt: [{ $size: '$mockSessions' }, 0] },
            then: { $avg: '$mockSessions.score' },
            else: 0
          }
        },
        jambScore: { $ifNull: ['$utmeData.jambScore', 0] },
        oLevelPoints: { $ifNull: ['$utmeData.oLevelPoints', 0] }
      }
    },
    {
      $addFields: {
        aggregate: {
          $add: [
            { $divide: ['$jambScore', 8] },
            '$oLevelPoints',
            '$avgMockScore'
          ]
        }
      }
    },
    { $sort: { aggregate: -1 } },
    { $limit: limit },
    {
      $project: {
        fullName: 1,
        email: 1,
        username: 1,
        jambScore: 1,
        oLevelPoints: 1,
        avgMockScore: 1,
        aggregate: 1,
        isPostUtmePaid: 1
      }
    }
  ]).option({ allowDiskUse: true, maxTimeMS: 30000 });

  res.json({ rankings });
});

export const getActivityFeed = asyncHandler(async (req, res) => {
  const logs = await AuditLog.find()
    .sort({ createdAt: -1 })
    .limit(clampLimit(req.query.limit, { defaultLimit: 20, maxLimit: 200 }))
    .populate('actor', 'fullName')
    .lean();

  res.json({ logs });
});

export const bulkDeleteQuestions = asyncHandler(async (req, res) => {
  const { ids } = req.body;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000) {
    throw new AppError(400, 'INVALID_INPUT', 'List of 1 to 1000 question IDs is required.');
  }

  const result = await Question.deleteMany({ _id: { $in: ids } });

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'BULK_DELETE_QUESTIONS',
    metadata: { count: result.deletedCount, ids },
    req
  });

  res.json({ message: `Successfully deleted ${result.deletedCount} questions.` });
});

const OBJECT_ID_RE = /^[0-9a-fA-F]{24}$/;
// Legacy rows without a status predate the review lifecycle and count as published.
const PUBLISHED_OR_LEGACY = [{ status: 'published' }, { status: { $exists: false } }, { status: null }];

const parseBulkQuestionIds = (ids) => {
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > 1000 || !ids.every((id) => OBJECT_ID_RE.test(String(id)))) {
    throw new AppError(400, 'INVALID_INPUT', 'List of 1 to 1000 valid question IDs is required.');
  }
  return [...new Set(ids.map(String))];
};

export const bulkToggleQuestions = asyncHandler(async (req, res) => {
  const ids = parseBulkQuestionIds(req.body?.ids);
  const isActive = !!req.body?.isActive;

  // Activating must never make an unpublished question student-visible: only
  // published (or legacy status-less) rows can be switched on. Switching off
  // applies to every row. Publishing is the bulk-publish endpoint's job.
  const filter = isActive ? { _id: { $in: ids }, $or: PUBLISHED_OR_LEGACY } : { _id: { $in: ids } };
  const result = await Question.updateMany(filter, { $set: { isActive } });
  const skipped = isActive ? ids.length - result.matchedCount : 0;

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'BULK_TOGGLE_QUESTIONS',
    metadata: { count: result.modifiedCount, isActive, skipped, ids },
    req
  });

  res.json({
    message: `Successfully updated ${result.modifiedCount} questions.`,
    updated: result.modifiedCount,
    matched: result.matchedCount,
    skipped,
  });
});

export const bulkPublishQuestions = asyncHandler(async (req, res) => {
  const ids = parseBulkQuestionIds(req.body?.ids);
  const reviewedAt = new Date();

  const result = await Question.updateMany(
    { _id: { $in: ids } },
    {
      $set: {
        status: 'published',
        isActive: true,
        reviewedBy: req.user._id,
        reviewedAt,
      },
    }
  );

  await auditService.recordAction({
    actorId: req.user._id,
    action: 'BULK_PUBLISH_QUESTIONS',
    metadata: { count: result.modifiedCount, matched: result.matchedCount, ids },
    req
  });

  res.json({
    message: `Successfully published ${result.modifiedCount} questions.`,
    requested: ids.length,
    matched: result.matchedCount,
    published: result.modifiedCount,
    notFound: ids.length - result.matchedCount,
  });
});

export const getQuestionAnalytics = asyncHandler(async (req, res) => {
  const { id } = req.params;

  const [totalResponses, optionStats, accuracyStats] = await Promise.all([
    PublicResponse.countDocuments({ question: id }),
    PublicResponse.aggregate([
      { $match: { question: new mongoose.Types.ObjectId(id) } },
      { $group: { _id: '$selectedOption', count: { $sum: 1 } } }
    ]),
    PublicResponse.aggregate([
      { $match: { question: new mongoose.Types.ObjectId(id) } },
      { $group: { _id: '$isCorrect', count: { $sum: 1 } } }
    ])
  ]);

  res.json({
    total: totalResponses,
    options: optionStats,
    accuracy: accuracyStats
  });
});

/**
 * The student feedback queue.
 *
 * Read and write in one place: the counts and the list are fetched together from the same
 * filter, so the buttons and the rows can never disagree about what is in the queue.
 */
export const listFeedback = asyncHandler(async (req, res) => {
  const { status, kind, page, limit } = req.query;
  res.json(await feedbackService.listForAdmin({ status, kind, page, limit }));
});

export const updateFeedback = asyncHandler(async (req, res) => {
  const feedback = await feedbackService.updateForAdmin(req.params.id, req.body, req.user._id);

  // Answering a student is a decision worth being able to reconstruct later.
  await auditService.recordAction({
    actorId: req.user._id,
    action: 'REVIEW_FEEDBACK',
    targetId: feedback.id,
    targetType: 'Feedback',
    metadata: { status: feedback.status, replied: Boolean(feedback.reply) },
    req,
  });

  res.json({ feedback });
});

/**
 * The reported-question queue.
 *
 * Read and write in one place, the same as feedback: the rows and the counts the filter labels
 * are drawn from come back together, so the buttons and the list can never disagree about what is
 * in the queue.
 */
export const listQuestionFlags = asyncHandler(async (req, res) => {
  res.json(await questionFlagService.listForAdmin({ limit: req.query.limit }));
});

export const updateQuestionFlag = asyncHandler(async (req, res) => {
  const flag = await questionFlagService.resolveForAdmin(req.params.id, req.body, req.user._id);

  // Changing the bank is a decision someone may have to answer for.
  await auditService.recordAction({
    actorId: req.user._id,
    action: 'REVIEW_QUESTION_FLAG',
    targetId: flag.questionId,
    targetType: 'QuestionFlag',
    metadata: { status: flag.status, resolution: Boolean(flag.resolution) },
    req,
  });

  res.json({ flag });
});

// ---------- Data Retention ----------
export const getRetentionOverview = asyncHandler(async (_req, res) => {
  res.json(await dataRetentionService.getRetentionOverview());
});

export const triggerRetentionSweep = asyncHandler(async (req, res) => {
  const result = await dataRetentionService.runSystemRetentionSweep(new Date(), req.user._id);
  res.json({ sweep: result });
});

import { z } from 'zod';
import * as admin from '../controllers/admin.controller.js';
import * as adminAds from '../controllers/adminAds.controller.js';
import * as adminOrg from '../controllers/admin.organization.controller.js';
import * as advertising from '../controllers/advertising.controller.js';
import * as apiTokens from '../controllers/apiToken.controller.js';
import * as billing from '../controllers/billing.controller.js';
import * as emailAdmin from '../controllers/emailAdmin.controller.js';
import * as notifications from '../controllers/notification.controller.js';
import * as verification from '../controllers/verification.controller.js';
import * as adsSchema from '../validators/ads.schema.js';
import * as advertisingSchema from '../validators/advertising.schema.js';
import * as everybodySchema from '../validators/everybody.schema.js';
import { AppError } from '../utils/AppError.js';

/**
 * Every remaining admin HTTP action, exposed as its own MCP tool.
 *
 * The handlers are the exact Express controllers behind the admin routes, so
 * MCP and the admin UI can never drift apart. Each tool carries its own
 * scope; write tools additionally require an idempotencyKey (enforced in
 * tools.js) and destructive/money tools require confirm: true. Super-admin
 * routes keep their role check here as well as their scope.
 *
 * Arguments mirror the HTTP route: { params, query, body }.
 */

const idempotencyKey = z.string().trim().min(8).max(200);
const record = z.record(z.string(), z.unknown());

const jsonSchema = (properties, required = []) => ({
  type: 'object', properties, required, additionalProperties: false,
});
const obj = { type: 'object' };

const SENSITIVE_KEYS = new Set(['passwordHash', 'password', 'tokenHash', 'fileKey', 'shareToken', 'receiptHash']);

/** Deep-strip secrets from controller output before it leaves via MCP or audit. */
export const sanitizeAdminOutput = (value) => {
  if (Array.isArray(value)) return value.map(sanitizeAdminOutput);
  if (value && typeof value === 'object') {
    if (value instanceof Date) return value.toISOString();
    if (typeof value.toJSON === 'function' && value._bsontype) return String(value);
    const source = typeof value.toObject === 'function' ? value.toObject() : value;
    const out = {};
    for (const [key, val] of Object.entries(source)) {
      if (SENSITIVE_KEYS.has(key)) continue;
      out[key] = sanitizeAdminOutput(val);
    }
    return out;
  }
  return value;
};

const invoke = async (handler, { params = {}, query = {}, body = {} }, ctx, validator) => {
  let parts = { params, query, body };
  if (validator) {
    const parsed = validator.safeParse(parts);
    if (!parsed.success) {
      throw new AppError(422, 'VALIDATION_ERROR', parsed.error.issues[0]?.message || 'Invalid arguments.');
    }
    parts = {
      params: parsed.data.params ?? params,
      query: parsed.data.query ?? query,
      body: parsed.data.body ?? body,
    };
  }
  const req = {
    user: ctx.user,
    params: parts.params,
    query: parts.query,
    body: parts.body,
    ip: ctx.ip,
    headers: { 'user-agent': ctx.userAgent ?? 'testflow-mcp' },
    get: () => undefined,
  };
  if (parts.body?.fileBase64) {
    req.file = { buffer: Buffer.from(String(parts.body.fileBase64).replace(/\s+/g, ''), 'base64') };
  }
  let statusCode = 200;
  let payload;
  const chunks = [];
  const res = {
    status(code) { statusCode = code; return res; },
    json(data) { payload = data; return res; },
    send(data) { payload = data; return res; },
    set() { return res; },
    setHeader() { return res; },
    write(chunk) { chunks.push(String(chunk)); return true; },
    once() {},
    end(data) { if (data) chunks.push(String(data)); return res; },
  };
  await new Promise((resolve, reject) => {
    let settled = false;
    const next = (err) => {
      if (settled) return;
      settled = true;
      if (err) reject(err); else resolve();
    };
    Promise.resolve(handler(req, res, next)).then(() => next(), next);
  });
  if (payload === undefined && chunks.length) {
    const text = chunks.join('');
    payload = { text: text.slice(0, 200000), truncated: text.length > 200000 };
  }
  if (statusCode >= 400) {
    const message = payload?.error?.message || `Admin action failed (${statusCode}).`;
    throw new AppError(statusCode, payload?.error?.code || 'ADMIN_ACTION_FAILED', message);
  }
  return sanitizeAdminOutput(payload ?? { ok: true, status: statusCode });
};

const define = ({ name, scope, write = false, confirm = false, superAdmin = false, handler, validator, description, targetType = 'Admin', redactResult }) => ({
  name,
  scope,
  write,
  confirm,
  targetType,
  description: `${description} Arguments mirror the admin route: { params, query, body }${write ? '; requires idempotencyKey' : ''}${confirm ? '; requires confirm: true' : ''}.`,
  inputSchema: jsonSchema(
    { params: obj, query: obj, body: obj, ...(confirm ? { confirm: { type: 'boolean' } } : {}), ...(write ? { idempotencyKey: { type: 'string' } } : {}) },
    [...(write ? ['idempotencyKey'] : []), ...(confirm ? ['confirm'] : [])],
  ),
  schema: z.object({
    params: record.optional().default({}),
    query: record.optional().default({}),
    body: z.unknown().optional().default({}),
    ...(confirm ? { confirm: z.literal(true) } : {}),
    ...(write ? { idempotencyKey } : {}),
  }).strict(),
  run: async (args, ctx) => {
    if (superAdmin && ctx.user.role !== 'super_admin') {
      throw new AppError(403, 'SUPER_ADMIN_ONLY', 'This action is super-admin only.');
    }
    const result = await invoke(handler, args, ctx, validator);
    if (!write) return result;
    const stored = redactResult ? redactResult(result) : result;
    return { result, storedResult: stored, targetId: args.params?.id ?? args.params?.organizationId ?? args.params?.userId, after: stored };
  },
});

export const ADMIN_TOOLS = [
  /* Core admin */
  define({ name: 'testflow_admin_dashboard', scope: 'reports:read', handler: admin.getDashboardStats, description: 'Full admin dashboard stats.' }),
  define({ name: 'testflow_admin_activity', scope: 'audit:read', handler: admin.getActivityFeed, description: 'Admin activity feed. query: { limit }.' }),
  define({ name: 'testflow_get_settings', scope: 'settings:read', handler: admin.getSettings, description: 'Platform settings and org plans.' }),
  define({ name: 'testflow_update_settings', scope: 'settings:write', write: true, confirm: true, superAdmin: true, handler: admin.updateSettings, description: 'Update platform settings / plan prices. Super-admin only. body: settings fields.' }),
  define({ name: 'testflow_list_students', scope: 'users:read', handler: admin.listStudents, description: 'List/search students. query: { page, limit, search }.' }),
  define({ name: 'testflow_create_student', scope: 'users:write', write: true, handler: admin.createStudent, description: 'Create a student. body: { fullName, email, matricNumber, password }.' }),
  define({ name: 'testflow_reset_user_password', scope: 'users:write', write: true, confirm: true, handler: admin.resetUserPassword, description: 'Reset a user password and sign them out everywhere. params: { id }, body: { password }.' }),
  define({ name: 'testflow_toggle_user_status', scope: 'users:write', write: true, handler: admin.toggleUserStatus, description: 'Toggle a user active/suspended. params: { id }.' }),
  define({ name: 'testflow_verify_post_utme', scope: 'users:write', write: true, handler: admin.verifyPostUtme, description: 'Verify a Post-UTME payment code. body: { verificationCode }.' }),
  define({ name: 'testflow_post_utme_rankings', scope: 'reports:read', handler: admin.getPostUtmeRankings, description: 'Post-UTME rankings. query: { limit }.' }),
  define({ name: 'testflow_question_analytics', scope: 'reports:read', handler: admin.getQuestionAnalytics, description: 'Answer analytics for one question. params: { id }.' }),
  define({ name: 'testflow_export_results', scope: 'reports:read', handler: admin.exportResults, description: 'Export submitted exam results as CSV text.' }),
  define({ name: 'testflow_retention_overview', scope: 'reports:read', handler: admin.getRetentionOverview, description: 'Data retention overview.' }),
  define({ name: 'testflow_retention_sweep', scope: 'system:write', write: true, confirm: true, handler: admin.triggerRetentionSweep, description: 'Run the data retention sweep now.' }),

  /* Super-admin user management */
  define({ name: 'testflow_list_admins', scope: 'users:read', superAdmin: true, handler: admin.listAdmins, description: 'List admins and super admins. Super-admin only.' }),
  define({ name: 'testflow_create_admin', scope: 'users:write', write: true, confirm: true, superAdmin: true, handler: admin.createAdmin, description: 'Create an admin account. Super-admin only. body: { fullName, email, password }.' }),
  define({ name: 'testflow_promote_admin', scope: 'users:write', write: true, confirm: true, superAdmin: true, handler: admin.promoteToAdmin, description: 'Promote a student to admin by email. Super-admin only. body: { email }.' }),
  define({ name: 'testflow_demote_admin', scope: 'users:write', write: true, confirm: true, superAdmin: true, handler: admin.demoteAdmin, description: 'Demote an admin to student. Super-admin only. params: { id }.' }),
  define({ name: 'testflow_delete_user', scope: 'users:delete', write: true, confirm: true, superAdmin: true, handler: admin.deleteUser, description: 'Permanently delete a user and their exam sessions. Super-admin only. params: { id }.' }),

  /* Verification queue */
  define({ name: 'testflow_list_verification_queue', scope: 'reviews:read', handler: verification.getQueue, description: 'Post-UTME verification queue. query: { status }.' }),
  define({ name: 'testflow_process_verification', scope: 'reviews:write', write: true, handler: verification.processRequest, description: 'Approve/reject a verification request. params: { id }, body: { status, rejectionReason }.' }),

  /* Organisations (super-admin) */
  define({ name: 'testflow_list_organizations', scope: 'orgs:read', superAdmin: true, handler: adminOrg.list, validator: everybodySchema.listOrgsQuerySchema, description: 'List all organisations. Super-admin only. query: { page, limit }.' }),
  define({ name: 'testflow_get_organization', scope: 'orgs:read', superAdmin: true, handler: adminOrg.get, validator: everybodySchema.getOrgSchema, description: 'Get one organisation. Super-admin only. params: { organizationId }.' }),
  define({ name: 'testflow_suspend_organization', scope: 'orgs:write', write: true, confirm: true, superAdmin: true, handler: adminOrg.suspend, validator: everybodySchema.suspendOrgSchema, description: 'Suspend an organisation. Super-admin only. params: { organizationId }, body: { reason }.' }),
  define({ name: 'testflow_reinstate_organization', scope: 'orgs:write', write: true, superAdmin: true, handler: adminOrg.reinstate, validator: everybodySchema.reinstateOrgSchema, description: 'Reinstate an organisation. Super-admin only. params: { organizationId }.' }),
  define({ name: 'testflow_edit_org_plan', scope: 'orgs:write', write: true, confirm: true, superAdmin: true, handler: adminOrg.editPlan, validator: everybodySchema.planEditSchema, description: 'Edit an org plan definition price/availability. Super-admin only. params: { organizationId }, body: { key, priceMinor, available }.' }),

  /* Ads admin */
  define({ name: 'testflow_ads_overview', scope: 'ads:read', handler: adminAds.overview, description: 'Ads admin overview.' }),
  define({ name: 'testflow_list_ad_campaigns', scope: 'ads:read', handler: adminAds.list, validator: adsSchema.adminListSchema, description: 'List ad campaigns for moderation. query filters per admin UI.' }),
  define({ name: 'testflow_inspect_ad_campaign', scope: 'ads:read', handler: adminAds.inspect, validator: adsSchema.idParam, description: 'Inspect one ad campaign. params: { id }.' }),
  define({ name: 'testflow_ad_campaign_history', scope: 'ads:read', handler: adminAds.history, validator: adsSchema.idParam, description: 'Ad campaign moderation history. params: { id }.' }),
  define({ name: 'testflow_ad_campaign_analytics', scope: 'ads:read', handler: adminAds.campaignAnalytics, validator: adsSchema.analyticsSchema, description: 'Ad campaign analytics. params: { id }, query: { from, to }.' }),
  define({ name: 'testflow_approve_ad_campaign', scope: 'ads:write', write: true, handler: adminAds.approve, validator: adsSchema.idParam, description: 'Approve an ad campaign. params: { id }.' }),
  define({ name: 'testflow_reject_ad_campaign', scope: 'ads:write', write: true, confirm: true, handler: adminAds.reject, validator: adsSchema.rejectSchema, description: 'Reject an ad campaign, optionally refunding. params: { id }, body: { reason, refund }.' }),
  define({ name: 'testflow_suspend_ad_campaign', scope: 'ads:write', write: true, handler: adminAds.suspend, validator: adsSchema.reasonSchema, description: 'Suspend an ad campaign. params: { id }, body: { reason }.' }),
  define({ name: 'testflow_reinstate_ad_campaign', scope: 'ads:write', write: true, handler: adminAds.reinstate, validator: adsSchema.idParam, description: 'Reinstate an ad campaign. params: { id }.' }),
  define({ name: 'testflow_remove_ad_campaign', scope: 'ads:write', write: true, confirm: true, handler: adminAds.remove, validator: adsSchema.reasonSchema, description: 'Remove an ad campaign. params: { id }, body: { reason }.' }),
  define({ name: 'testflow_list_ad_payments', scope: 'ads:read', handler: adminAds.listPayments, validator: adsSchema.adminPaymentsSchema, description: 'List ad payments. query filters per admin UI.' }),
  define({ name: 'testflow_refund_ad_payment', scope: 'billing:write', write: true, confirm: true, handler: adminAds.refund, validator: adsSchema.reasonSchema, description: 'Refund an ad payment. params: { id }, body: { reason }.' }),
  define({ name: 'testflow_get_ads_settings', scope: 'ads:read', handler: adminAds.getSettings, description: 'Ads settings.' }),
  define({ name: 'testflow_update_ads_settings', scope: 'ads:write', write: true, confirm: true, handler: adminAds.updateSettings, validator: adsSchema.settingsSchema, description: 'Update ads settings. body per ads settings schema.' }),
  define({ name: 'testflow_ads_job_runs', scope: 'ads:read', handler: adminAds.jobRuns, description: 'Recent ads background job runs.' }),
  define({ name: 'testflow_ads_training_summary', scope: 'ads:read', handler: adminAds.trainingSummary, description: 'Ads decision-log training summary.' }),
  define({ name: 'testflow_ads_training_export', scope: 'ads:read', superAdmin: true, handler: adminAds.trainingExport, validator: adsSchema.trainingExportSchema, description: 'Export anonymised ads decision records as JSONL text. Super-admin only.' }),
  define({ name: 'testflow_list_house_ads', scope: 'ads:read', handler: adminAds.listHouseAds, description: 'List house ads.' }),
  define({ name: 'testflow_create_house_ad', scope: 'ads:write', write: true, handler: adminAds.createHouseAd, description: 'Create a house ad. body per house-ad admin UI.' }),
  define({ name: 'testflow_update_house_ad', scope: 'ads:write', write: true, handler: adminAds.updateHouseAd, validator: adsSchema.idParam, description: 'Update a house ad. params: { id }, body: fields to change.' }),
  define({ name: 'testflow_delete_house_ad', scope: 'ads:write', write: true, confirm: true, handler: adminAds.deleteHouseAd, validator: adsSchema.idParam, description: 'Delete a house ad. params: { id }, body: { reason }.' }),
  define({ name: 'testflow_upload_house_ad_image', scope: 'ads:write', write: true, handler: adminAds.uploadHouseAdImage, description: 'Upload a house-ad image. body: { fileBase64 } (image bytes, base64).' }),
  define({ name: 'testflow_advertising_health', scope: 'ads:read', handler: advertising.getHealth, description: 'Advertising serving health.' }),
  define({ name: 'testflow_advertising_reporting', scope: 'ads:read', handler: advertising.getReporting, description: 'Advertising reporting summary.' }),

  /* Billing admin */
  define({ name: 'testflow_billing_refund', scope: 'billing:write', write: true, confirm: true, handler: billing.refund, validator: advertisingSchema.refundSchema, description: 'Refund an ad-free purchase and revoke entitlement. body: { reference, reason }.' }),
  define({ name: 'testflow_grant_entitlement', scope: 'billing:write', write: true, handler: billing.grant, validator: advertisingSchema.grantEntitlementSchema, description: 'Grant a student entitlement. params: { userId }, body: { key, durationDays }.' }),
  define({ name: 'testflow_revoke_entitlement', scope: 'billing:write', write: true, confirm: true, handler: billing.revoke, validator: advertisingSchema.revokeEntitlementSchema, description: 'Revoke a student entitlement. params: { userId }, body: { key, reason }.' }),

  /* Notifications */
  define({ name: 'testflow_list_announcements', scope: 'notifications:read', handler: notifications.listAnnouncements, description: 'Recent broadcast announcements.' }),
  define({ name: 'testflow_broadcast_announcement', scope: 'notifications:write', write: true, confirm: true, handler: notifications.broadcast, description: 'Broadcast an announcement to students. body: { title, body, channel, target, linkUrl }.' }),

  /* Email diagnostics (super-admin) */
  define({ name: 'testflow_email_status', scope: 'email:read', superAdmin: true, handler: emailAdmin.getEmailStatus, description: 'Email provider config status, sends nothing. Super-admin only.' }),
  define({ name: 'testflow_send_email_test', scope: 'email:write', write: true, superAdmin: true, handler: emailAdmin.sendEmailTest, description: 'Send one test email to your own admin address. Super-admin only.' }),

  /* MCP tokens. Plaintext is returned once and never stored in the audit result. */
  define({ name: 'testflow_list_api_tokens', scope: 'tokens:read', handler: apiTokens.listTokens, description: 'List MCP API tokens (own, or all for super admin).' }),
  define({
    name: 'testflow_create_api_token', scope: 'tokens:write', write: true, confirm: true, handler: apiTokens.createToken,
    description: 'Create an MCP API token. Plaintext shown once in this result only. body: { name, scopes, ownerId, expiresAt }.',
    redactResult: (result) => ({ apiToken: result.apiToken, tokenShownOnce: true }),
  }),
  define({ name: 'testflow_revoke_api_token', scope: 'tokens:write', write: true, confirm: true, handler: apiTokens.revokeToken, description: 'Revoke an MCP API token. params: { id }.' }),
];

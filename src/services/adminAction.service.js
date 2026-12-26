import { AdminAction } from '../models/AdminAction.js';

/**
 * Run an MCP write once per idempotency key. A repeat returns the stored
 * result instead of applying the change twice. Audit failure after the write
 * is surfaced, not swallowed, so a silent unaudited change cannot pass.
 */
export const runIdempotentAdminAction = async ({ actor, apiToken, tool, scopes, action, targetType, idempotencyKey, requestId, ip, userAgent, approvalNote }, work) => {
  const existing = await AdminAction.findOne({ actor: actor._id, tool, idempotencyKey }).lean();
  if (existing) return { result: existing.result, actionId: String(existing._id), replayed: true };

  const outcome = await work();
  const doc = await AdminAction.create({
    actor: actor._id,
    apiToken: apiToken?._id,
    tool, scopes, action, targetType,
    targetId: outcome.targetId ? String(outcome.targetId) : undefined,
    batchId: outcome.batchId,
    idempotencyKey, requestId, ip, userAgent, approvalNote,
    before: outcome.before, after: outcome.after, result: outcome.storedResult ?? outcome.result,
  });
  return { result: outcome.result, actionId: String(doc._id), replayed: false };
};

export const listAdminActions = async ({ limit = 50 } = {}) => {
  const rows = await AdminAction.find().sort({ createdAt: -1 }).limit(Math.min(limit, 200)).lean();
  return rows.map((row) => ({
    id: String(row._id), tool: row.tool, action: row.action,
    targetType: row.targetType ?? null, targetId: row.targetId ?? null,
    actor: String(row.actor), createdAt: row.createdAt,
  }));
};

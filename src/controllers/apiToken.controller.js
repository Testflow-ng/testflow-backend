import { asyncHandler } from '../middleware/asyncHandler.js';
import * as tokens from '../services/apiToken.service.js';

/** Super-admin token management for the admin MCP. Plaintext shown once. */
export const createToken = asyncHandler(async (req, res) => {
  const { name, scopes, ownerId, expiresAt } = req.body ?? {};
  const created = await tokens.createApiToken({
    name, scopes, ownerId: ownerId ?? req.user._id, createdBy: req.user._id,
    expiresAt: expiresAt ? new Date(expiresAt) : null,
  });
  res.status(201).json(created);
});

export const listTokens = asyncHandler(async (_req, res) => {
  res.json({ tokens: await tokens.listApiTokens() });
});

export const revokeToken = asyncHandler(async (req, res) => {
  res.json(await tokens.revokeApiToken(req.params.id));
});

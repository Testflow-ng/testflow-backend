import { Router } from 'express';
import crypto from 'node:crypto';
import { verifyApiToken } from '../services/apiToken.service.js';
import { listToolsForToken, callTool } from './tools.js';
import { isAllowedOrigin } from '../utils/origins.js';
import { rateLimit } from '../middleware/rateLimit.js';

/**
 * Stateless Streamable HTTP MCP endpoint (tools only, JSON responses).
 * No new dependency: initialize / ping / tools/list / tools/call over POST,
 * notifications answer 202, GET/DELETE answer 405. Bearer ApiToken auth on
 * every request; scopes decide which tools exist for that token.
 */
const SUPPORTED_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25'];
const router = Router();

router.use(rateLimit({ windowMs: 60 * 1000, max: 120, key: (req) => req.ip }));

const rpcError = (res, id, code, message, status = 200) =>
  res.status(status).json({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
const rpcResult = (res, id, result) => res.json({ jsonrpc: '2.0', id, result });

router.all('/', async (req, res) => {
  const origin = req.get('origin');
  if (origin && !isAllowedOrigin(origin)) {
    return res.status(403).json({ error: { code: 'FORBIDDEN_ORIGIN', message: 'Origin not allowed.' } });
  }

  const raw = req.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
  const auth = raw ? await verifyApiToken(raw).catch(() => null) : null;
  if (!auth) {
    res.set('WWW-Authenticate', 'Bearer realm="testflow-mcp"');
    return res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: 'A valid TestFlow MCP token is required.' } });
  }

  if (req.method !== 'POST') {
    res.set('Allow', 'POST');
    return res.status(405).json({ error: { code: 'METHOD_NOT_ALLOWED', message: 'This MCP server is stateless; use POST.' } });
  }

  const versionHeader = req.get('mcp-protocol-version');
  if (versionHeader && !SUPPORTED_VERSIONS.includes(versionHeader)) {
    return res.status(400).json({ error: { code: 'UNSUPPORTED_PROTOCOL_VERSION', message: `Supported: ${SUPPORTED_VERSIONS.join(', ')}` } });
  }

  const body = req.body;
  if (!body || Array.isArray(body) || body.jsonrpc !== '2.0' || typeof body.method !== 'string') {
    return rpcError(res, body?.id, -32600, 'Invalid JSON-RPC request.');
  }

  const { id, method, params } = body;
  const isNotification = id === undefined;

  try {
    switch (method) {
      case 'initialize': {
        const requested = params?.protocolVersion;
        return rpcResult(res, id, {
          protocolVersion: SUPPORTED_VERSIONS.includes(requested) ? requested : '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'testflow-admin', version: '2.0.0' },
          instructions: 'TestFlow admin manager. Scopes decide which tools exist. Write tools require idempotencyKey; destructive and money tools also require confirm: true. Book PDFs upload via signed URL then complete, or base64 for small files.',
        });
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return res.status(202).end();
      case 'ping':
        return rpcResult(res, id, {});
      case 'tools/list':
        return rpcResult(res, id, { tools: listToolsForToken(auth.apiToken) });
      case 'resources/list':
        return rpcResult(res, id, { resources: [] });
      case 'prompts/list':
        return rpcResult(res, id, { prompts: [] });
      case 'tools/call': {
        const name = params?.name;
        if (typeof name !== 'string') return rpcError(res, id, -32602, 'tools/call requires a tool name.');
        try {
          const result = await callTool(name, params?.arguments ?? {}, {
            user: auth.user, apiToken: auth.apiToken,
            requestId: crypto.randomUUID(), ip: req.ip, userAgent: req.get('user-agent'),
          });
          return rpcResult(res, id, {
            content: [{ type: 'text', text: JSON.stringify(result) }],
            structuredContent: Array.isArray(result) ? { items: result } : result,
            isError: false,
          });
        } catch (err) {
          if (err?.code === 'TOOL_NOT_FOUND') return rpcError(res, id, -32602, err.message);
          return rpcResult(res, id, {
            content: [{ type: 'text', text: err?.message || 'Tool call failed.' }],
            isError: true,
          });
        }
      }
      default:
        if (isNotification) return res.status(202).end();
        return rpcError(res, id, -32601, `Method not found: ${method}`);
    }
  } catch (err) {
    return rpcError(res, id, -32603, err?.message || 'Internal error.');
  }
});

export default router;

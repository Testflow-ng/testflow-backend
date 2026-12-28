import crypto from 'node:crypto';
import { ErrorEvent } from '../models/ErrorEvent.js';
import { config } from '../config/env.js';
import { logger } from '../utils/logger.js';

/**
 * Lightweight error tracking. Every 5xx and reported client error is counted
 * by fingerprint in Mongo (admin: GET /api/admin/command/errors) and logged
 * as one structured JSON line. If SENTRY_DSN is configured, the same event is
 * also forwarded to Sentry's store endpoint with plain fetch, so no SDK
 * dependency or build step is needed. Forwarding is best-effort and never
 * blocks or fails the request.
 */
export const releaseTag = () =>
  config.RELEASE_SHA || process.env.RENDER_GIT_COMMIT || process.env.GIT_COMMIT || 'unknown';

const scrub = (value, max) =>
  String(value ?? '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [redacted]')
    .replace(/([?&](?:token|code|reference|key|secret)=)[^&\s]+/gi, '$1[redacted]')
    .slice(0, max);

export const fingerprintFor = ({ source, name, message, route }) =>
  crypto
    .createHash('sha256')
    .update(`${source}|${name ?? ''}|${scrub(message, 200)}|${route ?? ''}`)
    .digest('hex')
    .slice(0, 32);

const sentryEndpoint = () => {
  if (!config.SENTRY_DSN) return null;
  try {
    const url = new URL(config.SENTRY_DSN);
    const projectId = url.pathname.replace(/\//g, '');
    if (!url.username || !projectId) return null;
    return {
      url: `${url.protocol}//${url.host}/api/${projectId}/store/`,
      auth: `Sentry sentry_version=7, sentry_client=testflow/1.0, sentry_key=${url.username}`,
    };
  } catch {
    return null;
  }
};

const forwardToSentry = (event) => {
  const endpoint = sentryEndpoint();
  if (!endpoint) return;
  const payload = {
    event_id: crypto.randomBytes(16).toString('hex'),
    timestamp: new Date().toISOString(),
    platform: event.source === 'client' ? 'javascript' : 'node',
    level: 'error',
    release: releaseTag(),
    environment: config.NODE_ENV,
    fingerprint: [event.fingerprint],
    exception: { values: [{ type: event.name || 'Error', value: event.message }] },
    tags: { source: event.source, route: event.route || 'unknown', status: String(event.statusCode ?? '') },
  };
  fetch(endpoint.url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Sentry-Auth': endpoint.auth },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(5000),
  }).catch(() => {});
};

/** Record one error. Fire-and-forget: callers never await tracking. */
export const captureError = ({ error, source = 'server', route, method, statusCode, code } = {}) => {
  if (config.ERROR_TRACKING_ENABLED === 'false') return;
  const event = {
    source,
    name: scrub(error?.name || 'Error', 120),
    message: scrub(error?.message || error || 'Unknown error', 500),
    code: code ? scrub(code, 80) : undefined,
    statusCode,
    route: route ? scrub(String(route).split('?')[0], 300) : undefined,
    method,
    stack: error?.stack ? scrub(error.stack, 4000) : undefined,
    release: releaseTag(),
  };
  event.fingerprint = fingerprintFor(event);
  logger.error('error_captured', { ...event, stack: undefined });
  forwardToSentry(event);
  const now = new Date();
  ErrorEvent.findOneAndUpdate(
    { fingerprint: event.fingerprint },
    {
      $inc: { count: 1 },
      $set: { ...event, lastSeenAt: now },
      $setOnInsert: { firstSeenAt: now },
    },
    { upsert: true, new: true },
  ).catch((err) => logger.warn('error event dropped', { error: err.message }));
};

/** Admin read: most recent distinct errors, bounded. */
export const listRecentErrors = async ({ limit = 50, source } = {}) => {
  const bounded = Math.min(200, Math.max(1, Math.floor(Number(limit)) || 50));
  const filter = source === 'client' || source === 'server' ? { source } : {};
  const errors = await ErrorEvent.find(filter)
    .sort({ lastSeenAt: -1 })
    .limit(bounded)
    .select('-stack -expiresAt')
    .lean();
  return { errors, sentryConfigured: Boolean(sentryEndpoint()), release: releaseTag() };
};

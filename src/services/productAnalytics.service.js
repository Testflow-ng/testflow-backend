import mongoose from 'mongoose';
import { ProductEvent } from '../models/ProductEvent.js';
import { logger } from '../utils/logger.js';

/**
 * Product analytics: a small fixed event vocabulary, append-only storage,
 * ids only. Client events are allow-listed so the public endpoint cannot be
 * used to stuff arbitrary rows; server events are emitted at the moment the
 * thing actually happens (register, exam submit, payment verified).
 */
export const CLIENT_EVENTS = Object.freeze([
  'page_view',
  'register_started',
  'course_pinned',
  'library_opened',
  'book_opened',
  'paywall_viewed',
  'checkout_started',
  'exam_started',
  'org_created',
  'invite_sent',
  'client_error',
]);

export const SERVER_EVENTS = Object.freeze([
  'register_completed',
  'login_completed',
  'exam_started',
  'exam_submitted',
  'checkout_started',
  'payment_verified',
  'org_created',
  'subscription_verified',
]);

export const ALL_EVENTS = Object.freeze([...new Set([...CLIENT_EVENTS, ...SERVER_EVENTS])]);

/** Default activation funnel, in order. */
export const FUNNEL_STEPS = Object.freeze([
  'page_view',
  'register_started',
  'register_completed',
  'exam_started',
  'exam_submitted',
  'checkout_started',
  'payment_verified',
]);

const MAX_PROPERTIES = 12;
const BLOCKED_KEY = /email|name|password|token|secret|answer|phone|matric/i;

/** Keep only small scalar properties with safe keys. Anything else is dropped, never stored. */
export const sanitizeProperties = (properties) => {
  if (!properties || typeof properties !== 'object' || Array.isArray(properties)) return {};
  const out = {};
  for (const [key, value] of Object.entries(properties).slice(0, MAX_PROPERTIES)) {
    if (!/^[a-zA-Z][a-zA-Z0-9_]{0,40}$/.test(key) || BLOCKED_KEY.test(key)) continue;
    if (typeof value === 'string') out[key] = value.slice(0, 120);
    else if (typeof value === 'number' && Number.isFinite(value)) out[key] = value;
    else if (typeof value === 'boolean') out[key] = value;
  }
  return out;
};

const cleanId = (value) => {
  const text = typeof value === 'string' ? value.trim().slice(0, 80) : '';
  return /^[A-Za-z0-9_-]+$/.test(text) ? text : null;
};

const cleanPath = (value) => {
  if (typeof value !== 'string') return undefined;
  // Path only: query strings can carry tokens/references and are never stored.
  const path = value.split(/[?#]/)[0].slice(0, 300);
  return path.startsWith('/') ? path : undefined;
};

export const buildEvent = ({ name, userId, anonymousId, sessionId, organizationId, path, source, properties }) => {
  const anon = cleanId(anonymousId);
  const user = userId && mongoose.isValidObjectId(userId) ? userId : undefined;
  const org = organizationId && mongoose.isValidObjectId(organizationId) ? organizationId : undefined;
  if (!user && !anon && !org) return null;
  return {
    name,
    actorKey: user ? `u:${user}` : anon ? `a:${anon}` : `o:${org}`,
    ...(user ? { user } : {}),
    ...(anon ? { anonymousId: anon } : {}),
    ...(cleanId(sessionId) ? { sessionId: cleanId(sessionId) } : {}),
    ...(org ? { organization: org } : {}),
    ...(cleanPath(path) ? { path: cleanPath(path) } : {}),
    source: source === 'server' ? 'server' : 'client',
    properties: sanitizeProperties(properties),
  };
};

/** Fire-and-forget server event. Analytics must never break the product path. */
export const trackServerEvent = (name, { userId, organizationId, properties } = {}) => {
  if (!SERVER_EVENTS.includes(name)) return;
  const doc = buildEvent({ name, userId, organizationId, properties, source: 'server' });
  if (!doc) return;
  ProductEvent.create(doc).catch((err) => logger.warn('product event dropped', { name, error: err.message }));
};

/** Ingest a client batch (already shape-validated by the route). Returns accepted count. */
export const ingestClientEvents = async ({ events, userId }) => {
  const docs = [];
  for (const event of events) {
    if (!CLIENT_EVENTS.includes(event.name)) continue;
    const doc = buildEvent({ ...event, userId, source: 'client' });
    if (doc) docs.push(doc);
  }
  if (docs.length) await ProductEvent.insertMany(docs, { ordered: false });
  return docs.length;
};

/**
 * Funnel over a window: per step, total events and unique actors, plus
 * conversion from the previous step and from the first step. Unique actors
 * are device/user keys, so guest page views and later signups on the same
 * device only join up once the client sends the same anonymousId signed in
 * (actorKey switches to the user id; read step conversion as directional).
 */
export const getFunnel = async ({ days = 30, steps = FUNNEL_STEPS } = {}) => {
  const windowDays = Math.min(365, Math.max(1, Math.floor(Number(days)) || 30));
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const rows = await ProductEvent.aggregate([
    { $match: { name: { $in: steps }, createdAt: { $gte: since } } },
    { $group: { _id: { name: '$name', actorKey: '$actorKey' }, events: { $sum: 1 } } },
    { $group: { _id: '$_id.name', events: { $sum: '$events' }, actors: { $sum: 1 } } },
  ]).option({ maxTimeMS: 15000 });
  const byName = new Map(rows.map((row) => [row._id, row]));
  let previousActors = null;
  let firstActors = null;
  const funnel = steps.map((name) => {
    const row = byName.get(name) ?? { events: 0, actors: 0 };
    if (firstActors === null) firstActors = row.actors;
    const step = {
      name,
      events: row.events,
      actors: row.actors,
      conversionFromPrevious: previousActors ? Number((row.actors / previousActors).toFixed(4)) : null,
      conversionFromFirst: firstActors ? Number((row.actors / firstActors).toFixed(4)) : null,
    };
    previousActors = row.actors;
    return step;
  });
  return { days: windowDays, since: since.toISOString(), steps: funnel };
};

/** Event volume by name for the window (admin sanity check that ingestion is alive). */
export const getEventCounts = async ({ days = 7 } = {}) => {
  const windowDays = Math.min(365, Math.max(1, Math.floor(Number(days)) || 7));
  const since = new Date(Date.now() - windowDays * 24 * 60 * 60 * 1000);
  const rows = await ProductEvent.aggregate([
    { $match: { createdAt: { $gte: since } } },
    { $group: { _id: '$name', events: { $sum: 1 }, actors: { $addToSet: '$actorKey' } } },
    { $project: { _id: 0, name: '$_id', events: 1, actors: { $size: '$actors' } } },
    { $sort: { events: -1 } },
  ]).option({ maxTimeMS: 15000 });
  return { days: windowDays, since: since.toISOString(), events: rows };
};

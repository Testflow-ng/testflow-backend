/**
 * Structured logger: one JSON object per line in production (greppable,
 * shippable to any log drain), readable lines in development.
 * Callers pass either a message string or (message, metaObject|Error).
 * Never log secrets, tokens, cookies or request bodies.
 */
const isProduction = process.env.NODE_ENV === 'production';

const serializeMeta = (meta) => {
  if (meta == null) return {};
  if (meta instanceof Error) return { error: meta.message, stack: isProduction ? undefined : meta.stack };
  if (typeof meta === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(meta)) {
      if (value === undefined) continue;
      out[key] = value instanceof Error ? value.message : value;
    }
    return out;
  }
  return { detail: String(meta) };
};

const emit = (level, args) => {
  const [first, ...rest] = args;
  const message = typeof first === 'string' ? first : 'log';
  const meta = typeof first === 'string' ? serializeMeta(rest[0]) : serializeMeta(first);
  const extra = rest.slice(1).map((value) => (value instanceof Error ? value.message : String(value)));
  const sink = level === 'error' ? console.error : level === 'warn' ? console.warn : console.log;
  if (isProduction) {
    const line = { ts: new Date().toISOString(), level, msg: message, ...meta };
    if (extra.length) line.extra = extra;
    sink(JSON.stringify(line));
    return;
  }
  const parts = [`[${level}] ${new Date().toISOString()} ${message}`];
  if (Object.keys(meta).length) parts.push(meta);
  if (extra.length) parts.push(...extra);
  sink(...parts);
};

export const logger = {
  info: (...args) => emit('info', args),
  warn: (...args) => emit('warn', args),
  error: (...args) => emit('error', args),
  debug: (...args) => {
    if (!isProduction) emit('debug', args);
  },
};

import { AppError } from "./AppError.js";

/**
 * Pure helpers for the admin command centre. Kept free of Mongoose so the date,
 * pagination, masking and CSV rules can be unit-tested without a database.
 *
 * Calendar boundaries are Africa/Lagos (UTC+1, no daylight saving), because that
 * is where the platform's users and organisations are. A fixed offset is exact
 * for Lagos; do not reuse this for a timezone that observes DST.
 */
export const COMMAND_TIMEZONE = "Africa/Lagos";
const LAGOS_OFFSET_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Lagos wall-clock parts for an instant, read off the shifted UTC clock. */
const lagosParts = (date) => {
  const shifted = new Date(date.getTime() + LAGOS_OFFSET_MS);
  return {
    year: shifted.getUTCFullYear(),
    month: shifted.getUTCMonth(),
    day: shifted.getUTCDate(),
    weekday: shifted.getUTCDay(), // 0 = Sunday, in Lagos
  };
};

/** Instant of Lagos midnight on the given Lagos calendar date. */
const lagosMidnight = (year, month, day) =>
  new Date(Date.UTC(year, month, day) - LAGOS_OFFSET_MS);

export const startOfLagosDay = (now = new Date()) => {
  const p = lagosParts(now);
  return lagosMidnight(p.year, p.month, p.day);
};

/** Monday-start Lagos week containing `now`. */
export const startOfLagosWeek = (now = new Date()) => {
  const p = lagosParts(now);
  const sinceMonday = (p.weekday + 6) % 7;
  return lagosMidnight(p.year, p.month, p.day - sinceMonday);
};

export const startOfLagosMonth = (now = new Date()) => {
  const p = lagosParts(now);
  return lagosMidnight(p.year, p.month, 1);
};

export const startOfLagosYear = (now = new Date()) => {
  const p = lagosParts(now);
  return lagosMidnight(p.year, 0, 1);
};

/** YYYY-MM-DD in Lagos, matching $dateToString with timezone Africa/Lagos. */
export const lagosDayKey = (date) => {
  const p = lagosParts(date);
  const mm = String(p.month + 1).padStart(2, "0");
  const dd = String(p.day).padStart(2, "0");
  return `${p.year}-${mm}-${dd}`;
};

/** Every Lagos day key from `from` (inclusive) to `to` (inclusive), oldest first. */
export const lagosDayKeys = (from, to) => {
  const keys = [];
  let cursor = startOfLagosDay(from);
  const last = startOfLagosDay(to);
  while (cursor <= last) {
    keys.push(lagosDayKey(cursor));
    cursor = new Date(cursor.getTime() + DAY_MS);
  }
  return keys;
};

const RANGE_DAYS = Object.freeze({
  "7d": 7,
  "30d": 30,
  "90d": 90,
  "180d": 180,
  "365d": 365,
  "12m": 365,
  "1y": 365,
});

/**
 * Resolve `?range=30d` (or `?days=45`) to a day count and the Lagos-midnight
 * start of the window ending today. The window covers `days` calendar days
 * including today.
 */
export const parseRange = (query = {}, defaultDays = 30) => {
  let days = defaultDays;
  if (query.days !== undefined) {
    days = Number(query.days);
    if (!Number.isInteger(days) || days < 1 || days > 366) {
      throw new AppError(
        400,
        "INVALID_RANGE",
        "days must be an integer between 1 and 366.",
      );
    }
  } else if (query.range !== undefined) {
    days = RANGE_DAYS[String(query.range).toLowerCase()];
    if (!days) {
      throw new AppError(
        400,
        "INVALID_RANGE",
        `range must be one of ${Object.keys(RANGE_DAYS).join(", ")}, or pass days=1..366.`,
      );
    }
  }
  const now = new Date();
  const from = new Date(startOfLagosDay(now).getTime() - (days - 1) * DAY_MS);
  return { days, from, to: now };
};

/**
 * Resolve `?from=&to=` ISO dates. A date-only `to` (YYYY-MM-DD) is inclusive:
 * it is converted to the exclusive start of the next Lagos day. Returns
 * `{ from, to }` where `to` is exclusive, either may be null (open-ended).
 */
export const parseDateRange = (query = {}) => {
  const parse = (value, name) => {
    if (value === undefined || value === "") return null;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      throw new AppError(
        400,
        "INVALID_DATE",
        `${name} must be an ISO date or datetime.`,
      );
    }
    return date;
  };
  const from = parse(query.from, "from");
  let to = parse(query.to, "to");
  if (to && /^\d{4}-\d{2}-\d{2}$/.test(String(query.to))) {
    to = new Date(startOfLagosDay(to).getTime() + DAY_MS);
  }
  if (from && to && from >= to) {
    throw new AppError(400, "INVALID_DATE", "from must be before to.");
  }
  return { from, to };
};

/** Mongo match fragment bounding `field` to a parsed date range (to exclusive). */
export const dateRangeMatch = (field, range) => {
  if (!range?.from && !range?.to) return {};
  const bounds = {};
  if (range.from) bounds.$gte = range.from;
  if (range.to) bounds.$lt = range.to;
  return { [field]: bounds };
};

/** page/limit with hard caps; invalid values are a 400, never silently huge. */
export const parsePagination = (
  query = {},
  { defaultLimit = 25, maxLimit = 100 } = {},
) => {
  const page = query.page === undefined ? 1 : Number(query.page);
  const limit = query.limit === undefined ? defaultLimit : Number(query.limit);
  if (!Number.isInteger(page) || page < 1) {
    throw new AppError(
      400,
      "INVALID_PAGINATION",
      "page must be a positive integer.",
    );
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > maxLimit) {
    throw new AppError(
      400,
      "INVALID_PAGINATION",
      `limit must be an integer between 1 and ${maxLimit}.`,
    );
  }
  return { page, limit, skip: (page - 1) * limit };
};

export const paginationMeta = ({ page, limit }, total) => ({
  page,
  limit,
  total,
  pages: total === 0 ? 0 : Math.ceil(total / limit),
});

/** Escape user search text before it goes into a $regex. */
export const escapeRegex = (value) =>
  String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const searchRegex = (value) => ({
  $regex: escapeRegex(value),
  $options: "i",
});

/** Bank account numbers never leave the API whole: only the last four digits. */
export const maskAccountNumber = (value) => {
  if (!value) return null;
  const digits = String(value).replace(/\s+/g, "");
  if (digits.length <= 4) return "****";
  return `****${digits.slice(-4)}`;
};

const csvCell = (value) => {
  if (value === null || value === undefined) return "";
  let text = value instanceof Date ? value.toISOString() : String(value);
  // Neutralise spreadsheet formula injection from user-controlled text.
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

/** RFC 4180 CSV from row objects and [{ key, label }] columns. */
export const toCsv = (rows, columns) => {
  const lines = [columns.map((c) => csvCell(c.label)).join(",")];
  for (const row of rows)
    lines.push(columns.map((c) => csvCell(row[c.key])).join(","));
  return `${lines.join("\r\n")}\r\n`;
};

/** Fill a sparse [{ day, ... }] series so every day in the window is present. */
export const fillDailySeries = (from, to, rows, fields) => {
  const byDay = new Map(rows.map((r) => [r.day, r]));
  return lagosDayKeys(from, to).map((day) => {
    const row = byDay.get(day) ?? {};
    const out = { day };
    for (const field of fields) out[field] = row[field] ?? 0;
    return out;
  });
};

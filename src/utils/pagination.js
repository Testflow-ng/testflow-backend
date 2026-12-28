/** Shared bounds for list endpoints: page/limit from the query string are never trusted raw. */
export const clampPageLimit = (query = {}, { defaultLimit = 20, maxLimit = 100 } = {}) => {
  const page = Math.min(100000, Math.max(1, Math.floor(Number(query.page)) || 1));
  const limit = Math.min(maxLimit, Math.max(1, Math.floor(Number(query.limit)) || defaultLimit));
  return { page, limit, skip: (page - 1) * limit };
};

export const clampLimit = (value, { defaultLimit = 20, maxLimit = 100 } = {}) =>
  Math.min(maxLimit, Math.max(1, Math.floor(Number(value)) || defaultLimit));

/** Escape user search text before it reaches a $regex (ReDoS / invalid-regex 500s). */
export const escapeRegex = (value) => String(value ?? '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** CSV cell with quoting and spreadsheet formula neutralization. */
export const csvCell = (value) => {
  let text = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(text)) text = `'${text}`;
  return /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
};

export const csvRow = (cells) => cells.map(csvCell).join(',');

import * as command from "../services/adminCommand.service.js";
import { asyncHandler } from "../middleware/asyncHandler.js";
import { toCsv } from "../utils/adminCommand.js";

/**
 * Admin command centre: read-only aggregation endpoints under
 * /api/admin/command/*. Every route sits behind authenticate + authorize('admin')
 * in the router; handlers only shape the response.
 */

const send = (handler) =>
  asyncHandler(async (req, res) => {
    const result = await handler(req);
    res.json(result);
  });

export const getOverview = send(() => command.getOverview());
export const getTrends = send((req) => command.getTrends(req.query));
export const getFinance = send((req) => command.getFinance(req.query));
export const listTransactions = send((req) =>
  command.listTransactions(req.query),
);
export const listOrganizations = send((req) =>
  command.listOrganizations(req.query),
);
export const getOrganization = send((req) =>
  command.getOrganization(req.params.id),
);
export const listDomains = send((req) => command.listDomains(req.query));
export const listUsers = send((req) => command.listUsers(req.query));
export const getUser = send((req) => command.getUser(req.params.id));
export const getExams = send((req) => command.getExams(req.query));
export const getSubscriptions = send(() => command.getSubscriptions());
export const listActivity = send((req) => command.listActivity(req.query));
export const getEverybody = send(() => command.getEverybody());
export const getSystem = send(() => command.getSystem());

export const exportTransactionsCsv = asyncHandler(async (req, res) => {
  const rows = await command.exportTransactionsCsvRows(req.query);
  const csv = toCsv(rows, command.TRANSACTIONS_CSV_COLUMNS);
  const stamp = new Date().toISOString().slice(0, 10);
  res.setHeader("Content-Type", "text/csv; charset=utf-8");
  res.setHeader(
    "Content-Disposition",
    `attachment; filename="testflow-transactions-${stamp}.csv"`,
  );
  // Capped at 10,000 rows in the service; say so on the wire when it bites.
  res.setHeader("X-Export-Row-Count", String(rows.length));
  res.setHeader("X-Export-Truncated", rows.length >= 10000 ? "true" : "false");
  res.send(csv);
});

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  fillDailySeries,
  lagosDayKey,
  maskAccountNumber,
  parseDateRange,
  parsePagination,
  parseRange,
  startOfLagosDay,
  startOfLagosMonth,
  startOfLagosWeek,
  startOfLagosYear,
  toCsv,
} from "../src/utils/adminCommand.js";

describe("admin command helpers (unit)", () => {
  it("computes Lagos calendar boundaries (UTC+1, no DST)", () => {
    // 2026-12-27 is a Sunday; 09:06 Lagos = 08:06 UTC.
    const now = new Date("2026-12-27T08:06:00Z");
    assert.equal(lagosDayKey(now), "2026-12-27");
    assert.equal(
      startOfLagosDay(now).toISOString(),
      "2026-12-26T23:00:00.000Z",
    );
    // Monday-start week: Sunday belongs to the week that began Mon 21 Dec.
    assert.equal(
      startOfLagosWeek(now).toISOString(),
      "2026-12-20T23:00:00.000Z",
    );
    assert.equal(
      startOfLagosMonth(now).toISOString(),
      "2026-11-30T23:00:00.000Z",
    );
    assert.equal(
      startOfLagosYear(now).toISOString(),
      "2025-12-31T23:00:00.000Z",
    );
    // Late UTC evening is already tomorrow in Lagos.
    assert.equal(lagosDayKey(new Date("2026-12-27T23:30:00Z")), "2026-12-28");
  });

  it("parses ranges and rejects bad ones", () => {
    assert.equal(parseRange({ range: "7d" }).days, 7);
    assert.equal(parseRange({ range: "12m" }).days, 365);
    assert.equal(parseRange({ days: "45" }).days, 45);
    assert.equal(parseRange({}).days, 30);
    assert.throws(
      () => parseRange({ range: "fortnight" }),
      /range must be one of/,
    );
    assert.throws(() => parseRange({ days: "0" }), /between 1 and 366/);
    assert.throws(() => parseRange({ days: "9999" }), /between 1 and 366/);
  });

  it("treats a date-only to as inclusive", () => {
    const { from, to } = parseDateRange({
      from: "2026-12-01",
      to: "2026-12-27",
    });
    assert.equal(from.toISOString(), "2026-12-01T00:00:00.000Z");
    // Exclusive bound is Lagos midnight after 27 Dec.
    assert.equal(to.toISOString(), "2026-12-27T23:00:00.000Z");
    assert.deepEqual(parseDateRange({}), { from: null, to: null });
    assert.throws(() => parseDateRange({ from: "nope" }), /ISO date/);
    assert.throws(
      () => parseDateRange({ from: "2026-12-28", to: "2026-12-27" }),
      /from must be before to/,
    );
  });

  it("caps pagination", () => {
    assert.deepEqual(parsePagination({}), { page: 1, limit: 25, skip: 0 });
    assert.deepEqual(parsePagination({ page: "3", limit: "10" }), {
      page: 3,
      limit: 10,
      skip: 20,
    });
    assert.throws(() => parsePagination({ limit: "101" }), /limit must be/);
    assert.throws(() => parsePagination({ page: "0" }), /page must be/);
  });

  it("masks bank account numbers to the last four digits", () => {
    assert.equal(maskAccountNumber("0123456789"), "****6789");
    assert.equal(maskAccountNumber("123"), "****");
    assert.equal(maskAccountNumber(null), null);
    assert.equal(maskAccountNumber(""), null);
  });

  it("writes RFC 4180 CSV and neutralises formula injection", () => {
    const csv = toCsv(
      [
        { name: 'Ada, "A"', amount: 500, note: "=SUM(A1:A2)" },
        { name: "Bola", amount: null, note: "plain" },
      ],
      [
        { key: "name", label: "name" },
        { key: "amount", label: "amount_kobo" },
        { key: "note", label: "note" },
      ],
    );
    const lines = csv.trimEnd().split("\r\n");
    assert.equal(lines[0], "name,amount_kobo,note");
    assert.equal(lines[1], '"Ada, ""A""",500,\'=SUM(A1:A2)');
    assert.equal(lines[2], "Bola,,plain");
  });

  it("zero-fills daily series", () => {
    const from = new Date("2026-12-25T00:00:00Z");
    const to = new Date("2026-12-27T12:00:00Z");
    const series = fillDailySeries(
      from,
      to,
      [{ day: "2026-12-26", count: 3 }],
      ["count"],
    );
    assert.deepEqual(series, [
      { day: "2026-12-25", count: 0 },
      { day: "2026-12-26", count: 3 },
      { day: "2026-12-27", count: 0 },
    ]);
  });
});

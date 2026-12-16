import { describe, expect, it } from "vitest";
import { isAppTable, mapCell } from "../scripts/sqlite-to-pg.js";

/**
 * P11 unit coverage for the pure mapping/filtering helpers of
 * scripts/sqlite-to-pg.ts. Env-less by design: everything that touches the
 * live sqlite db or Postgres runs via `npm run migrate:data` (see the ticket
 * and the script header), not from the shared vitest run.
 */

describe("sqlite-to-pg helpers", () => {
  it("keeps app tables and filters sqlite internals + FTS5 virtual/shadow tables", () => {
    for (const t of [
      "sends",
      "inbound",
      "users",
      "rules",
      "rule_runs",
      "message_mailboxes",
    ]) {
      expect(isAppTable(t)).toBe(true);
    }
    for (const t of [
      "sqlite_sequence",
      "sqlite_stat1",
      "inbound_fts",
      "inbound_fts_data",
      "inbound_fts_idx",
      "inbound_fts_docsize",
      "inbound_fts_config",
    ]) {
      expect(isAppTable(t)).toBe(false);
    }
  });

  it("maps sqlite 0/1 to real booleans for pg BOOLEAN columns", () => {
    expect(mapCell("boolean", 1)).toBe(true);
    expect(mapCell("boolean", 0)).toBe(false);
    expect(mapCell("boolean", null)).toBeNull();
    expect(mapCell("boolean", undefined)).toBeNull();
  });

  it("parses JSON text to objects for JSONB columns (never pre-stringified)", () => {
    expect(mapCell("jsonb", '{"a":1}')).toEqual({ a: 1 });
    expect(mapCell("json", "[]")).toEqual([]);
    // already-parsed values pass through untouched
    const obj = { b: 2 };
    expect(mapCell("jsonb", obj)).toBe(obj);
  });

  it("keeps epoch-ms BIGINTs and text verbatim, coerces bigint cells", () => {
    const ts = 1765871234567;
    expect(mapCell("bigint", ts)).toBe(ts);
    expect(mapCell("bigint", 1765871234567n)).toBe(ts);
    expect(mapCell("integer", 42)).toBe(42);
    expect(mapCell("text", "2026-12-16T06:00:00.000Z")).toBe("2026-12-16T06:00:00.000Z");
    expect(mapCell("timestamp with time zone", "2026-12-16T06:00:00.000Z")).toBe(
      "2026-12-16T06:00:00.000Z",
    );
  });
});

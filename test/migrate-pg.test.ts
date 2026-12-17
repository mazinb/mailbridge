import postgres from "postgres";
import { describe, expect, it } from "vitest";
import { migratePg } from "../src/store/pgmigrate.js";

/**
 * recon P2 acceptance: migrations/pg applied to the mailbridge_test database
 * (TEST_DATABASE_URL, recon-pg on 127.0.0.1:5433); a second run applies 0;
 * every table from src/db.ts exists; the inbound.search_tsv GIN index exists.
 * Skips when TEST_DATABASE_URL is unset so the suite stays green on machines
 * without recon-pg (same pattern as test/db-adapter.test.ts).
 */

const TEST_URL = process.env.TEST_DATABASE_URL;

/** Every table the SQLite schema in src/db.ts creates, plus the tracker. */
const EXPECTED_TABLES = [
  "sends",
  "idempotency",
  "suppressions",
  "inbound",
  "attachments",
  "deliveries",
  "events",
  "workflow_runs",
  "email_tags",
  "users",
  "login_tokens",
  "sessions",
  "api_keys_user",
  "mailboxes",
  "message_mailboxes",
  "orgs",
  "org_members",
  "rule_revisions",
  "audit_log",
  "rule_proposals",
  "schema_migrations",
];

/** Columns added to inbound on SQLite after the initial schema (P2 must carry them over). */
const INBOUND_EXTRA_COLUMNS = [
  "read_at",
  "thread_key",
  "deleted_at",
  "processing_status",
  "processing_error",
  "processed_at",
  "search_tsv",
];

describe.skipIf(!TEST_URL)("migrate-pg", () => {
  it("applies the schema, is idempotent, and leaves every table + the GIN index behind", async () => {
    const sql = postgres(TEST_URL as string, { max: 1, onnotice: () => {} });
    try {
      // Clean slate for our objects only (db-adapter.test.ts owns adapter_probe; left alone).
      for (const t of EXPECTED_TABLES) {
        await sql`DROP TABLE IF EXISTS ${sql(t)} CASCADE`;
      }

      // First run applies every migration; second run applies none.
      const first = await migratePg(TEST_URL as string);
      expect(first.applied.length).toBeGreaterThan(0);
      const second = await migratePg(TEST_URL as string);
      expect(second.applied).toEqual([]);

      // Table list is complete.
      const tables = (
        await sql`SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`
      ).map((r) => r.table_name as string);
      for (const t of EXPECTED_TABLES) {
        expect(tables, `missing table ${t}`).toContain(t);
      }

      // inbound carries every late-added column + the generated tsvector.
      const cols = (
        await sql`SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'inbound'`
      ).map((r) => r.column_name as string);
      for (const c of INBOUND_EXTRA_COLUMNS) {
        expect(cols, `inbound missing column ${c}`).toContain(c);
      }

      // GIN index on the generated tsvector exists.
      const gin = (
        await sql`SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = 'inbound' AND indexdef LIKE '%USING gin%'`
      ).map((r) => r.indexdef as string);
      expect(gin.some((d) => d.includes("search_tsv"))).toBe(true);

      // The generated column actually works: inserted text is tokenized.
      await sql`INSERT INTO inbound (id, s3_key, from_addr, to_json, cc_json, received_for_json, size, status, created_at, received_at, subject, text)
                VALUES ('mig_test_1', 'mig_test_1', 'a@example.net', '[]', '[]', '[]', 3, 'unrouted', now(), now(), 'Probe Subject', 'hello world')`;
      const match = await sql`
        SELECT id FROM inbound
        WHERE search_tsv @@ websearch_to_tsquery('simple', 'probe') AND id = 'mig_test_1'`;
      expect(match.length).toBe(1);
      await sql`DELETE FROM inbound WHERE id = 'mig_test_1'`;
    } finally {
      await sql.end({ timeout: 5 });
    }
  });
});

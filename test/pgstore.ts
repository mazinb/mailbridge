import { PostgresDb } from "../src/store/db/postgres.js";
import { migratePg } from "../src/store/pgmigrate.js";
import type { Db } from "../src/store/db/types.js";

/**
 * Shared setup for the pg legs (recon P3): TEST_DATABASE_URL -> mailbridge_test in
 * recon-pg. Legs skip when the variable is unset so the suite stays green on
 * machines without the database (same pattern as test/db-adapter.test.ts).
 */
export const PG_URL = process.env.TEST_DATABASE_URL;

export interface PgStore {
  db: Db;
  url: string;
}

/** Every table the inbound/ingest store path touches; truncated for a fresh slate per file. */
const STORE_TABLES = "inbound, attachments, deliveries, email_tags, message_mailboxes, mailboxes";

/**
 * Handle for a pg leg: ensures the schema is migrated and the store tables are
 * empty. Files run sequentially (vitest fileParallelism: false), so the truncate
 * can never land mid-flight in another file's queries.
 */
export async function pgStore(): Promise<PgStore | null> {
  if (!PG_URL) return null;
  const db = new PostgresDb(PG_URL, { onnotice: () => {} });
  await migratePg(PG_URL);
  await db.exec(`TRUNCATE ${STORE_TABLES} RESTART IDENTITY`);
  return { db, url: PG_URL };
}

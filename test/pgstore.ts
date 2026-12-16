import { DatabaseSync } from "node:sqlite";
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

/** Every table the inbound/ingest store path touches, plus users for the recon legs
 *  (pg legs mirror the sqlite auth store — see copyAccounts — so users must reset too);
 *  and the T12 workflow-rules tables (recon P6b). Truncated for a fresh slate per file.
 *  users CASCADE clears its dependents; events CASCADE clears workflow_runs (which
 *  references it). */
const STORE_TABLES = "inbound, attachments, deliveries, events, email_tags, message_mailboxes, mailboxes, users, rules, secrets, rule_runs, derived_attachments";

/**
 * Handle for a pg leg: ensures the schema is migrated and the store tables are
 * empty. Files run sequentially (vitest fileParallelism: false), so the truncate
 * can never land mid-flight in another file's queries.
 */
export async function pgStore(): Promise<PgStore | null> {
  if (!PG_URL) return null;
  const db = new PostgresDb(PG_URL, { onnotice: () => {} });
  await migratePg(PG_URL);
  // users CASCADE also clears its dependents (sessions, api_keys_user, and via
  // mailboxes the message links) so recon pg legs start from an empty auth graph.
  await db.exec(`TRUNCATE ${STORE_TABLES} RESTART IDENTITY CASCADE`);
  return { db, url: PG_URL };
}

/**
 * Recon legs (P4) run principals/sessions/claims on the leg's sync sqlite auth
 * store (those flows are still legacy sync; P5 ports them) while the message
 * repos read pg — so the accounts the scope joins resolve
 * (message_mailboxes ⋈ mailboxes ⋈ users) must exist on both. Call after the
 * logins/claims and before the first ingest into pg.
 */
export async function copyAccounts(pg: Db, auth: DatabaseSync): Promise<void> {
  // Legs share the file-level pg database across its(): reset the auth graph the
  // mirror writes (users CASCADE clears sessions/api_keys/mailbox links) so the
  // next it's fresh sqlite users (same emails, new ids) insert cleanly.
  await pg.exec("TRUNCATE users, mailboxes RESTART IDENTITY CASCADE");
  const users = auth
    .prepare("SELECT id, email, is_admin, created_at, last_login_at FROM users")
    .all() as { id: string; email: string; is_admin: number; created_at: string; last_login_at: string | null }[];
  for (const u of users) {
    await pg.query(
      "INSERT INTO users (id, email, is_admin, created_at, last_login_at) VALUES ($1, $2, $3, $4, $5) ON CONFLICT (id) DO NOTHING",
      [u.id, u.email, !!u.is_admin, u.created_at, u.last_login_at],
    );
  }
  const mailboxes = auth
    .prepare("SELECT id, user_id, local_part, domain, address, display_name, created_at, released_at FROM mailboxes")
    .all() as {
    id: string;
    user_id: string;
    local_part: string;
    domain: string;
    address: string;
    display_name: string | null;
    created_at: string;
    released_at: string | null;
  }[];
  for (const m of mailboxes) {
    await pg.query(
      `INSERT INTO mailboxes (id, user_id, local_part, domain, address, display_name, created_at, released_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) ON CONFLICT (id) DO NOTHING`,
      [m.id, m.user_id, m.local_part, m.domain, m.address, m.display_name, m.created_at, m.released_at],
    );
  }
}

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

/** Every table the inbound/ingest store path touches, plus the recon auth tables
 *  (P7: the ported auth store writes users/login_tokens/sessions/api_keys_user
 *  through ctx.dbx, so pg legs must start from an empty auth graph);
 *  and the T12 workflow-rules tables (recon P6b). Truncated for a fresh slate per file.
 *  users CASCADE clears its dependents; events CASCADE clears workflow_runs (which
 *  references it). login_tokens has no FK to users (magic links may predate the
 *  user row), so it is truncated explicitly (recon P7). */
const STORE_TABLES =
  "inbound, attachments, deliveries, events, email_tags, message_mailboxes, mailboxes, users, login_tokens, rules, secrets, rule_runs, derived_attachments";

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
 * Recon legs (P4, reworked in P7): since the auth store moved behind dbx, the
 * legs' logins/sessions land directly in pg (ctx.dbx) — users and sessions are
 * already pg rows by the time this runs. Only mailbox claims are still legacy
 * sync on the leg's sqlite store, so mirror just the mailboxes; the pg users
 * they reference were created by the login upsert (email-keyed, stable ids
 * across a file's its).
 */
export async function copyAccounts(pg: Db, auth: DatabaseSync): Promise<void> {
  // mailboxes CASCADE clears message_mailboxes links from earlier its; users and
  // their pg sessions must survive (the cookies issued by login() authenticate).
  await pg.exec("TRUNCATE mailboxes RESTART IDENTITY CASCADE");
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

import type { Db } from "../db/types.js";

/**
 * Repository for the inbound index (one row per stored raw message object) and the
 * ingest-time message <-> mailbox links. All SQL is dialect-neutral $1..$n so the
 * same strings run on the sqlite and postgres adapters; JSON columns take plain
 * JS arrays/objects (sqlite adapter stringifies, postgres binds jsonb natively)
 * and booleans map to BOOLEAN / 0-1 per adapter.
 */

export interface NewInbound {
  id: string;
  s3_key: string;
  message_id: string | null;
  from_addr: string;
  to: string[];
  cc: string[];
  received_for: string[];
  subject: string;
  text: string;
  html: string;
  text_truncated: boolean;
  size: number;
  verdicts: Record<string, string>;
  status: string;
  created_at: string;
  received_at: string;
  /** Normalized thread key (threadKeyFor) — part of the row; no second UPDATE. */
  thread_key: string;
}

/** The existing ingest row for a stored object key (idempotency / dedupe lookups). */
export async function findInboundByS3Key(db: Db, s3Key: string): Promise<{ id: string; status: string } | undefined> {
  const row = await db.one("SELECT id, status FROM inbound WHERE s3_key = $1", [s3Key]);
  return row ? { id: row.id as string, status: row.status as string } : undefined;
}

/** Insert the index row for one stored raw message (FTS: sqlite triggers / pg generated search_tsv). */
export async function insertInbound(db: Db, m: NewInbound): Promise<void> {
  await db.query(
    `INSERT INTO inbound
       (id, s3_key, message_id, from_addr, to_json, cc_json, received_for_json, subject, text, html,
        text_truncated, size, verdicts_json, status, created_at, received_at, thread_key)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)`,
    [
      m.id, m.s3_key, m.message_id, m.from_addr, m.to, m.cc, m.received_for, m.subject, m.text, m.html,
      m.text_truncated, m.size, m.verdicts, m.status, m.created_at, m.received_at, m.thread_key,
    ],
  );
}

/** Ids of ACTIVE (unreleased) mailboxes addressed by any of the given addresses. */
export async function activeMailboxIds(db: Db, addresses: string[]): Promise<string[]> {
  if (addresses.length === 0) return [];
  const list = addresses.map((_, i) => `$${i + 1}`).join(",");
  const rows = await db.query(`SELECT id FROM mailboxes WHERE released_at IS NULL AND address IN (${list})`, addresses);
  return rows.map((r) => r.id as string);
}

/** Link a message to one mailbox; the (email, mailbox) pair is unique, re-links are no-ops. */
export async function linkMailbox(db: Db, emailId: string, mailboxId: string): Promise<void> {
  await db.query("INSERT INTO message_mailboxes (email_id, mailbox_id) VALUES ($1, $2) ON CONFLICT DO NOTHING", [
    emailId,
    mailboxId,
  ]);
}

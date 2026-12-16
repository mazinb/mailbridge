import type { Db } from "../db/types.js";

/**
 * Outbound-send repository (P10): the `sends` rows written by the /emails send
 * path, the idempotency cache and the suppression list, plus the SES-event
 * updates (last_event linkage) and the /ui sent-page listing.
 *
 * Dialect rules (mirror repos/events.ts): `to_json` is TEXT on sqlite and JSONB
 * on pg — inserts pass the raw string array (the sqlite adapter stringifies
 * objects, postgres.js binds jsonb natively); reads normalize to the parsed
 * array and ISO timestamps so both stores return identical shapes.
 */

const iso = (v: unknown): string => (v instanceof Date ? (v as Date).toISOString() : (v as string));

/** The send record as served by GET /emails/:id and the /ui sent page. */
export interface SendRecord {
  id: string;
  from_addr: string;
  /** Parsed recipient array on both stores. */
  to: string[];
  subject: string | null;
  created_at: string;
  last_event: string;
  last_event_at: string | null;
}

function toRecord(r: Record<string, unknown>): SendRecord {
  const raw = r.to_json;
  return {
    id: r.id as string,
    from_addr: r.from_addr as string,
    to: (typeof raw === "string" ? JSON.parse(raw) : raw) as string[],
    subject: (r.subject as string | null) ?? null,
    created_at: iso(r.created_at),
    last_event: r.last_event as string,
    last_event_at: r.last_event_at == null ? null : iso(r.last_event_at),
  };
}

/** Cached send id for an Idempotency-Key + key pair, if the key was seen. */
export async function idempotencyHit(db: Db, key: string, apiKey: string): Promise<string | undefined> {
  const row = await db.one("SELECT send_id FROM idempotency WHERE key = $1 AND api_key = $2", [key, apiKey]);
  return row?.send_id as string | undefined;
}

/** Record an idempotency marker; replays of the same key are no-ops. */
export async function rememberIdempotency(db: Db, key: string, apiKey: string, sendId: string, at: string): Promise<void> {
  await db.query("INSERT INTO idempotency (key, api_key, send_id, created_at) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING", [
    key,
    apiKey,
    sendId,
    at,
  ]);
}

/** Which of the given recipient addresses are suppressed (hard bounce / complaint). */
export async function suppressedAmong(db: Db, addresses: string[]): Promise<string[]> {
  if (addresses.length === 0) return [];
  const list = addresses.map((_, i) => `$${i + 1}`).join(",");
  const rows = await db.query(`SELECT address FROM suppressions WHERE address IN (${list})`, addresses);
  return rows.map((r) => r.address as string);
}

/** Suppress addresses (SES permanent bounces / complaints); re-suppression is a no-op. */
export async function suppressAddresses(db: Db, addresses: string[], reason: string, at: string): Promise<void> {
  for (const address of addresses) {
    await db.query("INSERT INTO suppressions (address, reason, created_at) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING", [
      address,
      reason,
      at,
    ]);
  }
}

/**
 * Record one send. `last_event` is 'sent' (SES accepted) or 'suppressed' (every
 * recipient suppressed); both stamp last_event_at with the same instant, exactly
 * like the legacy two-statement path.
 */
export async function recordSend(
  db: Db,
  s: { id: string; sesMessageId?: string | null; apiKey: string; fromAddr: string; to: string[]; subject: string | null; at: string; lastEvent: string },
): Promise<void> {
  await db.query(
    `INSERT INTO sends (id, ses_message_id, api_key, from_addr, to_json, subject, created_at, last_event, last_event_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [s.id, s.sesMessageId ?? null, s.apiKey, s.fromAddr, s.to, s.subject, s.at, s.lastEvent, s.at],
  );
}

/** One send by id, or undefined. */
export async function sendById(db: Db, id: string): Promise<SendRecord | undefined> {
  const row = await db.one("SELECT id, from_addr, to_json, subject, created_at, last_event, last_event_at FROM sends WHERE id = $1", [id]);
  return row ? toRecord(row) : undefined;
}

/** The send a SES event belongs to (event -> send linkage), or undefined. */
export async function sendByMessageId(db: Db, sesMessageId: string): Promise<{ id: string; subject: string | null } | undefined> {
  const row = await db.one("SELECT id, subject FROM sends WHERE ses_message_id = $1", [sesMessageId]);
  return row ? { id: row.id as string, subject: (row.subject as string | null) ?? null } : undefined;
}

/** Stamp the latest lifecycle event onto the send a SES event points at. */
export async function markSendEvent(db: Db, sesMessageId: string, event: string, at: string): Promise<void> {
  await db.query("UPDATE sends SET last_event = $1, last_event_at = $2 WHERE ses_message_id = $3", [event, at, sesMessageId]);
}

/** Newest-first page of sends for the /ui sent view (insertion-order tiebreak per flavor). */
export async function sendsPage(db: Db, limit: number, offset: number): Promise<{ rows: SendRecord[]; total: number }> {
  const totalRow = await db.one("SELECT COUNT(*) AS n FROM sends");
  const tiebreak = db.flavor === "postgres" ? "" : ", rowid";
  const rows = await db.query(
    `SELECT id, from_addr, to_json, subject, created_at, last_event, last_event_at FROM sends
     ORDER BY created_at DESC${tiebreak} LIMIT $1 OFFSET $2`,
    [limit, offset],
  );
  return { rows: rows.map(toRecord), total: Number(totalRow?.n ?? 0) };
}

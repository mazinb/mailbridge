import type { Db } from "../db/types.js";

/**
 * Read/message-side repository (recon P4): the /v1 messages, attachments and threads
 * surfaces plus read/unread + soft delete. Every handler query for these endpoints
 * lives here; handlers only compose filters.
 *
 * Dialect rules (mirror repos/inbound.ts):
 *  - SQL is $1..$n; the sqlite adapter rewrites to `?`, postgres binds natively.
 *  - Scope fragments come from recon/scope.ts (`scopeSql`), which emits sqlite-style
 *    `?` placeholders for the legacy sync callers — `numbered()` re-numbers them into
 *    the $n sequence at composition time. Fragments contain no `?` in literals.
 *  - Full-text search: sqlite keeps the FTS5 `inbound_fts MATCH` join; postgres uses
 *    the generated `search_tsv` TSVECTOR column + GIN index with
 *    `websearch_to_tsquery('simple', $q)` (token AND semantics, no prefix matching).
 *  - Insertion-order tie-breaks: sqlite `rowid`; postgres has none, so `created_at`
 *    (stampeded at ingest, ms ISO) plays that role. Both adapters order identical
 *    data identically for the states the API produces.
 *  - JSON columns (to_json/cc_json) arrive as strings from sqlite and parsed values
 *    from postgres.js; `jsonField()` normalizes to the parsed value.
 *  - pg aggregate counts are cast ::int so response numbers are numbers, not strings.
 */

export interface ScopeFragment {
  sql: string;
  params: (string | number)[];
}

export interface MessageRow {
  id: string;
  message_id: string | null;
  from_addr: string;
  to_json: unknown; // JSON string (sqlite) or parsed array (pg); see jsonField()
  cc_json: unknown;
  subject: string | null;
  text: string | null;
  html: string | null;
  size: number;
  status: string;
  read_at: string | Date | null;
  deleted_at: string | Date | null;
  thread_key: string | null;
  processing_status: string | null;
  processing_error: string | null;
  processed_at: string | Date | null;
  created_at: string | Date;
  received_at: string | Date;
}

export interface AttachmentRow {
  id: string;
  email_id: string;
  filename: string;
  content_type: string;
  size: number;
  sha256: string;
  content_id: string | null;
  disposition: string | null;
  object_key: string;
}

/** Public attachment shape served by /v1/messages/:id/attachments (no object_key). */
export interface PublicAttachment {
  id: string;
  filename: string;
  content_type: string;
  disposition: string | null;
  content_id: string | null;
  size: number;
  sha256: string;
}

const MSG_COLS =
  "id, message_id, from_addr, to_json, cc_json, subject, text, html, size, status, read_at, deleted_at, thread_key, processing_status, processing_error, processed_at, created_at, received_at";

/** sqlite FTS5: tokens ANDed, last token prefix-matched (parity with the legacy path). */
export function ftsQuery(q: string): string {
  const tokens = q.split(/\s+/).map((t) => t.replace(/["*()^:,{]/g, "").trim()).filter(Boolean).slice(0, 8);
  if (!tokens.length) return "";
  return tokens.map((t, i) => `"${t}"${i === tokens.length - 1 ? "*" : ""}`).join(" ");
}

/** postgres websearch tsquery text: the same stripped tokens ANDed (space-joined). */
function tsQuery(q: string): string {
  return q
    .split(/\s+/)
    .map((t) => t.replace(/["*()^:,{]/g, "").trim())
    .filter(Boolean)
    .slice(0, 8)
    .join(" ");
}

/** Renumber a scope fragment's `?` placeholders into the $n sequence from `start`. */
function numbered(frag: ScopeFragment, start: number): { sql: string; next: number } {
  let n = start;
  const sql = frag.sql.replace(/\?/g, () => `$${n++}`);
  return { sql, next: n };
}

/** Filter composition shared by the list paths; params append in field order. */
export interface MessageFilter {
  q?: string;
  unreadOnly?: boolean;
  processingStatus?: string;
  scope?: ScopeFragment;
  mailboxId?: string;
  /** Only messages received at/after this instant (stats `since`). */
  receivedSince?: string;
  /** Force an empty result (a user naming a foreign mailbox): `1 = 0`. */
  none?: boolean;
}

interface ListBits {
  join: string;
  wheres: string[];
  params: unknown[];
}

function listBits(db: Db, f: MessageFilter): ListBits {
  const pg = db.flavor === "postgres";
  const wheres = ["m.deleted_at IS NULL"];
  const params: unknown[] = [];
  let n = 1; // next $n
  let join = "";
  const q = f.q?.trim();
  if (q) {
    if (pg) {
      const query = tsQuery(q);
      if (query) {
        wheres.push(`m.search_tsv @@ websearch_to_tsquery('simple', $${n})`);
        params.push(query);
        n++;
      }
    } else {
      const match = ftsQuery(q);
      if (match) {
        join = `JOIN (SELECT rowid FROM inbound_fts WHERE inbound_fts MATCH $${n}) f ON f.rowid = m.rowid`;
        params.push(match);
        n++;
      }
    }
  }
  if (f.unreadOnly) {
    wheres.push("m.read_at IS NULL");
  }
  if (f.processingStatus) {
    wheres.push(`m.processing_status = $${n}`);
    params.push(f.processingStatus);
    n++;
  }
  if (f.scope?.sql) {
    const frag = numbered(f.scope, n);
    wheres.push(`(${frag.sql})`);
    n = frag.next;
    params.push(...f.scope.params);
  }
  if (f.mailboxId) {
    wheres.push(
      `EXISTS (SELECT 1 FROM message_mailboxes mm WHERE mm.email_id = m.id AND mm.mailbox_id = $${n})`,
    );
    params.push(f.mailboxId);
    n++;
  }
  if (f.receivedSince) {
    wheres.push(`m.received_at >= $${n}`);
    params.push(f.receivedSince);
    n++;
  }
  if (f.none) wheres.push("1 = 0");
  return { join, wheres, params };
}

/** Insertion-order tie-break per flavor (see module doc). */
const recency = (db: Db, dir: string): string =>
  db.flavor === "postgres" ? `m.created_at ${dir}` : `m.rowid ${dir}`;

/** True when the message exists and satisfies the scope fragment (recon/scope.ts). */
export async function messageVisible(db: Db, id: string, scope?: ScopeFragment): Promise<boolean> {
  const wheres = ["m.id = $1"];
  const params: unknown[] = [id];
  if (scope?.sql) {
    const frag = numbered(scope, 2);
    wheres.push(`(${frag.sql})`);
    params.push(...scope.params);
  }
  const row = await db.one(`SELECT 1 FROM inbound m WHERE ${wheres.join(" AND ")}`, params);
  return !!row;
}

/** All mailbox ids a message is linked to (the response field, caller-independent). */
export async function mailboxIdsFor(db: Db, emailId: string): Promise<string[]> {
  const rows = await db.query("SELECT mailbox_id FROM message_mailboxes WHERE email_id = $1 ORDER BY mailbox_id", [
    emailId,
  ]);
  return rows.map((r) => r.mailbox_id as string);
}

function jsonField(v: unknown): unknown {
  return typeof v === "string" ? JSON.parse(v) : v;
}

/** Normalize one inbound row into the MessageRow the API shape expects. */
function toMessage(row: Record<string, unknown>): MessageRow {
  return { ...(row as unknown as MessageRow), to_json: jsonField(row.to_json), cc_json: jsonField(row.cc_json) };
}

export async function getMessage(db: Db, id: string): Promise<MessageRow | undefined> {
  const row = await db.one(`SELECT ${MSG_COLS} FROM inbound WHERE id = $1`, [id]);
  return row ? toMessage(row) : undefined;
}

/** The stored object key of a message (raw download). */
export async function messageS3Key(db: Db, id: string): Promise<string | undefined> {
  const row = await db.one("SELECT s3_key FROM inbound WHERE id = $1", [id]);
  return row?.s3_key as string | undefined;
}

export async function attachmentsForMessage(db: Db, emailId: string): Promise<AttachmentRow[]> {
  const order = db.flavor === "postgres" ? "id" : "rowid"; // insertion order
  const rows = await db.query(
    `SELECT id, email_id, filename, content_type, size, sha256, content_id, disposition, object_key
     FROM attachments WHERE email_id = $1 ORDER BY ${order}`,
    [emailId],
  );
  return rows as unknown as AttachmentRow[];
}

/** Attachment metadata as served by GET /v1/messages/:id/attachments. */
export async function publicAttachmentsForMessage(db: Db, emailId: string): Promise<PublicAttachment[]> {
  const order = db.flavor === "postgres" ? "a.id" : "a.rowid";
  const rows = await db.query(
    `SELECT a.id, a.filename, a.content_type, a.disposition, a.content_id, a.size, a.sha256
     FROM attachments a JOIN inbound m ON m.id = a.email_id WHERE a.email_id = $1 ORDER BY ${order}`,
    [emailId],
  );
  return rows as unknown as PublicAttachment[];
}

export async function getAttachment(db: Db, id: string): Promise<AttachmentRow | undefined> {
  const row = await db.one(
    "SELECT id, email_id, filename, content_type, size, sha256, content_id, disposition, object_key FROM attachments WHERE id = $1",
    [id],
  );
  return row as unknown as AttachmentRow | undefined;
}

/**
 * Ordered message ids for the list endpoints (unread first, newest first).
 * Returns ids only; handlers project each through `getMessage` exactly like the
 * legacy path did.
 */
export async function listMessageRefs(
  db: Db,
  f: MessageFilter,
  limit: number,
  offset: number,
): Promise<{ ids: string[]; total: number }> {
  const { join, wheres, params } = listBits(db, f);
  const whereSql = `WHERE ${wheres.join(" AND ")}`;
  const totalRow = await db.one(`SELECT COUNT(*) AS n FROM inbound m ${join} ${whereSql}`, params);
  const total = Number(totalRow?.n ?? 0);
  const rows = await db.query(
    `SELECT m.id FROM inbound m ${join} ${whereSql}
     ORDER BY (m.read_at IS NULL) DESC, m.received_at DESC, ${recency(db, "DESC")} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  return { ids: rows.map((r) => r.id as string), total };
}

/** Most recent in-scope, non-deleted message ids, strictly by recency (dry-run default window). */
export async function recentMessageIds(db: Db, scope: ScopeFragment | undefined, limit: number): Promise<string[]> {
  const { join, wheres, params } = listBits(db, { scope });
  const rows = await db.query(
    `SELECT m.id FROM inbound m ${join} WHERE ${wheres.join(" AND ")} ORDER BY m.received_at DESC, ${recency(db, "DESC")} LIMIT $${params.length + 1}`,
    [...params, limit],
  );
  return rows.map((r) => String(r.id));
}

/** Mark read (or unread when `read = false`). Returns true when a row changed. */
export async function markRead(db: Db, id: string, read = true): Promise<boolean> {
  const rows = await db.query("UPDATE inbound SET read_at = $1 WHERE id = $2 AND deleted_at IS NULL RETURNING id", [
    read ? new Date().toISOString() : null,
    id,
  ]);
  return rows.length > 0;
}

/** Soft delete: stamp deleted_at, keep the row. Returns true when a row changed. */
export async function softDelete(db: Db, id: string): Promise<boolean> {
  const rows = await db.query("UPDATE inbound SET deleted_at = $1 WHERE id = $2 AND deleted_at IS NULL RETURNING id", [
    new Date().toISOString(),
    id,
  ]);
  return rows.length > 0;
}

export interface ThreadSummary {
  thread_key: string;
  subject: string | null;
  message_count: number;
  unread: number;
  last_received_at: string | Date;
}

/**
 * Thread groups (one row per thread_key) under the filter, newest activity first,
 * with the subject of each thread's latest message. Mirrors the legacy query:
 * unread-aware counts, latest = max insertion order.
 */
export async function threadSummaries(db: Db, f: MessageFilter, limit: number, offset: number): Promise<ThreadSummary[]> {
  const pg = db.flavor === "postgres";
  const { join, wheres, params } = listBits(db, f);
  const withThread = [...wheres];
  const whereSql = `WHERE ${["m.thread_key IS NOT NULL", ...withThread].join(" AND ")}`;
  const lastRef = pg
    ? `(ARRAY_AGG(m.id ORDER BY m.received_at DESC, m.created_at DESC))[1] AS last_id`
    : `MAX(m.rowid) AS last_row`;
  const groups = await db.query(
    `SELECT m.thread_key AS thread_key, COUNT(*) AS message_count,
            SUM(CASE WHEN m.read_at IS NULL THEN 1 ELSE 0 END) AS unread,
            ${lastRef}, MAX(m.received_at) AS last_received_at
     FROM inbound m ${join} ${whereSql}
     GROUP BY m.thread_key
     ORDER BY MAX(m.received_at) DESC, ${pg ? "MAX(m.created_at)" : "MAX(m.rowid)"} DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  if (groups.length === 0) return [];
  // subjects of each thread's latest message, batched
    const refCol = pg ? "id" : "rowid";
  const refs = groups.map((g) => (pg ? g.last_id : g.last_row));
  const marks = refs.map((_, i) => `$${i + 1}`).join(",");
  const subjRows = await db.query(`SELECT ${refCol} AS ref, subject FROM inbound WHERE ${refCol} IN (${marks})`, refs);
  const subj = new Map<unknown, unknown>(subjRows.map((r) => [r.ref, r.subject]));
  return groups.map((g) => ({
    thread_key: g.thread_key as string,
    subject: (subj.get(pg ? g.last_id : g.last_row) as string | null) ?? null,
    message_count: Number(g.message_count),
    unread: Number(g.unread),
    last_received_at: g.last_received_at as string | Date,
  }));
}

/** Distinct thread count under the filter (the list endpoint's `total`). */
export async function threadCount(db: Db, f: MessageFilter): Promise<number> {
  const { join, wheres, params } = listBits(db, f);
  const withThread = [`m.thread_key IS NOT NULL`, ...wheres];
  const row = await db.one(
    `SELECT COUNT(DISTINCT m.thread_key) AS n FROM inbound m ${join} WHERE ${withThread.join(" AND ")}`,
    params,
  );
  return Number(row?.n ?? 0);
}

/** Ids of one thread's in-scope, non-deleted messages, oldest first. */
export async function threadMessageIds(db: Db, threadKey: string, scope?: ScopeFragment): Promise<string[]> {
  const wheres = ["m.thread_key = $1", "m.deleted_at IS NULL"];
  const params: unknown[] = [threadKey];
  let n = 2;
  if (scope?.sql) {
    const frag = numbered(scope, n);
    wheres.push(`(${frag.sql})`);
    n = frag.next;
    params.push(...scope.params);
  }
  const rows = await db.query(
    `SELECT m.id FROM inbound m WHERE ${wheres.join(" AND ")} ORDER BY m.received_at ASC, ${recency(db, "ASC")}`,
    params,
  );
  return rows.map((r) => r.id as string);
}

// --- Recon UI (P9): the mailbox view / thread toggle / message-detail queries. ---

const iso = (v: unknown): string => (v instanceof Date ? (v as Date).toISOString() : (v as string));

export interface UiListRow {
  id: string;
  from_addr: string;
  subject: string | null;
  received_at: string;
  processing_status: string | null;
  read_at: string | null;
  thread_key: string | null;
  status: string;
}

/** Full rows + total for the recon UI mailbox list and the legacy /ui inbox: the API filter, unread-first ordering, capped. */
export async function uiMailboxPage(db: Db, f: MessageFilter, limit: number, offset = 0): Promise<{ rows: UiListRow[]; total: number }> {
  const { join, wheres, params } = listBits(db, f);
  const whereSql = `WHERE ${wheres.join(" AND ")}`;
  const totalRow = await db.one(`SELECT COUNT(*) AS n FROM inbound m ${join} ${whereSql}`, params);
  const rows = await db.query(
    `SELECT m.id, m.from_addr, m.subject, m.received_at, m.processing_status, m.read_at, m.thread_key, m.status FROM inbound m ${join}
     ${whereSql}
     ORDER BY (m.read_at IS NULL) DESC, m.received_at DESC, ${recency(db, "DESC")} LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, limit, offset],
  );
  return { rows: rows.map(toUiListRow), total: Number(totalRow?.n ?? 0) };
}

function toUiListRow(r: Record<string, unknown>): UiListRow {
  return {
    id: r.id as string,
    from_addr: r.from_addr as string,
    subject: (r.subject as string | null) ?? null,
    received_at: iso(r.received_at),
    processing_status: (r.processing_status as string | null) ?? null,
    read_at: r.read_at == null ? null : iso(r.read_at),
    thread_key: (r.thread_key as string | null) ?? null,
    status: r.status as string,
  };
}

/** Rows only, for callers that render the page without the count (recon UI mailbox list). */
export async function uiMailboxRows(db: Db, f: MessageFilter, limit: number, offset = 0): Promise<UiListRow[]> {
  return (await uiMailboxPage(db, f, limit, offset)).rows;
}

/** Row for the legacy Resend-compatible receiving list (no scope/soft-delete filter, newest first). */
export interface ReceivingListRow {
  id: string;
  from_addr: string;
  to: string[];
  subject: string | null;
  created_at: string;
  status: string;
}

export async function receivingPage(db: Db, limit: number): Promise<ReceivingListRow[]> {
  const rows = await db.query(
    "SELECT id, from_addr, to_json, subject, received_at, status FROM inbound ORDER BY received_at DESC LIMIT $1",
    [limit],
  );
  return rows.map((r) => {
    const raw = r.to_json;
    return {
      id: r.id as string,
      from_addr: r.from_addr as string,
      to: (typeof raw === "string" ? JSON.parse(raw) : raw) as string[],
      subject: (r.subject as string | null) ?? null,
      created_at: iso(r.received_at),
      status: r.status as string,
    };
  });
}

export interface UiThreadRow {
  thread_key: string;
  id: string;
  from_addr: string;
  subject: string | null;
  received_at: string;
  processing_status: string | null;
  message_count: number;
  unread: number;
}

/**
 * Thread groups for the recon UI Threads toggle: one row per thread under the
 * filter, newest activity first, carrying the latest message's
 * sender/subject/status exactly like the legacy per-thread `... ORDER BY
 * received_at DESC, created_at DESC LIMIT 1` probe (latest = max insertion order).
 */
export async function uiThreadRows(db: Db, f: MessageFilter, limit: number): Promise<UiThreadRow[]> {
  const { join, wheres, params } = listBits(db, f);
  const whereSql = `WHERE ${["m.thread_key IS NOT NULL", ...wheres].join(" AND ")}`;
  const groups = await db.query(
    `SELECT m.thread_key AS thread_key, COUNT(*) AS message_count, SUM(CASE WHEN m.read_at IS NULL THEN 1 ELSE 0 END) AS unread
     FROM inbound m ${join} ${whereSql}
     GROUP BY m.thread_key ORDER BY MAX(m.received_at) DESC LIMIT $${params.length + 1}`,
    [...params, limit],
  );
  if (groups.length === 0) return [];
  // Latest in-scope message of each thread, batched; per-thread pick mirrors the
  // legacy ORDER BY received_at DESC, created_at DESC in JS.
  const keys = groups.map((g) => g.thread_key as string);
  const marks = keys.map((_, i) => `$${i + 1}`).join(",");
  const latestRows = await db.query(
    `SELECT m.id, m.thread_key, m.from_addr, m.subject, m.created_at, m.received_at, m.processing_status FROM inbound m
     WHERE m.thread_key IN (${marks}) AND m.deleted_at IS NULL`,
    keys,
  );
  const latest = new Map<string, Record<string, unknown>>();
  for (const r of latestRows) {
    const key = r.thread_key as string;
    const cur = latest.get(key);
    const newer =
      !cur ||
      iso(r.received_at) > iso(cur.received_at) ||
      (iso(r.received_at) === iso(cur.received_at) && iso(r.created_at) > iso(cur.created_at));
    if (newer) latest.set(key, r);
  }
  return groups.map((g) => {
    const l = latest.get(g.thread_key as string)!;
    return {
      thread_key: g.thread_key as string,
      id: l.id as string,
      from_addr: l.from_addr as string,
      subject: (l.subject as string | null) ?? null,
      received_at: iso(l.received_at),
      processing_status: (l.processing_status as string | null) ?? null,
      message_count: Number(g.message_count),
      unread: Number(g.unread),
    };
  });
}

/** Message count of one thread under the scope (the detail view's Thread (n) button). */
export async function threadMessageCount(db: Db, threadKey: string, scope?: ScopeFragment): Promise<number> {
  const wheres = ["m.thread_key = $1", "m.deleted_at IS NULL"];
  const params: unknown[] = [threadKey];
  if (scope?.sql) {
    const frag = numbered(scope, 2);
    wheres.push(`(${frag.sql})`);
    params.push(...scope.params);
  }
  const row = await db.one(`SELECT COUNT(*) AS n FROM inbound m WHERE ${wheres.join(" AND ")}`, params);
  return Number(row?.n ?? 0);
}

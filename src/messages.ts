import type { Ctx } from "./context.js";

export interface MessageRow {
  id: string;
  message_id: string | null;
  from_addr: string;
  to_json: string;
  cc_json: string;
  subject: string | null;
  text: string | null;
  html: string | null;
  size: number;
  status: string;
  read_at: string | null;
  deleted_at: string | null;
  thread_key: string | null;
  processing_status: string | null;
  processing_error: string | null;
  processed_at: string | null;
  created_at: string;
  received_at: string;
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

const COLS = "id, message_id, from_addr, to_json, cc_json, subject, text, html, size, status, read_at, deleted_at, thread_key, processing_status, processing_error, processed_at, created_at, received_at";

/** Turn user search text into a safe FTS5 MATCH query: quoted tokens ANDed, last token prefix-matched. */
export function ftsQuery(q: string): string {
  const tokens = q.split(/\s+/).map((t) => t.replace(/["*()^:,{]/g, "").trim()).filter(Boolean).slice(0, 8);
  if (!tokens.length) return "";
  return tokens.map((t, i) => `"${t}"${i === tokens.length - 1 ? "*" : ""}`).join(" ");
}

export interface ListOptions {
  limit: number;
  offset: number;
  q?: string;
  unreadOnly?: boolean;
  processingStatus?: string;
}

/** List messages, unread first; `q` filters via the FTS5 index. Soft-deleted rows are excluded. */
export function listMessages(ctx: Ctx, opts: ListOptions): { rows: MessageRow[]; total: number } {
  const where = ["deleted_at IS NULL"];
  const params: (string | number)[] = [];
  const q = ftsQuery(opts.q ?? "");
  let join = "";
  if (q) {
    join = "JOIN (SELECT rowid FROM inbound_fts WHERE inbound_fts MATCH ?) f ON f.rowid = m.rowid";
    params.push(q);
  }
  if (opts.unreadOnly) where.push("read_at IS NULL");
  if (opts.processingStatus) {
    where.push("processing_status = ?");
    params.push(opts.processingStatus);
  }
  const whereSql = `WHERE ${where.join(" AND ")}`;
  const total = (
    ctx.db.prepare(`SELECT COUNT(*) AS n FROM inbound m ${join} ${whereSql}`).get(...params) as { n: number }
  ).n;
  const rows = ctx.db
    .prepare(
      `SELECT ${COLS} FROM inbound m ${join} ${whereSql} ORDER BY (read_at IS NULL) DESC, received_at DESC, m.rowid DESC LIMIT ? OFFSET ?`,
    )
    .all(...params, opts.limit, opts.offset ?? 0) as unknown as MessageRow[];
  return { rows, total };
}

export function getMessage(ctx: Ctx, id: string): MessageRow | undefined {
  return ctx.db.prepare(`SELECT ${COLS} FROM inbound WHERE id = ?`).get(id) as unknown as MessageRow | undefined;
}

export function attachmentsForMessage(ctx: Ctx, id: string): AttachmentRow[] {
  return ctx.db
    .prepare("SELECT id, email_id, filename, content_type, size, sha256, content_id, disposition, object_key FROM attachments WHERE email_id = ? ORDER BY rowid")
    .all(id) as unknown as AttachmentRow[];
}

export function getAttachment(ctx: Ctx, id: string): AttachmentRow | undefined {
  return ctx.db
    .prepare("SELECT id, email_id, filename, content_type, size, sha256, content_id, disposition, object_key FROM attachments WHERE id = ?")
    .get(id) as unknown as AttachmentRow | undefined;
}

/** Mark read (or unread when `read = false`). Returns true when a row changed. */
export function markRead(ctx: Ctx, id: string, read = true): boolean {
    const r = ctx.db.prepare("UPDATE inbound SET read_at = ? WHERE id = ? AND deleted_at IS NULL").run(read ? new Date().toISOString() : null, id);
  return Number(r.changes) > 0;
}

/** Soft delete: stamp deleted_at, keep the row. */
export function softDelete(ctx: Ctx, id: string): boolean {
  const r = ctx.db.prepare("UPDATE inbound SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL").run(new Date().toISOString(), id);
  return Number(r.changes) > 0;
}

export interface SendRow {
  id: string;
  from_addr: string;
  to_json: string;
  subject: string | null;
  created_at: string;
  last_event: string;
  last_event_at: string | null;
}

export function listSends(ctx: Ctx, limit: number, offset: number): { rows: SendRow[]; total: number } {
  const total = (ctx.db.prepare("SELECT COUNT(*) AS n FROM sends").get() as { n: number }).n;
  const rows = ctx.db
    .prepare("SELECT id, from_addr, to_json, subject, created_at, last_event, last_event_at FROM sends ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?")
    .all(limit, offset) as unknown as SendRow[];
  return { rows, total };
}

export interface DeliveryRow {
  id: number;
  email_id: string;
  target: string;
  status: string;
  attempts: number;
  last_http_status: number | null;
  last_error: string | null;
  updated_at: string;
}

/** Deliveries double as the event log: one row per (message, target) with attempt state. */
export function listDeliveries(ctx: Ctx, status: string | undefined, limit: number, offset: number): { rows: DeliveryRow[]; total: number; table: boolean } {
  const table = !!ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deliveries'").get();
  if (!table) return { rows: [], total: 0, table: false };
  const where = status ? "WHERE status = ?" : "";
    const params = status ? [status] : [];
  const total = (ctx.db.prepare(`SELECT COUNT(*) AS n FROM deliveries ${where}`).get(...params) as { n: number }).n;
  const rows = ctx.db
    .prepare(`SELECT id, email_id, target, status, attempts, last_http_status, last_error, updated_at FROM deliveries ${where} ORDER BY id DESC LIMIT ? OFFSET ?`)
    .all(...params, limit, offset) as unknown as DeliveryRow[];
  return { rows, total, table: true };
}

/** Feature-detect the workflow-runs table (added by a pending branch); renders an empty state until then. */
export function workflowRunsAvailable(ctx: Ctx): boolean {
  return !!ctx.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='workflow_runs'").get();
}

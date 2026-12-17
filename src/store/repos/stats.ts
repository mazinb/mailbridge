import type { Db } from "../db/types.js";
import type { ScopeFragment } from "./messages.js";

/**
 * Stats + dashboard aggregates (recon P9): every rollup behind GET /v1/stats and
 * the recon dashboard's tiles / recent list / unclaimed counter.
 *
 * Dialect rules (mirror repos/messages.ts): SQL is $1..$n; scope fragments arrive
 * in the recon/scope.ts shape (sqlite `?` placeholders) and are re-numbered into
 * the $n sequence here; pg bigint counts are Number()-ed and timestamptz values
 * normalized to ISO strings so both stores return identical shapes. Every ORDER BY
 * is pg-safe (created_at / id — no rowid).
 */

const iso = (v: unknown): string => (v instanceof Date ? (v as Date).toISOString() : (v as string));

/** Renumber a scope fragment's `?` placeholders into the $n sequence from `start`. */
function numbered(frag: ScopeFragment, start: number): { sql: string; next: number } {
  let n = start;
  const sql = frag.sql.replace(/\?/g, () => `$${n++}`);
  return { sql, next: n };
}

export interface StatsFilter {
  scope?: ScopeFragment;
  mailboxId?: string;
  since?: string;
  /** P3.5 'To review' filter: limit to these processing_status values. */
  processingStatuses?: string[];
}

/** Shared WHERE bits for the single-table (no join) aggregates; params append in field order. */
function countBits(f: StatsFilter): { wheres: string[]; params: unknown[] } {
  const wheres = ["m.deleted_at IS NULL"];
  const params: unknown[] = [];
  let n = 1;
  if (f.scope?.sql) {
    const frag = numbered(f.scope, n);
    wheres.push(`(${frag.sql})`);
    n = frag.next;
    params.push(...f.scope.params);
  }
  if (f.mailboxId) {
    wheres.push(`EXISTS (SELECT 1 FROM message_mailboxes mmx WHERE mmx.email_id = m.id AND mmx.mailbox_id = $${n})`);
    params.push(f.mailboxId);
    n++;
  }
  if (f.since) {
    wheres.push(`m.received_at >= $${n}`);
    params.push(f.since);
    n++;
  }
  if (f.processingStatuses?.length) {
    const marks = f.processingStatuses.map(() => `$${n++}`);
    wheres.push(`m.processing_status IN (${marks.join(",")})`);
    params.push(...f.processingStatuses);
  }
  return { wheres, params };
}

export interface StatusCount {
  s: string | null;
  n: number;
}

/** Per-processing_status counts over the filter (the /v1/stats totals and dashboard tiles). */
export async function statusCounts(db: Db, f: StatsFilter): Promise<StatusCount[]> {
  const { wheres, params } = countBits(f);
  const rows = await db.query(
    `SELECT m.processing_status AS s, COUNT(*) AS n FROM inbound m WHERE ${wheres.join(" AND ")} GROUP BY m.processing_status`,
    params,
  );
  return rows.map((r) => ({ s: (r.s as string | null) ?? null, n: Number(r.n) }));
}

/** Newest received_at under the filter (the stats `last_received_at`), ISO-normalized. */
export async function lastReceivedAt(db: Db, f: StatsFilter): Promise<string | null> {
  const { wheres, params } = countBits(f);
  const row = await db.one(`SELECT MAX(m.received_at) AS t FROM inbound m WHERE ${wheres.join(" AND ")}`, params);
  return row?.t == null ? null : iso(row.t);
}

export interface MailboxBreakdownRow {
  mailbox_id: string;
  address: string;
  s: string | null;
  n: number;
}

/**
 * Per-mailbox status counts over the active mailboxes the caller may see
 * (the /v1/stats `by_mailbox` breakdown): admins every active mailbox, users
 * their own. Ordered by claim time, then id — pg-safe on both stores.
 */
export async function mailboxBreakdown(
  db: Db,
  o: { admin: boolean; userId?: string; mailboxId?: string; since?: string },
): Promise<MailboxBreakdownRow[]> {
  const wheres = ["mb.released_at IS NULL", "i.deleted_at IS NULL"];
  const params: unknown[] = [];
  let n = 1;
  if (!o.admin) {
    wheres.push(`mb.user_id = $${n}`);
    params.push(o.userId ?? "");
    n++;
  }
  if (o.mailboxId) {
    wheres.push(`mb.id = $${n}`);
    params.push(o.mailboxId);
    n++;
  }
  if (o.since) {
    wheres.push(`i.received_at >= $${n}`);
    params.push(o.since);
  }
  const rows = await db.query(
    `SELECT mb.id AS mailbox_id, mb.address AS address, i.processing_status AS s, COUNT(*) AS n
       FROM mailboxes mb
       JOIN message_mailboxes mm ON mm.mailbox_id = mb.id
       JOIN inbound i ON i.id = mm.email_id
      WHERE ${wheres.join(" AND ")}
      GROUP BY mb.id, i.processing_status
      ORDER BY mb.created_at, mb.id`,
    params,
  );
  return rows.map((r) => ({
    mailbox_id: r.mailbox_id as string,
    address: r.address as string,
    s: (r.s as string | null) ?? null,
    n: Number(r.n),
  }));
}

/** Unclaimed-bucket size (admin dashboard/stat), under the caller's unclaimed scope fragment. */
export async function unclaimedCount(db: Db, scope: ScopeFragment, since?: string): Promise<number> {
  const wheres = ["m.deleted_at IS NULL"];
  const params: unknown[] = [];
  let n = 1;
  if (scope.sql) {
    const frag = numbered(scope, n);
    wheres.push(`(${frag.sql})`);
    n = frag.next;
    params.push(...scope.params);
  }
  if (since) {
    wheres.push(`m.received_at >= $${n}`);
    params.push(since);
  }
  const row = await db.one(`SELECT COUNT(*) AS n FROM inbound m WHERE ${wheres.join(" AND ")}`, params);
  return Number(row?.n ?? 0);
}

export interface DashboardRecentRow {
  id: string;
  subject: string | null;
  from_addr: string;
  to_json: unknown; // parsed recipient array on both stores
  received_at: string;
  processing_status: string | null;
  read_at: string | null;
}

/** Newest mail for the dashboard list (newest received first, insertion-order tiebreak). */
export async function dashboardRecent(db: Db, f: StatsFilter, limit: number): Promise<DashboardRecentRow[]> {
  const { wheres, params } = countBits(f);
  const rows = await db.query(
    `SELECT m.id, m.subject, m.from_addr, m.to_json, m.received_at, m.processing_status, m.read_at FROM inbound m
     WHERE ${wheres.join(" AND ")} ORDER BY m.received_at DESC, m.created_at DESC, m.id DESC LIMIT $${params.length + 1}`,
    [...params, limit],
  );
  return rows.map((r) => {
    const raw = r.to_json;
    return {
      id: r.id as string,
      subject: (r.subject as string | null) ?? null,
      from_addr: r.from_addr as string,
      to_json: typeof raw === "string" ? JSON.parse(raw) : raw,
      received_at: iso(r.received_at),
      processing_status: (r.processing_status as string | null) ?? null,
      read_at: r.read_at == null ? null : iso(r.read_at),
    };
  });
}

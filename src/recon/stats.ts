import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { mailboxVisible, scopeSql } from "./scope.js";
import { requirePrincipal, type Principal, type PrincipalVars } from "./principal.js";

/**
 * GET /v1/stats?mailbox_id=&since= (RECON.md §3 Stats, T07).
 *
 * Scoped through scopeSql(principal) like every recon endpoint: users see only
 * mail linked to their own active mailboxes; admins/system see everything and
 * additionally get the `unclaimed` bucket (no active-mailbox link) with
 * scope:"global".
 *
 * `total` is the sum of the four actionable statuses (processed + error +
 * unprocessed + pending); `skipped` (ignored/quarantined at ingest) is
 * reported separately and never part of total, so the dashboard identity
 * total = processed+error+unprocessed+pending always holds.
 * Soft-deleted messages are excluded, matching /v1/listMessages defaults.
 */
export function statsRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();
  const auth = requirePrincipal(ctx);

  const STATUS_KEYS = ["processed", "error", "unprocessed", "pending", "skipped"] as const;
  type StatusCounts = Record<(typeof STATUS_KEYS)[number], number>;

  const emptyCounts = (): StatusCounts => ({ processed: 0, error: 0, unprocessed: 0, pending: 0, skipped: 0 });

  const fold = (rows: { s: string | null; n: number }[]): StatusCounts => {
    const counts = emptyCounts();
    for (const r of rows) {
      const key = STATUS_KEYS.find((k) => k === r.s);
      if (key) counts[key] = r.n;
    }
    return counts;
  };

  const actionableTotal = (c: StatusCounts): number => c.processed + c.error + c.unprocessed + c.pending;

  app.get("/v1/stats", auth, async (c) => {
    const p: Principal = c.get("principal");
    const isAdmin = p.kind === "system" || p.isAdmin;

    const mailboxId = c.req.query("mailbox_id") || undefined;
    const since = c.req.query("since") || undefined;
    if (mailboxId && !(await mailboxVisible(ctx, p, mailboxId))) {
      return apiError(404, "not_found", "Mailbox not found");
    }

    const scope = scopeSql(p, "m");
    const where = ["m.deleted_at IS NULL"];
    const params: (string | number)[] = [...scope.params];
    if (scope.sql) where.push(scope.sql);
    if (mailboxId) {
      where.push("EXISTS (SELECT 1 FROM message_mailboxes mmx WHERE mmx.email_id = m.id AND mmx.mailbox_id = ?)");
      params.push(mailboxId);
    }
    if (since) {
      where.push("m.received_at >= ?");
      params.push(since);
    }
    const whereSql = where.join(" AND ");

    const counts = fold(
      ctx.db
        .prepare(`SELECT m.processing_status AS s, COUNT(*) AS n FROM inbound m WHERE ${whereSql} GROUP BY m.processing_status`)
        .all(...params) as { s: string | null; n: number }[],
    );

    const last = ctx.db.prepare(`SELECT MAX(m.received_at) AS last_received_at FROM inbound m WHERE ${whereSql}`).get(...params) as {
      last_received_at: string | null;
    };

    // Per-mailbox breakdown over the mailboxes visible in this scope.
    const mbWhere = ["mb.released_at IS NULL", "i.deleted_at IS NULL"];
    const mbParams: (string | number)[] = [];
    if (!isAdmin) {
      mbWhere.push("mb.user_id = ?");
      mbParams.push(p.userId ?? "");
    }
    if (mailboxId) {
      mbWhere.push("mb.id = ?");
      mbParams.push(mailboxId);
    }
    if (since) {
      mbWhere.push("i.received_at >= ?");
      mbParams.push(since);
    }
    const mbRows = ctx.db
      .prepare(
        `SELECT mb.id AS mailbox_id, mb.address AS address, i.processing_status AS s, COUNT(*) AS n
           FROM mailboxes mb
           JOIN message_mailboxes mm ON mm.mailbox_id = mb.id
           JOIN inbound i ON i.id = mm.email_id
          WHERE ${mbWhere.join(" AND ")}
          GROUP BY mb.id, i.processing_status
          ORDER BY mb.created_at, mb.id`,
      )
      .all(...mbParams) as { mailbox_id: string; address: string; s: string | null; n: number }[];

    const byMailbox = new Map<string, { mailbox_id: string; address: string; total: number; processed: number; error: number; unprocessed: number; pending: number; skipped: number }>();
    for (const r of mbRows) {
      let row = byMailbox.get(r.mailbox_id);
      if (!row) {
        row = { mailbox_id: r.mailbox_id, address: r.address, total: 0, processed: 0, error: 0, unprocessed: 0, pending: 0, skipped: 0 };
        byMailbox.set(r.mailbox_id, row);
      }
      const key = STATUS_KEYS.find((k) => k === r.s);
      if (key && key !== "skipped") row.total += r.n;
      if (key) row[key] = r.n;
    }

    const body: Record<string, unknown> = {
      scope: isAdmin ? "global" : "user",
      total: actionableTotal(counts),
      ...counts,
      last_received_at: last.last_received_at,
      by_mailbox: [...byMailbox.values()],
    };

    if (isAdmin) {
      const unclaimedScope = scopeSql(p, "m", "unclaimed");
      const unclaimedWhere = ["m.deleted_at IS NULL", unclaimedScope.sql, ...(since ? ["m.received_at >= ?"] : [])].filter(Boolean);
      const unclaimed = ctx.db
        .prepare(`SELECT COUNT(*) AS n FROM inbound m WHERE ${unclaimedWhere.join(" AND ")}`)
        .get(...unclaimedScope.params, ...(since ? [since] : [])) as { n: number };
      body.unclaimed = unclaimed.n;
    }

    return c.json(body);
  });

  return app;
}

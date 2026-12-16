import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { mailboxVisible, scopeSql } from "./scope.js";
import { requirePrincipal, type Principal, type PrincipalVars } from "./principal.js";
import { dbx } from "../store/repos/dbx.js";
import * as stats from "../store/repos/stats.js";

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
 *
 * Since recon P9 every query runs through the stats repository on the shared
 * data layer (ctx.dbx); this module only composes filters and folds rows.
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

    const db = dbx(ctx);
    const filter = { scope: scopeSql(p, "m"), mailboxId, since };

    const counts = fold(await stats.statusCounts(db, filter));

    const last = await stats.lastReceivedAt(db, filter);

    // Per-mailbox breakdown over the mailboxes visible in this scope.
    const mbRows = await stats.mailboxBreakdown(db, { admin: isAdmin, userId: p.userId, mailboxId, since });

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
      last_received_at: last,
      by_mailbox: [...byMailbox.values()],
    };

    if (isAdmin) {
      body.unclaimed = await stats.unclaimedCount(db, scopeSql(p, "m", "unclaimed"), since);
    }

    return c.json(body);
  });

  return app;
}

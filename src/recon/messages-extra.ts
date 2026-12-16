import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { getAttachment } from "../messages.js";
import { publicMessage } from "../api/messages.js";
import { mailboxVisible, messageVisible, scopeSql } from "./scope.js";
import { requirePrincipal, type PrincipalVars } from "./principal.js";

/**
 * Recon message extras (T08): raw message, attachments and threads — every
 * lookup goes through the shared principal gate and scopeSql, mirroring the
 * T06 messages API. Users see only mail linked to their own active mailboxes;
 * admins/system see everything.
 */
export function messageExtrasRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();
  const auth = requirePrincipal(ctx);

  const disposition = (filename: string): string =>
    `attachment; filename="${filename.replace(/[^\w.\- ]/g, "_")}"`;

  // GET /v1/messages/:id/raw -> the original RFC822 object, content-type message/rfc822.
  app.get("/v1/messages/:id/raw", auth, async (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!messageVisible(ctx, p, id)) return apiError(404, "not_found", "Message not found");
    const row = ctx.db.prepare("SELECT s3_key FROM inbound WHERE id = ?").get(id) as { s3_key: string };
    const raw = await ctx.store.get(row.s3_key);
    c.header("content-disposition", `inline; filename="${id}.eml"`);
    return c.body(new Uint8Array(raw), 200, { "content-type": "message/rfc822" });
  });

  // GET /v1/messages/:id/attachments -> attachment metadata for one message.
  app.get("/v1/messages/:id/attachments", auth, (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!messageVisible(ctx, p, id)) return apiError(404, "not_found", "Message not found");
    const data = ctx.db
      .prepare(
        "SELECT a.id, a.filename, a.content_type, a.disposition, a.content_id, a.size, a.sha256 FROM attachments a JOIN inbound m ON m.id = a.email_id WHERE a.email_id = ? ORDER BY a.rowid",
      )
      .all(id) as Record<string, unknown>[];
    return c.json({ object: "list", total: data.length, data });
  });

  // GET /v1/messages/:id/attachments/:aid -> the bytes, Content-Disposition attachment.
  app.get("/v1/messages/:id/attachments/:aid", auth, async (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    const aid = c.req.param("aid");
    if (!messageVisible(ctx, p, id)) return apiError(404, "not_found", "Message not found");
    const att = getAttachment(ctx, aid);
    if (!att || att.email_id !== id) return apiError(404, "not_found", "Attachment not found");
    const bytes = await ctx.store.get(att.object_key);
    c.header("content-disposition", disposition(att.filename));
    return c.body(new Uint8Array(bytes), 200, { "content-type": att.content_type || "application/octet-stream" });
  });

  // GET /v1/threads -> thread_key groups within scope (oldest unread-aware counts).
  app.get("/v1/threads", auth, (c) => {
    const p = c.get("principal");
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 25) || 25, 1), 100);
    const page = Math.max(Number(c.req.query("page") ?? 1) || 1, 1);

    const where = ["m.deleted_at IS NULL", "m.thread_key IS NOT NULL"];
    const params: (string | number)[] = [];
    const scope = scopeSql(p, "m");
    if (scope.sql) {
      where.push(scope.sql);
      params.push(...scope.params);
    }
    const mailboxId = c.req.query("mailbox_id") ?? undefined;
    if (mailboxId) {
      where.push("EXISTS (SELECT 1 FROM message_mailboxes mm WHERE mm.email_id = m.id AND mm.mailbox_id = ?)");
      params.push(mailboxId);
      if (p.kind === "user" && !mailboxVisible(ctx, p, mailboxId)) {
        // A user naming a foreign mailbox just sees their own empty intersection.
        where.push("1 = 0");
      }
    }
    const whereSql = `WHERE ${where.join(" AND ")}`;
    const total = (
      ctx.db.prepare(`SELECT COUNT(DISTINCT m.thread_key) AS n FROM inbound m ${whereSql}`).get(...params) as { n: number }
    ).n;
    const groups = ctx.db
      .prepare(
        `SELECT m.thread_key AS thread_key, COUNT(*) AS message_count,
                SUM(CASE WHEN m.read_at IS NULL THEN 1 ELSE 0 END) AS unread,
                MAX(m.rowid) AS last_row, MAX(m.received_at) AS last_received_at
         FROM inbound m ${whereSql}
         GROUP BY m.thread_key
         ORDER BY MAX(m.received_at) DESC, MAX(m.rowid) DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, (page - 1) * limit) as {
      thread_key: string;
      message_count: number;
      unread: number;
      last_row: number;
      last_received_at: string;
    }[];
    const subjStmt = ctx.db.prepare("SELECT subject FROM inbound WHERE rowid = ?");
    const data = groups.map((g) => ({
      object: "thread" as const,
      thread_key: g.thread_key,
      subject: (subjStmt.get(g.last_row) as { subject: string | null } | undefined)?.subject ?? null,
      message_count: g.message_count,
      unread: g.unread,
      last_received_at: g.last_received_at,
    }));
    const pages = Math.max(1, Math.ceil(total / limit));
    return c.json({ object: "list", total, page, pages, has_more: page < pages, data });
  });

  // GET /v1/threads/:thread_key -> the messages of one thread, oldest first.
  app.get("/v1/threads/:thread_key", auth, (c) => {
    const p = c.get("principal");
    const key = c.req.param("thread_key");
    const where = ["m.thread_key = ?", "m.deleted_at IS NULL"];
    const params: (string | number)[] = [key];
    const scope = scopeSql(p, "m");
    if (scope.sql) {
      where.push(scope.sql);
      params.push(...scope.params);
    }
    const rows = ctx.db
      .prepare(`SELECT m.id FROM inbound m WHERE ${where.join(" AND ")} ORDER BY m.received_at ASC, m.rowid ASC`)
      .all(...params) as { id: string }[];
    if (!rows.length) return apiError(404, "not_found", "Thread not found");
    const messages = rows.map((r) => publicMessage(ctx, r.id, false));
    return c.json({
      object: "thread",
      thread_key: key,
      message_count: messages.length,
      unread: messages.filter((m) => !m!.read).length,
      data: messages,
    });
  });

  return app;
}

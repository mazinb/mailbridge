import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { dbx } from "../store/repos/dbx.js";
import * as messages from "../store/repos/messages.js";
import { publicMessage } from "../api/messages.js";
import { mailboxVisible, scopeSql } from "./scope.js";
import { requirePrincipal, type PrincipalVars } from "./principal.js";

/**
 * Recon message extras (T08): raw message, attachments and threads — every
 * lookup goes through the shared principal gate and scopeSql, mirroring the
 * T06 messages API. Users see only mail linked to their own active mailboxes;
 * admins/system see everything.
 *
 * Since recon P4 the queries run through the message repository on the async
 * data layer (ctx.dbx).
 */
export function messageExtrasRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();
  const auth = requirePrincipal(ctx);
  const db = () => dbx(ctx);

  const disposition = (filename: string): string =>
    `attachment; filename="${filename.replace(/[^\w.\- ]/g, "_")}"`;

  // GET /v1/messages/:id/raw -> the original RFC822 object, content-type message/rfc822.
  app.get("/v1/messages/:id/raw", auth, async (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!(await messages.messageVisible(db(), id, scopeSql(p, "m")))) return apiError(404, "not_found", "Message not found");
    const s3Key = (await messages.messageS3Key(db(), id))!;
    const raw = await ctx.store.get(s3Key);
    c.header("content-disposition", `inline; filename="${id}.eml"`);
    return c.body(new Uint8Array(raw), 200, { "content-type": "message/rfc822" });
  });

  // GET /v1/messages/:id/attachments -> attachment metadata for one message.
  app.get("/v1/messages/:id/attachments", auth, async (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!(await messages.messageVisible(db(), id, scopeSql(p, "m")))) return apiError(404, "not_found", "Message not found");
    const data = await messages.publicAttachmentsForMessage(db(), id);
    return c.json({ object: "list", total: data.length, data });
  });

  // GET /v1/messages/:id/attachments/:aid -> the bytes, Content-Disposition attachment.
  app.get("/v1/messages/:id/attachments/:aid", auth, async (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    const aid = c.req.param("aid");
    if (!(await messages.messageVisible(db(), id, scopeSql(p, "m")))) return apiError(404, "not_found", "Message not found");
    const att = await messages.getAttachment(db(), aid);
    if (!att || att.email_id !== id) return apiError(404, "not_found", "Attachment not found");
    const bytes = await ctx.store.get(att.object_key);
    c.header("content-disposition", disposition(att.filename));
    return c.body(new Uint8Array(bytes), 200, { "content-type": att.content_type || "application/octet-stream" });
  });

  // GET /v1/threads -> thread_key groups within scope (oldest unread-aware counts).
  app.get("/v1/threads", auth, async (c) => {
    const p = c.get("principal");
    const db = dbx(ctx);
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 25) || 25, 1), 100);
    const page = Math.max(Number(c.req.query("page") ?? 1) || 1, 1);

    const mailboxId = c.req.query("mailbox_id") ?? undefined;
    const scope = scopeSql(p, "m");
    // A user naming a foreign mailbox just sees their own empty intersection.
    const none = !!(mailboxId && p.kind === "user" && !(await mailboxVisible(ctx, p, mailboxId)));
    const total = await messages.threadCount(db, { scope, mailboxId, none });
    const groups = await messages.threadSummaries(db, { scope, mailboxId, none }, limit, (page - 1) * limit);
    const data = groups.map((g) => ({
      object: "thread" as const,
      thread_key: g.thread_key,
      subject: g.subject,
      message_count: g.message_count,
      unread: g.unread,
      last_received_at: g.last_received_at,
    }));
    const pages = Math.max(1, Math.ceil(total / limit));
    return c.json({ object: "list", total, page, pages, has_more: page < pages, data });
  });

  // GET /v1/threads/:thread_key -> the messages of one thread, oldest first.
  app.get("/v1/threads/:thread_key", auth, async (c) => {
    const p = c.get("principal");
    const key = c.req.param("thread_key");
    const scope = scopeSql(p, "m");
    const ids = await messages.threadMessageIds(dbx(ctx), key, scope);
    if (!ids.length) return apiError(404, "not_found", "Thread not found");
    const messagesRows = await Promise.all(ids.map((id) => publicMessage(ctx, id, false)));
    const msgs = messagesRows.filter((m): m is Record<string, unknown> => !!m);
    return c.json({
      object: "thread",
      thread_key: key,
      message_count: msgs.length,
      unread: msgs.filter((m) => !m!.read).length,
      data: msgs,
    });
  });

  return app;
}

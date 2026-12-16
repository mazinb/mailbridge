import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError, requireScope, type AuthVars } from "../auth.js";
import { attachmentsForMessage, getMessage, listMessages, markRead, softDelete } from "../messages.js";

function publicMessage(ctx: Ctx, id: string, full: boolean): Record<string, unknown> | undefined {
  const m = getMessage(ctx, id);
  if (!m) return undefined;
  const base: Record<string, unknown> = {
    object: "message",
    id: m.id,
    message_id: m.message_id,
    from: m.from_addr,
    to: JSON.parse(m.to_json),
    cc: JSON.parse(m.cc_json),
    subject: m.subject,
    status: m.status,
    thread_key: m.thread_key,
    read: !!m.read_at,
    read_at: m.read_at,
    deleted_at: m.deleted_at,
    processing_status: m.processing_status,
    processing_error: m.processing_error,
    processed_at: m.processed_at,
    size: m.size,
    has_html: !!m.html,
    has_text: !!m.text,
    created_at: m.created_at,
    received_at: m.received_at,
  };
  if (full) {
    base.text = m.text;
    base.html = m.html;
    base.attachments = attachmentsForMessage(ctx, id).map((a) => ({
      object: "attachment",
      id: a.id,
      filename: a.filename,
      content_type: a.content_type,
      disposition: a.disposition,
      content_id: a.content_id,
      size: a.size,
      sha256: a.sha256,
    }));
  }
  return base;
}

/** Admin JSON API over the inbound mailbox: list/search/get/mark-read/soft-delete. See docs/openapi.yaml. */
export function messagesRoutes(ctx: Ctx): Hono<AuthVars> {
  const app = new Hono<AuthVars>();
  const auth = requireScope(ctx, "admin");

  app.get("/v1/messages", auth, (c) => {
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 25) || 25, 1), 100);
    const page = Math.max(Number(c.req.query("page") ?? 1) || 1, 1);
    const q = c.req.query("q") ?? undefined;
    const unreadOnly = c.req.query("unread") === "1";
    const includeDeleted = c.req.query("deleted") === "1";
    const processingStatus = c.req.query("processing_status") ?? undefined;
    const { rows, total } = listMessages(ctx, { limit, offset: (page - 1) * limit, q, unreadOnly, processingStatus });
    const data = rows
      .filter((m) => includeDeleted || !m.deleted_at)
      .map((m) => publicMessage(ctx, m.id, false)!);
    const pages = Math.max(1, Math.ceil(total / limit));
    return c.json({
      object: "list",
      total,
      page,
      pages,
      has_more: page < pages,
      data,
    });
  });

  app.get("/v1/messages/:id", auth, (c) => {
    const full = publicMessage(ctx, c.req.param("id"), true);
    if (!full) return apiError(404, "not_found", "Message not found");
    return c.json(full);
  });

  app.post("/v1/messages/:id/read", auth, (c) => {
    const id = c.req.param("id");
    const unread = c.req.query("unread") === "1" || c.req.query("read") === "0";
    if (!getMessage(ctx, id)) return apiError(404, "not_found", "Message not found");
    markRead(ctx, id, !unread);
    const m = getMessage(ctx, id)!;
    return c.json({ object: "message", id, read: !!m.read_at, read_at: m.read_at });
  });

  /** Soft delete: stamps deleted_at; the row stays queryable and recoverable in the DB. */
  app.delete("/v1/messages/:id", auth, (c) => {
    const id = c.req.param("id");
    if (!getMessage(ctx, id)) return apiError(404, "not_found", "Message not found");
    const ok = softDelete(ctx, id);
    return c.json({ object: "message", id, deleted: ok, deleted_at: getMessage(ctx, id)?.deleted_at ?? null });
  });

  return app;
}

import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { attachmentsForMessage, getMessage, markRead, softDelete } from "../messages.js";
import { ftsQuery, type MessageRow } from "../messages.js";
import { mailboxIdsFor, mailboxVisible, messageVisible, scopeSql } from "../recon/scope.js";
import {
  principalFromBearerKey,
  principalFromCookie,
  SESSION_COOKIE,
  type Principal,
  type PrincipalVars,
} from "../recon/principal.js";

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Project a message row into its API shape (`full` adds body + attachments). */
export function publicMessage(ctx: Ctx, id: string, full: boolean): Record<string, unknown> | undefined {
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
    mailbox_ids: mailboxIdsFor(ctx, id),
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

/**
 * Principal gate for the message endpoints (T06). Session cookies and per-user
 * `mbk_` keys resolve through the shared principal chain; legacy config
 * `api_keys` keep this API's historical rule of requiring the admin scope
 * (a send-only key is still 403) and act as the system principal.
 */
function requireMessagePrincipal(ctx: Ctx): MiddlewareHandler<PrincipalVars> {
  return async (c, next) => {
    const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim();
    const principal = principalFromCookie(ctx, getCookie(c, SESSION_COOKIE)) ?? principalFromBearerKey(ctx, bearer);
    if (principal) {
      c.set("principal", principal);
      return next();
    }
    if (!bearer) return apiError(401, "missing_api_key", "Missing or malformed Authorization: Bearer <key> header");
    for (const k of ctx.cfg.api_keys) {
      const secret = (k.key_env ? ctx.env[k.key_env] : undefined) || k.key;
      if (!secret || !safeEq(secret, bearer)) continue;
      if (!k.scopes.includes("admin")) return apiError(403, "restricted_api_key", `API key "${k.name}" lacks scope "admin"`);
      c.set("principal", { kind: "system", isAdmin: true } satisfies Principal);
      return next();
    }
    return apiError(401, "invalid_api_key", "API key is invalid");
  };
}

/**
 * Scoped message API (RECON.md §3 Messages, T06). Every query goes through
 * scopeSql(principal): users see only mail linked to their own active
 * mailboxes; admins/system see everything plus `?scope=unclaimed`. Legacy
 * admin-key behavior (shape, filters, pagination) is unchanged.
 */
export function messagesRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();
  const auth = requireMessagePrincipal(ctx);

  const listHandler = (c: Context<PrincipalVars>, fixedMailboxId?: string) => {
    const p = c.get("principal");
    const mailboxId = fixedMailboxId ?? c.req.query("mailbox_id") ?? undefined;
    if (fixedMailboxId && !mailboxVisible(ctx, p, fixedMailboxId)) {
      return apiError(404, "not_found", "Mailbox not found");
    }

    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 25) || 25, 1), 100);
    const page = Math.max(Number(c.req.query("page") ?? 1) || 1, 1);
    const q = c.req.query("q") ?? undefined;
    const unreadOnly = c.req.query("unread") === "1";
    const includeDeleted = c.req.query("deleted") === "1";
    const processingStatus = c.req.query("processing_status") ?? undefined;

    const where = ["deleted_at IS NULL"];
    const params: (string | number)[] = [];
    const match = ftsQuery(q ?? "");
    let join = "";
    if (match) {
      join = "JOIN (SELECT rowid FROM inbound_fts WHERE inbound_fts MATCH ?) f ON f.rowid = m.rowid";
      params.push(match);
    }
    if (unreadOnly) where.push("read_at IS NULL");
    if (processingStatus) {
      where.push("processing_status = ?");
      params.push(processingStatus);
    }
    const scope = scopeSql(p, "m", c.req.query("scope") ?? undefined);
    if (scope.sql) {
      where.push(scope.sql);
      params.push(...scope.params);
    }
    if (mailboxId) {
      where.push("EXISTS (SELECT 1 FROM message_mailboxes mm3 WHERE mm3.email_id = m.id AND mm3.mailbox_id = ?)");
      params.push(mailboxId);
    }
    const whereSql = `WHERE ${where.join(" AND ")}`;
    const total = (ctx.db.prepare(`SELECT COUNT(*) AS n FROM inbound m ${join} ${whereSql}`).get(...params) as { n: number }).n;
    const rows = ctx.db
      .prepare(
        `SELECT id FROM inbound m ${join} ${whereSql} ORDER BY (read_at IS NULL) DESC, received_at DESC, m.rowid DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, (page - 1) * limit) as { id: string }[];
    const data = rows
      .map((r) => getMessage(ctx, r.id))
      .filter((m): m is MessageRow => !!m)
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
  };

  app.get("/v1/messages", auth, (c) => listHandler(c));

  // Alias with the mailbox fixed; the mailbox itself must be in scope (404 otherwise).
  app.get("/v1/mailboxes/:id/messages", auth, (c) => listHandler(c, c.req.param("id")));

  app.get("/v1/messages/:id", auth, (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!messageVisible(ctx, p, id)) return apiError(404, "not_found", "Message not found");
    return c.json(publicMessage(ctx, id, true));
  });

  app.post("/v1/messages/:id/read", auth, (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!messageVisible(ctx, p, id)) return apiError(404, "not_found", "Message not found");
    const unread = c.req.query("unread") === "1" || c.req.query("read") === "0";
    markRead(ctx, id, !unread);
    const m = getMessage(ctx, id)!;
    return c.json({ object: "message", id, read: !!m.read_at, read_at: m.read_at });
  });

  /** Soft delete: stamps deleted_at; the row stays queryable and recoverable in the DB. */
  app.delete("/v1/messages/:id", auth, (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!messageVisible(ctx, p, id)) return apiError(404, "not_found", "Message not found");
    const ok = softDelete(ctx, id);
    return c.json({ object: "message", id, deleted: ok, deleted_at: getMessage(ctx, id)?.deleted_at ?? null });
  });

  return app;
}

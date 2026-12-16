import { timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import type { MiddlewareHandler } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { dbx } from "../store/repos/dbx.js";
import * as messages from "../store/repos/messages.js";
import { mailboxVisible, scopeSql } from "../recon/scope.js";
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
export async function publicMessage(ctx: Ctx, id: string, full: boolean): Promise<Record<string, unknown> | undefined> {
  const db = dbx(ctx);
  const m = await messages.getMessage(db, id);
  if (!m) return undefined;
  const base: Record<string, unknown> = {
    object: "message",
    id: m.id,
    message_id: m.message_id,
    from: m.from_addr,
    to: m.to_json,
    cc: m.cc_json,
    subject: m.subject,
    status: m.status,
    thread_key: m.thread_key,
    read: !!m.read_at,
    read_at: m.read_at,
    deleted_at: m.deleted_at,
    mailbox_ids: await messages.mailboxIdsFor(db, id),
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
    base.attachments = (await messages.attachmentsForMessage(db, id)).map((a) => ({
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
    const principal = (await principalFromCookie(ctx, getCookie(c, SESSION_COOKIE))) ?? (await principalFromBearerKey(ctx, bearer));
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
 *
 * Since recon P4 the queries run through the message repository on the async
 * data layer (ctx.dbx); the sync helpers in src/messages.ts remain for the
 * legacy /ui until that cutover.
 */
export function messagesRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();
  const auth = requireMessagePrincipal(ctx);

  const listHandler = async (c: Context<PrincipalVars>, fixedMailboxId?: string) => {
    const p = c.get("principal");
    const db = dbx(ctx);
    const mailboxId = fixedMailboxId ?? c.req.query("mailbox_id") ?? undefined;
    if (fixedMailboxId && !(await mailboxVisible(ctx, p, fixedMailboxId))) {
      return apiError(404, "not_found", "Mailbox not found");
    }

    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 25) || 25, 1), 100);
    const page = Math.max(Number(c.req.query("page") ?? 1) || 1, 1);
    const q = c.req.query("q") ?? undefined;
    const unreadOnly = c.req.query("unread") === "1";
    const includeDeleted = c.req.query("deleted") === "1";
    const processingStatus = c.req.query("processing_status") ?? undefined;

    const scope = scopeSql(p, "m", c.req.query("scope") ?? undefined);
    const { ids, total } = await messages.listMessageRefs(
      db,
      { q, unreadOnly, processingStatus, scope, mailboxId },
      limit,
      (page - 1) * limit,
    );
    const rows = await Promise.all(ids.map((id) => messages.getMessage(db, id)));
    const data = (
      await Promise.all(
        rows
          .filter((m): m is messages.MessageRow => !!m)
          .filter((m) => includeDeleted || !m.deleted_at)
          .map((m) => publicMessage(ctx, m.id, false)),
      )
    ).filter((m): m is Record<string, unknown> => !!m);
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

  app.get("/v1/messages/:id", auth, async (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!(await messages.messageVisible(dbx(ctx), id, scopeSql(p, "m")))) return apiError(404, "not_found", "Message not found");
    return c.json(await publicMessage(ctx, id, true));
  });

  app.post("/v1/messages/:id/read", auth, async (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    const db = dbx(ctx);
    if (!(await messages.messageVisible(db, id, scopeSql(p, "m")))) return apiError(404, "not_found", "Message not found");
    const unread = c.req.query("unread") === "1" || c.req.query("read") === "0";
    await messages.markRead(db, id, !unread);
    const m = (await messages.getMessage(db, id))!;
    return c.json({ object: "message", id, read: !!m.read_at, read_at: m.read_at });
  });

  /** Soft delete: stamps deleted_at; the row stays queryable and recoverable in the DB. */
  app.delete("/v1/messages/:id", auth, async (c) => {
    const p = c.get("principal");
    const id = c.req.param("id");
    const db = dbx(ctx);
    if (!(await messages.messageVisible(db, id, scopeSql(p, "m")))) return apiError(404, "not_found", "Message not found");
    const ok = await messages.softDelete(db, id);
    return c.json({ object: "message", id, deleted: ok, deleted_at: (await messages.getMessage(db, id))?.deleted_at ?? null });
  });

  return app;
}

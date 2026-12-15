import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError, requireScope, type AuthVars } from "../auth.js";
import { attachmentsFor, buildReceivedPayload } from "../inbound/payload.js";

/** Resend-compatible receiving API (`/emails/receiving/*`). Attachment `download_url` is valid for 1 hour here. */
export function receivingRoutes(ctx: Ctx): Hono<AuthVars> {
  const app = new Hono<AuthVars>();
  const auth = requireScope(ctx, "receive-read");
  const TTL = 3600;

  app.get("/emails/receiving", auth, (c) => {
    const limit = Math.min(Number(c.req.query("limit") ?? 20) || 20, 100);
    const rows = ctx.db.prepare("SELECT id, from_addr, to_json, subject, received_at, status FROM inbound ORDER BY received_at DESC LIMIT ?").all(limit + 1) as { id: string; from_addr: string; to_json: string; subject: string; received_at: string; status: string }[];
    return c.json({
      object: "list",
      has_more: rows.length > limit,
      data: rows.slice(0, limit).map((r) => ({ id: r.id, from: r.from_addr, to: JSON.parse(r.to_json), subject: r.subject, created_at: r.received_at, status: r.status })),
    });
  });

  app.get("/emails/receiving/:id", auth, async (c) => {
    const id = c.req.param("id");
    if (!ctx.db.prepare("SELECT 1 FROM inbound WHERE id = ?").get(id)) return apiError(404, "not_found", "Email not found");
    const p = await buildReceivedPayload(ctx, id);
    const row = ctx.db.prepare("SELECT s3_key FROM inbound WHERE id = ?").get(id) as { s3_key: string };
    return c.json({ object: "email", ...p.data, attachments: await attachmentsFor(ctx, id, TTL), raw: { download_url: await ctx.store.presignGet(row.s3_key, TTL) } });
  });

  app.get("/emails/receiving/:id/attachments", auth, async (c) => {
    const id = c.req.param("id");
    if (!ctx.db.prepare("SELECT 1 FROM inbound WHERE id = ?").get(id)) return apiError(404, "not_found", "Email not found");
    return c.json({ object: "list", data: await attachmentsFor(ctx, id, TTL) });
  });

  app.get("/emails/receiving/:id/attachments/:aid", auth, async (c) => {
    const found = (await attachmentsFor(ctx, c.req.param("id"), TTL)).find((a) => a.id === c.req.param("aid"));
    return found ? c.json({ object: "attachment", ...found }) : apiError(404, "not_found", "Attachment not found");
  });
  return app;
}

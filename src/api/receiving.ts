import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError, requireScope, type AuthVars } from "../auth.js";
import { attachmentsFor, buildReceivedPayload } from "../inbound/payload.js";
import { dbx } from "../store/repos/dbx.js";
import { messageVisible, receivingPage, messageS3Key } from "../store/repos/messages.js";

/** Resend-compatible receiving API (`/emails/receiving/*`). Attachment `download_url` is valid for 1 hour here. */
export function receivingRoutes(ctx: Ctx): Hono<AuthVars> {
  const app = new Hono<AuthVars>();
  const auth = requireScope(ctx, "receive-read");
  const TTL = 3600;
  const db = dbx(ctx);

  app.get("/emails/receiving", auth, async (c) => {
    const limit = Math.min(Number(c.req.query("limit") ?? 20) || 20, 100);
    const rows = await receivingPage(db, limit + 1);
    return c.json({
      object: "list",
      has_more: rows.length > limit,
      data: rows.slice(0, limit).map((r) => ({ id: r.id, from: r.from_addr, to: r.to, subject: r.subject, created_at: r.created_at, status: r.status })),
    });
  });

  app.get("/emails/receiving/:id", auth, async (c) => {
    const id = c.req.param("id");
    if (!(await messageVisible(db, id))) return apiError(404, "not_found", "Email not found");
    const p = await buildReceivedPayload(ctx, id);
    const s3Key = await messageS3Key(db, id);
    return c.json({ object: "email", ...p.data, attachments: await attachmentsFor(ctx, id, TTL), raw: { download_url: await ctx.store.presignGet(s3Key!, TTL) } });
  });

  app.get("/emails/receiving/:id/attachments", auth, async (c) => {
    const id = c.req.param("id");
    if (!(await messageVisible(db, id))) return apiError(404, "not_found", "Email not found");
    return c.json({ object: "list", data: await attachmentsFor(ctx, id, TTL) });
  });

  app.get("/emails/receiving/:id/attachments/:aid", auth, async (c) => {
    const found = (await attachmentsFor(ctx, c.req.param("id"), TTL)).find((a) => a.id === c.req.param("aid"));
    return found ? c.json({ object: "attachment", ...found }) : apiError(404, "not_found", "Attachment not found");
  });
  return app;
}

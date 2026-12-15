import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { requireScope, type AuthVars } from "../auth.js";
import { replay } from "../inbound/dispatch.js";
import { LocalStore } from "../inbound/store.js";
import { apiError } from "../auth.js";

export function adminRoutes(ctx: Ctx): Hono<AuthVars> {
  const app = new Hono<AuthVars>();
  const auth = requireScope(ctx, "admin");

  app.get("/admin/deliveries", auth, (c) => {
    const status = c.req.query("status");
    const rows = ctx.db.prepare(`SELECT * FROM deliveries ${status ? "WHERE status = ?" : ""} ORDER BY id DESC LIMIT 100`).all(...(status ? [status] : []));
    return c.json({ data: rows });
  });

  app.post("/admin/replay/:emailId", auth, (c) => c.json({ requeued: replay(ctx, c.req.param("emailId"), c.req.query("target")) }));

  // Dev-only download links for LocalStore (S3 uses presigned S3 URLs).
  app.get("/files/:key", async (c) => {
    if (!(ctx.store instanceof LocalStore)) return apiError(404, "not_found", "Not found");
    const key = decodeURIComponent(c.req.param("key"));
    if (!ctx.store.verify(key, Number(c.req.query("exp")), c.req.query("sig") ?? "")) return apiError(403, "forbidden", "Invalid or expired link");
    return new Response(new Uint8Array(await ctx.store.get(key)), { headers: { "content-type": "application/octet-stream" } });
  });
  return app;
}

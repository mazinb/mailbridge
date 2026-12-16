import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { requireScope, type AuthVars } from "../auth.js";
import { replay } from "../inbound/dispatch.js";
import { LocalStore } from "../inbound/store.js";
import { apiError } from "../auth.js";
import { injectRawMessage } from "../dev/inject.js";
import { dbx } from "../store/repos/dbx.js";
import { recentDeliveries } from "../store/repos/deliveries.js";

export function adminRoutes(ctx: Ctx): Hono<AuthVars> {
  const app = new Hono<AuthVars>();
  const auth = requireScope(ctx, "admin");

  app.get("/admin/deliveries", auth, async (c) => {
    const status = c.req.query("status");
    return c.json({ data: await recentDeliveries(dbx(ctx), status) });
  });

  app.post("/admin/replay/:emailId", auth, async (c) => c.json({ requeued: await replay(ctx, c.req.param("emailId"), c.req.query("target")) }));

  /** Dev injector: POST a raw .eml body; runs the normal inbound pipeline (no network). */
  app.post("/dev/inbound", auth, async (c) => {
    if (ctx.store instanceof LocalStore === false) return apiError(409, "not_available", "/dev/inbound requires inbound.store = local");
    const raw = Buffer.from(await c.req.arrayBuffer());
    if (raw.length === 0) return apiError(400, "empty_body", "POST the raw .eml as the request body");
    const res = await injectRawMessage(ctx, raw);
    return c.json({ object: "message", id: res.emailId, status: res.status, deliveries: res.deliveries });
  });

  // Dev-only download links for LocalStore (S3 uses presigned S3 URLs).
  app.get("/files/:key", async (c) => {
    if (!(ctx.store instanceof LocalStore)) return apiError(404, "not_found", "Not found");
    const key = decodeURIComponent(c.req.param("key"));
    if (!ctx.store.verify(key, Number(c.req.query("exp")), c.req.query("sig") ?? "")) return apiError(403, "forbidden", "Invalid or expired link");
    return new Response(new Uint8Array(await ctx.store.get(key)), { headers: { "content-type": "application/octet-stream" } });
  });
  return app;
}

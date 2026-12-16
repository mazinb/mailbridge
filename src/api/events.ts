import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Ctx } from "../context.js";
import { apiError, requireScope, type AuthVars } from "../auth.js";
import { dbx } from "../store/repos/dbx.js";
import { getEvent, listEvents } from "../store/repos/events.js";

/** Event log + live stream. Admin scope, like the other management routes. */
export function eventsRoutes(ctx: Ctx): Hono<AuthVars> {
  const app = new Hono<AuthVars>();
  const auth = requireScope(ctx, "admin");

  app.get("/v1/events", auth, async (c) => {
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 500);
    const data = await listEvents(dbx(ctx), {
      type: c.req.query("type") || undefined,
      since: c.req.query("since") || undefined,
      limit,
    });
    return c.json({ object: "list", has_more: data.length === limit, data });
  });

  // Live Server-Sent Events feed. Optional ?type= filter; ends when the client aborts.
  // Registered before `/v1/events/:id` so "stream" is not eaten as an id.
  app.get("/v1/events/stream", auth, (c) => {
    const type = c.req.query("type");
    return streamSSE(c, async (stream) => {
      const off = ctx.bus.on(type ? [type] : "*", async (event) => {
        await stream.writeSSE({ event: event.type, data: JSON.stringify(event), id: event.id });
      });
      try {
        // Abort resolves this when the client disconnects.
        await new Promise<void>((resolve) => {
          stream.onAbort(() => resolve());
          c.req.raw.signal.addEventListener("abort", () => resolve(), { once: true });
        });
      } finally {
        off();
      }
    });
  });

  app.get("/v1/events/:id", auth, async (c) => {
    const rec = await getEvent(dbx(ctx), c.req.param("id"));
    if (!rec) return apiError(404, "not_found", "Event not found");
    return c.json({ object: "event", ...rec });
  });
  return app;
}

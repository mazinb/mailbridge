import { Hono } from "hono";
import { streamSSE } from "hono/streaming";
import type { Ctx } from "../context.js";
import { apiError, requireScope, type AuthVars } from "../auth.js";
import { rowToRecord } from "../events/store.js";

/** Event log + live stream. Admin scope, like the other management routes. */
export function eventsRoutes(ctx: Ctx): Hono<AuthVars> {
  const app = new Hono<AuthVars>();
  const auth = requireScope(ctx, "admin");

  app.get("/v1/events", auth, (c) => {
    const type = c.req.query("type");
    const since = c.req.query("since");
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 500);
    const where: string[] = [];
    const params: (string | number)[] = [];
    if (type) {
      where.push("type = ?");
      params.push(type);
    }
    if (since) {
      where.push("ts >= ?");
      params.push(since);
    }
    const rows = ctx.db
      .prepare(`SELECT * FROM events ${where.length ? "WHERE " + where.join(" AND ") : ""} ORDER BY ts DESC, id DESC LIMIT ?`)
      .all(...params, limit) as unknown as Parameters<typeof rowToRecord>[0][];
    return c.json({ object: "list", has_more: rows.length === limit, data: rows.map(rowToRecord) });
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

  app.get("/v1/events/:id", auth, (c) => {
    const row = ctx.db.prepare("SELECT * FROM events WHERE id = ?").get(c.req.param("id")) as unknown as Parameters<typeof rowToRecord>[0] | undefined;
    if (!row) return apiError(404, "not_found", "Event not found");
    return c.json({ object: "event", ...rowToRecord(row) });
  });
  return app;
}

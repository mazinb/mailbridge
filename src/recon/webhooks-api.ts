import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { requirePrincipal, type PrincipalVars } from "./principal.js";
import { createWebhook, deleteWebhook, getWebhookView, listWebhookViews, sendTest, updateWebhook, WebhookError } from "./webhooks.js";

const err = (e: unknown) => (e instanceof WebhookError ? apiError(e.status, e.code, e.message) : apiError(500, "application_error", "Internal error"));
const body = async (c: { req: { json(): Promise<unknown> } }) => {
  try {
    return ((await c.req.json()) ?? {}) as Record<string, unknown>;
  } catch {
    return {};
  }
};

/** Per-user webhooks (RECON.md §3, T13). The create response is the only place the whsec_ secret appears. */
export function webhooksApiRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();
  const auth = requirePrincipal(ctx);

  app.get("/v1/webhooks", auth, async (c) => c.json({ data: await listWebhookViews(ctx, c.get("principal")) }));

  app.post("/v1/webhooks", auth, async (c) => {
    try {
      return c.json(await createWebhook(ctx, c.get("principal"), await body(c)), 201);
    } catch (e) {
      return err(e);
    }
  });

  app.get("/v1/webhooks/:id", auth, async (c) => {
    try {
      return c.json(await getWebhookView(ctx, c.get("principal"), c.req.param("id")));
    } catch (e) {
      return err(e);
    }
  });

  app.patch("/v1/webhooks/:id", auth, async (c) => {
    try {
      return c.json(await updateWebhook(ctx, c.get("principal"), c.req.param("id"), await body(c)));
    } catch (e) {
      return err(e);
    }
  });

  app.delete("/v1/webhooks/:id", auth, async (c) => {
    try {
      const ok = await deleteWebhook(ctx, c.get("principal"), c.req.param("id"));
      return ok ? c.json({ ok: true, id: c.req.param("id") }) : apiError(404, "not_found", "webhook not found");
    } catch (e) {
      return err(e);
    }
  });

  app.post("/v1/webhooks/:id/test", auth, async (c) => {
    try {
      return c.json(await sendTest(ctx, c.get("principal"), c.req.param("id")));
    } catch (e) {
      return err(e);
    }
  });

  return app;
}

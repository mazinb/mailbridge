import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError, requireScope, type AuthVars } from "../auth.js";
import type { EventRecord } from "../events/bus.js";
import { isKnownEvent } from "../events/store.js";

/** Admin API: list workflows, dry-run test against a sample event, inspect runs. */
export function workflowRoutes(ctx: Ctx): Hono<AuthVars> {
  const app = new Hono<AuthVars>();
  const auth = requireScope(ctx, "admin");
  const engine = () => ctx.workflows;

  app.get("/v1/workflows", auth, (c) => {
    const eng = engine();
    if (!eng) return apiError(503, "workflows_not_loaded", "Workflow engine is not loaded");
    return c.json({
      object: "list",
      data: eng.list().map((w) => ({ name: w.name, enabled: w.enabled, on: w.on, when: w.when, actions: w.actions.map((a) => a.type) })),
    });
  });

  app.post("/v1/workflows/:name/test", auth, async (c) => {
    const eng = engine();
    if (!eng) return apiError(503, "workflows_not_loaded", "Workflow engine is not loaded");
    const wf = eng.get(c.req.param("name"));
    if (!wf) return apiError(404, "not_found", "Workflow not found");
    const body = (await c.req.json().catch(() => null)) as Partial<EventRecord> | null;
    if (!body?.type) return apiError(400, "invalid_event", "Body must be an event: { type, email_id?, source?, subject?, data? }");
    if (!isKnownEvent(body.type)) return apiError(422, "unknown_event_type", `"${body.type}" is not a known event type`);
    const event: EventRecord = {
      id: body.id ?? "evt_test",
      type: body.type,
      ts: body.ts ?? new Date().toISOString(),
      email_id: body.email_id ?? null,
      source: body.source ?? "test",
      subject: body.subject ?? null,
      data: body.data ?? {},
    };
    const [outcome] = await eng.handle(event, true);
    return c.json({ workflow: wf.name, matched: outcome!.matched, dry_run: true, results: outcome!.results });
  });

  app.get("/v1/workflow-runs", auth, async (c) => {
    const eng = engine();
    if (!eng) return apiError(503, "workflows_not_loaded", "Workflow engine is not loaded");
    const workflow = c.req.query("workflow");
    const limit = Number(c.req.query("limit") ?? 50) || 50;
    return c.json({ object: "list", data: await eng.runs(workflow, limit) });
  });
  return app;
}

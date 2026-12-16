import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { requirePrincipal, type PrincipalVars } from "./principal.js";
import { dbx } from "../store/repos/dbx.js";
import {
  derivedAttachmentFile,
  derivedAttachmentsForEmail,
  listRuleRuns,
  mailboxOwnedBy,
  ruleRunOutcomesForEmail,
} from "../store/repos/rules.js";
import { createRule, deleteRule, getRule, listRules, RuleError, updateRule } from "./rules.js";
import { createSecret, deleteSecret, listSecrets, secretsKey } from "./secrets.js";
import { ensureRulesSchema } from "./rules-schema.js";
import { runRulesForEmail } from "./rule-runner.js";
import { messageVisible } from "./scope.js";

const err = (e: unknown) => e instanceof RuleError ? apiError(e.status, e.code, e.message) : apiError(500, "application_error", "Internal error");
const body = async (c: { req: { json(): Promise<unknown> } }) => { try { return ((await c.req.json()) ?? {}) as Record<string, unknown>; } catch { return {}; } };

export function rulesApiRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();
  const auth = requirePrincipal(ctx);

  app.get("/v1/rules", auth, async (c) => {
    const p = c.get("principal");
    const mb = c.req.query("mailbox_id");
    if (mb && !(p.kind === "system" || p.isAdmin)) {
      const own = await mailboxOwnedBy(dbx(ctx), mb, p.userId ?? "");
      if (!own) return apiError(404, "not_found", "mailbox not found");
    }
    return c.json({ data: await listRules(ctx, p, mb) });
  });
  app.post("/v1/rules", auth, async (c) => {
    try { return c.json(await createRule(ctx, c.get("principal"), await body(c)), 201); } catch (e) { return err(e); }
  });
  app.get("/v1/rules/:id", auth, async (c) => {
    const r = await getRule(ctx, c.get("principal"), c.req.param("id"));
    return r ? c.json(r) : apiError(404, "not_found", "rule not found");
  });
  app.patch("/v1/rules/:id", auth, async (c) => {
    try {
      const r = await updateRule(ctx, c.get("principal"), c.req.param("id"), await body(c));
      return r ? c.json(r) : apiError(404, "not_found", "rule not found");
    } catch (e) { return err(e); }
  });
  app.delete("/v1/rules/:id", auth, async (c) => {
    const ok = await deleteRule(ctx, c.get("principal"), c.req.param("id"));
    return ok ? c.json({ ok: true, id: c.req.param("id") }) : apiError(404, "not_found", "rule not found");
  });
  app.post("/v1/rules/:id/test", auth, async (c) => {
    const p = c.get("principal");
    const r = await getRule(ctx, p, c.req.param("id"));
    if (!r) return apiError(404, "not_found", "rule not found");
    const b = await body(c);
    const emailId = String(b.message_id ?? "");
    if (!emailId || !(await messageVisible(ctx, p, emailId))) return apiError(404, "not_found", "message not found");
    const n = await runRulesForEmail(ctx, emailId);
    const runs = await ruleRunOutcomesForEmail(dbx(ctx), emailId, 20);
    return c.json({ ran: n, runs });
  });

  app.get("/v1/rule-runs", auth, async (c) => {
    await ensureRulesSchema(ctx);
    const p = c.get("principal");
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 200);
    const rows = await listRuleRuns(dbx(ctx), {
      user_id: p.kind === "system" || p.isAdmin ? undefined : p.userId ?? "",
      email_id: c.req.query("email_id"),
      rule_id: c.req.query("rule_id"),
      limit,
    });
    return c.json({ data: rows });
  });

  app.get("/v1/secrets", auth, async (c) => {
    const p = c.get("principal");
    const all = (p.kind === "system" || p.isAdmin) && c.req.query("all") === "1";
    if (p.kind !== "user" && !all) return c.json({ data: await listSecrets(ctx, null) });
    return c.json({ data: await listSecrets(ctx, all ? null : p.userId ?? "") , secrets_enabled: !!secretsKey(ctx) });
  });
  app.post("/v1/secrets", auth, async (c) => {
    const p = c.get("principal");
    if (p.kind !== "user" || !p.userId) return apiError(403, "user_required", "secrets belong to a user");
    if (!secretsKey(ctx)) return apiError(503, "secrets_disabled", "MAILBRIDGE_SECRETS_KEY is not configured");
    const b = await body(c);
    const name = typeof b.name === "string" ? b.name.trim().slice(0, 80) : "";
    const value = typeof b.value === "string" ? b.value : "";
    if (!name || !value) return apiError(422, "invalid_secret", "name and value are required");
    const kind = b.kind === "generic" ? "generic" : "pdf_password";
    return c.json(await createSecret(ctx, p.userId, name, value, kind), 201);
  });
  app.delete("/v1/secrets/:id", auth, async (c) => {
    const p = c.get("principal");
    const ok = await deleteSecret(ctx, p.kind === "system" || p.isAdmin ? null : p.userId ?? "", c.req.param("id"));
    return ok ? c.json({ ok: true }) : apiError(404, "not_found", "secret not found");
  });

  // Unlocked PDF copies produced by pdf_unlock actions.
  app.get("/v1/messages/:id/derived", auth, async (c) => {
    await ensureRulesSchema(ctx);
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!(await messageVisible(ctx, p, id))) return apiError(404, "not_found", "message not found");
    const rows = await derivedAttachmentsForEmail(dbx(ctx), id);
    return c.json({ data: rows });
  });
  app.get("/v1/messages/:id/derived/:did", auth, async (c) => {
    await ensureRulesSchema(ctx);
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!(await messageVisible(ctx, p, id))) return apiError(404, "not_found", "message not found");
    const row = await derivedAttachmentFile(dbx(ctx), c.req.param("did"), id);
    if (!row) return apiError(404, "not_found", "file not found");
    const bytes = await ctx.store.get(row.object_key);
    return new Response(new Uint8Array(bytes), { headers: { "content-type": row.content_type, "content-disposition": 'attachment; filename="' + row.filename.replace(/"/g, "") + '"' } });
  });
  return app;
}

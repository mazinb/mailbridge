import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { requirePrincipal, type PrincipalVars } from "./principal.js";
import { dbx } from "../store/repos/dbx.js";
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
      const own = await dbx(ctx).one("SELECT 1 AS x FROM mailboxes WHERE id = $1 AND user_id = $2", [mb, p.userId ?? ""]);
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
    if (!emailId || !messageVisible(ctx, p, emailId)) return apiError(404, "not_found", "message not found");
    const n = await runRulesForEmail(ctx, emailId);
    const runs = await dbx(ctx).query("SELECT rule_id, action, status, detail, ts FROM rule_runs WHERE email_id = $1 ORDER BY id DESC LIMIT 20", [emailId]);
    return c.json({ ran: n, runs });
  });

  app.get("/v1/rule-runs", auth, async (c) => {
    await ensureRulesSchema(ctx);
    const p = c.get("principal");
    const where: string[] = [];
    const params: unknown[] = [];
    if (!(p.kind === "system" || p.isAdmin)) { params.push(p.userId ?? ""); where.push("rr.user_id = $" + params.length); }
    for (const [q, col] of [["email_id", "rr.email_id"], ["rule_id", "rr.rule_id"]] as const) {
      const v = c.req.query(q);
      if (v) { params.push(v); where.push(col + " = $" + params.length); }
    }
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 200);
    const rows = await dbx(ctx).query(
      "SELECT rr.id, rr.rule_id, r.name AS rule_name, rr.user_id, rr.email_id, m.subject, rr.action, rr.status, rr.detail, rr.ts FROM rule_runs rr LEFT JOIN rules r ON r.id = rr.rule_id LEFT JOIN inbound m ON m.id = rr.email_id" +
      (where.length ? " WHERE " + where.join(" AND ") : "") + " ORDER BY rr.id DESC LIMIT " + limit, params);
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
    if (!messageVisible(ctx, p, id)) return apiError(404, "not_found", "message not found");
    const rows = await dbx(ctx).query("SELECT id, source_attachment_id, filename, content_type, size, sha256, kind, created_at FROM derived_attachments WHERE email_id = $1 ORDER BY created_at", [id]);
    return c.json({ data: rows });
  });
  app.get("/v1/messages/:id/derived/:did", auth, async (c) => {
    await ensureRulesSchema(ctx);
    const p = c.get("principal");
    const id = c.req.param("id");
    if (!messageVisible(ctx, p, id)) return apiError(404, "not_found", "message not found");
    const row = (await dbx(ctx).one("SELECT filename, content_type, object_key FROM derived_attachments WHERE id = $1 AND email_id = $2", [c.req.param("did"), id])) as
      | { filename: string; content_type: string; object_key: string } | undefined;
    if (!row) return apiError(404, "not_found", "file not found");
    const bytes = await ctx.store.get(row.object_key);
    return new Response(new Uint8Array(bytes), { headers: { "content-type": row.content_type, "content-disposition": 'attachment; filename="' + row.filename.replace(/"/g, "") + '"' } });
  });
  return app;
}

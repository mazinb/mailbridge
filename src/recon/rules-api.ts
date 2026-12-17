import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { requirePrincipal, type PrincipalVars } from "./principal.js";
import { dbx } from "../store/repos/dbx.js";
import { orgIdsForUser } from "../store/repos/orgs.js";
import {
  derivedAttachmentFile,
  derivedAttachmentsForEmail,
  listRuleRuns,
  mailboxOwnedBy,
  ruleRunOutcomesForEmail,
} from "../store/repos/rules.js";
import { listAuditLog, listRuleRevisions } from "../store/repos/revisions.js";
import { createRule, deleteRule, getRule, getRuleIncludingDeleted, listRules, RuleError, updateRule, validateRuleInput, type Rule } from "./rules.js";
import { createSecret, deleteSecret, listSecrets, secretsKey } from "./secrets.js";
import { ensureRulesSchema } from "./rules-schema.js";
import { dryRunRule } from "./rule-dryrun.js";
import { isRerunSource, rerunRulesForMessage } from "./rerun.js";
import { messageVisible, scopeSql } from "./scope.js";
import { recentMessageIds } from "../store/repos/messages.js";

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

  // TRUE dry run of ONE saved rule against one message: evaluates match +
  // simulated action outcomes, writes nothing (no rule_runs, no tags, no
  // deliveries, no derived files, no processing_status change, no sends).
  app.post("/v1/rules/:id/test", auth, async (c) => {
    const p = c.get("principal");
    const r = await getRule(ctx, p, c.req.param("id"));
    if (!r) return apiError(404, "not_found", "rule not found");
    const b = await body(c);
    const emailId = String(b.message_id ?? "");
    if (!emailId || !(await messageVisible(ctx, p, emailId))) return apiError(404, "not_found", "message not found");
    const res = await dryRunRule(ctx, r, emailId);
    if (!res) return apiError(404, "not_found", "message not found");
    return c.json({ dry_run: true, rule_id: r.id, message_id: emailId, ...res });
  });

  // Dry-run an UNSAVED rule body (validated, not stored) against explicit
  // message_ids or, by default, the caller's 50 most recent visible messages.
  // The AI preview (P4) builds on this endpoint.
  app.post("/v1/rules/dry-run", auth, async (c) => {
    try {
      const p = c.get("principal");
      if (p.kind !== "user" || !p.userId) return apiError(403, "user_required", "rules belong to a user; sign in as a user");
      const b = await body(c);
      const ruleBody = b.rule;
      if (!ruleBody || typeof ruleBody !== "object" || Array.isArray(ruleBody)) return apiError(422, "invalid_rule", "body.rule must be a rule object");
      const v = await validateRuleInput(ctx, p.userId, ruleBody as Record<string, unknown>);
      const now = new Date().toISOString();
      const rule: Rule = {
        id: "dryrun",
        user_id: p.userId,
        org_id: null,
        mailbox_id: v.mailbox_id ?? null,
        name: v.name!,
        enabled: true,
        version: 1,
        priority: v.priority ?? 100,
        trigger: "email.received",
        match: (v.match ?? {}) as Rule["match"],
        actions: (v.actions ?? []) as unknown as Rule["actions"],
        created_at: now,
        updated_at: now,
      };
      let ids: string[];
      if (Array.isArray(b.message_ids)) {
        ids = [...new Set(b.message_ids.map((x: unknown) => String(x)))];
        for (const id of ids) {
          if (!(await messageVisible(ctx, p, id))) return apiError(404, "not_found", "message not found: " + id);
        }
      } else {
        const limit = Math.min(Math.max(Math.trunc(Number(b.limit ?? 50)) || 50, 1), 200);
        ids = await recentMessageIds(dbx(ctx), scopeSql(p), limit);
      }
      const results: Record<string, unknown>[] = [];
      let matched = 0;
      for (const id of ids) {
        const r = await dryRunRule(ctx, rule, id);
        if (!r) continue;
        if (r.matched) matched++;
        const subj = (await dbx(ctx).one("SELECT subject FROM inbound WHERE id = $1", [id]))?.subject ?? null;
        results.push({ message_id: id, subject: subj, ...r });
      }
      return c.json({ dry_run: true, checked: results.length, matched, results });
    } catch (e) { return err(e); }
  });

  // Revision history of one rule (newest first), behind the shared rule visibility.
  app.get("/v1/rules/:id/revisions", auth, async (c) => {
    await ensureRulesSchema(ctx);
    const r = await getRuleIncludingDeleted(ctx, c.get("principal"), c.req.param("id"));
    if (!r) return apiError(404, "not_found", "rule not found");
    const limit = Math.min(Number(c.req.query("limit") ?? 100) || 100, 500);
    return c.json({ data: await listRuleRevisions(dbx(ctx), r.id, limit) });
  });

  // Org-scoped audit log; admins/system see every org, users their own orgs.
  app.get("/v1/audit", auth, async (c) => {
    await ensureRulesSchema(ctx);
    const p = c.get("principal");
    const limit = Math.min(Number(c.req.query("limit") ?? 50) || 50, 200);
    const targetId = c.req.query("target_id");
    const orgIds = p.kind === "system" || p.isAdmin ? undefined : await orgIdsForUser(dbx(ctx), p.userId ?? "");
    return c.json({ data: await listAuditLog(dbx(ctx), { org_ids: orgIds, target_id: targetId, limit }) });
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

  // P3.6: re-run the caller's enabled rules on one message, for real, idempotently
  // (body source api|ui|ios tags the audit row; default api).
  app.post("/v1/messages/:id/rerun-rules", auth, async (c) => {
    const p = c.get("principal");
    const b = await body(c);
    const src: unknown = b.source ?? "api";
    if (!isRerunSource(src)) return apiError(422, "invalid_source", "source must be api, ui or ios");
    const res = await rerunRulesForMessage(ctx, p, c.req.param("id"), src);
    return res ? c.json({ ok: true, ...res }) : apiError(404, "not_found", "message not found");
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

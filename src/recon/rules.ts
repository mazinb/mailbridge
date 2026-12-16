import { randomBytes } from "node:crypto";
import type { Ctx } from "../context.js";
import { dbx } from "../store/repos/dbx.js";
import type { Principal } from "./principal.js";
import { ensureRulesSchema } from "./rules-schema.js";
import { secretOwnedBy } from "./secrets.js";

export interface RuleMatch { from?: string; subject_contains?: string; has_attachment?: boolean; has_pdf?: boolean }
export type RuleAction =
  | { type: "pdf_unlock"; secret_id: string }
  | { type: "parse"; parser?: string }
  | { type: "webhook"; url: string }
  | { type: "forward"; to: string }
  | { type: "label"; tag: string };
export interface Rule {
  id: string; user_id: string; mailbox_id: string | null; name: string; enabled: boolean; priority: number;
  trigger: string; match: RuleMatch; actions: RuleAction[]; created_at: string; updated_at: string;
}
export class RuleError extends Error { constructor(public status: number, public code: string, msg: string) { super(msg); } }

const ACTION_TYPES = new Set(["pdf_unlock", "parse", "webhook", "forward", "label"]);
const isAdmin = (p: Principal) => p.kind === "system" || p.isAdmin;

function rowToRule(r: Record<string, unknown>): Rule {
  const j = (v: unknown, d: unknown) => { try { return typeof v === "string" ? JSON.parse(v) : (v ?? d); } catch { return d; } };
  return {
    id: String(r.id), user_id: String(r.user_id), mailbox_id: (r.mailbox_id as string | null) ?? null, name: String(r.name),
    enabled: Boolean(Number(r.enabled)), priority: Number(r.priority), trigger: String(r.trigger),
    match: j(r.match_json, {}) as RuleMatch, actions: j(r.actions_json, []) as RuleAction[],
    created_at: String(r.created_at), updated_at: String(r.updated_at),
  };
}

async function mailboxOwner(ctx: Ctx, mailboxId: string): Promise<string | undefined> {
  const r = await dbx(ctx).one("SELECT user_id FROM mailboxes WHERE id = $1 AND released_at IS NULL", [mailboxId]);
  return r ? String(r.user_id) : undefined;
}

export async function validateRuleInput(ctx: Ctx, ownerId: string, body: Record<string, unknown>, partial = false): Promise<{
  name?: string; mailbox_id?: string | null; enabled?: boolean; priority?: number; match?: RuleMatch; actions?: RuleAction[];
}> {
  const out: Record<string, unknown> = {};
  if (body.name !== undefined || !partial) {
    const n = typeof body.name === "string" ? body.name.trim() : "";
    if (!n || n.length > 80) throw new RuleError(422, "invalid_name", "name is required (max 80 chars)");
    out.name = n;
  }
  if (body.mailbox_id !== undefined) {
    if (body.mailbox_id === null || body.mailbox_id === "") out.mailbox_id = null;
    else {
      const owner = await mailboxOwner(ctx, String(body.mailbox_id));
      if (!owner || owner !== ownerId) throw new RuleError(422, "invalid_mailbox", "mailbox_id must be one of the owner's active mailboxes");
      out.mailbox_id = String(body.mailbox_id);
    }
  }
  if (body.enabled !== undefined) out.enabled = Boolean(body.enabled);
  if (body.priority !== undefined) {
    const p = Number(body.priority);
    if (!Number.isFinite(p)) throw new RuleError(422, "invalid_priority", "priority must be a number");
    out.priority = Math.trunc(p);
  }
  if (body.match !== undefined) {
    const m = (body.match ?? {}) as Record<string, unknown>;
    const mm: RuleMatch = {};
    if (m.from) mm.from = String(m.from).trim().toLowerCase().slice(0, 200);
    if (m.subject_contains) mm.subject_contains = String(m.subject_contains).trim().slice(0, 200);
    if (m.has_attachment !== undefined) mm.has_attachment = Boolean(m.has_attachment);
    if (m.has_pdf !== undefined) mm.has_pdf = Boolean(m.has_pdf);
    out.match = mm;
  }
  if (body.actions !== undefined || !partial) {
    const arr = Array.isArray(body.actions) ? body.actions : [];
    if (arr.length === 0) throw new RuleError(422, "invalid_actions", "at least one action is required");
    if (arr.length > 10) throw new RuleError(422, "invalid_actions", "at most 10 actions");
    const acts: RuleAction[] = [];
    for (const raw of arr as Record<string, unknown>[]) {
      const t = String(raw?.type ?? "");
      if (!ACTION_TYPES.has(t)) throw new RuleError(422, "invalid_action", "unknown action type " + t);
      if (t === "pdf_unlock") {
        const sid = String(raw.secret_id ?? "");
        if (!sid || !(await secretOwnedBy(ctx, ownerId, sid))) throw new RuleError(422, "invalid_secret", "pdf_unlock needs a secret_id owned by you");
        acts.push({ type: "pdf_unlock", secret_id: sid });
      } else if (t === "webhook") {
        const url = String(raw.url ?? "");
        if (!/^https?:\/\//i.test(url)) throw new RuleError(422, "invalid_url", "webhook url must be http(s)");
        acts.push({ type: "webhook", url });
      } else if (t === "forward") {
        const to = String(raw.to ?? "").trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) throw new RuleError(422, "invalid_recipient", "forward needs a valid 'to' address");
        acts.push({ type: "forward", to });
      } else if (t === "label") {
        const tag = String(raw.tag ?? "").trim().slice(0, 40);
        if (!tag) throw new RuleError(422, "invalid_tag", "label needs a tag");
        acts.push({ type: "label", tag });
      } else acts.push({ type: "parse", parser: raw.parser ? String(raw.parser).slice(0, 40) : undefined });
    }
    out.actions = acts;
  }
  return out as never;
}

export async function listRules(ctx: Ctx, p: Principal, mailboxId?: string): Promise<Rule[]> {
  await ensureRulesSchema(ctx);
  const where: string[] = ["deleted_at IS NULL"];
  const params: unknown[] = [];
  if (!(isAdmin(p) && p.kind === "system") && !(isAdmin(p) && !mailboxId)) {
    // non-admin: own rules only
  }
  if (!isAdmin(p)) { params.push(p.userId ?? ""); where.push("user_id = $" + params.length); }
  if (mailboxId) { params.push(mailboxId); where.push("(mailbox_id = $" + params.length + " OR mailbox_id IS NULL)"); }
  const rows = await dbx(ctx).query("SELECT * FROM rules WHERE " + where.join(" AND ") + " ORDER BY priority ASC, created_at ASC", params);
  return rows.map(rowToRule);
}

export async function getRule(ctx: Ctx, p: Principal, id: string): Promise<Rule | undefined> {
  await ensureRulesSchema(ctx);
  const r = await dbx(ctx).one("SELECT * FROM rules WHERE id = $1 AND deleted_at IS NULL", [id]);
  if (!r) return undefined;
  const rule = rowToRule(r);
  if (!isAdmin(p) && rule.user_id !== p.userId) return undefined;
  return rule;
}

export async function createRule(ctx: Ctx, p: Principal, body: Record<string, unknown>): Promise<Rule> {
  await ensureRulesSchema(ctx);
  if (p.kind !== "user" || !p.userId) throw new RuleError(403, "user_required", "rules belong to a user; sign in as a user");
  const v = await validateRuleInput(ctx, p.userId, body);
  const id = "rul_" + randomBytes(8).toString("hex");
  const now = new Date().toISOString();
  await dbx(ctx).query(
    "INSERT INTO rules (id, user_id, mailbox_id, name, enabled, priority, trigger, match_json, actions_json, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
    [id, p.userId, v.mailbox_id ?? null, v.name, v.enabled === false ? 0 : 1, v.priority ?? 100, "email.received", JSON.stringify(v.match ?? {}), JSON.stringify(v.actions ?? []), now, now],
  );
  return (await getRule(ctx, p, id))!;
}

export async function updateRule(ctx: Ctx, p: Principal, id: string, body: Record<string, unknown>): Promise<Rule | undefined> {
  const cur = await getRule(ctx, p, id);
  if (!cur) return undefined;
  const v = await validateRuleInput(ctx, cur.user_id, body, true);
  const now = new Date().toISOString();
  await dbx(ctx).query(
    "UPDATE rules SET name=$1, mailbox_id=$2, enabled=$3, priority=$4, match_json=$5, actions_json=$6, updated_at=$7 WHERE id=$8",
    [v.name ?? cur.name, v.mailbox_id === undefined ? cur.mailbox_id : v.mailbox_id, (v.enabled ?? cur.enabled) ? 1 : 0, v.priority ?? cur.priority,
      JSON.stringify(v.match ?? cur.match), JSON.stringify(v.actions ?? cur.actions), now, id],
  );
  return getRule(ctx, p, id);
}

export async function deleteRule(ctx: Ctx, p: Principal, id: string): Promise<boolean> {
  const cur = await getRule(ctx, p, id);
  if (!cur) return false;
  await dbx(ctx).query("UPDATE rules SET deleted_at = $1, enabled = 0 WHERE id = $2", [new Date().toISOString(), id]);
  return true;
}

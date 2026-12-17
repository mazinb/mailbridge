import { randomBytes } from "node:crypto";
import type { Ctx } from "../context.js";
import { dbx } from "../store/repos/dbx.js";
import { ensurePersonalOrg, orgIdsForUser } from "../store/repos/orgs.js";
import {
  getRuleByIdAny,
  getRuleById as getRuleRow,
  insertRule,
  listRules as listRuleRows,
  mailboxOwnerId,
  softDeleteRule,
  updateRule as updateRuleRow,
  type RuleRecord,
} from "../store/repos/rules.js";
import { insertAuditLog, insertRuleRevision, type RuleAuditAction, type RuleAuditSource } from "../store/repos/revisions.js";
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
  id: string; user_id: string; org_id: string | null; mailbox_id: string | null; name: string; enabled: boolean;
  /** Bumped on every mutation; send base_version on PATCH for an optimistic lock. */
  version: number; priority: number;
  trigger: string; match: RuleMatch; actions: RuleAction[]; created_at: string; updated_at: string;
}
export class RuleError extends Error { constructor(public status: number, public code: string, msg: string) { super(msg); } }

const ACTION_TYPES = new Set(["pdf_unlock", "parse", "webhook", "forward", "label"]);
const isAdmin = (p: Principal) => p.kind === "system" || p.isAdmin;

/** The authenticated principal as audit actor: user id, or the system principal. (hermes arrives in P4.) */
export const actorOf = (p: Principal): { actor_type: "user" | "system"; actor_id: string } =>
  p.kind === "user" && p.userId ? { actor_type: "user", actor_id: p.userId } : { actor_type: "system", actor_id: "system" };

/** Audit source for a service-layer mutation: the UI toggle path sends enabled-only patches;
 * explicit callers (workflow canvas) may pass a trusted revision_source. */
const AUDIT_SOURCES: readonly string[] = ["form", "api", "toggle", "canvas", "ai_proposal", "system"];
const sourceFor = (body: Record<string, unknown>, fallback: RuleAuditSource): RuleAuditSource => {
  if (typeof body.revision_source === "string" && AUDIT_SOURCES.includes(body.revision_source)) return body.revision_source as RuleAuditSource;
  const keys = Object.keys(body).filter((k) => k !== "base_version" && k !== "revision_source");
  return keys.length === 1 && keys[0] === "enabled" ? "toggle" : fallback;
};

/** Field-level before/after for the changed keys only. */
function diffFields(before: Record<string, unknown>, after: Record<string, unknown>): Record<string, { before: unknown; after: unknown }> {
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  for (const k of Object.keys(after)) {
    if (JSON.stringify(before[k]) !== JSON.stringify(after[k])) diff[k] = { before: before[k] ?? null, after: after[k] ?? null };
  }
  return diff;
}

/** Domain view of a repo row: match/actions typed, everything else identical. */
function rowToRule(r: RuleRecord): Rule {
  return { ...r, match: r.match as RuleMatch, actions: r.actions as unknown as RuleAction[] };
}

async function mailboxOwner(ctx: Ctx, mailboxId: string): Promise<string | undefined> {
  return mailboxOwnerId(dbx(ctx), mailboxId);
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
  // non-admin principals are scoped to their own rules plus rules shared into an
  // org they belong to (P1; the 1:1 personal-org backfill keeps the old
  // per-user visibility); admins see all (or, with a mailbox filter, that
  // mailbox's rules plus unbound ones).
  const userId = !isAdmin(p) ? (p.userId ?? "") : undefined;
  const rows = await listRuleRows(dbx(ctx), { user_id: userId, mailbox_id: mailboxId });
  return rows.map(rowToRule);
}

/** Own rules OR rules in an org the caller belongs to; admins see everything. */
async function ruleVisible(ctx: Ctx, rule: Rule, p: Principal): Promise<boolean> {
  if (isAdmin(p)) return true;
  if (rule.user_id === p.userId) return true;
  if (!rule.org_id || !p.userId) return false;
  return (await orgIdsForUser(dbx(ctx), p.userId)).includes(rule.org_id);
}

export async function getRule(ctx: Ctx, p: Principal, id: string): Promise<Rule | undefined> {
  await ensureRulesSchema(ctx);
  const r = await getRuleRow(dbx(ctx), id);
  if (!r) return undefined;
  const rule = rowToRule(r);
  return (await ruleVisible(ctx, rule, p)) ? rule : undefined;
}

export async function createRule(ctx: Ctx, p: Principal, body: Record<string, unknown>, opts?: { proposalId?: string }): Promise<Rule> {
  await ensureRulesSchema(ctx);
  if (p.kind !== "user" || !p.userId) throw new RuleError(403, "user_required", "rules belong to a user; sign in as a user");
  const v = await validateRuleInput(ctx, p.userId, body);
  const id = "rul_" + randomBytes(8).toString("hex");
  const now = new Date().toISOString();
    const orgId = await ensurePersonalOrg(dbx(ctx), p.userId, p.email);
  await insertRule(dbx(ctx), {
    id,
    user_id: p.userId,
    org_id: orgId,
    mailbox_id: v.mailbox_id ?? null,
    name: v.name!,
    enabled: v.enabled !== false,
    priority: v.priority ?? 100,
    trigger: "email.received",
    match: (v.match ?? {}) as Record<string, unknown>,
    actions: (v.actions ?? []) as unknown as Record<string, unknown>[],
    created_at: now,
    updated_at: now,
  });
  const rule = (await getRule(ctx, p, id))!;
  await recordRevision(ctx, p, rule, "rule.create", sourceFor(body, "api"), null, opts?.proposalId);
  return rule;
}

/** Like getRule, but also resolves soft-deleted rules (revision/audit history). */
export async function getRuleIncludingDeleted(ctx: Ctx, p: Principal, id: string): Promise<Rule | undefined> {
  await ensureRulesSchema(ctx);
  const r = await getRuleByIdAny(dbx(ctx), id);
  if (!r) return undefined;
  const rule = rowToRule(r);
  return (await ruleVisible(ctx, rule, p)) ? rule : undefined;
}

export async function updateRule(ctx: Ctx, p: Principal, id: string, body: Record<string, unknown>, opts?: { proposalId?: string }): Promise<Rule | undefined> {
  const cur = await getRule(ctx, p, id);
  if (!cur) return undefined;
  const baseVersion = body.base_version;
    if (baseVersion !== undefined && Number(baseVersion) !== cur.version) {
    throw new RuleError(409, "version_conflict", `version changed: expected ${baseVersion}, current ${cur.version}`);
  }
  const v = await validateRuleInput(ctx, cur.user_id, body, true);
  const next = {
    name: v.name ?? cur.name,
    mailbox_id: v.mailbox_id === undefined ? cur.mailbox_id : v.mailbox_id,
    enabled: v.enabled ?? cur.enabled,
    priority: v.priority ?? cur.priority,
    match: (v.match ?? cur.match) as Record<string, unknown>,
    actions: (v.actions ?? cur.actions) as unknown as Record<string, unknown>[],
    updated_at: new Date().toISOString(),
  };
  const newVersion = await updateRuleRow(dbx(ctx), id, next, baseVersion === undefined ? undefined : Number(baseVersion));
  if (newVersion === undefined) throw new RuleError(409, "version_conflict", "version changed concurrently; retry with the current version");
  const updated = (await getRule(ctx, p, id))!;
  const onlyToggle =
    v.enabled !== undefined &&
    v.enabled !== cur.enabled &&
    v.name === undefined &&
    v.mailbox_id === undefined &&
    v.priority === undefined &&
    v.match === undefined &&
    v.actions === undefined;
  const action: RuleAuditAction = onlyToggle ? (updated.enabled ? "rule.enable" : "rule.disable") : "rule.update";
  await recordRevision(ctx, p, updated, action, sourceFor(body, "api"), diffFields(cur as unknown as Record<string, unknown>, updated as unknown as Record<string, unknown>), opts?.proposalId);
  return updated;
}

export async function deleteRule(ctx: Ctx, p: Principal, id: string): Promise<boolean> {
  const cur = await getRule(ctx, p, id);
  if (!cur) return false;
  const now = new Date().toISOString();
  const newVersion = await softDeleteRule(dbx(ctx), id, now);
  const deletedState = { ...cur, enabled: false, deleted_at: now, version: newVersion ?? cur.version + 1 } as unknown as Record<string, unknown>;
  await recordRevision(ctx, p, deletedState as never, "rule.delete", "api", diffFields(cur as unknown as Record<string, unknown>, deletedState));
  return true;
}

/** One rule_revisions row + one audit_log row per mutation, actor-stamped, org-scoped. */
async function recordRevision(
  ctx: Ctx,
  p: Principal,
  rule: Rule,
  action: RuleAuditAction,
  source: RuleAuditSource,
  diff: Record<string, { before: unknown; after: unknown }> | null,
  proposalId?: string,
): Promise<void> {
  const now = new Date().toISOString();
  const actor = actorOf(p);
  const snapshot = rule as unknown as Record<string, unknown>;
  await insertRuleRevision(dbx(ctx), {
    rule_id: rule.id,
    org_id: rule.org_id,
    version: Number(rule.version ?? 1),
    snapshot,
    diff,
    actor_type: actor.actor_type,
    actor_id: actor.actor_id,
    source,
    proposal_id: proposalId ?? null,
    ts: now,
  });
  await insertAuditLog(dbx(ctx), {
    org_id: rule.org_id,
    actor_type: actor.actor_type,
    actor_id: actor.actor_id,
    action,
    target_type: "rule",
    target_id: rule.id,
    diff,
    source,
    ts: now,
  });
}

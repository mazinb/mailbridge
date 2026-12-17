import { randomBytes } from "node:crypto";
import type { Ctx } from "../context.js";
import { dbx } from "../store/repos/dbx.js";
import { orgIdsForUser } from "../store/repos/orgs.js";
import * as messagesRepo from "../store/repos/messages.js";
import { recentMessageIds } from "../store/repos/messages.js";
import { insertProposal, getProposalById, supersedeProposal, decideProposal, type ProposalRow, type ProposalInputKind } from "../store/repos/proposals.js";
import { insertAuditLog } from "../store/repos/revisions.js";
import { chatCompletion, parseJsonObject } from "./llm.js";
import { evaluateMatch, type Att, type Msg } from "./rule-runner.js";
import { dryRunRule } from "./rule-dryrun.js";
import { createRule, getRule, listRules, updateRule, validateRuleInput, RuleError, type Rule, type RuleMatch } from "./rules.js";
import { ensureRulesSchema } from "./rules-schema.js";
import { listSecrets } from "./secrets.js";
import { ensureProposalsSchema } from "./proposals-schema.js";
import { messageVisible, scopeSql } from "./scope.js";
import { ensurePersonalOrg } from "../store/repos/orgs.js";
import type { Principal } from "./principal.js";

/**
 * P3.5 AI rule proposals: suggest a rule from a To Review email (LLM with
 * heuristic fallback), refine it by comment/text/voice-transcript, approve or
 * reject. NOTHING touches rules until approve — and even then the mutation goes
 * through createRule/updateRule, so the version bump, the rule_revisions row
 * (source ai_proposal, proposal_id set) and the audit_log row happen exactly
 * once on the normal path. Dry runs reuse the P1 pure evaluator: no writes, no
 * network sends, no side effects.
 */

const err = (status: number, code: string, msg: string) => new RuleError(status, code, msg);
const nowIso = () => new Date().toISOString();

export interface ProposalContext {
  from_addr: string;
  from_domain: string;
  subject: string;
  attachments: { filename: string; content_type: string; pdf_encrypted?: boolean }[];
  mailboxes: string[];
  mailbox_ids: { id: string; address: string }[];
  existing_rules: { id: string; name: string; match: RuleMatch; actions: unknown[]; enabled: boolean }[];
  secret_names: { id: string; name: string }[];
  labels: string[];
}

const HEURISTIC_NOTE = "heuristic fallback (brain unavailable or invalid JSON); pick the real action";

/** Everything the suggest/revise path may see: this email, the user's rules,
 * secret NAMES ONLY (values never leave the store), existing label tags. */
export async function buildProposalContext(ctx: Ctx, p: Principal, m: messagesRepo.MessageRow, atts: messagesRepo.AttachmentRow[]): Promise<ProposalContext> {
  const db = dbx(ctx);
  const from = String(m.from_addr ?? "");
  const emailInFrom = /@([A-Za-z0-9.\-]+)/g; // tolerant of "Name <a@b.c>" forms
  let dm = "";
  for (const mm of from.matchAll(emailInFrom)) {
    const g = mm[1];
    if (g) dm = g.toLowerCase();
  }
  const domain = dm || (from.includes("@") ? from.split("@").pop()!.toLowerCase() : "");
  const attMeta: ProposalContext["attachments"] = atts.map((a) => ({ filename: String(a.filename), content_type: String(a.content_type) }));
  // Encrypted-PDF probe (bounded: at most the first 3 PDFs).
  let pdfIdx = 0;
  for (const a of atts) {
    if (pdfIdx >= 3) break;
    if (!(a.content_type === "application/pdf" || /\.pdf$/i.test(a.filename))) continue;
    pdfIdx++;
    try {
      const bytes = Buffer.from(await ctx.store.get(a.object_key));
      const enc = bytes.includes(Buffer.from("/Encrypt"));
      const meta = attMeta.find((x) => x.filename === a.filename && x.content_type === a.content_type);
      if (meta) meta.pdf_encrypted = enc;
    } catch {
      const meta = attMeta.find((x) => x.filename === a.filename && x.content_type === a.content_type);
      if (meta) delete meta.pdf_encrypted;
    }
  }
  const mailboxRows = (await db.query(
    "SELECT mb.id, mb.address FROM message_mailboxes mm JOIN mailboxes mb ON mb.id = mm.mailbox_id WHERE mm.email_id = $1 AND mb.released_at IS NULL",
    [m.id],
  )) as { id: string; address: string }[];
  const rules = (await listRules(ctx, p)).filter((r) => p.kind === "system" || p.isAdmin || r.user_id === p.userId).slice(0, 10);
  const secrets = p.userId ? await listSecrets(ctx, p.userId) : [];
  const labelRows = (await db.query("SELECT DISTINCT tag FROM email_tags ORDER BY tag LIMIT 25")) as { tag: string }[];
  return {
    from_addr: from,
    from_domain: domain,
    subject: String(m.subject ?? ""),
    attachments: attMeta,
    mailboxes: mailboxRows.map((r) => String(r.address)),
    mailbox_ids: mailboxRows.map((r) => ({ id: String(r.id), address: String(r.address) })),
    existing_rules: rules.map((r) => ({ id: r.id, name: r.name, match: r.match, actions: r.actions as unknown[], enabled: r.enabled })),
    // names + ids only; secret VALUES are write-only and never included
    secret_names: secrets.map((s) => ({ id: s.id, name: s.name })),
    labels: labelRows.map((l) => String(l.tag)),
  };
}

function contextPromptLines(c: ProposalContext): string[] {
  const lines = [
    `From: ${c.from_addr}${c.from_domain ? ` (domain ${c.from_domain})` : ""}`,
    `Subject: ${c.subject || "(none)"}`,
    `Mailboxes: ${c.mailboxes.join(", ") || "(none)"}`,
    `Allowed mailbox_id values: null (all my mailboxes), or one of: ${c.mailbox_ids.map((m) => `${m.id} = ${m.address}`).join("; ") || "(none - use null)"}`,
    `Attachments: ${c.attachments.length ? c.attachments.map((a) => `${a.filename} (${a.content_type})${a.pdf_encrypted === true ? " encrypted-pdf" : ""}`).join("; ") : "(none)"}`,
    `Existing labels: ${c.labels.join(", ") || "(none)"}`,
    `Existing rules of this user (avoid duplicates; prefer updating one of these if it already handles this kind of email):`,
    ...c.existing_rules.map((r) => `- id ${r.id} name "${r.name}" match ${JSON.stringify(r.match)} actions ${JSON.stringify(r.actions)}${r.enabled ? "" : " (disabled)"}`),
    `Stored PDF passwords (use id in pdf_unlock actions): ${c.secret_names.map((s) => `${s.name} = ${s.id}`).join("; ") || "(none)"}`,
  ];
  return lines;
}

const SYSTEM_PROMPT = `You suggest one email-handling rule as strict JSON. Output ONLY a JSON object, no prose, no markdown fences, with exactly this shape:
{"name": string (max 60 chars), "mailbox_id": string|null, "match": {"from": string?, "subject_contains": string?, "has_attachment": bool?, "has_pdf": bool?}, "actions": [{"type": "pdf_unlock"|"parse"|"webhook"|"forward"|"label", ...}], "note": string?, "question": string?}
Action fields: pdf_unlock -> {"secret_id": string}; webhook -> {"url": string http(s)}; forward -> {"to": string email}; label -> {"tag": string}; parse -> {}.
"mailbox_id" MUST be null or an id from the "Allowed mailbox_id values" line below - never an email address, never an invented id.
Rules: match conditions AND together; keep them minimal but precise; at least one action is required; only reference secret ids listed; never invent ids or urls; do not duplicate an existing rule's purpose.`;

function userPrompt(c: ProposalContext, instruction?: string): string {
  return [
    ...contextPromptLines(c),
    instruction ? `User instruction for this rule: ${instruction}` : `Suggest a rule for the email above.`,
  ].join("\n");
}

/** Heuristic rule when the brain is unavailable / unusable: domain -> from, a
 * stable subject phrase -> subject_contains, PDF attachment -> has_pdf. The
 * action is a parse placeholder the user replaces. */
function heuristicProposal(c: ProposalContext): Record<string, unknown> {
  const match: Record<string, unknown> = {};
  if (c.from_domain) match.from = "@" + c.from_domain;
  const phrase = c.subject
    .replace(/^(re|fwd?|aw)(\[\d+\])?\s*:/gi, "")
    .trim()
    .split(/\s+/)
    .slice(0, 5)
    .join(" ")
    .slice(0, 60);
  if (phrase) match.subject_contains = phrase;
  if (c.attachments.some((a) => a.content_type === "application/pdf" || /\.pdf$/i.test(a.filename))) match.has_pdf = true;
  return { name: (c.subject || c.from_domain || "Suggested rule").slice(0, 60), mailbox_id: null, match, actions: [{ type: "parse" }] };
}

function parseCandidate(raw: string): Record<string, unknown> | undefined {
  const obj = parseJsonObject(raw);
  if (!obj) return undefined;
  const r = (obj.rule ?? obj) as Record<string, unknown>;
  if (!r || typeof r !== "object") return undefined;
  return {
    name: r.name,
    mailbox_id: r.mailbox_id ?? null,
    match: (r.match ?? {}) as Record<string, unknown>,
    actions: Array.isArray(r.actions) ? r.actions : [],
  };
}

/** Field-level before/after for the proposal diff (same shape as rule revisions). */
function diffBody(before: Record<string, unknown> | null, after: Record<string, unknown>): Record<string, { before: unknown; after: unknown }> {
  const keys = ["name", "mailbox_id", "match", "actions"];
  const b = before ?? { name: null, mailbox_id: null, match: {}, actions: [] };
  const diff: Record<string, { before: unknown; after: unknown }> = {};
  for (const k of keys) if (JSON.stringify(b[k]) !== JSON.stringify(after[k])) diff[k] = { before: (b[k] as unknown) ?? null, after: after[k] ?? null };
  return diff;
}

interface BuiltProposal {
  body: Record<string, unknown>;
  validation: Record<string, unknown>;
  llmRaw: string | null;
}

/** LLM proposal with ONE repair retry; falls back to the heuristic. */
async function proposeBody(ctx: Ctx, userId: string, c: ProposalContext, instruction?: string): Promise<BuiltProposal> {
  let lastError = "";
  for (let attempt = 0; attempt < 2; attempt++) {
    let raw: string;
    try {
      raw = await chatCompletion(ctx, SYSTEM_PROMPT, attempt === 0 ? userPrompt(c, instruction) : userPrompt(c, instruction) + `\nYour previous output was invalid JSON for a rule (${lastError}). Reply again with ONLY the corrected JSON object.`);
    } catch {
      break; // unreachable/timeout -> heuristic below
    }
    const candidate = parseCandidate(raw);
    if (!candidate) {
      lastError = "not a JSON object";
      continue;
    }
    try {
      const v = await validateRuleInput(ctx, userId, candidate);
      return {
        body: { name: v.name!, mailbox_id: v.mailbox_id ?? null, match: (v.match ?? {}) as RuleMatch, actions: (v.actions ?? []) as unknown[] },
        validation: { ok: true, repaired: attempt > 0, source: "brain" },
        llmRaw: raw,
      };
    } catch (e) {
      lastError = e instanceof RuleError ? `${e.code}: ${e.message}` : "validation failed";
    }
  }
  const body = heuristicProposal(c);
  const v = await validateRuleInput(ctx, userId, body);
  return {
    body: { name: v.name!, mailbox_id: v.mailbox_id ?? null, match: (v.match ?? {}) as RuleMatch, actions: (v.actions ?? []) as unknown[] },
    validation: { ok: true, source: "heuristic", note: HEURISTIC_NOTE, llm_error: lastError || "unreachable" },
    llmRaw: null,
  };
}

/** Pure dry-run of the proposed rule over the caller's recent messages.
 * Reuses the P1 evaluator; writes nothing and sends nothing. */
async function proposalDryRun(ctx: Ctx, p: Principal, body: Record<string, unknown>, sourceEmailId: string) {
  const userId = p.userId ?? "";
  const now = nowIso();
  const rule: Rule = {
    id: "proposal",
    user_id: userId,
    org_id: null,
    mailbox_id: (body.mailbox_id as string | null) ?? null,
    name: String(body.name ?? "proposal"),
    enabled: true,
    version: 1,
    priority: 100,
    trigger: "email.received",
    match: (body.match ?? {}) as Rule["match"],
    actions: (body.actions ?? []) as Rule["actions"],
    created_at: now,
    updated_at: now,
  };
  const ids = await recentMessageIds(dbx(ctx), scopeSql(p), 50);
  const results: { message_id: string; subject: string | null; matched: boolean }[] = [];
  let matched = 0;
  let thisEmail: boolean | undefined;
  for (const id of ids) {
    const r = await dryRunRule(ctx, rule, id);
    if (!r) continue;
    if (r.matched) matched++;
    if (id === sourceEmailId) thisEmail = r.matched;
    if (r.matched && results.length < 10) {
      const row = await dbx(ctx).one("SELECT subject FROM inbound WHERE id = $1", [id]);
      results.push({ message_id: id, subject: (row?.subject as string | null) ?? null, matched: true });
    }
  }
  return { checked: ids.length, matched, this_email_matches: thisEmail ?? null, results };
}

/** The principal as audit actor (same convention as the rule service). */
const actorOf = (p: Principal): { actor_type: "user" | "system"; actor_id: string } =>
  p.kind === "user" && p.userId ? { actor_type: "user", actor_id: p.userId } : { actor_type: "system", actor_id: "system" };

async function auditProposal(
  ctx: Ctx,
  p: Principal,
  orgId: string | null,
  action: "proposal.create" | "proposal.revise" | "proposal.reject",
  target: string,
  extra: Record<string, { before: unknown; after: unknown } | string | boolean | null>,
): Promise<void> {
  const a = actorOf(p);
  const diff = Object.fromEntries(Object.entries(extra).map(([k, v]) => [k, typeof v === "object" && v !== null ? v : { before: null, after: v }]));
  await insertAuditLog(dbx(ctx), {
    org_id: orgId,
    actor_type: a.actor_type,
    actor_id: a.actor_id,
    action,
    target_type: "rule_proposal",
    target_id: target,
    diff: diff as Record<string, { before: unknown; after: unknown }>,
    source: "ai_proposal",
    ts: nowIso(),
  });
}

/** Org-scoped visibility, same shape as rules: own org via membership, admin sees all. */
export async function proposalVisible(ctx: Ctx, p: Principal, row: ProposalRow): Promise<boolean> {
  if (p.kind === "system" || p.isAdmin) return true;
  if (!row.org_id || !p.userId) return false;
  return (await orgIdsForUser(dbx(ctx), p.userId)).includes(row.org_id);
}

export async function getProposalFor(ctx: Ctx, p: Principal, id: string): Promise<ProposalRow | undefined> {
  await ensureProposalsSchema(ctx);
  const row = await getProposalById(dbx(ctx), id);
  if (!row) return undefined;
  return (await proposalVisible(ctx, p, row)) ? row : undefined;
}

/** Suggest (or re-propose) a rule from one email. Never writes to rules. */
export async function suggestProposal(ctx: Ctx, p: Principal, messageId: string, opts: { instruction?: string; inputKind?: ProposalInputKind; base?: ProposalRow | null; skipCreateAudit?: boolean } = {}): Promise<ProposalRow> {
  await ensureProposalsSchema(ctx);
  await ensureRulesSchema(ctx);
  if (p.kind !== "user" || !p.userId) throw err(403, "user_required", "proposals belong to a user; sign in as a user");
  if (!(await messageVisible(ctx, p, messageId))) throw err(404, "not_found", "message not found");
  const m = await messagesRepo.getMessage(dbx(ctx), messageId);
  if (!m || m.deleted_at) throw err(404, "not_found", "message not found");
  const atts = (await messagesRepo.attachmentsForMessage(dbx(ctx), messageId)) as unknown as messagesRepo.AttachmentRow[];
  const c = await buildProposalContext(ctx, p, m, atts);

  // If an existing rule already fires on this exact email, propose an UPDATE to
  // it (said so via updates_existing) instead of creating a duplicate.
  const msg: Msg = { id: m.id, s3_key: "", from_addr: String(m.from_addr ?? ""), subject: m.subject };
  const attsForMatch = atts.map((a) => ({ id: String(a.id), filename: String(a.filename), content_type: String(a.content_type), object_key: String(a.object_key), size: Number(a.size) })) as Att[];
  const existing = (await listRules(ctx, p)).filter((r) => p.kind === "system" || p.isAdmin || r.user_id === p.userId);
  const hit = existing.find((r) => evaluateMatch(r, msg, attsForMatch).matched);

  const built = await proposeBody(ctx, p.userId, c, opts.instruction);
  let body = built.body;
  let updatesExisting: { id: string; name: string } | undefined;
  if (hit) {
    updatesExisting = { id: hit.id, name: hit.name };
    // full replacement body for the normal update path; keep the existing
    // name/mailbox unless the proposal improves them, keep valid actions
    body = {
      name: (body.name as string) || hit.name,
      mailbox_id: hit.mailbox_id,
      match: body.match,
      actions: body.actions,
    };
  }

  const diff = hit ? diffBody({ name: hit.name, mailbox_id: hit.mailbox_id, match: hit.match as unknown, actions: hit.actions as unknown }, body) : null;
  const dry = await proposalDryRun(ctx, p, body, messageId);
  const validation = {
    ...built.validation,
    updates_existing: updatesExisting ? { id: updatesExisting.id, name: updatesExisting.name } : false,
    question: opts.base?.validation && (opts.base.validation as Record<string, unknown>).question,
  };

  // org for visibility: the hit rule's org, else the actor's personal org
  const orgId = hit?.org_id ?? (await ensurePersonalOrg(dbx(ctx), p.userId, p.email ?? undefined));
  const id = "prp_" + randomBytes(8).toString("hex");
  const actor = actorOf(p);
  await insertProposal(dbx(ctx), {
    id,
    org_id: orgId,
    rule_id: hit?.id ?? null,
    base_version: hit ? hit.version : null,
    source_email_id: messageId,
    instruction: opts.instruction ?? null,
    input_kind: opts.inputKind ?? "suggest",
    proposed_rule: body,
    diff,
    validation,
    dry_run: dry,
    proposed_by_actor_type: actor.actor_type,
    proposed_by_actor_id: actor.actor_id,
    created_at: nowIso(),
  });
  if (!opts.skipCreateAudit) {
    await auditProposal(ctx, p, orgId, "proposal.create", id, {
      input_kind: opts.inputKind ?? "suggest",
      source_email_id: messageId,
      rule_id: hit?.id ?? null,
      heuristic: built.validation.source === "heuristic",
      updates_existing: updatesExisting?.id ?? null,
    });
  }
  const row = (await getProposalById(dbx(ctx), id))!;
  return row;
}

/** Refine: current proposed rule + instruction -> NEW proposal version; the old
 * pending proposal becomes superseded; fresh diff and dry run. `voice` arrives
 * already transcribed on the phone — this endpoint only ever sees text. */
export async function reviseProposal(ctx: Ctx, p: Principal, id: string, instruction: string, inputKind: ProposalInputKind): Promise<ProposalRow> {
  const prev = await getProposalFor(ctx, p, id);
  if (!prev) throw err(404, "not_found", "proposal not found");
  if (prev.status !== "pending") throw err(409, "not_pending", `proposal is ${prev.status}; only pending proposals can be revised`);
  const text = String(instruction ?? "").trim();
  if (!text) throw err(422, "invalid_instruction", "instruction is required");
  if (!["text", "comment", "voice"].includes(inputKind)) throw err(422, "invalid_input_kind", "input_kind must be text, comment or voice");

  const prevBody = prev.proposed_rule;
  const next = await suggestProposal(ctx, p, prev.source_email_id, { instruction: text, inputKind, skipCreateAudit: true });
  // diff against the PREVIOUS proposal (not the base rule) per the ticket
  const diff = diffBody(prevBody, next.proposed_rule);
  if (Object.keys(diff).length && next.id !== id) {
    await dbx(ctx).query("UPDATE rule_proposals SET diff_json = $1 WHERE id = $2", [diff, next.id]);
  }
  await supersedeProposal(dbx(ctx), id, nowIso());
  await auditProposal(ctx, p, next.org_id, "proposal.revise", next.id, { input_kind: inputKind, supersedes: id, instruction: text.slice(0, 300) });
  return (await getProposalById(dbx(ctx), next.id))!;
}

export interface ProposalDecisionResult extends ProposalRow {
  rule?: Rule;
}

/** Approve: applies the proposal through createRule/updateRule (validate,
 * version bump, ONE rule_revisions row source ai_proposal with proposal_id, ONE
 * audit_log row with the approving user as actor). Stale base_version -> the
 * proposal is marked stale and nothing is applied. */
export async function approveProposal(ctx: Ctx, p: Principal, id: string): Promise<ProposalDecisionResult> {
  const row = await getProposalFor(ctx, p, id);
  if (!row) throw err(404, "not_found", "proposal not found");
  if (row.status !== "pending") throw err(409, "not_pending", `proposal is ${row.status}; already decided`);
  if (p.kind !== "user" || !p.userId) throw err(403, "user_required", "approve with a user account");
  const body = { ...row.proposed_rule, base_version: row.base_version ?? undefined };
  let rule: Rule | undefined;
  if (row.rule_id) {
    const cur = await getRule(ctx, p, row.rule_id);
    if (!cur) throw err(404, "not_found", "base rule not found");
    if (row.base_version != null && cur.version !== row.base_version) {
      await decideProposal(dbx(ctx), id, { status: "stale", decided_by_user_id: p.userId, decision_note: `base rule moved to v${cur.version}`, decided_at: nowIso() });
      throw err(409, "version_conflict", `base rule is now v${cur.version}; proposal built against v${row.base_version}`);
    }
    // re-validate against the CURRENT rule owner (org-shared approvals)
    await validateRuleInput(ctx, cur.user_id, row.proposed_rule);
    rule = await updateRule(ctx, p, row.rule_id, { ...row.proposed_rule, revision_source: "ai_proposal" }, { proposalId: id });
  } else {
    rule = await createRule(ctx, p, { ...body, revision_source: "ai_proposal" }, { proposalId: id });
    // link the created rule so the proposal card / iOS can deep-link to it
    await dbx(ctx).query("UPDATE rule_proposals SET rule_id = $1 WHERE id = $2", [rule.id, id]);
  }
  await decideProposal(dbx(ctx), id, { status: "approved", decided_by_user_id: p.userId, decision_note: null, decided_at: nowIso() });
  return { ...((await getProposalById(dbx(ctx), id)) as ProposalRow), rule };
}

/** Reject: decision only; the audit row carries who decided. */
export async function rejectProposal(ctx: Ctx, p: Principal, id: string, note?: string): Promise<ProposalRow> {
  const row = await getProposalFor(ctx, p, id);
  if (!row) throw err(404, "not_found", "proposal not found");
  if (row.status !== "pending") throw err(409, "not_pending", `proposal is ${row.status}; already decided`);
  if (p.kind !== "user" || !p.userId) throw err(403, "user_required", "reject with a user account");
  await decideProposal(dbx(ctx), id, { status: "rejected", decided_by_user_id: p.userId, decision_note: note?.slice(0, 300) ?? null, decided_at: nowIso() });
  await auditProposal(ctx, p, row.org_id, "proposal.reject", id, { note: note?.slice(0, 300) ?? null });
  return (await getProposalById(dbx(ctx), id))!;
}

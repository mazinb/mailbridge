import type { Ctx } from "../context.js";
import { dbx } from "../store/repos/dbx.js";
import { listRules, enabledRulesForOwner, hasOkRuleRun, type RuleRecord } from "../store/repos/rules.js";
import { emailHasTag } from "../store/repos/tags.js";
import { orgIdsForUser } from "../store/repos/orgs.js";
import { insertAuditLog, type RuleAuditSource } from "../store/repos/revisions.js";
import { messageVisible } from "./scope.js";
import { ensureRulesSchema } from "./rules-schema.js";
import { evaluateMatch, runRuleActionLogged, type Att, type Msg } from "./rule-runner.js";
import { recomputeProcessing } from "./processing.js";
import { actorOf, type Rule, type RuleAction } from "./rules.js";
import type { Principal } from "./principal.js";

/**
 * P3.6 re-run rules: run the caller's (or, for admin/system, the message
 * mailboxes' owners') ENABLED rules against one already-delivered message FOR
 * REAL, idempotently, and recompute the processing status through the single
 * writer. Shared by the JSON endpoint (source api|ios) and the web message-page
 * button (source ui via the POST /messages/:id/rerun form handler).
 *
 * Idempotency markers, per action type:
 *  - pdf_unlock: the runner's own derived_attachments per-attachment check, plus
 *    a prior ok rule_runs row for (rule, message, action);
 *  - label: the (email, tag) pair already present;
 *  - forward / webhook: a prior ok rule_runs row for (rule, message, action) —
 *    the send-exactly-once marker, so a second rerun never re-sends.
 * Skipped actions write no new rule_runs row; they are reported in the result.
 */

export interface RerunResult {
  email_id: string;
  /** One entry per matched rule, in priority order. */
  rules: { rule_id: string; rule_name: string; actions: { action: string; status: "ran" | "skipped" | "error"; detail: string }[] }[];
  ran: number;
  skipped: number;
  failed: number;
  processing_status: string | null;
  processing_error: string | null;
}

export type RerunSource = Extract<RuleAuditSource, "api" | "ui" | "ios">;

export const isRerunSource = (v: unknown): v is RerunSource => v === "api" || v === "ui" || v === "ios";

/** Already done by a previous run? Returns the skip reason, or null to run it. */
async function alreadyDone(db: ReturnType<typeof dbx>, rule: Rule, emailId: string, a: RuleAction, atts: Att[]): Promise<string | null> {
  if (a.type === "label") {
    return (await emailHasTag(db, emailId, a.tag)) ? `already labelled ${a.tag}` : null;
  }
  if (a.type === "pdf_unlock") {
    if (await hasOkRuleRun(db, rule.id, emailId, "pdf_unlock")) return "already run (rule_runs)";
    // Partial previous run (error mid-way): per-attachment check below still skips
    // the finished ones inside the runner; nothing to pre-skip here.
    return null;
  }
  // forward / webhook: the send-once marker
  if (await hasOkRuleRun(db, rule.id, emailId, a.type)) return "already sent (rule_runs)";
  return null;
}

/**
 * Core re-run. Returns undefined when the message does not exist or is not
 * visible to the principal (caller turns that into 404 / an error flash).
 */
export async function rerunRulesForMessage(ctx: Ctx, p: Principal, emailId: string, source: RerunSource): Promise<RerunResult | undefined> {
    await ensureRulesSchema(ctx);
  const db = dbx(ctx);
  if (!(await messageVisible(ctx, p, emailId))) return undefined;

  const msg = (await db.one("SELECT id, s3_key, from_addr, subject FROM inbound WHERE id = $1", [emailId])) as unknown as (Msg & Record<string, unknown>) | undefined;
  if (!msg) return undefined;
  const links = (await db.query("SELECT mm.mailbox_id, mb.user_id FROM message_mailboxes mm JOIN mailboxes mb ON mb.id = mm.mailbox_id WHERE mm.email_id = $1", [emailId])) as { mailbox_id: string; user_id: string }[];
  const mbIds = links.map((l) => l.mailbox_id);
  const atts = (await db.query("SELECT id, filename, content_type, object_key, size FROM attachments WHERE email_id = $1", [emailId])) as unknown as Att[];

  // Candidate rules: the caller's own/org-shared enabled rules; admin/system act
  // on behalf of the message's mailbox owners (what the ingest runner would run).
  let candidates: RuleRecord[];
  if (p.kind === "user" && p.userId) {
    candidates = (await listRules(db, { user_id: p.userId })).filter((r) => r.enabled);
  } else {
    const seen = new Set<string>();
    candidates = [];
    for (const owner of new Set(links.map((l) => l.user_id))) {
      for (const r of await enabledRulesForOwner(db, owner)) {
        if (!seen.has(r.id)) {
          seen.add(r.id);
          candidates.push(r);
        }
      }
    }
  }

  const matched: { rule: Rule; actions: { action: string; status: "ran" | "skipped" | "error"; detail: string }[] }[] = [];
  let ran = 0;
  let skipped = 0;
  let failed = 0;
  for (const row of candidates) {
    const rule = row as unknown as Rule;
    if (rule.mailbox_id && !mbIds.includes(rule.mailbox_id)) continue;
    if (!evaluateMatch(rule, msg, atts).matched) continue;
    const outcomes: { action: string; status: "ran" | "skipped" | "error"; detail: string }[] = [];
    for (const a of rule.actions as RuleAction[]) {
      const done = await alreadyDone(db, rule, emailId, a, atts);
      if (done) {
        outcomes.push({ action: a.type, status: "skipped", detail: done });
        skipped++;
        continue;
      }
      const o = await runRuleActionLogged(ctx, rule, msg, atts, a);
      const status = o.status === "error" ? "error" : "ran";
      if (o.status === "error") failed++;
      else ran++;
      outcomes.push({ action: a.type, status, detail: o.detail });
    }
    matched.push({ rule, actions: outcomes });
  }

  const actor = actorOf(p);
  const orgId = p.kind === "user" && p.userId ? ((await orgIdsForUser(db, p.userId))[0] ?? null) : null;
  await insertAuditLog(db, {
    org_id: orgId,
    actor_type: actor.actor_type,
    actor_id: actor.actor_id,
    action: "message.rerun_rules",
    target_type: "message",
    target_id: emailId,
    diff: {
      matched_rules: { before: null, after: matched.map((m) => m.rule.id) },
      actions_run: { before: null, after: ran },
      actions_skipped: { before: null, after: skipped },
      source: { before: null, after: source },
    },
    source,
    ts: new Date().toISOString(),
  });

  // Single status writer: fold rule_runs + deliveries + workflow runs exactly as
  // every other lifecycle hook does.
  await recomputeProcessing(ctx, emailId);
  const after = (await db.one("SELECT processing_status, processing_error FROM inbound WHERE id = $1", [emailId])) as { processing_status: string | null; processing_error: string | null } | undefined;
  return {
    email_id: emailId,
    rules: matched.map((m) => ({ rule_id: m.rule.id, rule_name: m.rule.name, actions: m.actions })),
    ran,
    skipped,
    failed,
    processing_status: (after?.processing_status as string | null) ?? null,
    processing_error: (after?.processing_error as string | null) ?? null,
  };
}

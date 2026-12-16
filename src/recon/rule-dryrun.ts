import type { Ctx } from "../context.js";
import { dbx } from "../store/repos/dbx.js";
import { derivedAttachmentIdFor } from "../store/repos/rules.js";
import { evaluateMatch, type Att, type Msg } from "./rule-runner.js";
import { readSecretValue } from "./secrets.js";
import type { Rule, RuleAction } from "./rules.js";

/**
 * Pure rule evaluation (workflow-builder P1): given a rule — saved or unsaved —
 * and a message + attachments, report whether it matches, which conditions
 * matched, and what each action WOULD do. No side effects: no rule_runs, no
 * derived_attachments, no email_tags, no deliveries, no processing_status
 * writes, no network sends, no qpdf. The live runner (rule-runner.ts) stays the
 * only side-effectful path; the match semantics are shared via evaluateMatch.
 */

export interface DryRunAction {
  type: RuleAction["type"];
  /** Echo of the action's parameters (secret_id / url / to / tag / parser). */
  params: Record<string, unknown>;
  status: "ok" | "error" | "stub";
  detail: string;
}

export interface DryRunResult {
  matched: boolean;
  conditions: ReturnType<typeof evaluateMatch>["conditions"];
  actions: DryRunAction[];
}

const isPdf = (a: Att): boolean => a.content_type === "application/pdf" || /\.pdf$/i.test(a.filename);

/** Simulate one action's outcome without executing it (reads are fine, writes are not). */
export async function simulateAction(ctx: Ctx, rule: Rule, msg: Msg, atts: Att[], a: RuleAction): Promise<DryRunAction> {
  switch (a.type) {
    case "pdf_unlock": {
      const base: Omit<DryRunAction, "status" | "detail"> = { type: "pdf_unlock", params: { secret_id: a.secret_id } };
      const pw = await readSecretValue(ctx, rule.user_id, a.secret_id);
      if (pw === undefined) return { ...base, status: "error", detail: "stored password missing or secrets key not configured" };
      const pdfs = atts.filter(isPdf);
      if (pdfs.length === 0) return { ...base, status: "ok", detail: "no PDF attachment" };
      let encrypted = 0;
      const notes: string[] = [];
      for (const at of pdfs) {
        const bytes = await ctx.store.get(at.object_key); // read-only
        if (!bytes.includes(Buffer.from("/Encrypt"))) {
          notes.push(at.filename + ": not encrypted");
          continue;
        }
        encrypted++;
        const already = await derivedAttachmentIdFor(dbx(ctx), at.id, rule.id);
        if (already) notes.push(at.filename + ": already unlocked");
      }
      return encrypted === 0
        ? { ...base, status: "ok", detail: "nothing to unlock (" + notes.join("; ") + ")" }
        : { ...base, status: "ok", detail: `would unlock ${encrypted} encrypted pdf(s) with the stored password` };
    }
    case "parse":
      return { type: "parse", params: a.parser ? { parser: a.parser } : {}, status: "stub", detail: "parse is a stub for now" };
    case "label":
      return { type: "label", params: { tag: a.tag }, status: "ok", detail: `would label '${a.tag}'` };
    case "webhook":
      return { type: "webhook", params: { url: a.url }, status: "ok", detail: `would POST ${a.url}` };
    case "forward":
      return { type: "forward", params: { to: a.to }, status: "ok", detail: `would forward to ${a.to}` };
  }
}

export interface MessageContext {
  msg: Msg;
  mailbox_ids: string[];
  atts: Att[];
}

/** Load the message + mailbox links + attachments a rule evaluation needs (read-only). */
export async function loadMessageContext(ctx: Ctx, emailId: string): Promise<MessageContext | undefined> {
  const db = dbx(ctx);
    const msg = (await db.one("SELECT id, s3_key, from_addr, subject FROM inbound WHERE id = $1", [emailId])) as unknown as Msg | undefined;
  if (!msg) return undefined;
  const links = (await db.query("SELECT mm.mailbox_id FROM message_mailboxes mm JOIN mailboxes mb ON mb.id = mm.mailbox_id WHERE mm.email_id = $1", [emailId])) as { mailbox_id: string }[];
  const atts = (await db.query("SELECT id, filename, content_type, object_key, size FROM attachments WHERE email_id = $1", [emailId])) as unknown as Att[];
  return { msg, mailbox_ids: links.map((l) => l.mailbox_id), atts };
}

/**
 * Dry-run one rule against one message. Honors the live runner's mailbox
 * scoping: a rule bound to a mailbox the message is not linked to reports
 * matched:false (it would not fire). Returns undefined when the message or its
 * mailbox links do not exist.
 */
export async function dryRunRule(ctx: Ctx, rule: Rule, emailId: string): Promise<DryRunResult | undefined> {
  const loaded = await loadMessageContext(ctx, emailId);
  if (!loaded) return undefined;
  const { msg, mailbox_ids, atts } = loaded;
  const evaluation = evaluateMatch(rule, msg, atts);
  const mailboxOk = !rule.mailbox_id || mailbox_ids.includes(rule.mailbox_id);
  const matched = evaluation.matched && mailboxOk;
  const actions = matched ? await Promise.all(rule.actions.map((a) => simulateAction(ctx, rule, msg, atts, a))) : [];
  return { matched, conditions: evaluation.conditions, actions };
}

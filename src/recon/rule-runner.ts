import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../context.js";
import type { EventRecord } from "../events/bus.js";
import { dbx } from "../store/repos/dbx.js";
import {
  derivedAttachmentIdFor,
  enabledRulesForOwner,
  insertDerivedAttachment,
  insertRuleRun,
  ruleRunStatusesForEmail,
} from "../store/repos/rules.js";
import { addEmailTag } from "../store/repos/tags.js";
import { buildMime } from "../send/mime.js";
import { ensureRulesSchema } from "./rules-schema.js";
import { readSecretValue } from "./secrets.js";
import type { Rule, RuleAction } from "./rules.js";

/** Runs per-user rules on email.received for messages linked to the rule owner's mailboxes. */

export type Outcome = { status: "ok" | "error" | "stub"; detail: string };

export interface Msg { id: string; s3_key: string; from_addr: string; subject: string | null }
export interface Att { id: string; filename: string; content_type: string; object_key: string; size: number }

const isPdf = (a: Att) => a.content_type === "application/pdf" || /\.pdf$/i.test(a.filename);
async function logRun(ctx: Ctx, rule: Rule, emailId: string | null, action: string, o: Outcome) {
  await insertRuleRun(dbx(ctx), {
    rule_id: rule.id,
    user_id: rule.user_id,
    email_id: emailId,
    action,
    status: o.status,
    detail: o.detail.slice(0, 500),
    ts: new Date().toISOString(),
  });
}

export interface MatchEvaluation {
  /** AND of every configured condition (plus mailbox applicability at the caller). */
  matched: boolean;
  /** Per-condition result; only configured conditions appear. */
  conditions: Partial<Record<"from" | "subject_contains" | "has_attachment" | "has_pdf", boolean>>;
}

/** Pure condition evaluation — shared by the live runner and the dry run. */
export function evaluateMatch(rule: Rule, msg: Msg, atts: Att[]): MatchEvaluation {
  const m = rule.match ?? {};
  const conditions: MatchEvaluation["conditions"] = {};
  let matched = true;
  if (m.from) {
    conditions.from = msg.from_addr.toLowerCase().includes(m.from.toLowerCase());
    matched = matched && conditions.from;
  }
  if (m.subject_contains) {
    conditions.subject_contains = (msg.subject ?? "").toLowerCase().includes(m.subject_contains.toLowerCase());
    matched = matched && conditions.subject_contains;
  }
  if (m.has_attachment !== undefined) {
    conditions.has_attachment = atts.length > 0 || !m.has_attachment;
    matched = matched && conditions.has_attachment;
  }
  if (m.has_pdf !== undefined) {
    conditions.has_pdf = atts.some(isPdf) || !m.has_pdf;
    matched = matched && conditions.has_pdf;
  }
  return { matched, conditions };
}

function matches(rule: Rule, msg: Msg, atts: Att[]): boolean {
  return evaluateMatch(rule, msg, atts).matched;
}

function qpdfDecrypt(input: Buffer, password: string): Promise<Buffer> {
  return new Promise(async (resolve, reject) => {
    const dir = await mkdtemp(join(tmpdir(), "mb-qpdf-"));
    const src = join(dir, "in.pdf");
    const dst = join(dir, "out.pdf");
    try {
      await writeFile(src, input);
      execFile("qpdf", ["--password=" + password, "--decrypt", src, dst], { timeout: 30000 }, async (err, _o, stderr) => {
        try {
          if (err) return reject(new Error((stderr || err.message).split("\n")[0]!.slice(0, 200)));
          resolve(await readFile(dst));
        } catch (e) { reject(e as Error); } finally { await rm(dir, { recursive: true, force: true }); }
      });
    } catch (e) { await rm(dir, { recursive: true, force: true }); reject(e as Error); }
  });
}

async function unlockPdfs(ctx: Ctx, rule: Rule, msg: Msg, atts: Att[], secretId: string): Promise<Outcome> {
  const pw = await readSecretValue(ctx, rule.user_id, secretId);
  if (pw === undefined) return { status: "error", detail: "stored password missing or secrets key not configured" };
  const pdfs = atts.filter(isPdf);
  if (pdfs.length === 0) return { status: "ok", detail: "no PDF attachment" };
  const notes: string[] = [];
  let failed = false;
  for (const a of pdfs) {
    const bytes = await ctx.store.get(a.object_key);
    if (!bytes.includes(Buffer.from("/Encrypt"))) { notes.push(a.filename + ": not encrypted"); continue; }
    const already = await derivedAttachmentIdFor(dbx(ctx), a.id, rule.id);
    if (already) { notes.push(a.filename + ": already unlocked"); continue; }
    try {
      const out = await qpdfDecrypt(bytes, pw);
      const id = "der_" + randomBytes(8).toString("hex");
      const key = "derived/" + msg.id + "/" + id + ".pdf";
      await ctx.store.put(key, out, "application/pdf");
      const filename = a.filename.replace(/\.pdf$/i, "") + "-unlocked.pdf";
      await insertDerivedAttachment(dbx(ctx), {
        id,
        email_id: msg.id,
        source_attachment_id: a.id,
        rule_id: rule.id,
        filename,
        content_type: "application/pdf",
        size: out.length,
        sha256: createHash("sha256").update(out).digest("hex"),
        object_key: key,
        kind: "pdf_unlocked",
        created_at: new Date().toISOString(),
      });
      notes.push(a.filename + ": unlocked");
    } catch (e) {
      failed = true;
      notes.push(a.filename + ": unlock failed (" + (e instanceof Error ? e.message : String(e)) + ")");
    }
  }
  return { status: failed ? "error" : "ok", detail: notes.join("; ") };
}

async function runAction(ctx: Ctx, rule: Rule, msg: Msg, atts: Att[], a: RuleAction): Promise<Outcome> {
  switch (a.type) {
    case "pdf_unlock": return unlockPdfs(ctx, rule, msg, atts, a.secret_id);
    case "parse": return { status: "stub", detail: "parse is a stub for now" };
    case "label":
      await addEmailTag(dbx(ctx), msg.id, a.tag, new Date().toISOString());
      return { status: "ok", detail: "labelled " + a.tag };
    case "webhook": {
      try {
        const res = await ctx.fetch(a.url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ event: "rule.matched", rule_id: rule.id, email_id: msg.id, from: msg.from_addr, subject: msg.subject }) , signal: AbortSignal.timeout(10000) });
        return res.ok ? { status: "ok", detail: "webhook HTTP " + res.status } : { status: "error", detail: "webhook HTTP " + res.status };
      } catch (e) { return { status: "error", detail: "webhook failed: " + (e instanceof Error ? e.message : String(e)) }; }
    }
    case "forward": {
      try {
        const raw = await ctx.store.get(msg.s3_key);
        const from = "forward@example.com";
        const wrapped = await buildMime({ from, to: [a.to], subject: "Fwd: " + (msg.subject ?? ""), text: "Forwarded by recon rule " + rule.name, attachments: [{ filename: "original.eml", content: raw.toString("base64"), content_type: "message/rfc822" }] } as never);
        await ctx.sender.send({ raw: wrapped, from, recipients: [a.to] });
        return { status: "ok", detail: "forwarded to " + a.to };
      } catch (e) { return { status: "error", detail: "forward failed: " + (e instanceof Error ? e.message : String(e)) }; }
    }
  }
}

export async function runRulesForEmail(ctx: Ctx, emailId: string): Promise<number> {
  await ensureRulesSchema(ctx);
  const db = dbx(ctx);
  const msg = (await db.one("SELECT id, s3_key, from_addr, subject FROM inbound WHERE id = $1", [emailId])) as unknown as Msg | undefined;
  if (!msg) return 0;
  const links = (await db.query("SELECT mm.mailbox_id, mb.user_id FROM message_mailboxes mm JOIN mailboxes mb ON mb.id = mm.mailbox_id WHERE mm.email_id = $1", [emailId])) as { mailbox_id: string; user_id: string }[];
  if (links.length === 0) return 0;
  const atts = (await db.query("SELECT id, filename, content_type, object_key, size FROM attachments WHERE email_id = $1", [emailId])) as unknown as Att[];
  let ran = 0;
  const owners = [...new Set(links.map((l) => l.user_id))];
  for (const owner of owners) {
    const mbIds = links.filter((l) => l.user_id === owner).map((l) => l.mailbox_id);
    const rules = await enabledRulesForOwner(db, owner);
    for (const row of rules) {
      const rule: Rule = {
        id: row.id, user_id: row.user_id, org_id: row.org_id, mailbox_id: row.mailbox_id, name: row.name, enabled: row.enabled,
        version: row.version, priority: row.priority, trigger: row.trigger,
        match: row.match as Rule["match"], actions: row.actions as unknown as Rule["actions"], created_at: row.created_at, updated_at: row.updated_at,
      };
      if (rule.mailbox_id && !mbIds.includes(rule.mailbox_id)) continue;
      if (!matches(rule, msg, atts)) continue;
      for (const a of rule.actions) {
        let o: Outcome;
        try { o = await runAction(ctx, rule, msg, atts, a); } catch (e) { o = { status: "error", detail: e instanceof Error ? e.message : String(e) }; }
        await logRun(ctx, rule, msg.id, a.type, o);
        ran++;
      }
    }
  }
  await recomputeWithRules(ctx, emailId);
  return ran;
}

/** Fold rule_runs into inbound.processing_status (same fold as processing.ts's recompute). */
export async function recomputeWithRules(ctx: Ctx, emailId: string): Promise<void> {
  const db = dbx(ctx);
  const runs = await ruleRunStatusesForEmail(db, emailId);
  if (runs.length === 0) return;
    const cur = (await db.one("SELECT processing_status FROM inbound WHERE id = $1", [emailId])) as { processing_status: string | null } | undefined;
  if (!cur || cur.processing_status === "skipped") return;
  const failed = runs.find((r) => r.status === "error");
  if (failed || cur.processing_status === "error") {
    if (failed) await db.query("UPDATE inbound SET processing_status='error', processing_error=COALESCE(processing_error, $1) WHERE id=$2", [failed.detail, emailId]);
    return;
  }
  await db.query("UPDATE inbound SET processing_status='processed', processed_at=COALESCE(processed_at, $1) WHERE id=$2", [new Date().toISOString(), emailId]);
}

let started = new WeakSet<object>();
export function startRuleRunner(ctx: Ctx): void {
  if (!ctx.bus || started.has(ctx.db)) return;
  started.add(ctx.db);
  ctx.bus.on("email.received", (ev: EventRecord) => {
    if (!ev.email_id) return;
    void runRulesForEmail(ctx, ev.email_id).catch((e) => ctx.log("rule runner failed", { error: e instanceof Error ? e.message : String(e) }));
  });
}

/** One executed action, as reported by the rerun endpoint (P3.6). */
export interface RerunActionOutcome {
  action: string;
  /** ran = executed now; skipped = already done by a previous run (this or the ingest-time runner). */
  status: "ran" | "skipped" | "error";
  detail: string;
}

/**
 * Run a single rule action for real and record its rule_runs row — the shared
 * execution core for the event-driven runner and POST /v1/messages/:id/rerun-rules.
 * Caller has already decided the action is not a skipped-as-already-done case.
 */
export async function runRuleActionLogged(ctx: Ctx, rule: Rule, msg: Msg, atts: Att[], a: RuleAction): Promise<Outcome> {
  let o: Outcome;
  try {
    o = await runAction(ctx, rule, msg, atts, a);
  } catch (e) {
    o = { status: "error", detail: e instanceof Error ? e.message : String(e) };
  }
  await logRun(ctx, rule, msg.id, a.type, o);
  return o;
}

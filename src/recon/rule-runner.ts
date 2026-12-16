import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Ctx } from "../context.js";
import type { EventRecord } from "../events/bus.js";
import { dbx } from "../store/repos/dbx.js";
import { buildMime } from "../send/mime.js";
import { ensureRulesSchema } from "./rules-schema.js";
import { readSecretValue } from "./secrets.js";
import type { Rule, RuleAction } from "./rules.js";

/** Runs per-user rules on email.received for messages linked to the rule owner's mailboxes. */

type Outcome = { status: "ok" | "error" | "stub"; detail: string };

interface Msg { id: string; s3_key: string; from_addr: string; subject: string | null }
interface Att { id: string; filename: string; content_type: string; object_key: string; size: number }

const isPdf = (a: Att) => a.content_type === "application/pdf" || /\.pdf$/i.test(a.filename);

async function logRun(ctx: Ctx, rule: Rule, emailId: string | null, action: string, o: Outcome) {
  await dbx(ctx).query("INSERT INTO rule_runs (rule_id, user_id, email_id, action, status, detail, ts) VALUES ($1,$2,$3,$4,$5,$6,$7)",
    [rule.id, rule.user_id, emailId, action, o.status, o.detail.slice(0, 500), new Date().toISOString()]);
}

function matches(rule: Rule, msg: Msg, atts: Att[]): boolean {
  const m = rule.match ?? {};
  if (m.from && !msg.from_addr.toLowerCase().includes(m.from.toLowerCase())) return false;
  if (m.subject_contains && !(msg.subject ?? "").toLowerCase().includes(m.subject_contains.toLowerCase())) return false;
  if (m.has_attachment && atts.length === 0) return false;
  if (m.has_pdf && !atts.some(isPdf)) return false;
  return true;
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
    const already = await dbx(ctx).one("SELECT id FROM derived_attachments WHERE source_attachment_id = $1 AND rule_id = $2", [a.id, rule.id]);
    if (already) { notes.push(a.filename + ": already unlocked"); continue; }
    try {
      const out = await qpdfDecrypt(bytes, pw);
      const id = "der_" + randomBytes(8).toString("hex");
      const key = "derived/" + msg.id + "/" + id + ".pdf";
      await ctx.store.put(key, out, "application/pdf");
      const filename = a.filename.replace(/\.pdf$/i, "") + "-unlocked.pdf";
      await dbx(ctx).query(
        "INSERT INTO derived_attachments (id, email_id, source_attachment_id, rule_id, filename, content_type, size, sha256, object_key, kind, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        [id, msg.id, a.id, rule.id, filename, "application/pdf", out.length, createHash("sha256").update(out).digest("hex"), key, "pdf_unlocked", new Date().toISOString()],
      );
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
      await dbx(ctx).query("INSERT INTO email_tags (email_id, tag, created_at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING", [msg.id, a.tag, new Date().toISOString()]);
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
    const rows = await db.query("SELECT * FROM rules WHERE user_id = $1 AND enabled = 1 AND deleted_at IS NULL ORDER BY priority ASC, created_at ASC", [owner]);
    for (const r of rows) {
      const rule: Rule = {
        id: String(r.id), user_id: String(r.user_id), mailbox_id: (r.mailbox_id as string | null) ?? null, name: String(r.name), enabled: true,
        priority: Number(r.priority), trigger: String(r.trigger),
        match: JSON.parse(String(r.match_json ?? "{}")), actions: JSON.parse(String(r.actions_json ?? "[]")), created_at: "", updated_at: "",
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
  recomputeWithRules(ctx, emailId);
  return ran;
}

/** Fold rule_runs into inbound.processing_status (sync sqlite path, same as existing processing.ts). */
export function recomputeWithRules(ctx: Ctx, emailId: string): void {
  const runs = ctx.db.prepare("SELECT status, detail FROM rule_runs WHERE email_id = ?").all(emailId) as { status: string; detail: string | null }[];
  if (runs.length === 0) return;
  const cur = ctx.db.prepare("SELECT processing_status FROM inbound WHERE id = ?").get(emailId) as { processing_status: string | null } | undefined;
  if (!cur || cur.processing_status === "skipped") return;
  const failed = runs.find((r) => r.status === "error");
  if (failed || cur.processing_status === "error") {
    if (failed) ctx.db.prepare("UPDATE inbound SET processing_status='error', processing_error=COALESCE(processing_error, ?) WHERE id=?").run(failed.detail, emailId);
    return;
  }
  ctx.db.prepare("UPDATE inbound SET processing_status='processed', processed_at=COALESCE(processed_at, ?) WHERE id=?").run(new Date().toISOString(), emailId);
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

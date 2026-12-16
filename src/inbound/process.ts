import { createHash, randomUUID } from "node:crypto";
import { simpleParser, type ParsedMail } from "mailparser";
import type { Ctx } from "../context.js";
import { nowIso, threadKeyFor } from "../db.js";
import { acceptedRecipients, resolveTargets } from "../match.js";
import { emitEvent } from "../events/store.js";
import { recomputeProcessing } from "../recon/processing.js";

/**
 * T06: link the message to every ACTIVE mailbox addressed by to/cc/envelope.
 * Runs once, at ingest — mail that arrived before a claim is never back-filled
 * (a new owner must not see the address's earlier mail); admins reach it via
 * `?scope=unclaimed`.
 */
function linkMailboxes(ctx: Ctx, emailId: string, recipients: string[]): void {
  if (recipients.length === 0) return;
  const placeholders = recipients.map(() => "?").join(",");
  const boxes = ctx.db
    .prepare(`SELECT id FROM mailboxes WHERE released_at IS NULL AND address IN (${placeholders})`)
    .all(...recipients) as { id: string }[];
  if (boxes.length === 0) return;
  const ins = ctx.db.prepare("INSERT OR IGNORE INTO message_mailboxes (email_id, mailbox_id) VALUES (?,?)");
    for (const b of boxes) ins.run(emailId, b.id);
}


function addrList(a: ParsedMail["to"]): string[] {
  const arr = Array.isArray(a) ? a : a ? [a] : [];
  return arr.flatMap((x) => x.value.map((v) => (v.address ?? "").toLowerCase()).filter(Boolean));
}

/** SES writes the envelope recipient into the Received header ("for <addr>"). */
function receivedFor(p: ParsedMail): string[] {
  const rec = p.headers.get("received");
  const lines = Array.isArray(rec) ? rec : rec ? [String(rec)] : [];
  const out = new Set<string>();
  for (const l of lines) {
    const m = /\bfor\s+<?([^\s<>;]+@[^\s<>;]+)>?/i.exec(String(l));
    if (m?.[1]) out.add(m[1].toLowerCase());
  }
  return [...out];
}

function truncate(s: string, max: number): { value: string; truncated: boolean } {
  const buf = Buffer.from(s, "utf8");
  return buf.length <= max ? { value: s, truncated: false } : { value: buf.subarray(0, max).toString("utf8"), truncated: true };
}

export interface ProcessResult {
  emailId: string;
  status: "routed" | "unrouted" | "ignored" | "quarantined" | "duplicate";
  deliveries: string[];
}

/**
 * Turn one raw MIME object (SES S3 action) into: index row + extracted attachments + pending webhook deliveries.
 * Idempotent per S3 key. Callers delete the SQS message only after this resolves.
 */
export async function processRawObject(ctx: Ctx, key: string): Promise<ProcessResult> {
  const existing = ctx.db.prepare("SELECT id FROM inbound WHERE s3_key = ?").get(key) as { id: string } | undefined;
  if (existing) return { emailId: existing.id, status: "duplicate", deliveries: [] };

  const raw = await ctx.store.get(key);
  const parsed = await simpleParser(raw);
  const emailId = randomUUID();
  const to = addrList(parsed.to);
  const cc = addrList(parsed.cc);
  const rcptFor = receivedFor(parsed);
  const from = parsed.from?.text ?? "";
  const recipients = [...new Set([...to, ...cc, ...rcptFor])];
  const accepted = acceptedRecipients(ctx.cfg, recipients);

  const verdict = (h: string): string => String(parsed.headers.get(h) ?? "").toUpperCase();
  const verdicts = { spam: verdict("x-ses-spam-verdict"), virus: verdict("x-ses-virus-verdict") };
  const failed = verdicts.spam === "FAIL" || verdicts.virus === "FAIL";

  let status: ProcessResult["status"] = "routed";
  let targets: string[] = [];
  if (accepted.length === 0) status = "ignored";
  else if (failed && ctx.cfg.inbound.quarantine_failed_verdicts) status = "quarantined";
  else {
    targets = resolveTargets(ctx.cfg, accepted, from);
    if (targets.length === 0) status = "unrouted";
  }

  const text = truncate(parsed.text ?? "", ctx.cfg.inbound.text_max_bytes);
  const html = truncate(typeof parsed.html === "string" ? parsed.html : "", ctx.cfg.inbound.text_max_bytes);
  const now = nowIso();
  ctx.db.prepare(
    `INSERT INTO inbound (id, s3_key, message_id, from_addr, to_json, cc_json, received_for_json, subject, text, html, text_truncated, size, verdicts_json, status, created_at, received_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  ).run(
    emailId, key, parsed.messageId ?? null, from, JSON.stringify(to), JSON.stringify(cc), JSON.stringify(rcptFor.length ? rcptFor : to),
    parsed.subject ?? "", text.value, html.value, text.truncated || html.truncated ? 1 : 0, raw.length, JSON.stringify(verdicts), status, now,
    (parsed.date ?? new Date()).toISOString(),
  );
  ctx.db.prepare("UPDATE inbound SET thread_key=? WHERE id=?").run(threadKeyFor(parsed.subject), emailId);
  linkMailboxes(ctx, emailId, recipients);

  for (const [i, a] of parsed.attachments.entries()) {
    const id = "att_" + randomUUID().replace(/-/g, "");
    const objectKey = `${ctx.cfg.aws.attachment_prefix}${emailId}/${id}`;
    await ctx.store.put(objectKey, a.content, a.contentType);
    ctx.db.prepare(
      "INSERT INTO attachments (id, email_id, filename, content_type, disposition, content_id, size, sha256, object_key) VALUES (?,?,?,?,?,?,?,?,?)",
    ).run(id, emailId, a.filename ?? `attachment-${i + 1}`, a.contentType, a.contentDisposition ?? null, a.contentId ?? null, a.size, createHash("sha256").update(a.content).digest("hex"), objectKey);
  }

  for (const t of targets) {
    ctx.db.prepare("INSERT OR IGNORE INTO deliveries (email_id, target, next_attempt_at, created_at, updated_at) VALUES (?,?,?,?,?)").run(emailId, t, Date.now(), now, now);
  }
  ctx.log("inbound processed", { emailId, status, targets, attachments: parsed.attachments.length, to: recipients.length });

  const attMeta = parsed.attachments.map((a) => ({ filename: a.filename ?? null, content_type: a.contentType, size: a.size }));
  if (status === "routed" || status === "unrouted") {
    await emitEvent(ctx, "email.received", { emailId, source: "inbound", subject: parsed.subject ?? null, data: { from, to, cc, size: raw.length, attachments: attMeta } });
  } else if (status === "ignored") {
    await emitEvent(ctx, "email.ignored", { emailId, source: "inbound", subject: parsed.subject ?? null, data: { from, to, recipients } });
  } else if (status === "quarantined") {
    await emitEvent(ctx, "email.quarantined", { emailId, source: "inbound", subject: parsed.subject ?? null, data: { from, to, verdicts } });
  }
  recomputeProcessing(ctx, emailId);
  return { emailId, status, deliveries: targets };
}

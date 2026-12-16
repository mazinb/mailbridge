import { createHash, randomUUID } from "node:crypto";
import { simpleParser, type ParsedMail } from "mailparser";
import type { Ctx } from "../context.js";
import { nowIso, threadKeyFor } from "../db.js";
import { acceptedRecipients, resolveTargets } from "../match.js";
import { emitEvent } from "../events/store.js";
import { recomputeProcessing } from "../recon/processing.js";
import { dbx } from "../store/repos/dbx.js";
import { insertAttachment } from "../store/repos/attachments.js";
import { queueDelivery } from "../store/repos/deliveries.js";
import { activeMailboxIds, findInboundByS3Key, insertInbound, linkMailbox } from "../store/repos/inbound.js";
import type { Db } from "../store/db/types.js";

/**
 * T06: link the message to every ACTIVE mailbox addressed by to/cc/envelope.
 * Runs once, at ingest — mail that arrived before a claim is never back-filled
 * (a new owner must not see the address's earlier mail); admins reach it via
 * `?scope=unclaimed`.
 */
async function linkMailboxes(db: Db, emailId: string, recipients: string[]): Promise<void> {
  const boxes = await activeMailboxIds(db, recipients);
  for (const id of boxes) await linkMailbox(db, emailId, id);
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
 * All store writes go through the repositories on the async handle (ctx.dbx; recon P3).
 */
export async function processRawObject(ctx: Ctx, key: string): Promise<ProcessResult> {
  const db = dbx(ctx);
  const existing = await findInboundByS3Key(db, key);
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
  await insertInbound(db, {
    id: emailId,
    s3_key: key,
    message_id: parsed.messageId ?? null,
    from_addr: from,
    to,
    cc,
    received_for: rcptFor.length ? rcptFor : to,
    subject: parsed.subject ?? "",
    text: text.value,
    html: html.value,
    text_truncated: text.truncated || html.truncated,
    size: raw.length,
    verdicts,
    status,
    created_at: now,
    received_at: (parsed.date ?? new Date()).toISOString(),
    thread_key: threadKeyFor(parsed.subject),
  });
  await linkMailboxes(db, emailId, recipients);

  for (const [i, a] of parsed.attachments.entries()) {
    const id = "att_" + randomUUID().replace(/-/g, "");
    const objectKey = `${ctx.cfg.aws.attachment_prefix}${emailId}/${id}`;
    await ctx.store.put(objectKey, a.content, a.contentType);
    await insertAttachment(db, {
      id,
      email_id: emailId,
      filename: a.filename ?? `attachment-${i + 1}`,
      content_type: a.contentType,
      disposition: a.contentDisposition ?? null,
      content_id: a.contentId ?? null,
      size: a.size,
      sha256: createHash("sha256").update(a.content).digest("hex"),
      object_key: objectKey,
    });
  }

  for (const t of targets) await queueDelivery(db, emailId, t, Date.now(), now);
  ctx.log("inbound processed", { emailId, status, targets, attachments: parsed.attachments.length, to: recipients.length });

  const attMeta = parsed.attachments.map((a) => ({ filename: a.filename ?? null, content_type: a.contentType, size: a.size }));
  if (status === "routed" || status === "unrouted") {
    await emitEvent(ctx, "email.received", { emailId, source: "inbound", subject: parsed.subject ?? null, data: { from, to, cc, size: raw.length, attachments: attMeta } });
  } else if (status === "ignored") {
    await emitEvent(ctx, "email.ignored", { emailId, source: "inbound", subject: parsed.subject ?? null, data: { from, to, recipients } });
  } else if (status === "quarantined") {
    await emitEvent(ctx, "email.quarantined", { emailId, source: "inbound", subject: parsed.subject ?? null, data: { from, to, verdicts } });
  }
  await recomputeProcessing(ctx, emailId);
  return { emailId, status, deliveries: targets };
}

import type { Ctx } from "../context.js";
import type { TargetConfig } from "../config.js";
import { dbx } from "../store/repos/dbx.js";
import { inboundPayloadRow, processingErrorFor } from "../store/repos/inbound.js";
import { attachmentsForMessage } from "../store/repos/messages.js";

/** The attachment entries of the `email.received` payload / receiving API, with presigned
 *  (and optionally inlined) object URLs. Reads via the messages repo (recon P6). */
export async function attachmentsFor(ctx: Ctx, emailId: string, ttl: number, inlineMax = 0) {
  const rows = await attachmentsForMessage(dbx(ctx), emailId);
  return Promise.all(
    rows.map(async (a) => ({
      id: a.id,
      filename: a.filename,
      content_type: a.content_type,
      content_disposition: a.disposition ?? "attachment",
      content_id: a.content_id,
      size: a.size,
      sha256: a.sha256,
      download_url: await ctx.store.presignGet(a.object_key, ttl, a.filename),
      ...(inlineMax > 0 && a.size <= inlineMax ? { content: (await ctx.store.get(a.object_key)).toString("base64") } : {}),
    })),
  );
}

/** Shared identity core of the message.processed / message.error payloads (F1):
 *  the lifecycle event a per-user webhook subscribed to, with enough fields to
 *  correlate the message without a follow-up API call. */
async function buildProcessingPayload(ctx: Ctx, emailId: string, type: "message.processed" | "message.error") {
  const row = await inboundPayloadRow(dbx(ctx), emailId);
  if (!row) throw new Error("unknown email " + emailId);
  return {
    type,
    created_at: new Date().toISOString(),
    data: {
      email_id: row.id,
      message_id: row.message_id,
      from: row.from_addr,
      to: row.to,
      subject: row.subject ?? "",
      ...(type === "message.error" ? { error: await processingErrorFor(dbx(ctx), emailId) } : {}),
    },
  };
}

/** `message.processed` event payload (T13 per-user webhooks). */
export const buildProcessedPayload = (ctx: Ctx, emailId: string) => buildProcessingPayload(ctx, emailId, "message.processed");

/** `message.error` event payload, carrying the current processing error. */
export const buildErrorPayload = (ctx: Ctx, emailId: string) => buildProcessingPayload(ctx, emailId, "message.error");

/** Resend-shaped `email.received` event, plus additive fields (text, html, sha256, download_url, verdicts). */
export async function buildReceivedPayload(ctx: Ctx, emailId: string, target?: TargetConfig) {
  const row = await inboundPayloadRow(dbx(ctx), emailId);
  if (!row) throw new Error("unknown email " + emailId);
  return {
    type: "email.received",
    created_at: new Date().toISOString(),
    data: {
      email_id: row.id,
      created_at: row.received_at,
      from: row.from_addr,
      to: row.to,
      cc: row.cc,
      bcc: [] as string[],
      received_for: row.received_for,
      message_id: row.message_id,
      subject: row.subject ?? "",
      text: row.text ?? "",
      html: row.html ?? "",
      text_truncated: row.text_truncated,
      verdicts: row.verdicts,
      attachments: await attachmentsFor(ctx, row.id, ctx.cfg.inbound.attachment_url_ttl_seconds, target?.inline_max_bytes ?? 0),
    },
  };
}

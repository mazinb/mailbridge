import type { Ctx } from "../context.js";
import type { TargetConfig } from "../config.js";

interface InboundRow {
  id: string; message_id: string | null; from_addr: string; to_json: string; cc_json: string; received_for_json: string;
  subject: string | null; text: string | null; html: string | null; text_truncated: number; verdicts_json: string | null; received_at: string; created_at: string;
}
interface AttRow { id: string; filename: string; content_type: string; disposition: string | null; content_id: string | null; size: number; sha256: string; object_key: string }

export async function attachmentsFor(ctx: Ctx, emailId: string, ttl: number, inlineMax = 0) {
  const rows = ctx.db.prepare("SELECT * FROM attachments WHERE email_id = ? ORDER BY rowid").all(emailId) as unknown as AttRow[];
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

/** Resend-shaped `email.received` event, plus additive fields (text, html, sha256, download_url, verdicts). */
export async function buildReceivedPayload(ctx: Ctx, emailId: string, target?: TargetConfig) {
  const row = ctx.db.prepare("SELECT * FROM inbound WHERE id = ?").get(emailId) as unknown as InboundRow | undefined;
  if (!row) throw new Error("unknown email " + emailId);
  return {
    type: "email.received",
    created_at: new Date().toISOString(),
    data: {
      email_id: row.id,
      created_at: row.received_at,
      from: row.from_addr,
      to: JSON.parse(row.to_json) as string[],
      cc: JSON.parse(row.cc_json) as string[],
      bcc: [] as string[],
      received_for: JSON.parse(row.received_for_json) as string[],
      message_id: row.message_id,
      subject: row.subject ?? "",
      text: row.text ?? "",
      html: row.html ?? "",
      text_truncated: row.text_truncated === 1,
      verdicts: row.verdicts_json ? JSON.parse(row.verdicts_json) : null,
      attachments: await attachmentsFor(ctx, row.id, ctx.cfg.inbound.attachment_url_ttl_seconds, target?.inline_max_bytes ?? 0),
    },
  };
}

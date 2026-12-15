import MailComposer from "nodemailer/lib/mail-composer/index.js";

export interface EmailBody {
  from: string;
  to: string | string[];
  cc?: string | string[];
  bcc?: string | string[];
  reply_to?: string | string[];
  replyTo?: string | string[];
  subject: string;
  html?: string;
  text?: string;
  headers?: Record<string, string>;
  in_reply_to?: string;
  attachments?: { filename: string; content?: string; path?: string; content_type?: string; content_id?: string }[];
  tags?: { name: string; value: string }[];
  scheduled_at?: string;
}

export const toList = (v: string | string[] | undefined): string[] => (v === undefined ? [] : Array.isArray(v) ? v : [v]);

export function buildMime(b: EmailBody): Promise<Buffer> {
  const headers: Record<string, string> = { ...(b.headers ?? {}) };
  if (b.in_reply_to && !headers["In-Reply-To"]) headers["In-Reply-To"] = b.in_reply_to;
  const composer = new MailComposer({
    from: b.from,
    to: toList(b.to),
    cc: toList(b.cc),
    bcc: toList(b.bcc),
    replyTo: toList(b.reply_to ?? b.replyTo),
    subject: b.subject,
    ...(b.html !== undefined ? { html: b.html } : {}),
    ...(b.text !== undefined ? { text: b.text } : {}),
    headers,
    attachments: (b.attachments ?? []).map((a) => ({
      filename: a.filename,
      content: Buffer.from(a.content ?? "", "base64"),
      ...(a.content_type ? { contentType: a.content_type } : {}),
      ...(a.content_id ? { cid: a.content_id } : {}),
    })),
  });
  return new Promise((resolve, reject) =>
    composer.compile().build((err: Error | null, msg: Buffer) => (err ? reject(err) : resolve(msg))),
  );
}

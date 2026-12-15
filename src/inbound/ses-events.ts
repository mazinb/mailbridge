import type { Ctx } from "../context.js";
import { nowIso } from "../db.js";

interface SesEvent {
  eventType?: string;
  notificationType?: string;
  mail?: { messageId?: string; destination?: string[] };
  bounce?: { bounceType?: string; bouncedRecipients?: { emailAddress: string }[] };
  complaint?: { complainedRecipients?: { emailAddress: string }[] };
}

const MAP: Record<string, string> = { Send: "sent", Delivery: "delivered", Bounce: "bounced", Complaint: "complained", Reject: "rejected", DeliveryDelay: "delayed" };

/** Apply an SES configuration-set event (SES JSON, optionally SNS-unwrapped already). Hard bounces and complaints suppress the address. */
export function handleSesEvent(ctx: Ctx, body: unknown): void {
  const ev = body as SesEvent;
  const type = ev.eventType ?? ev.notificationType;
  const id = ev.mail?.messageId;
  if (!type || !id) return;
  const last = MAP[type] ?? type.toLowerCase();
  ctx.db.prepare("UPDATE sends SET last_event=?, last_event_at=? WHERE ses_message_id=?").run(last, nowIso(), id);
  const suppress = (addrs: string[], reason: string) => {
    for (const a of addrs) ctx.db.prepare("INSERT OR IGNORE INTO suppressions (address, reason, created_at) VALUES (?,?,?)").run(a.toLowerCase(), reason, nowIso());
  };
  if (type === "Bounce" && ev.bounce?.bounceType === "Permanent") suppress((ev.bounce.bouncedRecipients ?? []).map((r) => r.emailAddress), "hard_bounce");
  if (type === "Complaint") suppress((ev.complaint?.complainedRecipients ?? []).map((r) => r.emailAddress), "complaint");
  // TODO: emit Resend-style email.bounced / email.complained webhooks to subscribed targets and alert on bounce rate.
}

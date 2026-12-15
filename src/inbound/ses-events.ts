import type { Ctx } from "../context.js";
import { nowIso } from "../db.js";
import { emitEvent, type EventType } from "../events/store.js";

interface SesEvent {
  eventType?: string;
  notificationType?: string;
  mail?: { messageId?: string; destination?: string[] };
  bounce?: { bounceType?: string; bouncedRecipients?: { emailAddress: string }[] };
  complaint?: { complainedRecipients?: { emailAddress: string }[] };
  delivery?: { timestamp?: string };
  delay?: { delayType?: string; expirationTime?: string };
}

const MAP: Record<string, string> = { Send: "sent", Delivery: "delivered", Bounce: "bounced", Complaint: "complained", Reject: "rejected", DeliveryDelay: "delayed" };

/** SES event type -> emitted event type. Only these four reach the event log/bus. */
const EMIT: Record<string, EventType> = {
  Delivery: "email.delivered",
  Bounce: "email.bounced",
  Complaint: "email.complained",
  DeliveryDelay: "email.delayed",
};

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

  const emitted = EMIT[type];
  if (!emitted) return; // sent/rejected stay out of the event log per spec
  const sendRow = ctx.db.prepare("SELECT id, subject FROM sends WHERE ses_message_id=?").get(id) as { id: string; subject: string | null } | undefined;
  const data: Record<string, unknown> = { ses_message_id: id, destination: ev.mail?.destination ?? [] };
  if (type === "Bounce") {
    data.bounce_type = ev.bounce?.bounceType ?? null;
    data.recipients = (ev.bounce?.bouncedRecipients ?? []).map((r) => r.emailAddress);
  } else if (type === "Complaint") {
    data.recipients = (ev.complaint?.complainedRecipients ?? []).map((r) => r.emailAddress);
  } else if (type === "DeliveryDelay") {
    data.delay_type = ev.delay?.delayType ?? null;
    data.expiration_time = ev.delay?.expirationTime ?? null;
  }
  // Fire-and-forget: the SES receipt path is synchronous and must not block on subscribers.
  void emitEvent(ctx, emitted, { emailId: sendRow?.id ?? null, source: "ses", subject: sendRow?.subject ?? null, data });
}

import type { Ctx } from "../context.js";
import { nowIso } from "../db.js";
import { emitEvent, type EventType } from "../events/store.js";
import { dbx } from "../store/repos/dbx.js";
import { markSendEvent, sendByMessageId, suppressAddresses } from "../store/repos/sends.js";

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
export async function handleSesEvent(ctx: Ctx, body: unknown): Promise<void> {
  const ev = body as SesEvent;
  const type = ev.eventType ?? ev.notificationType;
  const id = ev.mail?.messageId;
  if (!type || !id) return;
  const last = MAP[type] ?? type.toLowerCase();
    const db = dbx(ctx);
  await markSendEvent(db, id, last, nowIso());
  const suppress = (addrs: string[], reason: string) => suppressAddresses(db, addrs.map((a) => a.toLowerCase()), reason, nowIso());
  if (type === "Bounce" && ev.bounce?.bounceType === "Permanent") await suppress((ev.bounce.bouncedRecipients ?? []).map((r) => r.emailAddress), "hard_bounce");
  if (type === "Complaint") await suppress((ev.complaint?.complainedRecipients ?? []).map((r) => r.emailAddress), "complaint");

  const emitted = EMIT[type];
  if (!emitted) return; // sent/rejected stay out of the event log per spec
  const sendRow = await sendByMessageId(db, id);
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

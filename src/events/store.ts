import { randomUUID } from "node:crypto";
import type { Ctx } from "../context.js";
import { nowIso } from "../db.js";
import { dbx } from "../store/repos/dbx.js";
import { insertEvent } from "../store/repos/events.js";
import type { EventRecord } from "./bus.js";

/** Every event type the core emits. */
export type EventType =
  | "email.received"
  | "email.ignored"
  | "email.quarantined"
  | "email.sent"
  | "email.delivered"
  | "email.bounced"
  | "email.complained"
  | "email.delayed"
  | "delivery.failed"
  | "message.processed"
  | "message.error";

export interface EmitInput {
  emailId?: string | null;
  source: string;
  subject?: string | null;
  data?: Record<string, unknown>;
}

const EVENT_TYPES = new Set<string>([
  "email.received", "email.ignored", "email.quarantined", "email.sent",
  "email.delivered", "email.bounced", "email.complained", "email.delayed", "delivery.failed",
  "message.processed", "message.error",
]);

export const isKnownEvent = (t: string): boolean => EVENT_TYPES.has(t);

/**
 * Persist one event (via the events repository over dbx — sqlite adapter or pg,
 * recon P5) and publish it on the bus. Never throws: a storage or subscriber
 * failure must not break the emit point (inbound/send hooks).
 */
export async function emitEvent(ctx: Ctx, type: EventType, input: EmitInput): Promise<EventRecord | null> {
  const record: EventRecord = {
    id: `evt_${randomUUID().replace(/-/g, "")}`,
    type,
    ts: nowIso(),
    email_id: input.emailId ?? null,
    source: input.source,
    subject: input.subject ?? null,
    data: input.data ?? {},
  };
  try {
    await insertEvent(dbx(ctx), record);
  } catch (e) {
    ctx.log("event persist failed", { type, error: e instanceof Error ? e.message : String(e) });
    return null;
  }
  await ctx.bus.emit(record);
  return record;
}

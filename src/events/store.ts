import { randomUUID } from "node:crypto";
import type { Ctx } from "../context.js";
import { nowIso } from "../db.js";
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
  | "delivery.failed";

export interface EmitInput {
  emailId?: string | null;
  source: string;
  subject?: string | null;
  data?: Record<string, unknown>;
}

const EVENT_TYPES = new Set<string>([
  "email.received", "email.ignored", "email.quarantined", "email.sent",
  "email.delivered", "email.bounced", "email.complained", "email.delayed", "delivery.failed",
]);

export const isKnownEvent = (t: string): boolean => EVENT_TYPES.has(t);

/**
 * Persist one event and publish it on the bus. Never throws: a storage or
 * subscriber failure must not break the emit point (inbound/send hooks).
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
    ctx.db
      .prepare("INSERT INTO events (id, type, ts, email_id, source, subject, data_json) VALUES (?,?,?,?,?,?,?)")
      .run(record.id, record.type, record.ts, record.email_id, record.source, record.subject, JSON.stringify(record.data));
  } catch (e) {
    ctx.log("event persist failed", { type, error: e instanceof Error ? e.message : String(e) });
    return null;
  }
  await ctx.bus.emit(record);
  return record;
}

export interface EventRow {
  id: string;
  type: string;
  ts: string;
  email_id: string | null;
  source: string;
  subject: string | null;
  data_json: string;
}

export function rowToRecord(r: EventRow): EventRecord {
  let data: Record<string, unknown> = {};
  try {
    data = JSON.parse(r.data_json) as Record<string, unknown>;
  } catch {
    // keep {} for malformed rows
  }
  return { id: r.id, type: r.type, ts: r.ts, email_id: r.email_id, source: r.source, subject: r.subject, data };
}

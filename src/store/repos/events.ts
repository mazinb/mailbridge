import type { EventRecord } from "../../events/bus.js";
import type { Db, Row } from "../db/types.js";

/**
 * Event-log repository (recon P5): everything the core emits plus the reads behind
 * GET /v1/events and GET /v1/events/:id. The SSE stream (/v1/events/stream) reads
 * nothing here — it fan-outs from the in-process bus — but its delivered records are
 * the same EventRecord shape these reads return.
 *
 * Dialect notes (mirror repos/messages.ts):
 *  - SQL is $1..$n; the sqlite adapter rewrites to `?`, postgres binds natively.
 *  - `data_json` is TEXT on sqlite and JSONB on pg: inserts pass the raw object
 *    (the sqlite adapter stringifies objects, postgres.js binds jsonb natively);
 *    reads normalize the string (sqlite) / parsed value (pg) to the parsed object.
 *  - `ts` is ISO text on sqlite and TIMESTAMPTZ on pg: pg Dates are normalized to
 *    `toISOString()` at the read site so both stores return identical shapes.
 */

/** Persist one event row. `data` is passed as the raw object (never pre-stringified). */
export async function insertEvent(db: Db, rec: EventRecord): Promise<void> {
  await db.query(
    "INSERT INTO events (id, type, ts, email_id, source, subject, data_json) VALUES ($1, $2, $3, $4, $5, $6, $7)",
    [rec.id, rec.type, rec.ts, rec.email_id, rec.source, rec.subject, rec.data],
  );
}

export interface ListEventsFilter {
  type?: string;
  /** Inclusive lower bound on `ts` (ISO string), as accepted by GET /v1/events?since=. */
  since?: string;
  limit: number;
}

/** Newest-first page of events, filtered exactly like the /v1/events query params. */
export async function listEvents(db: Db, f: ListEventsFilter): Promise<EventRecord[]> {
  const where: string[] = [];
  const params: unknown[] = [];
  if (f.type) {
    where.push(`type = $${params.length + 1}`);
    params.push(f.type);
  }
  if (f.since) {
    where.push(`ts >= $${params.length + 1}`);
    params.push(f.since);
  }
  params.push(f.limit);
  const rows = await db.query(
    `SELECT id, type, ts, email_id, source, subject, data_json FROM events ${
      where.length ? "WHERE " + where.join(" AND ") : ""
    } ORDER BY ts DESC, id DESC LIMIT $${params.length}`,
    params,
  );
  return rows.map(normalizeEvent);
}

/** One event by id, or undefined (404 at the handler). */
export async function getEvent(db: Db, id: string): Promise<EventRecord | undefined> {
  const row = await db.one(
    "SELECT id, type, ts, email_id, source, subject, data_json FROM events WHERE id = $1",
    [id],
  );
  return row ? normalizeEvent(row) : undefined;
}

/** Normalize a driver row to the EventRecord shape both stores must return. */
function normalizeEvent(r: Row): EventRecord {
  const ts = r.ts instanceof Date ? r.ts.toISOString() : (r.ts as string);
  let data: Record<string, unknown> = {};
  const raw: unknown = r.data_json;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw) as Record<string, unknown>;
    } catch {
      // keep {} for malformed rows
    }
  } else if (raw && typeof raw === "object") {
    data = raw as Record<string, unknown>;
  }
  return {
    id: r.id as string,
    type: r.type as string,
    ts,
    email_id: (r.email_id as string | null) ?? null,
    source: r.source as string,
    subject: (r.subject as string | null) ?? null,
    data,
  };
}

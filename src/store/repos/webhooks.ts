import type { Db, Row } from "../db/types.js";

/**
 * T13 per-user webhooks store: subscription rows (url + event filter + optional
 * mailbox filter) and the AEAD parts of the whsec_ signing secret.
 *
 * Dialect notes (mirror repos/auth.ts): SQL is $1..$n. The pg mirror
 * (migrations/pg/0003_webhooks.sql) types the JSON columns JSONB and enabled
 * BOOLEAN — unlike the TEXT-shape rules tables — so reads normalize pg Dates to
 * ISO strings, parsed-JSONB arrays and booleans at this boundary; writes bind
 * raw arrays/objects (the sqlite adapter stringifies, postgres binds jsonb
 * natively — never pre-stringified JSON, it double-encodes in jsonb) and native
 * booleans.
 */

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const bool = (v: unknown): boolean => (typeof v === "boolean" ? v : Boolean(Number(v)));

/** Parse a JSON column that is a string on sqlite and already-parsed JSONB on pg. */
function safeParse(v: string): unknown {
  try {
    return JSON.parse(v);
  } catch {
    return {};
  }
}

function jsonArr(v: unknown): string[] {
  if (Array.isArray(v)) return v.map(String);
  if (typeof v === "string") {
    try {
      const p = JSON.parse(v);
      return Array.isArray(p) ? p.map(String) : [];
    } catch {
      return [];
    }
  }
  return [];
}

export interface WebhookSecretParts {
  ciphertext: string;
  iv: string;
  tag: string;
}

export interface WebhookRecord {
  id: string;
  user_id: string;
  url: string;
  /** Event types the endpoint receives; mirrored from events_json. */
  events: string[];
  /** Mailbox scope; null = every mailbox owned by user_id. */
  mailbox_ids: string[] | null;
  /** AEAD parts of the whsec_ secret; plaintext lives only in the service layer. */
  secret: WebhookSecretParts;
  enabled: boolean;
  created_at: string;
}

function toWebhook(r: Row): WebhookRecord {
  // secret_enc is a JSON string on sqlite, parsed JSONB on pg.
  const rawEnc = r.secret_enc;
    const s = (typeof rawEnc === "string" ? safeParse(rawEnc) : (rawEnc ?? {})) as Record<string, unknown>;
  return {
    id: String(r.id),
    user_id: String(r.user_id),
    url: String(r.url),
    events: jsonArr(r.events_json),
    mailbox_ids: r.mailbox_ids_json == null ? null : jsonArr(r.mailbox_ids_json),
    secret: { ciphertext: String(s.ciphertext ?? ""), iv: String(s.iv ?? ""), tag: String(s.tag ?? "") },
    enabled: bool(r.enabled),
    created_at: iso(r.created_at),
  };
}

const COLS = "id, user_id, url, events_json, mailbox_ids_json, secret_enc, enabled, created_at";

export async function insertWebhook(db: Db, w: WebhookRecord): Promise<void> {
  // JSON columns take raw values (see header) and enabled a native boolean; the
  // adapters normalize per dialect so one statement serves both stores.
  await db.query(
    "INSERT INTO webhooks_user (id, user_id, url, events_json, mailbox_ids_json, secret_enc, enabled, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
    [w.id, w.user_id, w.url, w.events, w.mailbox_ids, w.secret, w.enabled, w.created_at],
  );
}

/** Live webhooks, newest first; user_id omits for admin/all. */
export async function listWebhooks(db: Db, userId?: string): Promise<WebhookRecord[]> {
    const rows = await db.query(
    "SELECT " + COLS + " FROM webhooks_user WHERE deleted_at IS NULL" + (userId ? " AND user_id = $1" : "") + " ORDER BY created_at DESC, id DESC",
    userId ? [userId] : [],
  );
  return rows.map(toWebhook);
}

export async function getWebhookRow(db: Db, id: string): Promise<WebhookRecord | undefined> {
  const r = await db.one("SELECT " + COLS + " FROM webhooks_user WHERE id = $1 AND deleted_at IS NULL", [id]);
  return r ? toWebhook(r) : undefined;
}

/** Enabled, live webhooks — the fan-out pool (event/mailbox matching happens in the service). */
export async function listEnabledWebhooks(db: Db): Promise<WebhookRecord[]> {
  const rows = await db.query("SELECT " + COLS + " FROM webhooks_user WHERE deleted_at IS NULL AND enabled ORDER BY created_at ASC, id ASC");
  return rows.map(toWebhook);
}

export interface WebhookPatch {
  url: string;
  events: string[];
  mailbox_ids: string[] | null;
  enabled: boolean;
}

/** Full-column update; the service layer merges the patch onto the current row. */
export async function updateWebhookColumns(db: Db, id: string, p: WebhookPatch): Promise<void> {
  await db.query("UPDATE webhooks_user SET url = $1, events_json = $2, mailbox_ids_json = $3, enabled = $4 WHERE id = $5", [
    p.url,
    p.events,
    p.mailbox_ids,
    p.enabled,
    id,
  ]);
}

/** Soft-delete (audit trail keeps the row); scoped to the owner unless userId is null (admin). */
export async function softDeleteWebhook(db: Db, id: string, deletedAt: string, userId: string | null): Promise<boolean> {
  const rows = userId
    ? await db.query("UPDATE webhooks_user SET deleted_at = $1, enabled = FALSE WHERE id = $2 AND user_id = $3 AND deleted_at IS NULL RETURNING id", [
        deletedAt,
        id,
        userId,
      ])
    : await db.query("UPDATE webhooks_user SET deleted_at = $1, enabled = FALSE WHERE id = $2 AND deleted_at IS NULL RETURNING id", [deletedAt, id]);
  return rows.length > 0;
}

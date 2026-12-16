import { randomBytes } from "node:crypto";
import type { Ctx } from "../context.js";
import { nowIso } from "../db.js";
import { dbx } from "../store/repos/dbx.js";
import {
  getWebhookRow,
  insertWebhook,
  listEnabledWebhooks,
  listWebhooks as listWebhookRows,
  softDeleteWebhook,
  updateWebhookColumns,
  type WebhookRecord,
} from "../store/repos/webhooks.js";
import { queueDelivery } from "../store/repos/deliveries.js";
import { mailboxOwnedBy } from "../store/repos/rules.js";
import { decryptWithSecretsKey, encryptWithSecretsKey, secretsKey } from "./secrets.js";
import { newWebhookSecret, signSvix } from "../svix.js";
import type { EventRecord } from "../events/bus.js";
import type { Principal } from "./principal.js";

/**
 * T13 per-user webhooks: CRUD + fan-out + the delivery endpoint the dispatcher
 * (src/inbound/dispatch.ts) resolves for `wh:<id>` targets. Webhook endpoints
 * receive the same payload builders as the legacy targets, Svix-signed with the
 * per-webhook whsec_ secret (AES-256-GCM at rest, MAILBRIDGE_SECRETS_KEY).
 */

export const WEBHOOK_EVENTS = ["email.received", "message.processed", "message.error"] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

export class WebhookError extends Error {
  constructor(public status: number, public code: string, msg: string) {
    super(msg);
  }
}

/** Delivery target in the deliveries table: `wh:<webhook id>:<event>` (legacy
 *  rows from before the per-event fix have no `:<event>` suffix and always
 *  carried the email.received payload). One delivery per (webhook, event). */
export const webhookTarget = (id: string, event?: string): string => (event ? `wh:${id}:${event}` : `wh:${id}`);

/** Split a wh: delivery target; the event defaults to email.received for
 *  legacy `wh:<id>` rows queued by the pre-F1 code. */
export function parseWebhookTarget(target: string): { id: string; event: string } | undefined {
  if (!target.startsWith("wh:")) return undefined;
  const rest = target.slice(3);
    const sep = rest.indexOf(":");
  if (sep === -1) return { id: rest, event: "email.received" };
  return { id: rest.slice(0, sep), event: rest.slice(sep + 1) };
}

const isAdmin = (p: Principal): boolean => p.kind === "system" || p.isAdmin;

// ---------- schema ----------

/**
 * Postgres runtime DDL — mirrors migrations/pg/0003_webhooks.sql exactly (both
 * are IF NOT EXISTS, so apply order does not matter). On sqlite the table comes
 * from src/db.ts (openDb -> migrate).
 */
const PG_DDL = `
CREATE TABLE IF NOT EXISTS webhooks_user (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  url TEXT NOT NULL,
  events_json JSONB NOT NULL DEFAULT '[]'::jsonb,
  mailbox_ids_json JSONB,
  secret_enc JSONB NOT NULL,
  enabled BOOLEAN NOT NULL DEFAULT TRUE,
  created_at TIMESTAMPTZ NOT NULL,
  deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS webhooks_user_user_id_idx ON webhooks_user(user_id);
`;

const pgDone = new WeakSet<object>();

export async function ensureWebhooksSchema(ctx: Ctx): Promise<void> {
  const db = dbx(ctx);
  if (db.flavor !== "postgres" || pgDone.has(ctx.db)) return;
  await db.exec(PG_DDL);
  pgDone.add(ctx.db);
}

// ---------- validation ----------

function validateUrl(v: unknown): string {
  const url = typeof v === "string" ? v.trim() : "";
  if (!/^https?:\/\//i.test(url)) throw new WebhookError(422, "invalid_url", "url must be http(s)");
  return url.slice(0, 500);
}

function validateEvents(v: unknown, partial: boolean): string[] | undefined {
  if (v === undefined) return partial ? undefined : [];
  if (!Array.isArray(v)) throw new WebhookError(422, "invalid_events", "events must be an array");
  const events = [...new Set(v.map((e) => String(e)))];
  if (events.length === 0) throw new WebhookError(422, "invalid_events", "at least one event is required");
  for (const e of events) {
    if (!(WEBHOOK_EVENTS as readonly string[]).includes(e)) {
      throw new WebhookError(422, "invalid_events", "unknown event " + e + " (supported: " + WEBHOOK_EVENTS.join(", ") + ")");
    }
  }
  return events;
}

/** Absent / null / [] all mean "every mailbox I own" (stored NULL). */
async function validateMailboxes(ctx: Ctx, userId: string, v: unknown): Promise<string[] | null | undefined> {
  if (v === undefined) return undefined;
  if (v === null) return null;
  if (!Array.isArray(v)) throw new WebhookError(422, "invalid_mailbox", "mailbox_ids must be an array or null");
  const ids = [...new Set(v.map((x) => String(x)))];
  if (ids.length === 0) return null;
    for (const id of ids) {
    if (!(await mailboxOwnedBy(dbx(ctx), id, userId))) {
      throw new WebhookError(422, "invalid_mailbox", "mailbox_ids entries must be your own active mailboxes");
    }
  }
  return ids;
}

// ---------- CRUD (mirror rules.ts scoping: own rows; admin/system sees all) ----------

export interface WebhookView {
  id: string;
  user_id: string;
  url: string;
  events: string[];
  mailbox_ids: string[] | null;
  enabled: boolean;
  created_at: string;
}

const toView = (r: WebhookRecord): WebhookView => ({
  id: r.id,
  user_id: r.user_id,
  url: r.url,
  events: [...r.events],
  mailbox_ids: r.mailbox_ids ? [...r.mailbox_ids] : null,
  enabled: r.enabled,
  created_at: r.created_at,
});

export async function createWebhook(
  ctx: Ctx,
  p: Principal,
  body: Record<string, unknown>,
): Promise<WebhookView & { secret: string }> {
  await ensureWebhooksSchema(ctx);
  if (p.kind !== "user" || !p.userId) throw new WebhookError(403, "user_required", "webhooks belong to a user; sign in as a user");
  const key = secretsKey(ctx);
  if (!key) throw new WebhookError(503, "secrets_disabled", "MAILBRIDGE_SECRETS_KEY is not configured");
  const url = validateUrl(body.url);
  const events = validateEvents(body.events, false) as string[];
  const mailbox_ids = (await validateMailboxes(ctx, p.userId, body.mailbox_ids)) ?? null;
  // The plaintext whsec_ exists only in this create response (like mbk_ keys).
  const secret = newWebhookSecret();
  const record: WebhookRecord = {
    id: "whk_" + randomBytes(8).toString("hex"),
    user_id: p.userId,
    url,
    events,
    mailbox_ids,
    secret: encryptWithSecretsKey(key, secret),
    enabled: body.enabled === undefined ? true : Boolean(body.enabled),
    created_at: nowIso(),
  };
  await insertWebhook(dbx(ctx), record);
  return { ...toView(record), secret };
}

export async function listWebhookViews(ctx: Ctx, p: Principal): Promise<WebhookView[]> {
  await ensureWebhooksSchema(ctx);
  const rows = await listWebhookRows(dbx(ctx), isAdmin(p) ? undefined : p.userId ?? "");
  return rows.map(toView);
}

async function ownedWebhook(ctx: Ctx, p: Principal, id: string): Promise<WebhookRecord> {
  const row = await getWebhookRow(dbx(ctx), id);
  if (!row) throw new WebhookError(404, "not_found", "webhook not found");
  if (!isAdmin(p) && row.user_id !== p.userId) throw new WebhookError(404, "not_found", "webhook not found");
  return row;
}

export async function getWebhookView(ctx: Ctx, p: Principal, id: string): Promise<WebhookView> {
  await ensureWebhooksSchema(ctx);
  return toView(await ownedWebhook(ctx, p, id));
}

export async function updateWebhook(ctx: Ctx, p: Principal, id: string, body: Record<string, unknown>): Promise<WebhookView> {
  await ensureWebhooksSchema(ctx);
  const cur = await ownedWebhook(ctx, p, id);
  const url = body.url === undefined ? cur.url : validateUrl(body.url);
  const events = (await validateEvents(body.events, true)) ?? cur.events;
  const mailbox_ids = (await validateMailboxes(ctx, cur.user_id, body.mailbox_ids)) ?? (body.mailbox_ids === undefined ? cur.mailbox_ids : null);
  const enabled = body.enabled === undefined ? cur.enabled : Boolean(body.enabled);
  await updateWebhookColumns(dbx(ctx), id, { url, events, mailbox_ids, enabled });
  return toView({ ...cur, url, events, mailbox_ids, enabled });
}

export async function deleteWebhook(ctx: Ctx, p: Principal, id: string): Promise<boolean> {
  await ensureWebhooksSchema(ctx);
  await ownedWebhook(ctx, p, id);
  return softDeleteWebhook(dbx(ctx), id, nowIso(), isAdmin(p) ? null : p.userId ?? "");
}

/** One signed sample POST (svix headers, whsec secret); never touches the deliveries table. */
export async function sendTest(
  ctx: Ctx,
  p: Principal,
  id: string,
): Promise<{ ok: boolean; status?: number; error?: string }> {
  const row = await ownedWebhook(ctx, p, id);
  const endpoint = await webhookTargetEndpoint(ctx, row.id);
  if (!endpoint) throw new WebhookError(503, "secrets_disabled", "MAILBRIDGE_SECRETS_KEY is not configured");
  const body = JSON.stringify({ type: "test", created_at: new Date().toISOString(), data: { webhook_id: row.id, source: "mailbridge" } });
  const ts = Math.floor(Date.now() / 1000);
  const testId = "test_" + randomBytes(8).toString("hex");
  try {
    const res = await ctx.fetch(endpoint.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "user-agent": "mailbridge/0.1",
        "svix-id": testId,
        "svix-timestamp": String(ts),
        "svix-signature": signSvix({ id: testId, timestamp: ts, body, secrets: [endpoint.secret] }),
      },
      body,
      signal: AbortSignal.timeout(15000),
    });
    return { ok: res.ok, status: res.status };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// ---------- delivery endpoint (dispatch.ts, target wh:<id>) ----------

export interface WebhookEndpoint {
  url: string;
  /** Decrypted whsec_ signing secret. */
  secret: string;
}

/** Resolve a wh: delivery target to a signable endpoint; undefined = gone/disabled/unsignable. */
export async function webhookTargetEndpoint(ctx: Ctx, webhookId: string): Promise<WebhookEndpoint | undefined> {
  const row = await getWebhookRow(dbx(ctx), webhookId);
  if (!row || !row.enabled) return undefined;
  const key = secretsKey(ctx);
  if (!key) return undefined;
  try {
    return { url: row.url, secret: decryptWithSecretsKey(key, row.secret) };
  } catch {
    return undefined;
  }
}

// ---------- fan-out ----------

/**
 * Queue deliveries for one lifecycle event: every enabled webhook whose events
 * list contains the type and whose mailbox scope intersects the message's
 * mailboxes (NULL scope = every mailbox the owner has). Owner's mail only — a
 * webhook never sees another user's messages. The target carries the event
 * (`wh:<id>:<event>`), so the deliveries UNIQUE(email_id, target) admits one
 * delivery per webhook PER EVENT and dispatch builds the payload for the event
 * that queued it (multi-event subscriptions get one delivery per event).
 */
export async function queueWebhookDeliveries(ctx: Ctx, emailId: string, event: string): Promise<number> {
  await ensureWebhooksSchema(ctx);
  const db = dbx(ctx);
  const links = (await db.query(
    "SELECT mm.mailbox_id, mb.user_id FROM message_mailboxes mm JOIN mailboxes mb ON mb.id = mm.mailbox_id WHERE mm.email_id = $1",
    [emailId],
  )) as { mailbox_id: string; user_id: string }[];
  if (links.length === 0) return 0;
  const hooks = await listEnabledWebhooks(db);
  const now = Date.now();
  const at = nowIso();
  let queued = 0;
  for (const w of hooks) {
    if (!w.events.includes(event)) continue;
    const mine = links.filter((l) => l.user_id === w.user_id).map((l) => String(l.mailbox_id));
    if (mine.length === 0) continue;
    if (w.mailbox_ids && w.mailbox_ids.length > 0 && !w.mailbox_ids.some((m) => mine.includes(m))) continue;
    await queueDelivery(db, emailId, webhookTarget(w.id, event), now, at);
    queued++;
  }
  return queued;
}

/** Bus subscription for the three webhook event types (registered from app.ts). */
const watching = new WeakSet<object>();

export function watchWebhookEvents(ctx: Ctx): void {
  if (!ctx.bus || watching.has(ctx.bus)) return;
  watching.add(ctx.bus);
  for (const type of WEBHOOK_EVENTS) {
    ctx.bus.on(type, async (ev: EventRecord) => {
      if (!ev.email_id) return;
      // awaited: the bus awaits handlers, so ingest/recompute hooks (and tests)
      // observe the fan-out queue writes before their next read.
      try {
        await queueWebhookDeliveries(ctx, ev.email_id, type);
      } catch (e) {
        ctx.log("webhook fanout failed", { emailId: ev.email_id, event: type, error: e instanceof Error ? e.message : String(e) });
      }
    });
  }
}

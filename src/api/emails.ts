import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError, requireScope, type AuthVars } from "../auth.js";
import { nowIso } from "../db.js";
import { anyMatch, extractAddress } from "../match.js";
import { emitEvent } from "../events/store.js";
import { buildMime, toList, type EmailBody } from "../send/mime.js";

interface SendRow { id: string; from_addr: string; to_json: string; subject: string | null; created_at: string; last_event: string }

/** Core send path shared by `/emails` and `/emails/batch`. Returns a Response on error. */
async function sendOne(ctx: Ctx, keyName: string, b: EmailBody, idemKey?: string): Promise<{ id: string; status?: string } | Response> {
  if (!b || typeof b !== "object" || !b.from || !b.subject || !toList(b.to).length) {
    return apiError(422, "missing_required_field", "from, to and subject are required");
  }
  if (b.scheduled_at) return apiError(422, "validation_error", "scheduled_at is not supported yet (see roadmap)");
  if (!b.html && !b.text) return apiError(422, "missing_required_field", "Provide html or text");
  if ((b.attachments ?? []).some((a) => a.path)) return apiError(422, "validation_error", "attachments[].path (remote URLs) is not supported; send base64 content");
  const fromAddr = extractAddress(b.from);
  const domain = fromAddr.split("@")[1] ?? "";
  if (!domain || !anyMatch(ctx.cfg.send.allowed_from_domains, domain)) {
    return apiError(403, "invalid_from_address", `The ${domain || "from"} domain is not in send.allowed_from_domains`);
  }

  if (idemKey) {
    const hit = ctx.db.prepare("SELECT send_id FROM idempotency WHERE key=? AND api_key=?").get(idemKey, keyName) as { send_id: string } | undefined;
    if (hit) return { id: hit.send_id };
  }

  const all = [...toList(b.to), ...toList(b.cc), ...toList(b.bcc)].map(extractAddress);
  const suppressed = new Set(
    (ctx.db.prepare(`SELECT address FROM suppressions WHERE address IN (${all.map(() => "?").join(",")})`).all(...all) as { address: string }[]).map((r) => r.address),
  );
  const live = all.filter((a) => !suppressed.has(a));
  const id = randomUUID();
  const now = nowIso();
  if (live.length === 0) {
    ctx.db.prepare("INSERT INTO sends (id, api_key, from_addr, to_json, subject, created_at, last_event, last_event_at) VALUES (?,?,?,?,?,?,?,?)").run(id, keyName, fromAddr, JSON.stringify(all), b.subject, now, "suppressed", now);
    return { id, status: "suppressed" };
  }

  const raw = await buildMime(b);
  if (raw.length > ctx.cfg.send.max_bytes) return apiError(413, "payload_too_large", `Message is ${raw.length} bytes; limit ${ctx.cfg.send.max_bytes}`);
  const { messageId } = await ctx.sender.send({ raw, from: fromAddr, recipients: live, configurationSet: ctx.cfg.aws.ses_configuration_set });
  ctx.db.prepare("INSERT INTO sends (id, ses_message_id, api_key, from_addr, to_json, subject, created_at, last_event, last_event_at) VALUES (?,?,?,?,?,?,?,?,?)").run(id, messageId, keyName, fromAddr, JSON.stringify(all), b.subject, now, "sent", now);
  if (idemKey) ctx.db.prepare("INSERT OR IGNORE INTO idempotency (key, api_key, send_id, created_at) VALUES (?,?,?,?)").run(idemKey, keyName, id, now);
  await emitEvent(ctx, "email.sent", { emailId: id, source: "api", subject: b.subject, data: { from: fromAddr, to: all, api_key: keyName } });
  return { id };
}

export function emailsRoutes(ctx: Ctx): Hono<AuthVars> {
  const app = new Hono<AuthVars>();
  const auth = requireScope(ctx, "send");

  app.post("/emails", auth, async (c) => {
    const body = (await c.req.json().catch(() => null)) as EmailBody | null;
    if (!body) return apiError(400, "invalid_json", "Body must be JSON");
    const r = await sendOne(ctx, c.get("keyName"), body, c.req.header("idempotency-key"));
    return r instanceof Response ? r : c.json({ id: r.id });
  });

  app.post("/emails/batch", auth, async (c) => {
    const body = (await c.req.json().catch(() => null)) as EmailBody[] | null;
    if (!Array.isArray(body) || body.length === 0 || body.length > 100) return apiError(422, "validation_error", "Body must be an array of 1-100 emails");
    const data: { id: string }[] = [];
    for (const item of body) {
      const r = await sendOne(ctx, c.get("keyName"), item);
      if (r instanceof Response) return r;
      data.push({ id: r.id });
    }
    return c.json({ data });
  });

  app.get("/emails/:id", auth, (c) => {
    const row = ctx.db.prepare("SELECT * FROM sends WHERE id = ?").get(c.req.param("id")) as unknown as SendRow | undefined;
    if (!row) return apiError(404, "not_found", "Email not found");
    return c.json({ object: "email", id: row.id, from: row.from_addr, to: JSON.parse(row.to_json), subject: row.subject, created_at: row.created_at, last_event: row.last_event });
  });
  return app;
}

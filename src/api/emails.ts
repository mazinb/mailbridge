import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import type { Ctx } from "../context.js";
import { apiError, requireScope, type AuthVars } from "../auth.js";
import { nowIso } from "../db.js";
import { anyMatch, extractAddress } from "../match.js";
import { emitEvent } from "../events/store.js";
import { buildMime, toList, type EmailBody } from "../send/mime.js";
import { dbx } from "../store/repos/dbx.js";
import { idempotencyHit, rememberIdempotency, sendById, suppressedAmong, recordSend } from "../store/repos/sends.js";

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

  const db = dbx(ctx);
  if (idemKey) {
    const seen = await idempotencyHit(db, idemKey, keyName);
    if (seen) return { id: seen };
  }

  const all = [...toList(b.to), ...toList(b.cc), ...toList(b.bcc)].map(extractAddress);
  const suppressed = new Set(await suppressedAmong(db, all));
  const live = all.filter((a) => !suppressed.has(a));
  const id = randomUUID();
  const now = nowIso();
  if (live.length === 0) {
    await recordSend(db, { id, apiKey: keyName, fromAddr, to: all, subject: b.subject, at: now, lastEvent: "suppressed" });
    return { id, status: "suppressed" };
  }

  const raw = await buildMime(b);
  if (raw.length > ctx.cfg.send.max_bytes) return apiError(413, "payload_too_large", `Message is ${raw.length} bytes; limit ${ctx.cfg.send.max_bytes}`);
  const { messageId } = await ctx.sender.send({ raw, from: fromAddr, recipients: live, configurationSet: ctx.cfg.aws.ses_configuration_set });
  await recordSend(db, { id, sesMessageId: messageId, apiKey: keyName, fromAddr, to: all, subject: b.subject, at: now, lastEvent: "sent" });
  if (idemKey) await rememberIdempotency(db, idemKey, keyName, id, now);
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

  app.get("/emails/:id", auth, async (c) => {
    const row = await sendById(dbx(ctx), c.req.param("id"));
    if (!row) return apiError(404, "not_found", "Email not found");
    return c.json({ object: "email", id: row.id, from: row.from_addr, to: row.to, subject: row.subject, created_at: row.created_at, last_event: row.last_event });
  });
  return app;
}

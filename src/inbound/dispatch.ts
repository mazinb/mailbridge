import type { Ctx } from "../context.js";
import { resolveSecret } from "../config.js";
import { nowIso } from "../db.js";
import { signSvix } from "../svix.js";
import { buildErrorPayload, buildProcessedPayload, buildReceivedPayload } from "./payload.js";
import { emitEvent } from "../events/store.js";
import { recomputeProcessing } from "../recon/processing.js";
import { parseWebhookTarget, webhookTargetEndpoint } from "../recon/webhooks.js";
import { dbx } from "../store/repos/dbx.js";
import { dueDeliveries, failDelivery, markDeliveryOk, rescheduleDelivery, requeueDeliveries } from "../store/repos/deliveries.js";

/** Seconds before attempt n+1 (index = attempts so far). ~2 days total, then status "failed". */
export const RETRY_SCHEDULE_S = [5, 30, 300, 1800, 7200, 21600, 43200, 86400];

/** Deliver every due pending webhook once. Returns the number attempted. Safe to call on a timer. */
export async function deliverDue(ctx: Ctx, now = Date.now()): Promise<number> {
  const due = await dueDeliveries(dbx(ctx), now);
  for (const d of due) await attempt(ctx, d, now);
  return due.length;
}

async function attempt(ctx: Ctx, d: { id: number; email_id: string; target: string; attempts: number }, now: number): Promise<void> {
  let httpStatus: number | null = null;
  let error: string | null = null;
  let url: string;
  let headers: Record<string, string>;
  let body: string;
  try {
    if (d.target.startsWith("wh:")) {
      // T13 per-user webhook target: payload per the event that queued the
      // delivery (F1 — legacy `wh:<id>` rows predate per-event targets and keep
      // the email.received payload), Svix-signed with the webhook's decrypted
      // whsec_ secret. Same retry ladder as cfg targets.
      const wb = parseWebhookTarget(d.target);
      const wh = await webhookTargetEndpoint(ctx, wb!.id);
      if (!wh) throw new Error("webhook target unavailable: " + d.target);
      const payload =
        wb!.event === "message.processed"
          ? await buildProcessedPayload(ctx, d.email_id)
          : wb!.event === "message.error"
            ? await buildErrorPayload(ctx, d.email_id)
            : await buildReceivedPayload(ctx, d.email_id);
      body = JSON.stringify(payload);
      const ts = Math.floor(now / 1000);
      url = wh.url;
      headers = {
        "content-type": "application/json",
        "user-agent": "mailbridge/0.1",
        "svix-id": d.email_id,
        "svix-timestamp": String(ts),
        "svix-signature": signSvix({ id: d.email_id, timestamp: ts, body, secrets: [wh.secret] }),
      };
    } else {
      const target = ctx.cfg.targets[d.target];
      if (!target) throw new Error("target not configured: " + d.target);
      const payload = await buildReceivedPayload(ctx, d.email_id, target);
      const secret = resolveSecret(target, ctx.env);
      headers = { "content-type": "application/json", "user-agent": "mailbridge/0.1" };
      if (target.type === "ingest") {
        // Normalized shape accepted by Zoro's /api/mobile/mailbox/ingest.
        body = JSON.stringify({ emailId: d.email_id, from: payload.data.from, to: payload.data.to, cc: payload.data.cc, received_for: payload.data.received_for, subject: payload.data.subject, attachments: payload.data.attachments });
        if (secret) headers["authorization"] = "Bearer " + secret;
      } else {
        body = JSON.stringify(payload);
        const ts = Math.floor(now / 1000);
        headers["svix-id"] = d.email_id;
        headers["svix-timestamp"] = String(ts);
        if (secret) headers["svix-signature"] = signSvix({ id: d.email_id, timestamp: ts, body, secrets: secret.split(",").map((s) => s.trim()) });
      }
      url = target.url;
    }
    const res = await ctx.fetch(url, { method: "POST", headers, body, signal: AbortSignal.timeout(15000) });
    httpStatus = res.status;
    if (!res.ok) error = `HTTP ${res.status}`;
  } catch (e) {
    error = e instanceof Error ? e.message : String(e);
  }

  const attempts = d.attempts + 1;
  if (!error) {
    await markDeliveryOk(dbx(ctx), d.id, attempts, httpStatus, nowIso());
    await recomputeProcessing(ctx, d.email_id);
    return;
  }
  const delay = RETRY_SCHEDULE_S[d.attempts];
  if (delay === undefined) {
    await failDelivery(dbx(ctx), d.id, attempts, httpStatus, error, nowIso());
    ctx.log("delivery failed permanently", { emailId: d.email_id, target: d.target, error });
    await emitEvent(ctx, "delivery.failed", {
      emailId: d.email_id,
      source: "dispatch",
      data: { target: d.target, error, attempts, http_status: httpStatus },
    });
    await recomputeProcessing(ctx, d.email_id);
  } else {
    await rescheduleDelivery(dbx(ctx), d.id, attempts, now + delay * 1000, httpStatus, error, nowIso());
  }
}

/** Re-queue deliveries for an email (all targets, or one). Returns the re-queued row count. */
export async function replay(ctx: Ctx, emailId: string, target?: string): Promise<number> {
  return requeueDeliveries(dbx(ctx), emailId, target, Date.now(), nowIso());
}

import { Hono } from "hono";
import type { Context, Next } from "hono";
import { bodyLimit } from "hono/body-limit";
import { apiError } from "../auth.js";
import type { Ctx } from "../context.js";
import { processRawObject, type ProcessResult } from "../inbound/process.js";
import { dbx } from "../store/repos/dbx.js";
import { deliveryTargets } from "../store/repos/deliveries.js";
import { findInboundByS3Key } from "../store/repos/inbound.js";
import { sha256Hex, verifyIngestSignature, withinClockSkew } from "./sign.js";

/**
 * POST /ingest/raw — HMAC-signed raw MIME ingestion for fronting workers (e.g. a Cloudflare
 * Worker in front of a provider webhook). Headers:
 *   X-Mailbridge-Timestamp: unix seconds
 *   X-Mailbridge-Signature: hex HMAC-SHA256 over `${timestamp}:${sha256hex(body)}`
 * The canonical string is shared with the signer — timestamp COLON sha256hex, see
 * src/ingest/sign.ts; both sides must stay in sync.
 *
 * Auth is the HMAC itself; admin/api-key auth deliberately does NOT apply here. Bodies are
 * capped at `ingest.max_body_bytes` (25 MiB), timestamps must be within
 * `ingest.timestamp_skew_seconds` of server time, and the route is rate-limited per client IP.
 */
export function ingestRoutes(ctx: Ctx): Hono {
  const app = new Hono();
  const cfg = ctx.cfg.ingest;

  // Fixed-window per-client rate limiter (best effort, per process).
  const hits = new Map<string, { window: number; n: number }>();
  const rateLimit = async (c: Context, next: Next) => {
    const ip = c.req.header("x-forwarded-for")?.split(",")[0]?.trim() || "local";
    const window = Math.floor(Date.now() / 60_000);
    const h = hits.get(ip);
    if (!h || h.window !== window) {
      if (hits.size > 10_000) for (const [k, v] of hits) if (v.window !== window) hits.delete(k); // prune stale windows
      hits.set(ip, { window, n: 1 });
    } else h.n += 1;
    if ((hits.get(ip)?.n ?? 0) > cfg.rate_limit_per_minute) return apiError(429, "rate_limited", "Too many ingest requests; retry later");
    await next();
  };

  // In-flight pipeline runs, so concurrent replays of the same body share one run.
  const inflight = new Map<string, Promise<ProcessResult>>();

  app.post(
    "/ingest/raw",
    bodyLimit({ maxSize: cfg.max_body_bytes, onError: (c) => c.json({ statusCode: 413, name: "payload_too_large", message: "Body too large" }, 413) }),
    rateLimit,
    async (c) => {
      const secret = ctx.env[cfg.secret_env];
      if (!secret) return apiError(500, "ingest_unconfigured", `env ${cfg.secret_env} is not set`);

      const tsHeader = c.req.header("x-mailbridge-timestamp");
      const sig = c.req.header("x-mailbridge-signature") ?? "";
      if (!tsHeader || !sig) return apiError(400, "missing_signature_headers", "X-Mailbridge-Timestamp and X-Mailbridge-Signature are required");
      const ts = Number(tsHeader);
      if (!Number.isFinite(ts)) return apiError(400, "bad_timestamp", "X-Mailbridge-Timestamp must be unix seconds");
      if (!withinClockSkew(ts, Math.floor(Date.now() / 1000), cfg.timestamp_skew_seconds))
        return apiError(401, "timestamp_out_of_window", "timestamp differs from server time by more than the allowed skew");

      const raw = Buffer.from(await c.req.arrayBuffer());
      const bodySha = sha256Hex(raw);
      if (!verifyIngestSignature(secret, ts, bodySha, sig)) return apiError(401, "invalid_signature", "signature mismatch");

      // Idempotency key: sha256 of the body. Identical bytes imply an identical Message-Id, so
      // this equals the (Message-Id, sha256(body)) pair; the store key doubles as the dedupe
      // key via the UNIQUE constraint on inbound.s3_key.
      const key = `raw/ingest/${bodySha}`;
      const db = dbx(ctx);
      const stored = await findInboundByS3Key(db, key);
      if (stored) {
        const deliveries = await deliveryTargets(db, stored.id);
        return c.json({ email_id: stored.id, status: stored.status, deliveries, idempotent: true });
      }

      let mine = false;
      let run = inflight.get(key);
      if (!run) {
        mine = true;
        run = (async () => {
          await ctx.store.put(key, raw, "message/rfc822");
          return processRawObject(ctx, key);
        })();
        inflight.set(key, run);
        void run.finally(() => inflight.delete(key));
      }
      const res = await run;
      return c.json({ email_id: res.emailId, status: res.status, deliveries: res.deliveries, idempotent: !mine });
    },
  );
  return app;
}

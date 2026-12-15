/**
 * mailbridge inbound Cloudflare Email Worker.
 *
 * `email()` is invoked by Cloudflare Email Routing for every message routed to
 * the Worker. It forwards the message to the mailbridge ingest endpoint:
 *
 *   POST env.MAILBRIDGE_INGEST_URL
 *   X-Mailbridge-Timestamp:    Unix seconds (decimal string)
 *   X-Mailbridge-Signature:    hex(HMAC-SHA256(INGEST_SECRET, `${ts}:${sha256hex(body)}`))
 *   X-Mailbridge-Envelope-From: envelope MAIL FROM (message.from)
 *   X-Mailbridge-Envelope-To:   envelope RCPT TO (message.to)
 *   X-Mailbridge-Message-Id:    Message-ID header value
 *   body: the exact raw MIME bytes
 *
 * CPU budget: Workers Free allows 10 ms of CPU per invocation (Error 1102
 * "Exceeded CPU" otherwise, see https://developers.cloudflare.com/workers/platform/limits/).
 * Therefore this Worker deliberately does NOT parse MIME (mailparser-style
 * parsing of a 25 MiB message would blow the Free CPU limit). It buffers the
 * raw stream once and forwards the bytes verbatim; all parsing happens in the
 * self-hosted mailbridge service behind the ingest endpoint.
 */
import type { Env } from "./env.ts";
import { sha256Hex, signIngest } from "./sign.ts";

/** Hard message size cap: 25 MiB (Cloudflare Email Service limit). */
export const MAX_RAW_BYTES = 25 * 1024 * 1024;
/** Ingest POST timeout. */
const INGEST_TIMEOUT_MS = 8_000;

/** Envelope metadata carried alongside the raw message in the fallback path. */
interface Envelope {
  from: string;
  to: string;
  messageId: string;
}

export default {
  /**
   * Email Routing handler. `message.raw` is a single-use ReadableStream: it is
   * consumed exactly once, into one ArrayBuffer that is reused for the size
   * check, the signature and the request/fallback bodies.
   *
   * setReject is used only for permanent, reject-worthy conditions (oversize).
   * Transient problems (ingest down, timeout, network) never bounce mail —
   * they fall back to R2 + Queue so the message is retried/durable.
   */
  async email(message: ForwardableEmailMessage, env: Env, _ctx: ExecutionContext): Promise<void> {
    const raw = await new Response(message.raw).arrayBuffer();

    if (raw.byteLength > MAX_RAW_BYTES) {
      // Permanent condition: too large for the whole pipeline — bounce it now.
      message.setReject(`Message exceeds the ${MAX_RAW_BYTES}-byte mailbridge limit`);
      return;
    }

    const timestamp = Math.floor(Date.now() / 1000).toString();
    const envelope: Envelope = {
      from: message.from,
      to: message.to,
      messageId: message.headers.get("Message-ID") ?? "",
    };
    const headers: Record<string, string> = {
      "X-Mailbridge-Timestamp": timestamp,
      "X-Mailbridge-Signature": await signIngest(env.INGEST_SECRET, timestamp, raw),
      "X-Mailbridge-Envelope-From": envelope.from,
      "X-Mailbridge-Envelope-To": envelope.to,
      "X-Mailbridge-Message-Id": envelope.messageId,
    };

    try {
      const resp = await fetch(env.MAILBRIDGE_INGEST_URL, {
        method: "POST",
        headers,
        body: raw,
        signal: AbortSignal.timeout(INGEST_TIMEOUT_MS),
      });
      if (resp.ok) return;
      console.error(`ingest returned HTTP ${resp.status}; falling back`);
    } catch (err) {
      console.error(`ingest unreachable (${err instanceof Error ? err.message : String(err)}); falling back`);
    }

    // Transient failure: do NOT setReject. Park the message durably instead.
    if (fallbackEnabled(env)) await fallback(envelope, env, raw);
  },
};

/** Code default is ON; "false"/"0" (or "off") disables. */
export function fallbackEnabled(env: Env): boolean {
  const v = env.MAILBRIDGE_FALLBACK_ENABLED;
  if (v === undefined) return true;
  return !["false", "0", "off"].includes(v.toLowerCase());
}

/**
 * Durable fallback: raw message -> R2 `raw/<ts>-<rand>.eml` with the envelope
 * in customMetadata, plus a small Queue record pointing at the object.
 */
export async function fallback(envelope: Envelope, env: Env, raw: ArrayBuffer): Promise<void> {
  if (!env.MAIL_BUCKET || !env.MAIL_QUEUE) {
    console.error("fallback enabled but MAIL_BUCKET/MAIL_QUEUE bindings are missing; message dropped from runtime view");
    return;
  }
  const key = `raw/${Date.now()}-${crypto.randomUUID().replaceAll("-", "").slice(0, 12)}.eml`;
  const sha256 = await sha256Hex(raw);
  await env.MAIL_BUCKET.put(key, raw, {
    customMetadata: {
      "X-Mailbridge-Envelope-From": envelope.from,
      "X-Mailbridge-Envelope-To": envelope.to,
      "X-Mailbridge-Message-Id": envelope.messageId,
      "X-Mailbridge-Sha256": sha256,
    },
  });
  await env.MAIL_QUEUE.send({ key, sha256, ...envelope, receivedAt: new Date().toISOString() });
}

/**
 * Bindings for the mailbridge inbound Worker (see ../wrangler.jsonc).
 * Secrets (INGEST_SECRET) are set with `wrangler secret put`, never in config.
 */
export interface Env {
  /** Ingest endpoint that receives the raw MIME, e.g. https://mailbridge-ingest.getzoro.com/ingest/raw */
  MAILBRIDGE_INGEST_URL: string;
  /** HMAC-SHA256 key shared with the ingest endpoint (`wrangler secret put INGEST_SECRET`). */
  INGEST_SECRET: string;
  /**
   * "false"|"0" disables the durable R2+Queue fallback; any other value or
   * absence keeps the code default, which is ON.
   */
  MAILBRIDGE_FALLBACK_ENABLED?: string;
  /** R2 bucket used by the durable fallback (binding in wrangler.jsonc). */
  MAIL_BUCKET?: R2Bucket;
  /** Queue used by the durable fallback (binding in wrangler.jsonc). */
  MAIL_QUEUE?: Queue;
}

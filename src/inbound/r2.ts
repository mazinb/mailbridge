import { DeleteObjectCommand, GetObjectCommand, ListObjectsV2Command, S3Client } from "@aws-sdk/client-s3";
import type { Ctx } from "../context.js";
import { processRawObject } from "./process.js";
import type { InboundSource } from "./sources.js";

/**
 * Minimal object-pull surface so tests (and alternate backends) can inject fakes. The real
 * client is `R2S3Client` against Cloudflare R2's S3-compatible API.
 */
export interface R2PullClient {
  /** All keys under `prefix` (paginated). */
  listKeys(prefix: string): Promise<string[]>;
  get(key: string): Promise<Buffer>;
  del(key: string): Promise<void>;
}

/** Cloudflare R2 via its S3-compatible API (endpoint like https://<account>.r2.cloudflarestorage.com). */
export class R2S3Client implements R2PullClient {
  private readonly s3: S3Client;
  constructor(endpoint: string, accessKeyId: string, secretAccessKey: string, private readonly bucket: string) {
    this.s3 = new S3Client({ region: "auto", endpoint, credentials: { accessKeyId, secretAccessKey } });
  }
  async listKeys(prefix: string): Promise<string[]> {
    const out: string[] = [];
    let token: string | undefined;
    do {
      const page = await this.s3.send(new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token }));
      for (const o of page.Contents ?? []) if (o.Key) out.push(o.Key);
      token = page.IsTruncated ? page.NextContinuationToken : undefined;
    } while (token);
    return out;
  }
  async get(key: string): Promise<Buffer> {
    const out = await this.s3.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!out.Body) throw new Error("empty R2 body for " + key);
    return Buffer.from(await out.Body.transformToByteArray());
  }
  async del(key: string): Promise<void> {
    await this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
  }
}

export interface R2PullOptions {
  prefix: string;
  intervalMs: number;
  /** Delete from R2 once the pipeline has accepted the object (queue-drain semantics). */
  deleteAfterProcess: boolean;
}

/**
 * One poll: copy each unseen R2 object into this instance's object store, then run the normal
 * parse -> events -> deliveries pipeline via `processRawObject` (idempotent per object key:
 `inbound.s3_key` is UNIQUE). Failed objects are retried on the next poll.
 */
export async function r2PullOnce(ctx: Ctx, client: R2PullClient, opts: R2PullOptions, seen: Set<string>): Promise<number> {
  const keys = await client.listKeys(opts.prefix);
  let processed = 0;
  for (const key of keys) {
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const raw = await client.get(key);
      await ctx.store.put(key, raw, "message/rfc822");
      await processRawObject(ctx, key);
      if (opts.deleteAfterProcess) await client.del(key);
      processed++;
    } catch (e) {
      seen.delete(key); // retry on the next poll
      ctx.log("r2-pull object failed", { key, error: e instanceof Error ? e.message : String(e) });
    }
  }
  return processed;
}

/** Poll R2 on an interval; idle (logged) when `inbound.r2_pull` is not configured. */
export function r2PullSourceFromCfg(ctx: Ctx): InboundSource {
  const r2 = ctx.cfg.inbound.r2_pull;
  const client = new R2S3Client(r2.endpoint, ctx.env[r2.access_key_id_env] ?? "", ctx.env[r2.secret_access_key_env] ?? "", r2.bucket);
  return r2PullSource(ctx, client, { prefix: r2.prefix, intervalMs: r2.interval_seconds * 1000, deleteAfterProcess: r2.delete_after_process });
}

export function r2PullSource(ctx: Ctx, client: R2PullClient, opts: R2PullOptions): InboundSource {
  const seen = new Set<string>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      await r2PullOnce(ctx, client, opts, seen);
    } catch (e) {
      ctx.log("r2-pull poll error", { error: e instanceof Error ? e.message : String(e) });
    } finally {
      running = false;
    }
  };
  return {
    name: "r2-pull",
    start() {
      if (timer) return;
      const cfg = ctx.cfg.inbound.r2_pull;
      if (!cfg.endpoint || !cfg.bucket) {
        ctx.log("r2-pull source: inbound.r2_pull.endpoint/bucket not configured; idle");
        return;
      }
      void tick();
      timer = setInterval(() => void tick(), opts.intervalMs);
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
  };
}

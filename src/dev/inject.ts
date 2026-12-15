import { randomUUID } from "node:crypto";
import type { Ctx } from "../context.js";
import { processRawObject } from "../inbound/process.js";

export interface InjectResult {
  emailId: string;
  objectKey: string;
  status: string;
  deliveries: string[];
}

/**
 * Inject one raw RFC822 message through the normal inbound pipeline (LocalStore + process),
 * then let the configured sender/notifications run as usual. No network is used: with
 * `send.provider: log` nothing leaves the box, and the raw object goes to the local store.
 */
export async function injectRawMessage(ctx: Ctx, raw: Buffer | string): Promise<InjectResult> {
  const objectKey = `raw/dev-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID().slice(0, 8)}.eml`;
  await ctx.store.put(objectKey, Buffer.isBuffer(raw) ? raw : Buffer.from(raw, "utf8"), "message/rfc822");
  const res = await processRawObject(ctx, objectKey);
  ctx.log("dev inject", { emailId: res.emailId, status: res.status, key: objectKey });
  return { emailId: res.emailId, objectKey, status: res.status, deliveries: res.deliveries };
}

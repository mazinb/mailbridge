import { DeleteMessageCommand, ReceiveMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import type { Ctx } from "../context.js";
import { processRawObject } from "./process.js";
import { handleSesEvent } from "./ses-events.js";

/** Unwrap SNS envelopes; return parsed JSON body. */
export function unwrapBody(body: string): unknown {
  const j = JSON.parse(body) as { Type?: string; Message?: string };
  return j.Type === "Notification" && typeof j.Message === "string" ? JSON.parse(j.Message) : j;
}

/** S3 ObjectCreated keys (URL-decoded) under the raw prefix. Ignores s3:TestEvent and SES setup notices. */
export function s3KeysFromEvent(body: unknown, rawPrefix: string): string[] {
  const recs = (body as { Records?: { s3?: { object?: { key?: string } } }[] }).Records ?? [];
  return recs
    .map((r) => r.s3?.object?.key)
    .filter((k): k is string => typeof k === "string")
    .map((k) => decodeURIComponent(k.replace(/\+/g, " ")))
    .filter((k) => k.startsWith(rawPrefix));
}

async function loop(ctx: Ctx, client: SQSClient, queueUrl: string, signal: AbortSignal, handle: (body: unknown) => Promise<void>, name: string) {
  while (!signal.aborted) {
    try {
      const out = await client.send(new ReceiveMessageCommand({ QueueUrl: queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: 20, VisibilityTimeout: 120 }), { abortSignal: signal });
      for (const m of out.Messages ?? []) {
        try {
          await handle(unwrapBody(m.Body ?? "{}"));
          // Delete only after the work is durable. A throw leaves the message to reappear (then DLQ after maxReceiveCount).
          await client.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: m.ReceiptHandle }));
        } catch (e) {
          ctx.log(name + " message failed", { error: e instanceof Error ? e.message : String(e) });
        }
      }
    } catch (e) {
      if (signal.aborted) return;
      ctx.log(name + " poll error", { error: e instanceof Error ? e.message : String(e) });
      await new Promise((r) => setTimeout(r, 5000));
    }
  }
}

/** Long-poll the inbound (S3 notification) queue and, if configured, the SES events queue. */
export function startPollers(ctx: Ctx, signal: AbortSignal): void {
  const { inbound_queue_url, events_queue_url, region, raw_prefix } = ctx.cfg.aws;
  const client = new SQSClient({ region });
  if (inbound_queue_url) {
    void loop(ctx, client, inbound_queue_url, signal, async (body) => {
      for (const key of s3KeysFromEvent(body, raw_prefix)) await processRawObject(ctx, key);
    }, "inbound");
  } else ctx.log("aws.inbound_queue_url not set: inbound polling disabled");
  if (events_queue_url) {
    void loop(ctx, client, events_queue_url, signal, async (body) => handleSesEvent(ctx, body), "ses-events");
  }
}

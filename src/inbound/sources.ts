import type { Ctx } from "../context.js";
import { r2PullSourceFromCfg } from "./r2.js";
import { startPollers } from "./sqs.js";

/**
 * A long-lived producer of inbound mail. Implementations must be startable once per process
 * and stoppable any number of times (process shutdown calls `stop` for every source).
 */
export interface InboundSource {
  readonly name: string;
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
}

/** The signed raw-MIME HTTP route (`POST /ingest/raw`). The HTTP server itself is its lifecycle. */
function httpIngestSource(): InboundSource {
  return { name: "http-ingest", start() {}, stop() {} };
}

/** The existing SES/SQS pollers (S3 notification + SES events queues) wrapped as a source. */
function sqsSource(ctx: Ctx): InboundSource {
  let ac: AbortController | null = null;
  return {
    name: "sqs",
    start() {
      const { inbound_queue_url, events_queue_url } = ctx.cfg.aws;
      if (!inbound_queue_url && !events_queue_url) {
        ctx.log("sqs source: aws.inbound_queue_url / aws.events_queue_url not set; idle");
        return;
      }
      ac = new AbortController();
      startPollers(ctx, ac.signal);
    },
    stop() {
      ac?.abort();
      ac = null;
    },
  };
}

function buildSource(name: string, ctx: Ctx): InboundSource | null {
  switch (name) {
    case "http-ingest":
      return httpIngestSource();
    case "sqs":
      return sqsSource(ctx);
    case "r2-pull":
      return r2PullSourceFromCfg(ctx);
    default:
      return null;
  }
}

/** Instantiate every `inbound.sources` entry; unknown names are logged and skipped. */
export function createSources(ctx: Ctx): InboundSource[] {
  const out: InboundSource[] = [];
  for (const name of ctx.cfg.inbound.sources) {
    const s = buildSource(name, ctx);
    if (s) out.push(s);
    else ctx.log(`unknown inbound source "${name}"; skipping`);
  }
  return out;
}

export function startSources(sources: readonly InboundSource[], log: Ctx["log"]): void {
  for (const s of sources) {
    void Promise.resolve()
      .then(() => s.start())
      .catch((e: unknown) => log(`source ${s.name} failed to start`, { error: e instanceof Error ? e.message : String(e) }));
  }
}

export async function stopSources(sources: readonly InboundSource[]): Promise<void> {
  await Promise.allSettled(sources.map((s) => Promise.resolve().then(() => s.stop())));
}

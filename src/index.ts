import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { defaultLog, type Ctx } from "./context.js";
import { openDb } from "./db.js";
import { deliverDue } from "./inbound/dispatch.js";
import { createSources, startSources, stopSources } from "./inbound/sources.js";
import { EventBus } from "./events/bus.js";
import { LocalStore, S3Store, type ObjectStore } from "./inbound/store.js";
import { LogSender } from "./send/log.js";
import { SesSender } from "./send/ses.js";

const cfg = loadConfig();
let store: ObjectStore;
if (cfg.inbound.store === "local") {
  store = new LocalStore(cfg.inbound.local_dir, cfg.server.base_url, process.env[cfg.inbound.file_signing_secret_env] ?? "dev-only-secret");
} else {
  if (!cfg.aws.s3_bucket) throw new Error("aws.s3_bucket is required when inbound.store = s3");
  store = new S3Store(cfg.aws.region, cfg.aws.s3_bucket);
}

const ctx: Ctx = {
  cfg,
  db: openDb(cfg.database),
  store,
  sender: cfg.send.provider === "ses" ? new SesSender(cfg.aws.region) : new LogSender(),
  bus: new EventBus(),
  env: process.env,
  fetch,
  log: defaultLog,
};

const abort = new AbortController();
serve({ fetch: createApp(ctx).fetch, port: cfg.server.port }, (i) => ctx.log("mailbridge listening", { port: i.port, send: cfg.send.provider, store: cfg.inbound.store }));
const sources = createSources(ctx);
startSources(sources, ctx.log);
const timer = setInterval(() => void deliverDue(ctx).catch((e) => ctx.log("dispatch error", { error: String(e) })), 2000);

for (const sig of ["SIGINT", "SIGTERM"] as const) {
  process.on(sig, () => {
    abort.abort();
    clearInterval(timer);
    void stopSources(sources);
    process.exit(0);
  });
}

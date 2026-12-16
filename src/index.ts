import { serve } from "@hono/node-server";
import { createApp } from "./app.js";
import { loadConfig } from "./config.js";
import { defaultLog, type Ctx } from "./context.js";
import { openDb } from "./db.js";
import { deliverDue } from "./inbound/dispatch.js";
import { createSources, startSources, stopSources } from "./inbound/sources.js";
import { EventBus } from "./events/bus.js";
import { loadWorkflows } from "./workflows/schema.js";
import { WorkflowEngine } from "./workflows/engine.js";
import { LocalStore, S3Store, type ObjectStore } from "./inbound/store.js";
import { LogSender } from "./send/log.js";
import { SesSender } from "./send/ses.js";
import { PostgresDb } from "./store/db/postgres.js";
import { SqliteDb } from "./store/db/sqlite.js";

const cfg = loadConfig();
let store: ObjectStore;
if (cfg.inbound.store === "local") {
  store = new LocalStore(cfg.inbound.local_dir, cfg.server.base_url, process.env[cfg.inbound.file_signing_secret_env] ?? "dev-only-secret");
} else {
  if (!cfg.aws.s3_bucket) throw new Error("aws.s3_bucket is required when inbound.store = s3");
  store = new S3Store(cfg.aws.region, cfg.aws.s3_bucket);
}

const db = openDb(cfg.database);

const ctx: Ctx = {
  cfg,
  db,
  // Async data-layer (P1): postgres when DATABASE_URL is set, else sqlite over `db`.
  dbx: process.env.DATABASE_URL ? new PostgresDb(process.env.DATABASE_URL) : new SqliteDb(db),
  store,
  sender: cfg.send.provider === "ses" ? new SesSender(cfg.aws.region) : new LogSender(),
  bus: new EventBus(),
  env: process.env,
  fetch,
  log: defaultLog,
};

const abort = new AbortController();

// Workflow rules engine: loaded before listen so /v1/workflows is live immediately.
try {
  const wfs = loadWorkflows(cfg.workflows.dir);
  if (wfs.length > 0) {
    ctx.workflows = new WorkflowEngine(ctx, wfs);
    ctx.workflows.start();
    ctx.log("workflows loaded", { count: wfs.length, dir: cfg.workflows.dir, names: wfs.map((w) => w.name) });
  }
} catch (e) {
  ctx.log("workflow load failed", { error: e instanceof Error ? e.message : String(e) });
}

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

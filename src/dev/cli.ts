import { readFileSync } from "node:fs";
import { openDb } from "../db.js";
import { EventBus } from "../events/bus.js";
import { LocalStore } from "../inbound/store.js";
import { injectRawMessage } from "./inject.js";
import { loadConfig } from "../config.js";
import { LogSender } from "../send/log.js";
import { PostgresDb } from "../store/db/postgres.js";
import { SqliteDb } from "../store/db/sqlite.js";
import type { Ctx } from "../context.js";

/**
 * Dev inbound injector: `npm run dev:inject -- [--config path] file.eml [more.eml ...]`.
 * Stores the message via the local object store and runs the normal inbound pipeline
 * (parse, attachments, deliveries queued). With `send.provider: log` no network is used.
 */
async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  let configPath = process.env.MAILBRIDGE_CONFIG ?? "./config/mailbridge.yaml";
  const files: string[] = [];
  while (args.length) {
    const a = args.shift()!;
    if (a === "--config") configPath = args.shift() ?? configPath;
    else if (a === "-h" || a === "--help") {
      console.log("usage: npm run dev:inject -- [--config path] file.eml [more.eml ...]");
      return 0;
    } else files.push(a);
  }
  if (!files.length) {
    console.error("no .eml files given (try: npm run dev:inject -- test/fixtures/plain.eml)");
    return 2;
  }
  const cfg = loadConfig(configPath);
  const secret = process.env[cfg.inbound.file_signing_secret_env] ?? "dev-only-secret";
  const db = openDb(cfg.database);
  const ctx: Ctx = {
    cfg,
    db,
    // Async data-layer (P1): postgres when DATABASE_URL is set, else sqlite over `db`.
    dbx: process.env.DATABASE_URL ? new PostgresDb(process.env.DATABASE_URL) : new SqliteDb(db),
    // Dev tool: always local store + log sender, whatever the config's provider says.
    store: new LocalStore(cfg.inbound.local_dir, cfg.server.base_url, secret),
    sender: new LogSender(),
    bus: new EventBus(),
    env: process.env,
    fetch,
    log: (msg, extra) => console.error(JSON.stringify({ t: new Date().toISOString(), msg, ...extra })),
  };
  for (const f of files) {
    const raw = readFileSync(f);
    const res = await injectRawMessage(ctx, raw);
    console.log(JSON.stringify({ file: f, ...res }));
  }
  return 0;
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error("inject failed:", e instanceof Error ? e.message : e);
    process.exit(1);
  });

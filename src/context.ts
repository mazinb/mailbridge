import type { EventBus } from "./events/bus.js";
import type { WorkflowEngine } from "./workflows/engine.js";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { Db as AsyncDb } from "./store/db/types.js";
import type { ObjectStore } from "./inbound/store.js";
import type { Sender } from "./send/types.js";

export interface Ctx {
  cfg: Config;
  db: Db;
  /**
   * Async data-layer handle (recon P1): postgres when DATABASE_URL is set, else a
   * sqlite adapter over `db`. Repositories (src/store/repos, recon P3+) read it;
   * repo calls fall back to a sqlite adapter over `db` when it is unset, so legacy
   * test contexts keep working unchanged.
   */
  dbx?: AsyncDb;
  store: ObjectStore;
  sender: Sender;
  bus: EventBus;
  /** Loaded when cfg.workflows rules exist; routes 503 without it. */
  workflows?: WorkflowEngine;
  env: NodeJS.ProcessEnv;
  fetch: typeof fetch;
  log: (msg: string, extra?: Record<string, unknown>) => void;
}

export const defaultLog: Ctx["log"] = (msg, extra) => console.log(JSON.stringify({ t: new Date().toISOString(), msg, ...extra }));

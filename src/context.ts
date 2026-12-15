import type { EventBus } from "./events/bus.js";
import type { WorkflowEngine } from "./workflows/engine.js";
import type { Config } from "./config.js";
import type { Db } from "./db.js";
import type { ObjectStore } from "./inbound/store.js";
import type { Sender } from "./send/types.js";

export interface Ctx {
  cfg: Config;
  db: Db;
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

import type { Ctx } from "../../context.js";
import { SqliteDb } from "../db/sqlite.js";
import type { Db } from "../db/types.js";

const fallbacks = new WeakMap<object, Db>();

/**
 * The async handle repositories run on: ctx.dbx when the entrypoint configured it
 * (postgres when DATABASE_URL is set, else a sqlite adapter over the legacy handle),
 * or a cached sqlite adapter over ctx.db for contexts that never set dbx (legacy
 * test contexts — same database, so behaviour is identical).
 */
export function dbx(ctx: Ctx): Db {
  if (ctx.dbx) return ctx.dbx;
  let db = fallbacks.get(ctx);
  if (!db) {
    db = new SqliteDb(ctx.db);
    fallbacks.set(ctx, db);
  }
  return db;
}

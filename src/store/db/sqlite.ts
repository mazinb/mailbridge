import { DatabaseSync } from "node:sqlite";
import type { Db, Row } from "./types.js";

/** Db adapter over the sync node:sqlite driver (same handle the app already uses). */
export class SqliteDb implements Db {
  constructor(private readonly s: DatabaseSync) {}

  async query(sql: string, params: readonly unknown[] = []): Promise<Row[]> {
    return this.s.prepare(toQmarks(sql)).all(...bindable(params)) as Row[];
  }

  async one(sql: string, params: readonly unknown[] = []): Promise<Row | undefined> {
    return this.s.prepare(toQmarks(sql)).get(...bindable(params)) as Row | undefined;
  }

  async exec(sql: string): Promise<void> {
    this.s.exec(sql);
  }

  async tx<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    this.s.exec("BEGIN IMMEDIATE");
    try {
      const out = await fn(this);
      this.s.exec("COMMIT");
      return out;
    } catch (err) {
      try {
        this.s.exec("ROLLBACK");
      } catch {
        // transaction already rolled back (e.g. the statement itself failed the tx)
      }
      throw err;
    }
  }

  async close(): Promise<void> {
    this.s.close();
  }
}

/** $1..$n -> positional ? (placeholders must appear in ascending order). */
function toQmarks(sql: string): string {
  return sql.replace(/\$\d+/g, "?");
}

type SqliteParam = null | number | bigint | string | Uint8Array;

/** node:sqlite only accepts these bind types; callers pass the wider unknown[]. */
function bindable(params: readonly unknown[]): SqliteParam[] {
  return params as SqliteParam[];
}

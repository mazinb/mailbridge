import { DatabaseSync } from "node:sqlite";
import type { Db, Row } from "./types.js";

/** Db adapter over the sync node:sqlite driver (same handle the app already uses). */
export class SqliteDb implements Db {
  readonly flavor = "sqlite" as const;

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

/**
 * node:sqlite only accepts the SqliteParam types; callers pass the wider JS value
 * space the repos use (booleans for BOOLEAN/0-1 columns, objects/arrays for JSONB
 * columns — the postgres adapter binds those natively). Normalize here so one
 * repository SQL string runs on both adapters.
 */
function bindable(params: readonly unknown[]): SqliteParam[] {
  return params.map((p): SqliteParam => {
    if (typeof p === "boolean") return p ? 1 : 0;
    if (p === null || p === undefined) return null;
    if (typeof p === "object") {
      if (p instanceof Uint8Array) return p;
      return JSON.stringify(p);
    }
    return p as SqliteParam; // number | bigint | string
  });
}

import postgres from "postgres";
import type { Db, Row } from "./types.js";

type Sql = postgres.Sql | postgres.TransactionSql;

/**
 * Db adapter over porsager/postgres.js (v4). Connections are pooled and opened
 * lazily (no socket until the first query). tx() delegates to sql.begin, which
 * rolls back when fn throws; the handle it hands fn is a transaction-scoped Db.
 */
export class PostgresDb implements Db {
  readonly flavor = "postgres" as const;

  private readonly sql: Sql;
  private readonly owns: boolean;

  constructor(url: string, options?: postgres.Options);
  constructor(existing: Sql);
  constructor(urlOrSql: string | Sql, options?: postgres.Options) {
    this.owns = typeof urlOrSql === "string";
    this.sql =
      typeof urlOrSql === "string" ? postgres(urlOrSql, { max: 5, ...options }) : urlOrSql;
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<Row[]> {
    return (await this.sql.unsafe(sql, params as never[])) as Row[];
  }

  async one(sql: string, params: readonly unknown[] = []): Promise<Row | undefined> {
    return ((await this.sql.unsafe(sql, params as never[])) as Row[])[0];
  }

  async exec(sql: string): Promise<void> {
    await this.sql.unsafe(sql);
  }

  async tx<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
    // Pool handle: Leasing<P> extends Promise; transaction handles use savepoints.
    return (this.sql as postgres.Sql).begin((txSql) => fn(new PostgresDb(txSql)));
  }

  async close(): Promise<void> {
    if (this.owns) await (this.sql as postgres.Sql).end({ timeout: 5 });
  }
}

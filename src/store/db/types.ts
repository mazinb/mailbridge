/**
 * Data-layer abstraction (recon P1). Repositories (P3+) speak this interface; handlers never
 * touch a driver directly. SQL uses $1..$n placeholders — the postgres adapter binds them
 * natively, the sqlite adapter rewrites them to `?` (positional, ascending order; avoid
 * $n digits inside string literals).
 */
export type Row = Record<string, unknown>;

/** Which SQL dialect a handle speaks; repositories branch on it (search, tie-breaks). */
export type DbFlavor = "sqlite" | "postgres";

export interface Db {
  readonly flavor: DbFlavor;
  /** Run a statement, return every row (empty array for non-SELECTs without RETURNING). */
  query(sql: string, params?: readonly unknown[]): Promise<Row[]>;
  /** First row or undefined. */
  one(sql: string, params?: readonly unknown[]): Promise<Row | undefined>;
  /** Run one or more statements with no parameters (DDL, multi-statement scripts). */
  exec(sql: string): Promise<void>;
  /** Run fn inside a transaction; commits on success, rolls back on throw. */
  tx<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

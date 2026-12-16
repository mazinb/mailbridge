import { DatabaseSync } from "node:sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { PostgresDb } from "../src/store/db/postgres.js";
import { SqliteDb } from "../src/store/db/sqlite.js";
import type { Db } from "../src/store/db/types.js";

/**
 * recon P1 acceptance: the same statements round-trip identically through the
 * sqlite adapter (:memory:) and the postgres adapter (TEST_DATABASE_URL, the
 * mailbridge_test db in recon-pg), and tx() commits on success / rolls back on error.
 * Postgres legs skip when TEST_DATABASE_URL is unset so the suite stays green
 * on machines without recon-pg.
 */

const TEST_URL = process.env.TEST_DATABASE_URL;

/** Identical SQL (with $1 placeholders) run against both adapters. */
const DDL = `
DROP TABLE IF EXISTS adapter_probe;
CREATE TABLE adapter_probe (
  id TEXT PRIMARY KEY,
  n INTEGER NOT NULL,
  note TEXT
)`;
const INSERT = "INSERT INTO adapter_probe (id, n, note) VALUES ($1, $2, $3)";
const SELECT_BY_N = "SELECT id, note FROM adapter_probe WHERE n = $1 ORDER BY id";
const IDS = "SELECT id FROM adapter_probe ORDER BY id";

async function seed(db: Db): Promise<void> {
  await db.exec(DDL);
  await db.query(INSERT, ["a", 1, "first"]);
  await db.query(INSERT, ["b", 1, "second"]);
  await db.query(INSERT, ["c", 2, "third"]);
}

describe("sqlite adapter", () => {
  it("round-trips $1-placeholder queries", async () => {
    const db = new SqliteDb(new DatabaseSync(":memory:"));
    try {
      await seed(db);
      expect(await db.query(SELECT_BY_N, [1])).toEqual([
        { id: "a", note: "first" },
        { id: "b", note: "second" },
      ]);
      expect(await db.one(SELECT_BY_N, [2])).toEqual({ id: "c", note: "third" });
      expect(await db.one("SELECT id FROM adapter_probe WHERE n = $1", [99])).toBeUndefined();
    } finally {
      await db.close();
    }
  });

  it("tx commits on success and rolls back on error", async () => {
    const db = new SqliteDb(new DatabaseSync(":memory:"));
    try {
      await db.exec(DDL);
      await db.tx(async (tx) => {
        await tx.query(INSERT, ["ok", 1, "kept"]);
      });
      await expect(
        db.tx(async (tx) => {
          await tx.query(INSERT, ["lost", 2, "rolled back"]);
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");
      expect(await db.one(IDS)).toEqual({ id: "ok" });
    } finally {
      await db.close();
    }
  });
});

describe("postgres adapter (TEST_DATABASE_URL -> mailbridge_test)", () => {
  const db = TEST_URL ? new PostgresDb(TEST_URL) : null;
  afterAll(async () => {
    await db?.close();
  });

  it.skipIf(!db)("round-trips the same statements as sqlite", async () => {
    await seed(db!);
    expect(await db!.query(SELECT_BY_N, [1])).toEqual([
      { id: "a", note: "first" },
      { id: "b", note: "second" },
    ]);
    expect(await db!.one(SELECT_BY_N, [2])).toEqual({ id: "c", note: "third" });
    expect(await db!.one("SELECT id FROM adapter_probe WHERE n = $1", [99])).toBeUndefined();
  });

  it.skipIf(!db)("tx commits on success and rolls back on error", async () => {
    await db!.exec("DROP TABLE IF EXISTS adapter_probe; CREATE TABLE adapter_probe (id TEXT PRIMARY KEY, n INTEGER NOT NULL, note TEXT)");
    await db!.tx(async (tx) => {
      await tx.query(INSERT, ["ok", 1, "kept"]);
    });
    await expect(
      db!.tx(async (tx) => {
        await tx.query(INSERT, ["lost", 2, "rolled back"]);
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(await db!.one(IDS)).toEqual({ id: "ok" });
  });
});

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import postgres from "postgres";

export interface PgMigrateResult {
  /** Migration files applied by this run, in order. */
  applied: string[];
  /** Migration files already recorded in schema_migrations (skipped). */
  skipped: string[];
}

/**
 * Apply every migrations/pg/*.sql in filename order, tracking applied files in
 * schema_migrations. Idempotent: already-applied files are skipped, so running
 * it twice applies 0 the second time. Each file runs inside a transaction
 * together with its schema_migrations row.
 */
export async function migratePg(url: string, dir = "migrations/pg"): Promise<PgMigrateResult> {
  const sql = postgres(url, { max: 1, onnotice: () => {} });
  try {
    await sql`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        name TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `;
    const done = new Set(
      (await sql`SELECT name FROM schema_migrations`).map((r) => r.name as string),
    );
    const files = readdirSync(dir)
      .filter((f) => f.endsWith(".sql"))
      .sort();
    const applied: string[] = [];
    const skipped: string[] = [];
    for (const file of files) {
      if (done.has(file)) {
        skipped.push(file);
        continue;
      }
      const statements = readFileSync(join(dir, file), "utf8");
      await sql.begin(async (tx) => {
        await tx.unsafe(statements);
        await tx`INSERT INTO schema_migrations (name) VALUES (${file})`;
      });
      applied.push(file);
    }
    return { applied, skipped };
  } finally {
    await sql.end({ timeout: 5 });
  }
}

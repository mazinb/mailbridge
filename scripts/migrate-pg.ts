/**
 * migrate:pg — apply migrations/pg/*.sql to the Postgres database in DATABASE_URL
 * (or the connection string given as argv[2]). Never prints the URL (it carries
 * the password). Idempotent: see src/store/pgmigrate.ts.
 *
 * Usage: npm run migrate:pg
 */
import { migratePg } from "../src/store/pgmigrate.js";

const url = process.argv[2] ?? process.env.DATABASE_URL;
if (!url) {
  console.error("migrate:pg: DATABASE_URL is not set (or pass the url as argv[2])");
  process.exit(1);
}

const { applied, skipped } = await migratePg(url);
console.log(
  `migrate:pg: applied ${applied.length} (${applied.join(", ") || "none"}); already applied ${skipped.length}`,
);

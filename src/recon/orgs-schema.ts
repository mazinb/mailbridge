import type { Ctx } from "../context.js";
import { dbx } from "../store/repos/dbx.js";

/**
 * P1 org scaffolding runtime ensure (mirrors src/recon/webhooks.ts): the Postgres
 * DDL matches migrations/pg/0004_workflow_p1.sql exactly — both are idempotent, so
 * apply order never matters. On sqlite the tables come from src/db.ts (openDb ->
 * migrate, including the guarded backfill); this ensure is a no-op there.
 *
 * The guarded backfill (one personal org per user, owner membership, org_id
 * stamps) only touches rows where the value is still missing, so re-running — or
 * running after the migration — changes nothing.
 */
const PG_DDL = `
CREATE TABLE IF NOT EXISTS orgs (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE TABLE IF NOT EXISTS org_members (
  org_id TEXT NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('owner', 'member')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS org_members_user_id_idx ON org_members(user_id);
ALTER TABLE api_keys_user ADD COLUMN IF NOT EXISTS org_id TEXT;
INSERT INTO orgs (id, name, created_at)
SELECT 'org_' || substr(u.id, 5), u.email || ' (personal)', now()
FROM users u
WHERE NOT EXISTS (SELECT 1 FROM org_members om WHERE om.user_id = u.id)
ON CONFLICT (id) DO NOTHING;
INSERT INTO org_members (org_id, user_id, role, created_at)
SELECT 'org_' || substr(u.id, 5), u.id, 'owner', now()
FROM users u
WHERE NOT EXISTS (SELECT 1 FROM org_members om WHERE om.user_id = u.id)
ON CONFLICT (org_id, user_id) DO NOTHING;
UPDATE api_keys_user SET org_id = (
  SELECT om.org_id FROM org_members om WHERE om.user_id = api_keys_user.user_id AND om.role = 'owner' LIMIT 1
) WHERE org_id IS NULL;
`;

const pgDone = new WeakSet<object>();

export async function ensureOrgsSchema(ctx: Ctx): Promise<void> {
  const db = dbx(ctx);
  if (db.flavor !== "postgres" || pgDone.has(ctx.db)) return;
  await db.exec(PG_DDL);
  pgDone.add(ctx.db);
}

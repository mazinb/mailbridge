import type { Db, Row } from "../db/types.js";

/**
 * Workflow-builder P1 org scaffolding: personal orgs and memberships.
 *
 * P1 keeps a 1:1 shape — every user gets exactly one personal org at creation
 * (backfilled for pre-existing users by migrations/pg/0004_workflow_p1.sql and
 * the runtime ensure in src/recon/orgs-schema.ts) and is its owner. Rule access
 * is "own OR in an org I belong to", which with the 1:1 backfill behaves exactly
 * like the pre-P1 per-user visibility.
 *
 * Dialect notes (mirror repos/rules.ts): SQL is $1..$n; both stores keep TEXT
 * ids and the repo never returns rows raw.
 */

export const ORG_ID_PREFIX = "org_";

/** org id for a user's personal org: 'usr_<hex>' -> 'org_<hex>' (matches the migration backfill). */
export const personalOrgIdFor = (userId: string): string => ORG_ID_PREFIX + userId.slice(4);

export interface OrgRecord {
  id: string;
  name: string;
  created_at: string;
}

function toOrg(r: Row): OrgRecord {
  return { id: String(r.id), name: String(r.name), created_at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at) };
}

/** The orgs whose membership row exists for this user (never empty after ensure/backfill). */
export async function orgIdsForUser(db: Db, userId: string): Promise<string[]> {
  const rows = await db.query("SELECT org_id FROM org_members WHERE user_id = $1 ORDER BY created_at, org_id", [userId]);
  return rows.map((r) => String(r.org_id));
}

export async function isOrgMember(db: Db, userId: string, orgId: string): Promise<boolean> {
  return !!(await db.one("SELECT 1 AS x FROM org_members WHERE org_id = $1 AND user_id = $2", [orgId, userId]));
}

/** The user's personal org id, or undefined when none exists yet (pre-backfill row). */
export async function personalOrgId(db: Db, userId: string): Promise<string | undefined> {
  const r = await db.one("SELECT org_id FROM org_members WHERE user_id = $1 AND role = 'owner' LIMIT 1", [userId]);
  return r ? String(r.org_id) : undefined;
}

/**
 * Ensure the user's personal org exists and return its id. Idempotent: guarded
 * inserts on both the org and the membership, so re-running is a no-op. Called
 * at user creation (login upsert) and before stamping org_id on new rules.
 */
export async function ensurePersonalOrg(db: Db, userId: string, email?: string): Promise<string> {
  const existing = await personalOrgId(db, userId);
  if (existing) return existing;
  const id = personalOrgIdFor(userId);
  const now = new Date().toISOString();
  const name = (email ?? `user ${userId}`) + " (personal)";
  // sqlite has no ON CONFLICT DO NOTHING parser for this shape via the shared
  // string; INSERT OR IGNORE is sqlite-only. Branch on the flavor, same semantics.
  if (db.flavor === "postgres") {
    await db.query("INSERT INTO orgs (id, name, created_at) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING", [id, name, now]);
    await db.query("INSERT INTO org_members (org_id, user_id, role, created_at) VALUES ($1,$2,'owner',$3) ON CONFLICT (org_id, user_id) DO NOTHING", [id, userId, now]);
  } else {
    await db.query("INSERT OR IGNORE INTO orgs (id, name, created_at) VALUES ($1,$2,$3)", [id, name, now]);
    await db.query("INSERT OR IGNORE INTO org_members (org_id, user_id, role, created_at) VALUES ($1,$2,'owner',$3)", [id, userId, now]);
  }
  return (await personalOrgId(db, userId)) ?? id;
}

import type { Db, Row } from "../db/types.js";

/**
 * Recon identity repository (recon P7): users, magic-link tokens, sessions and
 * per-user API keys — the reads/writes behind src/recon/{auth,principal,apikeys,google}.ts.
 *
 * Dialect notes (mirror repos/events.ts): SQL is $1..$n. Here the pg mirror
 * (migrations/pg/0001_init.sql) types these tables properly — BOOLEAN and
 * TIMESTAMPTZ — unlike the TEXT-shape rules tables, so reads normalize pg Dates
 * to ISO strings and booleans at this boundary; writes bind native booleans
 * (sqlite adapter normalizes them to 1/0) and ISO text (cast to timestamptz by
 * comparison context).
 */

const iso = (v: unknown): string => (v instanceof Date ? v.toISOString() : String(v));
const bool = (v: unknown): boolean => typeof v === "boolean" ? v : Boolean(Number(v));

// ---------- users ----------

export async function userIdByEmail(db: Db, email: string): Promise<string | undefined> {
  const r = await db.one("SELECT id FROM users WHERE email = $1", [email]);
  return r ? String(r.id) : undefined;
}

/** Login upsert: refresh is_admin + last_login_at, insert on first sight. Returns the id. */
export async function upsertUserOnLogin(db: Db, userId: string, email: string, isAdmin: boolean, at: string): Promise<string> {
  const existing = await userIdByEmail(db, email);
  if (existing) {
    await db.query("UPDATE users SET is_admin = $1, last_login_at = $2 WHERE id = $3", [isAdmin, at, existing]);
    return existing;
  }
  await db.query("INSERT INTO users (id, email, is_admin, created_at, last_login_at) VALUES ($1, $2, $3, $4, $5)", [
    userId,
    email,
    isAdmin,
    at,
    at,
  ]);
  return userId;
}

// ---------- login tokens (magic links) ----------

export async function countRecentTokens(db: Db, email: string, sinceIso: string): Promise<number> {
  const r = await db.one("SELECT COUNT(*) AS n FROM login_tokens WHERE email = $1 AND created_at > $2", [email, sinceIso]);
  return Number(r?.n ?? 0);
}

export async function insertLoginToken(db: Db, t: { token_hash: string; email: string; expires_at: string; created_at: string }): Promise<void> {
  await db.query("INSERT INTO login_tokens (token_hash, email, expires_at, created_at) VALUES ($1, $2, $3, $4)", [
    t.token_hash,
    t.email,
    t.expires_at,
    t.created_at,
  ]);
}

export interface LoginToken {
  token_hash: string;
  email: string;
  expires_at: string;
  used_at: string | null;
}

export async function loginTokenByHash(db: Db, tokenHash: string): Promise<LoginToken | undefined> {
  const r = await db.one("SELECT token_hash, email, expires_at, used_at FROM login_tokens WHERE token_hash = $1", [tokenHash]);
  return r ? { token_hash: String(r.token_hash), email: String(r.email), expires_at: iso(r.expires_at), used_at: r.used_at == null ? null : iso(r.used_at) } : undefined;
}

/** Single-use flip; returns false when another caller won the race. */
export async function markTokenUsed(db: Db, tokenHash: string, at: string): Promise<boolean> {
  const rows = await db.query("UPDATE login_tokens SET used_at = $1 WHERE token_hash = $2 AND used_at IS NULL RETURNING token_hash", [at, tokenHash]);
  return rows.length > 0;
}

// ---------- sessions ----------

export async function insertSession(db: Db, s: { id_hash: string; user_id: string; expires_at: string; created_at: string; user_agent: string | null }): Promise<void> {
  await db.query("INSERT INTO sessions (id_hash, user_id, expires_at, created_at, user_agent) VALUES ($1, $2, $3, $4, $5)", [
    s.id_hash,
    s.user_id,
    s.expires_at,
    s.created_at,
    s.user_agent,
  ]);
}

export async function revokeSession(db: Db, idHash: string, at: string): Promise<void> {
  await db.query("UPDATE sessions SET revoked_at = $1 WHERE id_hash = $2 AND revoked_at IS NULL", [at, idHash]);
}

export interface SessionPrincipal {
  user_id: string;
  email: string;
  is_admin: boolean;
}

/** Live session -> user principal row (revoked/expired sessions do not resolve). */
export async function sessionPrincipalByHash(db: Db, idHash: string, nowIso: string): Promise<SessionPrincipal | undefined> {
  const r = await db.one(
    `SELECT u.id AS user_id, u.email, u.is_admin FROM sessions s JOIN users u ON u.id = s.user_id
     WHERE s.id_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > $2`,
    [idHash, nowIso],
  );
  return r ? { user_id: String(r.user_id), email: String(r.email), is_admin: bool(r.is_admin) } : undefined;
}

// ---------- per-user API keys ----------

export async function insertApiKey(db: Db, k: { id: string; user_id: string; name: string; prefix: string; key_hash: string; created_at: string }): Promise<void> {
  await db.query("INSERT INTO api_keys_user (id, user_id, name, prefix, key_hash, created_at) VALUES ($1, $2, $3, $4, $5, $6)", [
    k.id,
    k.user_id,
    k.name,
    k.prefix,
    k.key_hash,
    k.created_at,
  ]);
}

export interface ApiKeyRow {
  id: string;
  name: string;
  prefix: string;
  created_at: string;
  last_used_at: string | null;
}

export async function listApiKeys(db: Db, userId: string): Promise<ApiKeyRow[]> {
  const rows = await db.query(
    "SELECT id, name, prefix, created_at, last_used_at FROM api_keys_user WHERE user_id = $1 AND revoked_at IS NULL ORDER BY created_at DESC, id DESC",
    [userId],
  );
  return rows.map((r: Row) => ({
    id: String(r.id),
    name: String(r.name),
    prefix: String(r.prefix),
    created_at: iso(r.created_at),
    last_used_at: r.last_used_at == null ? null : iso(r.last_used_at),
  }));
}

export async function liveApiKeyForUser(db: Db, id: string, userId: string): Promise<boolean> {
  return !!(await db.one("SELECT id FROM api_keys_user WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL", [id, userId]));
}

export async function revokeApiKey(db: Db, id: string, at: string): Promise<void> {
  await db.query("UPDATE api_keys_user SET revoked_at = $1 WHERE id = $2", [at, id]);
}

/** Bearer key -> principal row; revoked keys do not resolve. */
export async function apiKeyPrincipalByHash(db: Db, keyHash: string): Promise<(SessionPrincipal & { key_id: string }) | undefined> {
  const r = await db.one(
    `SELECT k.id AS key_id, k.user_id, u.email, u.is_admin FROM api_keys_user k JOIN users u ON u.id = k.user_id
     WHERE k.key_hash = $1 AND k.revoked_at IS NULL`,
    [keyHash],
  );
  return r ? { key_id: String(r.key_id), user_id: String(r.user_id), email: String(r.email), is_admin: bool(r.is_admin) } : undefined;
}

/** Throttled last_used_at touch: at most one write per throttle window per key. */
export async function touchApiKey(db: Db, keyId: string, staleBeforeIso: string, nowIso: string): Promise<void> {
  await db.query("UPDATE api_keys_user SET last_used_at = $1 WHERE id = $2 AND (last_used_at IS NULL OR last_used_at < $3)", [
    nowIso,
    keyId,
    staleBeforeIso,
  ]);
}

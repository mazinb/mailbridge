import { createHash, timingSafeEqual } from "node:crypto";
import { getCookie } from "hono/cookie";
import type { MiddlewareHandler } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { nowIso } from "../db.js";
import { dbx } from "../store/repos/dbx.js";
import { apiKeyPrincipalByHash, sessionPrincipalByHash, touchApiKey } from "../store/repos/auth.js";

/** Recon session cookie (distinct from the /ui admin cookie `mailbridge_ui`). */
export const SESSION_COOKIE = "recon_session";

/** last_used_at is written at most once per this many seconds per key. */
const LAST_USED_THROTTLE_S = 60;

export interface Principal {
  kind: "user" | "system";
  userId?: string;
  email?: string;
  isAdmin: boolean;
}

export type PrincipalVars = { Variables: { principal: Principal } };

export const sha256hex = (s: string): string => createHash("sha256").update(s).digest("hex");

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Resolve a `recon_session` cookie to a user principal, or undefined. */
export async function principalFromCookie(ctx: Ctx, raw: string | undefined): Promise<Principal | undefined> {
  if (!raw) return undefined;
  const row = await sessionPrincipalByHash(dbx(ctx), sha256hex(raw), nowIso());
  if (!row) return undefined;
  return { kind: "user", userId: row.user_id, email: row.email, isAdmin: row.is_admin };
}

/**
 * Resolve `Bearer mbk_...` (T04): sha256 of the presented key is looked up in
 * api_keys_user; revoked keys do not resolve. Touches last_used_at, throttled
 * so bursts of requests do not spam writes.
 */
export async function principalFromBearerKey(ctx: Ctx, token: string | undefined): Promise<Principal | undefined> {
  if (!token) return undefined;
  const row = await apiKeyPrincipalByHash(dbx(ctx), sha256hex(token));
  if (!row) return undefined;
  const staleBefore = new Date(Date.now() - LAST_USED_THROTTLE_S * 1000).toISOString();
  await touchApiKey(dbx(ctx), row.key_id, staleBefore, nowIso());
  return { kind: "user", userId: row.user_id, email: row.email, isAdmin: row.is_admin };
}

/** Legacy config `api_keys` (e.g. MAILBRIDGE_KEY_DEV) act as the system principal: admin scope, unchanged behavior. */
export function principalFromLegacyKey(ctx: Ctx, token: string | undefined): Principal | undefined {
  if (!token) return undefined;
  for (const k of ctx.cfg.api_keys) {
    const secret = (k.key_env ? ctx.env[k.key_env] : undefined) || k.key;
    if (secret && safeEq(secret, token)) return { kind: "system", isAdmin: true };
  }
  return undefined;
}

/**
 * Gatekeeper for /v1 recon endpoints. Resolution order (RECON.md §1):
 * session cookie -> `Authorization: Bearer mbk_...` per-user key -> legacy
 * config api_keys (system principal). Callers keep reading `c.var.principal`.
 */
export const requirePrincipal =
  (ctx: Ctx): MiddlewareHandler<PrincipalVars> =>
  async (c, next) => {
    let principal = await principalFromCookie(ctx, getCookie(c, SESSION_COOKIE));
    if (!principal) {
      const bearer = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "")?.[1]?.trim();
      principal = (await principalFromBearerKey(ctx, bearer)) ?? principalFromLegacyKey(ctx, bearer);
    }
    if (!principal) return apiError(401, "unauthorized", "Sign in to continue");
    c.set("principal", principal);
    return next();
  };

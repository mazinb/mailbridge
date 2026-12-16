import { createHash } from "node:crypto";
import { getCookie } from "hono/cookie";
import type { MiddlewareHandler } from "hono";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { nowIso } from "../db.js";

/** Recon session cookie (distinct from the /ui admin cookie `mailbridge_ui`). */
export const SESSION_COOKIE = "recon_session";

export interface Principal {
  kind: "user" | "system";
  userId?: string;
  email?: string;
  isAdmin: boolean;
}

export type PrincipalVars = { Variables: { principal: Principal } };

export const sha256hex = (s: string): string => createHash("sha256").update(s).digest("hex");

/** Resolve a `recon_session` cookie to a user principal, or undefined. */
export function principalFromCookie(ctx: Ctx, raw: string | undefined): Principal | undefined {
  if (!raw) return undefined;
  const row = ctx.db
    .prepare(
      `SELECT u.id AS user_id, u.email, u.is_admin FROM sessions s JOIN users u ON u.id = s.user_id
       WHERE s.id_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ?`,
    )
    .get(sha256hex(raw), nowIso()) as { user_id: string; email: string; is_admin: number } | undefined;
  if (!row) return undefined;
  return { kind: "user", userId: row.user_id, email: row.email, isAdmin: row.is_admin === 1 };
}

/**
 * Gatekeeper for /v1 recon endpoints. T03 resolves the session cookie only;
 * T04 adds Bearer user keys and the legacy config keys (system principal) at
 * the marked seam — callers keep reading `c.var.principal`.
 */
export function requirePrincipal(ctx: Ctx): MiddlewareHandler<PrincipalVars> {
  return async (c, next) => {
    const principal = principalFromCookie(ctx, getCookie(c, SESSION_COOKIE));
    // T04 seam: Bearer mb_... user keys, then legacy api_keys -> { kind: "system", isAdmin: true }.
    if (!principal) return apiError(401, "unauthorized", "Sign in to continue");
    c.set("principal", principal);
    return next();
  };
}

import { timingSafeEqual } from "node:crypto";
import type { MiddlewareHandler } from "hono";
import type { Ctx } from "./context.js";

export type Scope = "send" | "receive-read" | "admin";
export type AuthVars = { Variables: { keyName: string } };

export function apiError(status: number, name: string, message: string): Response {
  return new Response(JSON.stringify({ statusCode: status, name, message }), { status, headers: { "content-type": "application/json" } });
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Bearer auth against `api_keys` in config. `admin` scope implies all scopes. */
export function requireScope(ctx: Ctx, scope: Scope): MiddlewareHandler<AuthVars> {
  return async (c, next) => {
    const m = /^Bearer\s+(.+)$/i.exec(c.req.header("authorization") ?? "");
    if (!m?.[1]) return apiError(401, "missing_api_key", "Missing or malformed Authorization: Bearer <key> header");
    const presented = m[1].trim();
    for (const k of ctx.cfg.api_keys) {
      const secret = (k.key_env ? ctx.env[k.key_env] : undefined) || k.key;
      if (!secret || !safeEq(secret, presented)) continue;
      if (!k.scopes.includes(scope) && !k.scopes.includes("admin")) return apiError(403, "restricted_api_key", `API key "${k.name}" lacks scope "${scope}"`);
      c.set("keyName", k.name);
      return next();
    }
    return apiError(401, "invalid_api_key", "API key is invalid");
  };
}

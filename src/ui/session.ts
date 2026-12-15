import { createHmac, timingSafeEqual } from "node:crypto";
import { getCookie, setCookie } from "hono/cookie";
import type { Context, MiddlewareHandler } from "hono";
import type { Ctx } from "../context.js";

export const SESSION_COOKIE = "mailbridge_ui";
export const SESSION_TTL_S = 12 * 3600;

export type SessionVars = { Variables: { session: Session } };

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

/** Secret for signing session cookies: MAILBRIDGE_SESSION_SECRET, else the file-signing secret, else a dev fallback. */
export function sessionSecret(ctx: Ctx): string {
  return (
    ctx.env["MAILBRIDGE_SESSION_SECRET"] ||
    (ctx.cfg.inbound.file_signing_secret_env ? ctx.env[ctx.cfg.inbound.file_signing_secret_env] : undefined) ||
    "mailbridge-dev-session"
  );
}

export interface Session {
  name: string;
  exp: number;
}

function sign(payload: string, secret: string): string {
  return createHmac("sha256", secret).update(payload).digest("base64url");
}

function makeSessionValue(name: string, secret: string, now = Date.now()): { value: string; maxAge: number } {
  const exp = Math.floor(now / 1000) + SESSION_TTL_S;
  const payload = `${exp}.${Buffer.from(name).toString("base64url")}`;
  return { value: `${payload}.${sign(payload, secret)}`, maxAge: SESSION_TTL_S };
}

/** Set the session cookie for an authenticated admin. */
export function issueSession(ctx: Ctx, c: Context, name: string): void {
  const { value, maxAge } = makeSessionValue(name, sessionSecret(ctx));
  setCookie(c, SESSION_COOKIE, value, { httpOnly: true, sameSite: "Lax", path: "/", maxAge });
}

export function readSession(value: string | undefined, secret: string, now = Date.now()): Session | undefined {
  if (!value) return undefined;
  const parts = value.split(".");
  if (parts.length !== 3) return undefined;
  const [expRaw, nameRaw, sig] = parts as [string, string, string];
  const exp = Number(expRaw);
  if (!Number.isFinite(exp) || exp * 1000 < now) return undefined;
  const payload = `${expRaw}.${nameRaw}`;
  if (!safeEq(sig, sign(payload, secret))) return undefined;
  const name = Buffer.from(nameRaw, "base64url").toString("utf8");
  return { name, exp };
}

/**
 * Admin-key check for the login form: mirrors `requireScope` key resolution (key_env env
 * lookup first, then inline key) and requires the admin scope. Returns the key name.
 */
export function adminKeyMatches(ctx: Ctx, presented: string): string | undefined {
  for (const k of ctx.cfg.api_keys) {
    const secret = (k.key_env ? ctx.env[k.key_env] : undefined) || k.key;
    if (!secret || !safeEq(secret, presented)) continue;
    if (!k.scopes.includes("admin")) continue;
    return k.name;
  }
  return undefined;
}

/** Redirect unauthenticated browser requests to /ui/login. */
export function requireSession(ctx: Ctx): MiddlewareHandler<SessionVars> {
  return async (c, next) => {
    const session = readSession(getCookie(c, SESSION_COOKIE), sessionSecret(ctx));
    if (!session) return c.redirect("/ui/login");
    c.set("session", session);
    await next();
  };
}

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Ctx } from "../context.js";
import { nowIso } from "../db.js";
import { SESSION_COOKIE, sha256hex } from "./principal.js";
import { SESSION_TTL_S } from "./auth.js";
import { authPage, mailLogo } from "./ui/layout.js";

/**
 * Google sign-in for recon (Mazin 2026-12-16 13:32: "same Google login as before").
 * Reuses the Google OAuth client of the old Recon MVP (redirect URI
 * https://recon.getzoro.com/auth/google/callback). Client id/secret come from env
 * GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (.secrets/google.env, never logged).
 * Flow: GET /auth/google -> Google -> GET /auth/google/callback -> verified email ->
 * allowed_signups check -> upsert user (same rules as magic link) -> session cookie -> /.
 */

const STATE_COOKIE = "recon_oauth";
const STATE_TTL_S = 600;

export function googleEnabled(ctx: Ctx): boolean {
  return Boolean(ctx.env["GOOGLE_CLIENT_ID"] && ctx.env["GOOGLE_CLIENT_SECRET"]);
}

function redirectUri(ctx: Ctx): string {
  return ctx.env["GOOGLE_REDIRECT_URI"] || ctx.cfg.recon.public_url.replace(/\/$/, "") + "/auth/google/callback";
}

function stateSecret(ctx: Ctx): string {
  return ctx.env["MAILBRIDGE_SESSION_SECRET"] || ctx.env["GOOGLE_CLIENT_SECRET"] || "recon-dev";
}

function signState(state: string, ctx: Ctx): string {
  return createHmac("sha256", stateSecret(ctx)).update(state).digest("base64url");
}

function safeEq(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

const esc = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

function errorPage(msg: string, status: 400 | 403 | 502): Response {
  return new Response(
    authPage(
      "Sign-in failed",
      '<div class="login" id="login-card"><span class="logo">' + mailLogo + '</span><h1>Sign-in failed</h1><p class="lead">' +
        esc(msg) + '</p><a class="btn primary block" href="/login">Back to sign in</a></div>',
    ),
    { status, headers: { "content-type": "text/html; charset=utf-8" } },
  );
}

export interface GoogleProfile {
  email?: string;
  email_verified?: boolean | string;
  name?: string;
  picture?: string;
}

/** Injectable for tests. */
export type GoogleExchange = (code: string, redirect: string, clientId: string, clientSecret: string, f: typeof fetch) => Promise<GoogleProfile>;

export const defaultExchange: GoogleExchange = async (code, redirect, clientId, clientSecret, f) => {
  const res = await f("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ code, client_id: clientId, client_secret: clientSecret, redirect_uri: redirect, grant_type: "authorization_code" }),
  });
  const tok = (await res.json()) as { access_token?: string; error_description?: string };
  if (!tok.access_token) throw new Error(tok.error_description || "token exchange failed");
  const info = await f("https://openidconnect.googleapis.com/v1/userinfo", { headers: { authorization: "Bearer " + tok.access_token } });
  if (!info.ok) throw new Error("userinfo failed");
  return (await info.json()) as GoogleProfile;
};

export function googleAuthRoutes(ctx: Ctx, exchange: GoogleExchange = defaultExchange): Hono {
  const app = new Hono();
  const secure = ctx.cfg.recon.public_url.startsWith("https://");
  const allowed = new Set(ctx.cfg.recon.allowed_signups.map((e) => e.toLowerCase()));

  app.get("/auth/google", (c) => {
    if (!googleEnabled(ctx)) return errorPage("Google sign-in is not configured.", 502);
    const state = randomBytes(16).toString("hex");
    setCookie(c, STATE_COOKIE, state + "." + signState(state, ctx), { path: "/auth/google", httpOnly: true, sameSite: "Lax", secure, maxAge: STATE_TTL_S });
    const u = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    u.searchParams.set("client_id", ctx.env["GOOGLE_CLIENT_ID"]!);
    u.searchParams.set("redirect_uri", redirectUri(ctx));
    u.searchParams.set("response_type", "code");
    u.searchParams.set("scope", "openid email profile");
    u.searchParams.set("state", state);
    u.searchParams.set("prompt", "select_account");
    return c.redirect(u.toString(), 302);
  });

  app.get("/auth/google/callback", async (c) => {
    if (!googleEnabled(ctx)) return errorPage("Google sign-in is not configured.", 502);
    const err = c.req.query("error");
    if (err) return errorPage("Google sign-in was cancelled or failed (" + err + ").", 400);
    const code = c.req.query("code") ?? "";
    const state = c.req.query("state") ?? "";
    const cookie = getCookie(c, STATE_COOKIE) ?? "";
    deleteCookie(c, STATE_COOKIE, { path: "/auth/google" });
    const [cState, cSig] = cookie.split(".");
    if (!code || !state || !cState || !cSig || cState !== state || !safeEq(cSig, signState(cState, ctx))) {
      return errorPage("Sign-in expired or could not be verified. Please try again.", 400);
    }
    let info: GoogleProfile;
    try {
      info = await exchange(code, redirectUri(ctx), ctx.env["GOOGLE_CLIENT_ID"]!, ctx.env["GOOGLE_CLIENT_SECRET"]!, ctx.fetch ?? fetch);
    } catch (e) {
      ctx.log("google sign-in exchange failed", { error: e instanceof Error ? e.message : String(e) });
      return errorPage("Google sign-in failed. Please try again.", 502);
    }
    const email = String(info.email ?? "").toLowerCase();
    const verified = info.email_verified === true || info.email_verified === "true";
    if (!email || !verified) return errorPage("Your Google account has no verified email address.", 403);
    if (!allowed.has(email)) return errorPage(email + " isn't on the access list yet. Ask Mazin to add it.", 403);

    const now = nowIso();
    const isAdmin = ctx.cfg.recon.admins.map((e) => e.toLowerCase()).includes(email) ? 1 : 0;
    let userId: string;
    const existing = ctx.db.prepare("SELECT id FROM users WHERE email = ?").get(email) as { id: string } | undefined;
    if (existing) {
      ctx.db.prepare("UPDATE users SET is_admin = ?, last_login_at = ? WHERE id = ?").run(isAdmin, now, existing.id);
      userId = existing.id;
    } else {
      userId = "usr_" + randomBytes(8).toString("hex");
      ctx.db.prepare("INSERT INTO users (id, email, is_admin, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)").run(userId, email, isAdmin, now, now);
    }
    const sid = randomBytes(32).toString("base64url");
    ctx.db
      .prepare("INSERT INTO sessions (id_hash, user_id, expires_at, created_at, user_agent) VALUES (?, ?, ?, ?, ?)")
      .run(sha256hex(sid), userId, new Date(Date.now() + SESSION_TTL_S * 1000).toISOString(), now, c.req.header("user-agent") ?? null);
    setCookie(c, SESSION_COOKIE, sid, { path: "/", httpOnly: true, sameSite: "Lax", secure, maxAge: SESSION_TTL_S });
    return c.redirect("/", 302);
  });

  return app;
}

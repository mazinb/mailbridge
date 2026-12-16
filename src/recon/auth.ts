import { randomBytes } from "node:crypto";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { nowIso } from "../db.js";
import { dbx } from "../store/repos/dbx.js";
import { countRecentTokens, insertLoginToken, insertSession, markTokenUsed, loginTokenByHash, revokeSession, upsertUserOnLogin } from "../store/repos/auth.js";
import { ensurePersonalOrg } from "../store/repos/orgs.js";
import { ensureOrgsSchema } from "./orgs-schema.js";
import { SESSION_COOKIE, requirePrincipal, sha256hex, type PrincipalVars } from "./principal.js";

export const TOKEN_TTL_S = 15 * 60; // magic links expire after 15 minutes
export const SESSION_TTL_S = 7 * 24 * 3600; // sessions live 7 days
export const TOKENS_PER_EMAIL_PER_HOUR = 5;

const normEmail = (raw: unknown): string | undefined => {
  if (typeof raw !== "string") return undefined;
  const e = raw.trim().toLowerCase();
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) ? e : undefined;
};

/**
 * Magic-link login (RECON.md §1): 202 for every address (no user enumeration),
 * tokens + sessions only for `recon.allowed_signups`. The raw token exists only
 * in the response/link; the DB keeps its sha256.
 */
export function reconAuthRoutes(ctx: Ctx): Hono<PrincipalVars> {
  const app = new Hono<PrincipalVars>();
  const allowed = new Set(ctx.cfg.recon.allowed_signups.map((e) => e.toLowerCase()));
  const secureCookie = ctx.cfg.recon.public_url.startsWith("https://");

  app.post("/auth/magic-link", async (c) => {
    const contentType = c.req.header("content-type") ?? "";
    let email: string | undefined;
    if (contentType.includes("form")) {
      // Plain HTML form post (recon UI login page) instead of the JSON API shape.
      try {
        const v = (await c.req.parseBody())["email"];
        email = typeof v === "string" ? normEmail(v) : undefined;
      } catch {
        email = undefined;
      }
    } else {
      let body: unknown;
      try {
        body = await c.req.json();
      } catch {
        body = {};
      }
      email = normEmail((body as { email?: unknown })?.email);
    }
    if (!email) return apiError(422, "invalid_email", "Provide an email address");

    let dev_link: string | undefined;
    if (allowed.has(email)) {
      const hourAgo = new Date(Date.now() - 3600_000).toISOString();
      const n = await countRecentTokens(dbx(ctx), email, hourAgo);
      if (n < TOKENS_PER_EMAIL_PER_HOUR) {
        const token = randomBytes(32).toString("base64url");
        await insertLoginToken(dbx(ctx), {
          token_hash: sha256hex(token),
          email,
          expires_at: new Date(Date.now() + TOKEN_TTL_S * 1000).toISOString(),
          created_at: nowIso(),
        });
        const url = `${ctx.cfg.recon.public_url}/auth/callback?token=${token}`;
        if (ctx.cfg.recon.magic_link.provider === "log") ctx.log("magic link", { email, url });
        // Loopback convenience for curl tests: never via the public tunnel.
        if (ctx.cfg.send.provider === "log" && !c.req.header("cf-connecting-ip")) dev_link = url;
      }
    }
    // Browser form navigation gets a "check your inbox" page; the API keeps its JSON shape.
    if (contentType.includes("form") && (c.req.header("accept") ?? "").includes("text/html")) {
      const esc = (s: string): string => s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
      return c.html(
        `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Check your inbox · recon</title></head>\n<body style="font:15px/1.5 system-ui,sans-serif;background:#f6f7f9"><div style="max-width:22rem;margin:4rem auto;background:#fff;border:1px solid #d8dee6;border-radius:8px;padding:1.5rem"><h1>Check your inbox</h1><p>If <strong>${esc(email)}</strong> has access, a sign-in link is on its way. It expires in 15 minutes.</p><p><a href="/login">Use a different address</a></p></div></body></html>`,
      );
    }
    return c.json(dev_link ? { ok: true, dev_link } : { ok: true }, 202);
  });

  app.get("/auth/callback", async (c) => {
    const token = c.req.query("token") ?? "";
    const now = nowIso();
    const row = token ? await loginTokenByHash(dbx(ctx), sha256hex(token)) : undefined;
    if (!row) return apiError(400, "unknown_token", "Login link is invalid");
    if (row.used_at) return apiError(400, "token_used", "Login link was already used");
    if (row.expires_at <= now) return apiError(400, "token_expired", "Login link has expired");
    // Single-use: flip used_at first; a concurrent double-GET loses here.
    if (!(await markTokenUsed(dbx(ctx), row.token_hash, now))) {
      return apiError(400, "token_used", "Login link was already used");
    }

    // Upsert the user; is_admin follows recon.admins on every login.
    const email = row.email.toLowerCase();
    const isAdmin = ctx.cfg.recon.admins.map((e) => e.toLowerCase()).includes(email);
    const userId = await upsertUserOnLogin(dbx(ctx), `usr_${randomBytes(8).toString("hex")}`, email, isAdmin, now);
    // P1 org scaffolding: every user gets a personal org (created here for new
    // users; idempotent backfill for pre-existing rows).
    await ensureOrgsSchema(ctx);
    await ensurePersonalOrg(dbx(ctx), userId, email);

    const sid = randomBytes(32).toString("base64url");
    await insertSession(dbx(ctx), {
      id_hash: sha256hex(sid),
      user_id: userId,
      expires_at: new Date(Date.now() + SESSION_TTL_S * 1000).toISOString(),
      created_at: now,
      user_agent: c.req.header("user-agent") ?? null,
    });
    setCookie(c, SESSION_COOKIE, sid, { path: "/", httpOnly: true, sameSite: "Lax", secure: secureCookie, maxAge: SESSION_TTL_S });
    return c.redirect("/", 302);
  });

  const logout = async (c: Context): Promise<Response> => {
    const raw = getCookie(c, SESSION_COOKIE);
    if (raw) await revokeSession(dbx(ctx), sha256hex(raw), nowIso());
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    // Browser form navigation goes back to the login page; the API keeps its JSON shape.
    if ((c.req.header("accept") ?? "").includes("text/html")) return c.redirect("/login", 302);
    return c.json({ ok: true });
  };
  app.post("/auth/logout", logout);
  app.get("/auth/logout", logout); // convenience for plain links; same semantics

  app.get("/v1/me", requirePrincipal(ctx), (c) => {
    const p = c.get("principal");
    // User principals identify themselves; the system principal (legacy config key) is anonymous admin.
    return p.kind === "system"
      ? c.json({ kind: "system", is_admin: true })
      : c.json({ kind: "user", id: p.userId, email: p.email, is_admin: p.isAdmin });
  });

  return app;
}

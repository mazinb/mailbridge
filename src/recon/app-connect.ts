import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { Ctx } from "../context.js";
import { nowIso } from "../db.js";
import { dbx } from "../store/repos/dbx.js";
import { insertApiKey, listApiKeys, liveApiKeyForUser, revokeApiKey } from "../store/repos/auth.js";
import { SESSION_COOKIE, principalFromCookie, sha256hex, type Principal } from "./principal.js";
import { authPage, fmtWhen, mailLogo } from "./ui/layout.js";
import { esc, page } from "./ui/ui.js";

/**
 * App connect (Mazin 2026-12-16 t267u: "make it one click and go to website and
 * login with Google. Manage workflows and mailboxes there.").
 *
 * GET  /app/connect?redirect_uri=zoroagent://recon-callback&state=...
 *   -> not signed in: remember this URL in a short-lived HttpOnly cookie and send
 *      the browser through the existing Google sign-in (/auth/google), which
 *      returns here (see postLoginTarget in google.ts).
 *   -> signed in: "Connect Zoro local agent?" page with a CSRF token.
 * POST /app/connect (redirect_uri, state, csrf)
 *   -> creates a per-device mbk_ key named "iOS app – <date>" for the signed-in
 *      user and redirects to <redirect_uri>?key=...&state=...&email=...
 *   POST cancel -> <redirect_uri>?error=access_denied&state=...
 * Only allow-listed custom-scheme redirect URIs are accepted (exact match).
 *
 * GET /settings/keys lists the user's live API keys with revoke (session only,
 * CSRF on the revoke POST), so app keys can be revoked from the web.
 */

export const APP_REDIRECT_ALLOWLIST = ["zoroagent://recon-callback"];
export const NEXT_COOKIE = "recon_next";
const NEXT_TTL_S = 600;

const csrfSecret = (ctx: Ctx): string => ctx.env["MAILBRIDGE_SESSION_SECRET"] || ctx.env["MAILBRIDGE_FILE_SECRET"] || "mailbridge-csrf-dev";
const csrfFor = (ctx: Ctx, rawSession: string, purpose: string): string =>
  createHash("sha256").update(purpose + ":" + rawSession + ":" + csrfSecret(ctx)).digest("hex");
const csrfOk = (expected: string, presented: unknown): boolean => {
  if (typeof presented !== "string") return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
};

/** Exact allow-list match, and nothing else (no query, fragment or trailing slash). */
export function allowedAppRedirect(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  return APP_REDIRECT_ALLOWLIST.includes(raw) ? raw : undefined;
}

const safeState = (s: string | undefined): string => (s && /^[A-Za-z0-9._~-]{1,200}$/.test(s) ? s : "");

/** Post-login target stored by /app/connect: only an /app/connect?... path, never an absolute URL. */
export function safeNextPath(raw: string | undefined): string | undefined {
  if (!raw || raw.length > 600 || !raw.startsWith("/app/connect?")) return undefined;
  if (/[\r\n\\]/.test(raw) || raw.startsWith("//")) return undefined;
  const u = new URL(raw, "https://recon.invalid");
  if (u.origin !== "https://recon.invalid" || u.pathname !== "/app/connect") return undefined;
  return allowedAppRedirect(u.searchParams.get("redirect_uri")) ? u.pathname + u.search : undefined;
}

const safeDecode = (v: string): string | undefined => {
  try {
    return decodeURIComponent(v);
  } catch {
    return undefined;
  }
};

/** Used by the Google callback: consume the next cookie and return a safe path, or undefined. */
export function postLoginTarget(c: Context): string | undefined {
  const raw = getCookie(c, NEXT_COOKIE);
  if (raw === undefined) return undefined;
  deleteCookie(c, NEXT_COOKIE, { path: "/" });
  return safeNextPath(raw) ?? safeNextPath(safeDecode(raw));
}

const html = (body: string, status: 200 | 400 = 200): Response =>
  new Response(body, { status, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } });

function badRequestPage(msg: string): Response {
  return html(
    authPage("Can't connect", '<div class="login" id="login-card"><span class="logo">' + mailLogo + '</span><h1>Can\'t connect the app</h1><p class="lead">' + esc(msg) + "</p></div>"),
    400,
  );
}

function connectUrl(redirectUri: string, state: string): string {
  const q = new URLSearchParams({ redirect_uri: redirectUri });
  if (state) q.set("state", state);
  return "/app/connect?" + q.toString();
}

function callbackUrl(redirectUri: string, params: Record<string, string>): string {
  const q = new URLSearchParams(params);
  return redirectUri + (q.toString() ? "?" + q.toString() : "");
}

/** Hand the browser back to the app's custom scheme, with a link as a fallback. */
function appRedirect(target: string): Response {
  return new Response(
    authPage(
      "Returning to the app",
      '<div class="login" id="login-card"><span class="logo">' + mailLogo + '</span><h1>Returning to the app…</h1><p class="lead">If nothing happens, <a href="' +
        esc(target) + '">tap here to open the app</a>.</p></div><script>location.replace(' + JSON.stringify(target).replace(/</g, "\\u003c") + ");<\/script>",
    ),
    { status: 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer" } },
  );
}

function confirmPage(p: Principal, redirectUri: string, state: string, csrf: string): string {
  const hidden =
    '<input type="hidden" name="redirect_uri" value="' + esc(redirectUri) + '">' +
    '<input type="hidden" name="state" value="' + esc(state) + '">' +
    '<input type="hidden" name="csrf" value="' + esc(csrf) + '">';
  return authPage(
    "Connect Zoro local agent?",
    '<div class="login" id="login-card"><span class="logo">' + mailLogo + '</span><h1>Connect Zoro local agent?</h1>' +
      '<p class="lead">Signed in as <b>' + esc(p.email ?? "") + '</b>. The app will be able to read your emails and meetings and whether a workflow ran on each.</p>' +
      '<form method="post" action="/app/connect">' + hidden + '<button class="btn primary block" type="submit" name="action" value="connect">Connect</button></form>' +
      '<form method="post" action="/app/connect" style="margin-top:8px">' + hidden + '<button class="btn block" type="submit" name="action" value="cancel">Cancel</button></form>' +
      '<p class="lead" style="font-size:13px">You can disconnect later under App keys on recon.</p></div>',
  );
}

async function sessionOf(ctx: Ctx, c: Context): Promise<{ principal: Principal; raw: string } | undefined> {
  const raw = getCookie(c, SESSION_COOKIE);
  if (!raw) return undefined;
  const p = await principalFromCookie(ctx, raw);
  return p && p.userId ? { principal: p, raw } : undefined;
}

export function appConnectRoutes(ctx: Ctx): Hono {
  const app = new Hono();
  const secure = ctx.cfg.recon.public_url.startsWith("https://");

  app.get("/app/connect", async (c) => {
    const redirectUri = allowedAppRedirect(c.req.query("redirect_uri"));
    if (!redirectUri) return badRequestPage("This app isn't allowed to connect to recon (unknown redirect address).");
    const state = safeState(c.req.query("state"));
    const s = await sessionOf(ctx, c);
    if (!s) {
      setCookie(c, NEXT_COOKIE, connectUrl(redirectUri, state), { path: "/", httpOnly: true, sameSite: "Lax", secure, maxAge: NEXT_TTL_S });
      return c.redirect("/auth/google", 302);
    }
    return html(confirmPage(s.principal, redirectUri, state, csrfFor(ctx, s.raw, "app-connect")));
  });

  app.post("/app/connect", async (c) => {
    const body = await c.req.parseBody();
    const redirectUri = allowedAppRedirect(typeof body["redirect_uri"] === "string" ? body["redirect_uri"] : undefined);
    if (!redirectUri) return badRequestPage("This app isn't allowed to connect to recon (unknown redirect address).");
    const state = safeState(typeof body["state"] === "string" ? body["state"] : undefined);
    const s = await sessionOf(ctx, c);
    if (!s) return c.redirect(connectUrl(redirectUri, state), 302);
    if (!csrfOk(csrfFor(ctx, s.raw, "app-connect"), body["csrf"])) return c.text("Forbidden: missing or invalid CSRF token", 403);
    if (body["action"] === "cancel") return appRedirect(callbackUrl(redirectUri, { error: "access_denied", ...(state ? { state } : {}) }));

    const now = nowIso();
    const key = "mbk_" + randomBytes(32).toString("base64url");
    const id = "key_" + randomBytes(8).toString("hex");
    const name = "iOS app – " + now.slice(0, 10);
    await insertApiKey(dbx(ctx), { id, user_id: s.principal.userId!, name, prefix: key.slice(0, 12), key_hash: sha256hex(key), created_at: now });
    return appRedirect(callbackUrl(redirectUri, { key, ...(state ? { state } : {}), email: s.principal.email ?? "" }));
  });

  // ---- App keys settings screen ----
  const renderKeys = async (s: { principal: Principal; raw: string }, flash?: string): Promise<string> => {
    const keys = await listApiKeys(dbx(ctx), s.principal.userId!);
    const csrf = csrfFor(ctx, s.raw, "keys");
    const rows = keys.length
      ? '<div style="overflow-x:auto"><table style="width:100%;border-collapse:collapse"><thead><tr><th align="left">Name</th><th align="left">Key</th><th align="left">Created</th><th align="left">Last used</th><th></th></tr></thead><tbody>' +
        keys
          .map(
            (k) =>
              '<tr><td>' + esc(k.name) + "</td><td><code>" + esc(k.prefix) + "…</code></td><td>" + esc(fmtWhen(k.created_at)) + "</td><td>" +
              esc(k.last_used_at ? fmtWhen(k.last_used_at) : "never") +
              '</td><td><form method="post" action="/settings/keys/' + esc(k.id) + '/revoke" onsubmit="return confirm(\'Revoke this key? The app using it will need to connect again.\')"><input type="hidden" name="csrf" value="' +
              esc(csrf) + '"><button class="btn sm" type="submit">Revoke</button></form></td></tr>',
          )
          .join("") +
        "</tbody></table></div>"
      : "<p>No API keys yet. A key appears here when you connect the Zoro local agent app.</p>";
    const main =
      '<main class="wrap"><section class="card"><h1>App keys</h1>' +
      (flash ? '<p class="ok">' + esc(flash) + "</p>" : "") +
      "<p>Each connected app or device has its own key. Revoke one to disconnect that app.</p>" +
      rows +
      '<p><a href="/mailboxes">Mailboxes</a> · <a href="/workflows">Workflows</a></p></section></main>';
    return page("App keys", "", main, { principal: s.principal });
  };

  app.get("/settings/keys", async (c) => {
    const s = await sessionOf(ctx, c);
    if (!s) return c.redirect("/login", 302);
    return c.html(await renderKeys(s));
  });

  app.post("/settings/keys/:id/revoke", async (c) => {
    const s = await sessionOf(ctx, c);
    if (!s) return c.redirect("/login", 302);
    const body = await c.req.parseBody();
    if (!csrfOk(csrfFor(ctx, s.raw, "keys"), body["csrf"])) return c.text("Forbidden: missing or invalid CSRF token", 403);
    const id = c.req.param("id");
    if (!(await liveApiKeyForUser(dbx(ctx), id, s.principal.userId!))) return c.text("Key not found", 404);
    await revokeApiKey(dbx(ctx), id, nowIso());
    return c.html(await renderKeys(s, "Key revoked."));
  });

  return app;
}

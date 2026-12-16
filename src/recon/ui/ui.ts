import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../../context.js";
import { SESSION_COOKIE, principalFromCookie, type Principal } from "../principal.js";
import { scopeSql } from "../scope.js";

/**
 * Recon user UI (RECON.md §3 UI, T09): server-rendered pages on the same app
 * as the API. `GET /login` posts the email form to the existing
 * `POST /auth/magic-link`; `GET /` is the dashboard (status tiles + recent
 * mail). Sessions are the `recon_session` cookie only — API-key principals are
 * for the JSON API, not browser pages. The /ui admin app keeps its own
 * cookie and pages; nothing here reads or writes `mailbridge_ui`.
 */

export const esc = (s: unknown): string =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

type Counts = { processed: number; error: number; unprocessed: number; pending: number; skipped: number };

const emptyCounts = (): Counts => ({ processed: 0, error: 0, unprocessed: 0, pending: 0, skipped: 0 });

const statusBadge = (s: string | null): string => {
  const cls = s === "processed" ? "ok" : s === "error" ? "err" : s === "unprocessed" ? "" : "warn";
  return `<span class="badge ${cls}">${esc(s ?? "pending")}</span>`;
};

/** Same visual language as the /ui admin layout (styles) and its vendored htmx asset. */
export function page(title: string, headerExtra: string, mainHtml: string): string {
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · recon</title>
<script src="/ui/static/htmx.min.js"></script>
<style>
:root { color-scheme: light dark; }
body { font: 15px/1.5 system-ui, sans-serif; margin: 0; background: #f6f7f9; color: #1c2430; }
header { background: #16324f; color: #fff; padding: .6rem 1.2rem; display: flex; gap: 1.2rem; align-items: center; }
header a { color: #cfe3f7; text-decoration: none; padding: .15rem .5rem; border-radius: 4px; }
header a:hover { background: #2c4a6b; color: #fff; }
header form { margin-left: auto; display: flex; gap: .4rem; align-items: center; }
header select { font: inherit; padding: .15rem .3rem; border-radius: 4px; border: 1px solid #2c4a6b; background: #fff; color: #1c2430; }
main { max-width: 60rem; margin: 1.2rem auto; padding: 0 1rem; }
table.list { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #d8dee6; border-radius: 6px; }
table.list td, table.list th { padding: .45rem .7rem; border-bottom: 1px solid #e7ecf2; text-align: left; vertical-align: top; }
a { color: #1d5c99; }
.muted { color: #68788c; font-weight: 400; }
.badge { display: inline-block; font-size: .72rem; padding: .05rem .45rem; border-radius: 99px; background: #dbe9f8; color: #1d5c99; }
.badge.ok { background: #ddf3e4; color: #1d7a3a; }
.badge.warn { background: #fdeecd; color: #92600a; }
.badge.err { background: #fbdcdc; color: #a12525; }
.btn { font: inherit; padding: .25rem .8rem; border: 1px solid #b9c4d0; border-radius: 5px; background: #fff; cursor: pointer; }
.btn:hover { background: #eef3f8; }
.tiles { display: grid; grid-template-columns: repeat(3, 1fr); gap: 1rem; margin: 0 0 1.2rem; }
.tile { background: #fff; border: 1px solid #d8dee6; border-radius: 6px; padding: .9rem 1.1rem; }
.tile .num { display: block; font-size: 1.9rem; font-weight: 600; }
.tile .label { color: #68788c; }
.login { max-width: 22rem; margin: 4rem auto; background: #fff; border: 1px solid #d8dee6; border-radius: 8px; padding: 1.5rem; }
.login input { width: 100%; font: inherit; padding: .4rem; margin: .4rem 0 1rem; box-sizing: border-box; }
.empty { padding: 2.5rem; text-align: center; color: #68788c; background: #fff; border: 1px dashed #c4cdd8; border-radius: 6px; }
</style></head><body>
<header><a href="/"><strong>recon</strong></a>${headerExtra}
<form method="post" action="/auth/logout"><button class="btn">Sign out</button></form></header>
${mainHtml}</body></html>`;
}

function loginPage(): string {
  return page(
    "Sign in",
    "",
    `<main><div class="login"><h1>recon</h1><p class="muted">Sign in with your email — we'll send you a one-time link.</p>
<form method="post" action="/auth/magic-link"><label>Email<input name="email" type="email" required autofocus placeholder="you@example.com"></label>
<button class="btn">Send sign-in link</button></form></div></main>`,
  );
}

function sentPage(email: string): string {
  return page(
    "Check your inbox",
    "",
    `<main><div class="login"><h1>Check your inbox</h1><p>If <strong>${esc(email)}</strong> has access, a sign-in link is on its way. It expires in 15 minutes.</p><p><a href="/login">Use a different address</a></p></div></main>`,
  );
}

function dashboardMain(p: Principal, counts: Counts, recent: { id: string; subject: string | null; from_addr: string; received_at: string; processing_status: string | null }[], mailboxes: { id: string; address: string }[], activeMailbox: string | null, unclaimed: number | null): string {
  const tile = (key: string, label: string, n: number) =>
    `<div class="tile"><span class="num" data-status="${key}" data-count="${n}">${n}</span><span class="label">${label}</span></div>`;
  const options = [`<option value="">All my mailboxes</option>`, ...mailboxes.map((m) => `<option value="${esc(m.id)}"${m.id === activeMailbox ? " selected" : ""}>${esc(m.address)}</option>`)].join("");
  const rows = recent
    .map(
      (m) =>
        `<tr><td>${esc(m.from_addr)}</td><td><a href="/messages/${esc(m.id)}">${esc(m.subject || "(no subject)")}</a></td><td class="muted">${esc(m.received_at)}</td><td>${statusBadge(m.processing_status)}</td></tr>`,
    )
    .join("\n");
  return `<main id="main">
<div class="tiles">
${tile("processed", "Processed", counts.processed)}
${tile("error", "Errors", counts.error)}
${tile("unprocessed", "Unprocessed", counts.unprocessed)}
</div>
<p class="muted">${counts.pending} pending · ${counts.skipped} skipped${unclaimed === null ? "" : ` · ${unclaimed} unclaimed`}</p>
<h2>Recent mail</h2>
<form method="get" action="/"><select name="mailbox" aria-label="Mailbox" hx-get="/" hx-trigger="change" hx-target="#main" hx-swap="outerHTML" hx-select="#main" hx-push-url="true">${options}</select>
<noscript><button class="btn">Filter</button></noscript></form>
<table class="list"><tr><th>From</th><th>Subject</th><th>Received</th><th>Status</th></tr>
${rows}
${recent.length ? "" : `<tr><td colspan="4" class="empty">No mail in scope yet.</td></tr>`}
</table></main>`;
}

/** All recon browser routes. HTML is server-rendered; the session cookie is the only credential. */
export function reconUiRoutes(ctx: Ctx): Hono {
  const app = new Hono();

  app.get("/login", (c) => c.html(loginPage()));

  app.get("/", (c) => {
    const p = principalFromCookie(ctx, getCookie(c, SESSION_COOKIE));
    if (!p) return c.redirect("/login", 302);

    // Optional mailbox focus; only one of the principal's own active mailboxes.
    const mailboxParam = c.req.query("mailbox") || null;
    let activeMailbox: string | null = null;
    if (mailboxParam) {
      const row = ctx.db.prepare("SELECT id FROM mailboxes WHERE id = ? AND user_id = ? AND released_at IS NULL").get(mailboxParam, p.userId ?? "") as { id: string } | undefined;
      if (row) activeMailbox = row.id;
    }

    const scope = scopeSql(p, "m");
    const where = ["m.deleted_at IS NULL"];
    const params: (string | number)[] = [...scope.params];
    if (scope.sql) where.push(scope.sql);
    if (activeMailbox) {
      where.push("EXISTS (SELECT 1 FROM message_mailboxes mmx WHERE mmx.email_id = m.id AND mmx.mailbox_id = ?)");
      params.push(activeMailbox);
    }
    const whereSql = where.join(" AND ");

    const counts = emptyCounts();
    for (const r of ctx.db
      .prepare(`SELECT m.processing_status AS s, COUNT(*) AS n FROM inbound m WHERE ${whereSql} GROUP BY m.processing_status`)
      .all(...params) as { s: string | null; n: number }[]) {
      const key = r.s && r.s in counts ? (r.s as keyof Counts) : null;
      if (key) counts[key] = r.n;
    }

    const recent = ctx.db
      .prepare(
        `SELECT m.id, m.subject, m.from_addr, m.received_at, m.processing_status FROM inbound m
         WHERE ${whereSql} ORDER BY m.received_at DESC, m.created_at DESC, m.id DESC LIMIT 10`,
      )
      .all(...params) as { id: string; subject: string | null; from_addr: string; received_at: string; processing_status: string | null }[];

    const mailboxes = ctx.db
      .prepare("SELECT id, address FROM mailboxes WHERE user_id = ? AND released_at IS NULL ORDER BY created_at, id")
      .all(p.userId ?? "") as { id: string; address: string }[];

    let unclaimed: number | null = null;
    if (p.kind === "system" || p.isAdmin) {
      const frag = scopeSql(p, "m", "unclaimed");
      unclaimed = (
        ctx.db.prepare(`SELECT COUNT(*) AS n FROM inbound m WHERE m.deleted_at IS NULL ${frag.sql ? `AND ${frag.sql}` : ""}`).get(...frag.params) as { n: number }
      ).n;
    }

    const main = dashboardMain(p, counts, recent, mailboxes, activeMailbox, unclaimed);
    // htmx mailbox switcher: swap just the main region, keep the shell.
    if (c.req.header("hx-request") === "true") return c.html(main);
    return c.html(page("Dashboard", `<a href="/mailboxes">Mailboxes</a>`, main));
  });

  return app;
}

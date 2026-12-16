
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../../context.js";
import { SESSION_COOKIE, principalFromCookie, type Principal } from "../principal.js";
import { scopeSql } from "../scope.js";
import { authPage, checkLogo, emptyState, fmtFull, mailLogo, messageList, page as shellPage, type ShellOpts } from "./layout.js";

/**
 * Recon user UI (RECON.md §3 UI, T09 + feat/recon-ui polish): server-rendered
 * pages on the same app as the API. GET /login posts the email form to the
 * existing POST /auth/magic-link; GET / is the dashboard (status tiles +
 * recent mail + mailbox switcher). Sessions are the recon_session cookie only.
 *
 * Admin lens: an admin's dashboard can focus one mailbox (?mailbox=<id>, any
 * user's active mailbox) or the unclaimed bucket (?mailbox=unclaimed). A normal
 * user can only focus one of their own active mailboxes.
 */

export const esc = (s: unknown): string =>
  String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

/** T09 signature kept; the shell now lives in layout.ts. */
export function page(title: string, headerExtra: string, mainHtml: string, opts: ShellOpts = {}): string {
  return shellPage(title, headerExtra, mainHtml, opts);
}

type Counts = { processed: number; error: number; unprocessed: number; pending: number; skipped: number };

const emptyCounts = (): Counts => ({ processed: 0, error: 0, unprocessed: 0, pending: 0, skipped: 0 });

const isAdminP = (p: Principal): boolean => p.kind === "system" || p.isAdmin;

export const UNCLAIMED = "unclaimed";

const GOOGLE_BTN = '<a class="btn block" id="google-login" href="/auth/google" style="display:flex;align-items:center;justify-content:center;gap:.6rem;border:1px solid var(--line);background:#fff;color:#1f2328;font-weight:600;padding:.65rem .9rem;border-radius:10px;text-decoration:none"><svg width="18" height="18" viewBox="0 0 48 48" aria-hidden="true"><path fill="#EA4335" d="M24 9.5c3.5 0 6.6 1.2 9.1 3.6l6.8-6.8C35.8 2.4 30.3 0 24 0 14.6 0 6.5 5.4 2.6 13.2l7.9 6.2C12.4 13.6 17.7 9.5 24 9.5z"/><path fill="#4285F4" d="M46.5 24.5c0-1.6-.1-3.1-.4-4.5H24v9h12.7c-.6 3-2.3 5.5-4.8 7.2l7.7 6c4.5-4.2 6.9-10.3 6.9-17.7z"/><path fill="#FBBC05" d="M10.5 28.6A14.5 14.5 0 0 1 9.7 24c0-1.6.3-3.1.8-4.6l-7.9-6.2A24 24 0 0 0 0 24c0 3.9.9 7.5 2.6 10.8l7.9-6.2z"/><path fill="#34A853" d="M24 48c6.3 0 11.7-2.1 15.6-5.8l-7.7-6c-2.1 1.4-4.8 2.3-7.9 2.3-6.3 0-11.6-4.1-13.5-9.9l-7.9 6.2C6.5 42.6 14.6 48 24 48z"/></svg>Continue with Google</a>';

function loginPage(opts: { google: boolean; devFallback: boolean }): string {
  return authPage(
    "Sign in",
    `<div class="login" id="login-card"><span class="logo">${mailLogo}</span>
<h1>Sign in to recon</h1><p class="lead">Use your Google account to continue.</p>
${opts.google ? GOOGLE_BTN : '<p class="err">Google sign-in is not configured.</p>'}
${opts.devFallback ? '<details class="devlink" style="margin-top:1rem"><summary class="muted">Dev fallback: email sign-in link</summary>' : ''}
${opts.devFallback ? '<form method="post" action="/auth/magic-link" id="login-form"><label>Email<input name="email" type="email" required autofocus autocomplete="email" inputmode="email" placeholder="you@example.com"></label><button class="btn primary block">Send sign-in link</button><p class="err" id="login-err" hidden></p></form>' : ''}
${opts.devFallback ? "</details>" : ""}
<p class="foot">Access is limited to invited addresses.</p></div>
<script>
(function () {
  var f = document.getElementById("login-form");
  if (!f || !window.fetch) return;
  f.addEventListener("submit", function (ev) {
    ev.preventDefault();
    var email = f.email.value.trim();
    var btn = f.querySelector("button");
    var err = document.getElementById("login-err");
    err.hidden = true;
    btn.disabled = true; btn.textContent = "Sending\u2026";
    fetch("/auth/magic-link", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" }, body: "email=" + encodeURIComponent(email) })
      .then(function (r) { return r.json().then(function (j) { return { ok: r.ok, j: j }; }); })
      .then(function (res) {
        if (!res.ok) throw new Error(res.j && res.j.message ? res.j.message : "Could not send the link");
        var safe = email.replace(/[&<>"]/g, function (ch) { return "&#" + ch.charCodeAt(0) + ";"; });
        var dev = res.j && res.j.dev_link ? '<p class="devlink muted">Dev only: <a href="' + String(res.j.dev_link).replace(/"/g, "&quot;") + '">open sign-in link</a></p>' : "";
        document.getElementById("login-card").innerHTML = '<span class="sent-ico">${checkLogo}</span><h1>Check your inbox</h1><p class="lead">If <strong>' + safe + '</strong> has access, a sign-in link is on its way. It expires in 15 minutes.</p><p><a href="/login">Use a different address</a></p>' + dev;
      })
      .catch(function (e) {
        btn.disabled = false; btn.textContent = "Send sign-in link";
        err.textContent = e && e.message ? e.message : "Something went wrong. Try again.";
        err.hidden = false;
      });
  });
})();
</script>`,
  );
}

interface RecentRow {
  id: string;
  subject: string | null;
  from_addr: string;
  to_json: string;
  received_at: string;
  processing_status: string | null;
  read_at: string | null;
}

interface SwitchMailbox {
  id: string;
  address: string;
  owner?: string | null;
}

function dashboardMain(
  p: Principal,
  counts: Counts,
  recent: RecentRow[],
  mailboxes: SwitchMailbox[],
  activeMailbox: string | null,
  unclaimed: number | null,
  ownMailboxCount: number,
): string {
  const admin = isAdminP(p);
  const focusQs = activeMailbox ? "?mailbox=" + encodeURIComponent(activeMailbox) : "";
  const tile = (key: string, label: string, n: number, cls: string, hint: string) => {
    const href = activeMailbox && activeMailbox !== UNCLAIMED ? "/mailboxes/" + esc(activeMailbox) + "?status=" + key : "/" + focusQs;
    return (
      '<a class="tile ' + cls + '" href="' + href + '"><span class="num" data-status="' + key + '" data-count="' + n + '">' + n + '</span><span class="label">' + label +
      '</span><span class="hint">' + hint + "</span></a>"
    );
  };
  const opt = (value: string, label: string) =>
    '<option value="' + esc(value) + '"' + ((activeMailbox ?? "") === value ? " selected" : "") + ">" + esc(label) + "</option>";
  const options = [
    opt("", admin ? "All mail" : "All my mailboxes"),
    ...mailboxes.map((m) => opt(m.id, admin && m.owner && m.owner !== p.email ? m.address + " (" + m.owner + ")" : m.address)),
    ...(admin ? [opt(UNCLAIMED, "Unclaimed mail")] : []),
  ].join("");

  const rows = recent.map((m) => {
    let to: string | null = null;
    if (admin && !activeMailbox) {
      try {
        const list = JSON.parse(m.to_json) as string[];
        to = list[0] ?? null;
      } catch {
        to = null;
      }
    }
    return { ...m, to };
  });

  const claimCta =
    !admin && ownMailboxCount === 0
      ? '<div class="callout"><p><strong>Claim your @getzoro.com address</strong><br><span class="muted">Pick an address to start receiving mail here.</span></p><a class="btn primary" href="/mailboxes">Claim an address</a></div>'
      : "";

  const substats =
    '<div class="substats"><span class="s"><strong>' + counts.pending + '</strong> pending</span><span class="s"><strong>' + counts.skipped + '</strong> skipped</span>' +
    (unclaimed === null
      ? ""
      : '<a href="/?mailbox=' + UNCLAIMED + '"><strong>' + unclaimed + "</strong> unclaimed</a>") +
    "</div>";

  const heading = activeMailbox === UNCLAIMED ? "Unclaimed mail" : "Recent mail";
  const empty =
    activeMailbox === UNCLAIMED
      ? emptyState("No unclaimed mail.")
      : emptyState("No mail here yet.", ownMailboxCount === 0 && !admin ? '<a class="btn" href="/mailboxes">Claim an address</a>' : "");

  return `<main id="main">
<div class="page-head"><div><h1>Dashboard</h1><p class="sub">${
    activeMailbox === UNCLAIMED
      ? "Mail that isn't linked to any active mailbox."
      : admin
        ? "All mail across every mailbox."
        : "Mail sent to your addresses."
  }</p></div></div>
${claimCta}
<div class="tiles">
${tile("processed", "Processed", counts.processed, "ok", "Handled by a rule")}
${tile("error", "Errors", counts.error, "err", "A rule or delivery failed")}
${tile("unprocessed", "Unprocessed", counts.unprocessed, "un", "No rule matched")}
</div>
${substats}
<div class="toolbar"><h2>${heading}</h2>
<form method="get" action="/"><label class="muted small" for="mbx-switch" style="display:inline;font-weight:400">Mailbox</label> <select id="mbx-switch" name="mailbox" aria-label="Mailbox" hx-get="/" hx-trigger="change" hx-target="#main" hx-swap="outerHTML" hx-select="#main" hx-push-url="true">${options}</select>
<noscript><button class="btn">Filter</button></noscript></form></div>
${messageList(rows, empty)}
${recent.length ? '<p class="muted small" style="margin:.6rem .2rem">Showing the latest ' + recent.length + (recent.length ? " · last received " + esc(fmtFull(recent[0]!.received_at)) : "") + "</p>" : ""}
</main>`;
}

/** All recon browser routes. HTML is server-rendered; the session cookie is the only credential. */
export function reconUiRoutes(ctx: Ctx): Hono {
  const app = new Hono();

  app.get("/login", async (c) => {
    const p = await principalFromCookie(ctx, getCookie(c, SESSION_COOKIE));
    if (p) return c.redirect("/", 302);
    const devFallback = !c.req.header("cf-connecting-ip");
    return c.html(loginPage({ google: Boolean(ctx.env["GOOGLE_CLIENT_ID"] && ctx.env["GOOGLE_CLIENT_SECRET"]), devFallback }));
  });

  app.get("/", async (c) => {
    const p = await principalFromCookie(ctx, getCookie(c, SESSION_COOKIE));
    if (!p) return c.redirect("/login", 302);
    const admin = isAdminP(p);

    // Optional mailbox focus; one of the principal's own active mailboxes, or
    // for an admin any active mailbox or the unclaimed bucket.
    const mailboxParam = c.req.query("mailbox") || null;
    let activeMailbox: string | null = null;
    if (mailboxParam === UNCLAIMED && admin) {
      activeMailbox = UNCLAIMED;
    } else if (mailboxParam) {
      const row = admin
        ? (ctx.db.prepare("SELECT id FROM mailboxes WHERE id = ? AND released_at IS NULL").get(mailboxParam) as { id: string } | undefined)
        : (ctx.db.prepare("SELECT id FROM mailboxes WHERE id = ? AND user_id = ? AND released_at IS NULL").get(mailboxParam, p.userId ?? "") as
            | { id: string }
            | undefined);
      if (row) activeMailbox = row.id;
    }

    const scope = activeMailbox === UNCLAIMED ? scopeSql(p, "m", UNCLAIMED) : scopeSql(p, "m");
    const where = ["m.deleted_at IS NULL"];
    const params: (string | number)[] = [...scope.params];
    if (scope.sql) where.push(scope.sql);
    if (activeMailbox && activeMailbox !== UNCLAIMED) {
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
        `SELECT m.id, m.subject, m.from_addr, m.to_json, m.received_at, m.processing_status, m.read_at FROM inbound m
         WHERE ${whereSql} ORDER BY m.received_at DESC, m.created_at DESC, m.id DESC LIMIT 10`,
      )
      .all(...params) as unknown as RecentRow[];

    const mailboxes = (
      admin
        ? ctx.db
            .prepare(
              `SELECT mb.id, mb.address, u.email AS owner FROM mailboxes mb LEFT JOIN users u ON u.id = mb.user_id
               WHERE mb.released_at IS NULL ORDER BY mb.address`,
            )
            .all()
        : ctx.db
            .prepare("SELECT id, address FROM mailboxes WHERE user_id = ? AND released_at IS NULL ORDER BY created_at, id")
            .all(p.userId ?? "")
    ) as unknown as SwitchMailbox[];

    const ownMailboxCount = (
      ctx.db.prepare("SELECT COUNT(*) AS n FROM mailboxes WHERE user_id = ? AND released_at IS NULL").get(p.userId ?? "") as { n: number }
    ).n;

    let unclaimed: number | null = null;
    if (admin) {
      const frag = scopeSql(p, "m", UNCLAIMED);
      unclaimed = (
        ctx.db.prepare(`SELECT COUNT(*) AS n FROM inbound m WHERE m.deleted_at IS NULL ${frag.sql ? `AND ${frag.sql}` : ""}`).get(...frag.params) as { n: number }
      ).n;
    }

    const main = dashboardMain(p, counts, recent, mailboxes, activeMailbox, unclaimed, ownMailboxCount);
    // htmx mailbox switcher: swap just the main region, keep the shell.
    if (c.req.header("hx-request") === "true") return c.html(main);
    return c.html(page("Dashboard", "", main, { principal: p, active: "dashboard" }));
  });

  return app;
}


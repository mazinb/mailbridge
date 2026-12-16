
import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../../context.js";
import { nowIso } from "../../db.js";
import { claimMailbox, reservedFor } from "../mailboxes.js";
import { SESSION_COOKIE, principalFromCookie, type Principal } from "../principal.js";
import { emptyState, fmtWhen, icon } from "./layout.js";
import { esc, page } from "./ui.js";

/**
 * Claim screen (T10 + feat/recon-ui polish): GET /mailboxes lists the caller's
 * active mailboxes with a claim form whose local-part field checks live
 * availability via htmx against GET /v1/mailboxes/availability, and a per-row
 * release button (confirm on submit). Every POST carries a CSRF token derived
 * from the session cookie and the deployment secret, compared timing-safe; a
 * missing or wrong token is a 403. Session cookie only.
 *
 * Admins also see every other user's active mailboxes (read-only list with an
 * "Open" link), so the admin can reach any mailbox from here.
 */

const csrfSecret = (ctx: Ctx): string => ctx.env["MAILBRIDGE_SESSION_SECRET"] || ctx.env["MAILBRIDGE_FILE_SECRET"] || "mailbridge-csrf-dev";

/** CSRF token bound to the session: sha256(csrf:<raw cookie>:<secret>). */
const csrfFor = (ctx: Ctx, rawSession: string): string => createHash("sha256").update(`csrf:${rawSession}:${csrfSecret(ctx)}`).digest("hex");

const csrfOk = (ctx: Ctx, rawSession: string | undefined, presented: unknown): boolean => {
  if (!rawSession || typeof presented !== "string") return false;
  const expected = Buffer.from(csrfFor(ctx, rawSession));
  const given = Buffer.from(presented);
  return expected.length === given.length && timingSafeEqual(expected, given);
};

type MailboxListRow = { id: string; address: string; display_name: string | null; created_at: string; message_count: number; owner?: string | null };

const listMine = (ctx: Ctx, userId: string): MailboxListRow[] =>
  ctx.db
    .prepare(
      `SELECT m.id, m.address, m.display_name, m.created_at,
              (SELECT COUNT(*) FROM message_mailboxes mm WHERE mm.mailbox_id = m.id) AS message_count
       FROM mailboxes m WHERE m.user_id = ? AND m.released_at IS NULL ORDER BY m.created_at, m.id`,
    )
    .all(userId) as unknown as MailboxListRow[];

const listOthers = (ctx: Ctx, userId: string): MailboxListRow[] =>
  ctx.db
    .prepare(
      `SELECT m.id, m.address, m.display_name, m.created_at, u.email AS owner,
              (SELECT COUNT(*) FROM message_mailboxes mm WHERE mm.mailbox_id = m.id) AS message_count
       FROM mailboxes m LEFT JOIN users u ON u.id = m.user_id
       WHERE m.user_id <> ? AND m.released_at IS NULL ORDER BY m.address`,
    )
    .all(userId) as unknown as MailboxListRow[];

const confirmAttr = (address: string): string =>
  `return confirm('Release ${address.replace(/'/g, "\\'")}? You can re-claim it yourself at any time; other users wait 30 days.')`;

function mailboxTable(rows: MailboxListRow[], csrf: string | null, emptyText: string): string {
  const rowHtml = rows
    .map(
      (m) => `<tr><td><div class="mb-addr"><span class="av">${icon("inbox")}</span><div><strong><a href="/mailboxes/${esc(m.id)}">${esc(m.address)}</a></strong>${
        m.display_name ? `<br><span class="muted small">${esc(m.display_name)}</span>` : ""
      }${m.owner ? `<br><span class="muted small">${esc(m.owner)}</span>` : ""}</div></div></td>
<td class="muted" data-label="Claimed" title="${esc(m.created_at)}">${esc(fmtWhen(m.created_at))}</td><td data-label="Mail">${m.message_count}</td>
<td class="right"><div class="mb-actions"><a class="btn sm" href="/mailboxes/${esc(m.id)}">Open</a>${
        csrf === null
          ? ""
          : `<form method="post" action="/mailboxes/${esc(m.id)}/release" class="inline" onsubmit="${confirmAttr(m.address)}">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<button class="btn sm danger" title="Release ${esc(m.address)}">Release</button>
</form>`
      }</div></td></tr>`,
    )
    .join("\n");
  if (!rows.length) return `<div class="tablewrap">${emptyState(emptyText)}</div>`;
  return `<div class="tablewrap"><table class="list stack"><tr class="head"><th>Address</th><th>Claimed</th><th>Mail</th><th></th></tr>
${rowHtml}
</table></div>`;
}

function mailboxesMain(
  p: Principal,
  rows: MailboxListRow[],
  others: MailboxListRow[],
  csrf: string,
  domain: string,
  flash?: { kind: "ok" | "err"; text: string },
): string {
  const banner = !flash ? "" : `<p class="${flash.kind === "ok" ? "flash-ok" : "flash-err"}" role="status">${esc(flash.text)}</p>`;
  const admin = p.kind === "system" || p.isAdmin;
  return `<main id="main">
<div class="page-head"><div><h1>Mailboxes</h1><p class="sub">Your @${esc(domain)} addresses and the mail they receive.</p></div></div>
${banner}
<div class="claim-grid">
<section>
<h2 style="margin-top:0">My mailboxes</h2>
${mailboxTable(rows, csrf, "No mailboxes yet. Claim your first address.")}
${
  admin && others.length
    ? `<h2>Other users' mailboxes <span class="pill-admin">Admin</span></h2>
${mailboxTable(others, csrf, "None.")}`
    : ""
}
</section>
<section>
<h2 style="margin-top:0">Claim an address</h2>
<div class="card pad">
<form method="post" action="/mailboxes" class="claim">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<label>Address
<span class="addr-input"><input name="local_part" required minlength="3" maxlength="32" placeholder="e.g. alerts" autocomplete="off" autocapitalize="none" spellcheck="false"
 hx-get="/v1/mailboxes/availability" hx-trigger="keyup changed delay:300ms" hx-target="#avail" hx-include="this" hx-swap="innerHTML"><span class="suffix">@${esc(domain)}</span></span>
</label>
<span id="avail" class="muted" aria-live="polite"></span>
<label>Display name <span class="muted" style="font-weight:400">(optional)</span><input name="display_name" maxlength="100" autocomplete="off" placeholder="e.g. Bank alerts"></label>
<button class="btn primary block">Claim address</button>
<p class="muted small" style="margin:.7rem 0 0">3–32 characters: lowercase letters, digits, dot, underscore or dash. Mail sent to a claimed address shows up in your mailbox.</p>
</form>
</div>
</section>
</div>
</main>
<script>
(function () {
  var reasons = { invalid_local_part: "Use 3\u201332 characters: a-z, 0-9, dot, underscore or dash.", reserved_local_part: "This name is reserved.", address_taken: "Already claimed by someone.", recently_released: "Recently released by another user; on hold for 30 days." };
  document.body.addEventListener("htmx:beforeSwap", function (ev) {
    var t = ev.detail && ev.detail.target;
    if (!t || t.id !== "avail") return;
    try {
      var j = JSON.parse(ev.detail.serverResponse);
      var addr = String(j.address || "").replace(/[&<>"]/g, "");
      ev.detail.serverResponse = j.available
        ? '<span class="ok">\u2713 ' + addr + " is available</span>"
        : '<span class="bad">\u2715 ' + (reasons[j.reason] || "Not available") + "</span>";
    } catch (e) { /* leave as is */ }
  });
})();
</script>`;
}

/** All claim-screen browser routes (T10). */
export function mailboxesUiRoutes(ctx: Ctx): Hono {
  const app = new Hono();
  const domain = ctx.cfg.recon.domain;

  const gate = async (cookie: string | undefined): Promise<{ principal: Principal; raw: string } | undefined> => {
    if (!cookie) return undefined;
    const p = await principalFromCookie(ctx, cookie);
    return p ? { principal: p, raw: cookie } : undefined;
  };

  const render = (g: { principal: Principal; raw: string }, flash?: { kind: "ok" | "err"; text: string }): string => {
    const admin = g.principal.kind === "system" || g.principal.isAdmin;
    const uid = g.principal.userId ?? "";
    const main = mailboxesMain(g.principal, listMine(ctx, uid), admin ? listOthers(ctx, uid) : [], csrfFor(ctx, g.raw), domain, flash);
    return page("Mailboxes", "", main, { principal: g.principal, active: "mailboxes" });
  };

  app.get("/mailboxes", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    return c.html(render(g));
  });

  app.post("/mailboxes", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const body = await c.req.parseBody();
    if (!csrfOk(ctx, g.raw, body["csrf"])) return c.text("Forbidden: missing or invalid CSRF token", 403);

    const result = claimMailbox(
      ctx,
      { domain, reserved: reservedFor(ctx), maxPerUser: ctx.cfg.recon.max_mailboxes_per_user },
      g.principal,
      body["local_part"],
      body["display_name"],
    );
    if (!result.ok) {
      return c.html(render(g, { kind: "err", text: `${result.message} (error: ${result.code})` }));
    }
    return c.html(render(g, { kind: "ok", text: `Claimed ${result.view.address} — mail sent there is now yours.` }));
  });

  app.post("/mailboxes/:id/release", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const body = await c.req.parseBody();
    if (!csrfOk(ctx, g.raw, body["csrf"])) return c.text("Forbidden: missing or invalid CSRF token", 403);

    const id = c.req.param("id");
    const row = ctx.db.prepare("SELECT * FROM mailboxes WHERE id = ?").get(id) as
      | { id: string; user_id: string; address: string; released_at: string | null }
      | undefined;
    if (!row || (!g.principal.isAdmin && row.user_id !== g.principal.userId)) return c.text("Mailbox not found", 404);

    const already = row.released_at ? true : false;
    if (!already) ctx.db.prepare("UPDATE mailboxes SET released_at = ? WHERE id = ?").run(nowIso(), id);
    return c.html(
      render(g, {
        kind: "ok",
        text: `${already ? "Already released:" : "Released"} ${row.address}. You can re-claim it any time; other users wait 30 days.`,
      }),
    );
  });

  return app;
}


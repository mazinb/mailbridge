import { createHash, timingSafeEqual } from "node:crypto";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../../context.js";
import { nowIso } from "../../db.js";
import { claimMailbox, reservedFor } from "../mailboxes.js";
import { SESSION_COOKIE, principalFromCookie, type Principal } from "../principal.js";
import { esc, page } from "./ui.js";

/**
 * Claim screen (T10): `GET /mailboxes` lists the caller's active mailboxes with
 * a claim form whose local-part field checks live availability via htmx against
 * `GET /v1/mailboxes/availability`, and a per-row release button (confirm on
 * submit). Every POST carries a CSRF token derived from the session cookie and
 * the deployment secret, compared timing-safe; a missing or wrong token is a
 * 403. Session cookie only — same gate as the dashboard.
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

type MailboxListRow = { id: string; address: string; display_name: string | null; created_at: string; message_count: number };

const NAV = `<a href="/">Mail</a>`;

const listMine = (ctx: Ctx, userId: string): MailboxListRow[] =>
  ctx.db
    .prepare(
      `SELECT m.id, m.address, m.display_name, m.created_at,
              (SELECT COUNT(*) FROM message_mailboxes mm WHERE mm.mailbox_id = m.id) AS message_count
       FROM mailboxes m WHERE m.user_id = ? AND m.released_at IS NULL ORDER BY m.created_at, m.id`,
    )
    .all(userId) as MailboxListRow[];

function mailboxesMain(p: Principal, rows: MailboxListRow[], csrf: string, flash?: { kind: "ok" | "err"; text: string }): string {
  const banner = !flash ? "" : `<p class="${flash.kind === "ok" ? "flash-ok" : "flash-err"}">${esc(flash.text)}</p>`;
  const rowHtml = rows
    .map(
      (m) => `<tr><td><strong>${esc(m.address)}</strong>${m.display_name ? `<span class="muted"> · ${esc(m.display_name)}</span>` : ""}</td>
<td class="muted">${esc(m.created_at)}</td><td>${m.message_count}</td>
<td><form method="post" action="/mailboxes/${esc(m.id)}/release" class="inline" onsubmit="${confirmAttr(m.address)}">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<button class="btn" title="Release ${esc(m.address)}">Release</button>
</form></td></tr>`,
    )
    .join("\n");
  return `<main id="main">
<h1>Mailboxes</h1>
${banner}
<h2>My mailboxes</h2>
<table class="list"><tr><th>Address</th><th>Claimed</th><th>Mail</th><th></th></tr>
${rowHtml}
${rows.length ? "" : `<tr><td colspan="4" class="empty">No mailboxes yet — claim your first address below.</td></tr>`}
</table>
<h2>Claim an address</h2>
<form method="post" action="/mailboxes" class="claim">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<label>Local part
<input name="local_part" required minlength="3" maxlength="32" placeholder="e.g. alerts" autocomplete="off"
 hx-get="/v1/mailboxes/availability" hx-trigger="keyup changed delay:300ms" hx-target="#avail" hx-include="this">
</label>
<span id="avail" class="muted" aria-live="polite"></span>
<label>Display name (optional)<input name="display_name" maxlength="100" autocomplete="off"></label>
<button class="btn">Claim address</button>
<p class="muted">3–32 chars: a-z 0-9 . _ - (lower-cased). Live availability is checked as you type.</p>
</form>
</main>`;
}

const confirmAttr = (address: string): string =>
  `return confirm('Release ${address.replace(/'/g, "\\'")}? You can re-claim it yourself at any time; other users wait 30 days.')`;

/** All claim-screen browser routes (T10). */
export function mailboxesUiRoutes(ctx: Ctx): Hono {
  const app = new Hono();

  const gate = (cookie: string | undefined): { principal: Principal; raw: string } | undefined => {
    if (!cookie) return undefined;
    const p = principalFromCookie(ctx, cookie);
    return p ? { principal: p, raw: cookie } : undefined;
  };

  app.get("/mailboxes", (c) => {
    const g = gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const main = mailboxesMain(g.principal, listMine(ctx, g.principal.userId ?? ""), csrfFor(ctx, g.raw));
    return c.html(page("Mailboxes", NAV, main));
  });

  app.post("/mailboxes", async (c) => {
    const g = gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const body = await c.req.parseBody();
    if (!csrfOk(ctx, g.raw, body["csrf"])) return c.text("Forbidden: missing or invalid CSRF token", 403);

    const result = claimMailbox(
      ctx,
      { domain: ctx.cfg.recon.domain, reserved: reservedFor(ctx), maxPerUser: ctx.cfg.recon.max_mailboxes_per_user },
      g.principal,
      body["local_part"],
      body["display_name"],
    );
    const rows = listMine(ctx, g.principal.userId ?? "");
    if (!result.ok) {
      const main = mailboxesMain(g.principal, rows, csrfFor(ctx, g.raw), { kind: "err", text: `${result.message} (error: ${result.code})` });
      return c.html(page("Mailboxes", NAV, main));
    }
    const main = mailboxesMain(g.principal, listMine(ctx, g.principal.userId ?? ""), csrfFor(ctx, g.raw), {
      kind: "ok",
      text: `Claimed ${result.view.address} — mail sent there is now yours.`,
    });
    return c.html(page("Mailboxes", NAV, main));
  });

  app.post("/mailboxes/:id/release", async (c) => {
    const g = gate(getCookie(c, SESSION_COOKIE));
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
    const main = mailboxesMain(g.principal, listMine(ctx, g.principal.userId ?? ""), csrfFor(ctx, g.raw), {
      kind: "ok",
      text: `${already ? "Already released:" : "Released"} ${row.address}. You can re-claim it any time; other users wait 30 days.`,
    });
    return c.html(page("Mailboxes", NAV, main));
  });

  return app;
}

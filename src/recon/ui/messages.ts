import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../../context.js";
import {
  attachmentsForMessage,
  getMessage,
  ftsQuery,
  workflowRunsAvailable,
  type MessageRow,
} from "../../messages.js";
import { sanitizeHtml } from "../../ui/sanitize.js";
import { mailboxIdsFor, mailboxVisible, messageVisible, scopeSql } from "../scope.js";
import { SESSION_COOKIE, principalFromCookie, type Principal } from "../principal.js";
import { esc, page } from "./ui.js";

/**
 * Mailbox + message views (T11): `GET /mailboxes/:id` lists one mailbox's mail
 * with a search box (q, same FTS semantics as the API) and per-status filter
 * chips; `GET /messages/:id` renders the detail page — headers, processing
 * status, rule runs and attachments — with the body HTML run through the
 * existing allowlist sanitizer (`src/ui/sanitize.ts`) so scripts/styles never
 * reach the page as markup. Same session-cookie gate as the other recon pages;
 * scoped through scopeSql exactly like /v1/messages (owner-or-admin, else 404).
 */

const STATUSES = ["unprocessed", "processed", "error", "pending", "skipped"] as const;

const statusBadge = (s: string | null): string => {
  const cls = s === "processed" ? "ok" : s === "error" ? "err" : s === "unprocessed" ? "" : "warn";
  return `<span class="badge ${cls}">${esc(s ?? "pending")}</span>`;
};

type ListRow = Pick<MessageRow, "id" | "from_addr" | "subject" | "received_at" | "processing_status" | "read_at">;

const mailboxRows = (ctx: Ctx, p: Principal, mailboxId: string, q: string | undefined, status: string | undefined): ListRow[] => {
  const where = ["m.deleted_at IS NULL"];
  const params: (string | number)[] = [];
  const match = ftsQuery(q ?? "");
  let join = "";
  if (match) {
    join = "JOIN (SELECT rowid FROM inbound_fts WHERE inbound_fts MATCH ?) f ON f.rowid = m.rowid";
    params.push(match);
  }
  if (status && (STATUSES as readonly string[]).includes(status)) {
    where.push("m.processing_status = ?");
    params.push(status);
  }
  const scope = scopeSql(p, "m");
  if (scope.sql) {
    where.push(scope.sql);
    params.push(...scope.params);
  }
  where.push("EXISTS (SELECT 1 FROM message_mailboxes mm WHERE mm.email_id = m.id AND mm.mailbox_id = ?)");
  params.push(mailboxId);
  const whereSql = `WHERE ${where.join(" AND ")}`;
  return ctx.db
    .prepare(
      `SELECT m.id, m.from_addr, m.subject, m.received_at, m.processing_status, m.read_at FROM inbound m ${join} ${whereSql}
       ORDER BY (m.read_at IS NULL) DESC, m.received_at DESC, m.rowid DESC LIMIT 100`,
    )
    .all(...params) as unknown as ListRow[];
};

function mailboxMain(mailbox: { id: string; address: string; display_name: string | null }, rows: ListRow[], q: string | undefined, status: string | undefined): string {
  const chip = (value: string | undefined, label: string) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (value) params.set("status", value);
    const qs = params.toString();
    const active = (status ?? undefined) === value;
    return `<a class="chip${active ? " on" : ""}" href="/mailboxes/${esc(mailbox.id)}${qs ? `?${qs}` : ""}">${label}</a>`;
  };
  const rowsHtml = rows
    .map(
      (m) =>
        `<tr><td${m.read_at ? "" : ` class="unread"`}>${esc(m.from_addr)}</td><td><a href="/messages/${esc(m.id)}">${esc(m.subject || "(no subject)")}</a></td><td class="muted">${esc(m.received_at)}</td><td>${statusBadge(m.processing_status)}</td></tr>`,
    )
    .join("\n");
  return `<main id="main">
<p class="crumb"><a href="/mailboxes">Mailboxes</a> / <strong>${esc(mailbox.address)}</strong>${mailbox.display_name ? ` <span class="muted">· ${esc(mailbox.display_name)}</span>` : ""}</p>
<h1>${esc(mailbox.address)}</h1>
<form method="get" action="/mailboxes/${esc(mailbox.id)}" class="filter">
<input type="search" name="q" value="${esc(q ?? "")}" placeholder="Search subject, from, body…" aria-label="Search">
<button class="btn">Search</button>
</form>
<nav class="chips" aria-label="Filter by status">
${chip(undefined, "All")}
${STATUSES.map((s) => chip(s, s)).join("\n")}
</nav>
<table class="list"><tr><th>From</th><th>Subject</th><th>Received</th><th>Status</th></tr>
${rowsHtml}
${rows.length ? "" : `<tr><td colspan="4" class="empty">${q || status ? "No mail matches this filter." : "No mail in this mailbox yet."}</td></tr>`}
</table></main>
<style>
.crumb { font-size: .85rem; }
.chips { margin: .6rem 0 1rem; display: flex; gap: .4rem; flex-wrap: wrap; }
.chip { font-size: .78rem; padding: .1rem .6rem; border: 1px solid #c4cdd8; border-radius: 99px; text-decoration: none; color: #1d5c99; background: #fff; }
.chip.on { background: #16324f; border-color: #16324f; color: #fff; }
.filter { display: flex; gap: .4rem; margin: .8rem 0 .2rem; }
.filter input { flex: 1; font: inherit; padding: .3rem .5rem; border: 1px solid #c4cdd8; border-radius: 5px; }
td.unread { font-weight: 600; }
</style>`;
}

type RunRow = { workflow: string; action: string | null; status: string; attempts: number; error: string | null; ts: string };
type AttRow = { id: string; filename: string; content_type: string; size: number };

const ruleRunsFor = (ctx: Ctx, emailId: string): RunRow[] => {
  if (!workflowRunsAvailable(ctx)) return [];
  return ctx.db
    .prepare(
      `SELECT wr.workflow, wr.action, wr.status, wr.attempts, wr.error, wr.ts FROM workflow_runs wr
       JOIN events e ON e.id = wr.event_id WHERE e.email_id = ? ORDER BY wr.id DESC LIMIT 50`,
    )
    .all(emailId) as unknown as RunRow[];
};

function messageMain(ctx: Ctx, p: Principal, m: MessageRow): string {
  const atts = attachmentsForMessage(ctx, m.id) as AttRow[];
  const runs = ruleRunsFor(ctx, m.id);
  const backMailbox = mailboxIdsFor(ctx, m.id).find((id) => mailboxVisible(ctx, p, id));
  const to = JSON.parse(m.to_json) as string[];
  const cc = JSON.parse(m.cc_json) as string[];
  const body = m.html
    ? `<div class="mailbody">${sanitizeHtml(m.html)}</div>`
    : m.text
      ? `<pre class="mailtext">${esc(m.text)}</pre>`
      : `<p class="muted">No renderable body.</p>`;
  const attRows = atts
    .map(
      (a) =>
        `<tr><td><a href="/v1/messages/${esc(m.id)}/attachments/${esc(a.id)}">${esc(a.filename)}</a></td><td class="muted">${esc(a.content_type)}</td><td class="muted">${a.size} bytes</td></tr>`,
    )
    .join("\n");
  const runRows = runs
    .map(
      (r) =>
        `<tr><td>${esc(r.workflow)}</td><td>${esc(r.action ?? "")}</td><td>${statusBadge(r.status === "ok" ? "processed" : r.status === "error" ? "error" : "pending")}</td><td class="muted">${r.attempts}</td><td class="muted">${esc(r.error ?? "")}</td><td class="muted">${esc(r.ts)}</td></tr>`,
    )
    .join("\n");
  return `<main id="main">
<p class="crumb"><a href="/">Mail</a>${backMailbox ? ` / <a href="/mailboxes/${esc(backMailbox)}">Mailbox</a>` : ""} / <strong>Message</strong></p>
<h1>${esc(m.subject || "(no subject)")}</h1>
<table class="meta">
<tr><th>From</th><td>${esc(m.from_addr)}</td></tr>
<tr><th>To</th><td>${esc(to.join(", "))}${cc.length ? `<br>cc: ${esc(cc.join(", "))}` : ""}</td></tr>
<tr><th>Received</th><td>${esc(m.received_at)}</td></tr>
<tr><th>Status</th><td>${statusBadge(m.processing_status)}${m.processing_error ? ` <span class="muted">${esc(m.processing_error)}</span>` : ""}${m.processed_at ? ` <span class="muted">· processed ${esc(m.processed_at)}</span>` : ""}</td></tr>
<tr><th>Size</th><td class="muted">${m.size} bytes</td></tr>
</table>
<h2>Body</h2>
${body}
<h2>Attachments</h2>
<table class="list"><tr><th>Filename</th><th>Type</th><th>Size</th></tr>
${attRows}
${atts.length ? "" : `<tr><td colspan="3" class="empty">No attachments.</td></tr>`}
</table>
<h2>Rule runs</h2>
<table class="list"><tr><th>Workflow</th><th>Action</th><th>Status</th><th>Attempts</th><th>Error</th><th>When</th></tr>
${runRows}
${runs.length ? "" : `<tr><td colspan="6" class="empty">No rule runs for this message.</td></tr>`}
</table></main>
<style>
table.meta { background: #fff; border: 1px solid #d8dee6; border-radius: 6px; border-collapse: collapse; width: 100%; margin-bottom: 1rem; }
table.meta th, table.meta td { text-align: left; padding: .35rem .7rem; border-bottom: 1px solid #e7ecf2; vertical-align: top; }
table.meta th { color: #68788c; font-weight: 500; white-space: nowrap; width: 6rem; }
.mailbody { background: #fff; border: 1px solid #d8dee6; border-radius: 6px; padding: 1rem; overflow-x: auto; }
.mailtext { white-space: pre-wrap; }
</style>`;
}

/** Mailbox + message browser routes (T11). */
export function messagesUiRoutes(ctx: Ctx): Hono {
  const app = new Hono();

  const gate = (cookie: string | undefined): { principal: Principal; raw: string } | undefined => {
    if (!cookie) return undefined;
    const p = principalFromCookie(ctx, cookie);
    return p ? { principal: p, raw: cookie } : undefined;
  };

  // GET /mailboxes/:id — one mailbox's mail, searchable + status-filtered.
  app.get("/mailboxes/:id", (c) => {
    const g = gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const id = c.req.param("id");
    const row = ctx.db.prepare("SELECT id, address, display_name FROM mailboxes WHERE id = ?").get(id) as
      | { id: string; address: string; display_name: string | null }
      | undefined;
    if (!row || !mailboxVisible(ctx, g.principal, id)) return c.text("Mailbox not found", 404);

    const q = c.req.query("q")?.trim() || undefined;
    const statusParam = c.req.query("status");
    const status = statusParam && (STATUSES as readonly string[]).includes(statusParam) ? statusParam : undefined;
    const rows = mailboxRows(ctx, g.principal, id, q, status);
    return c.html(page(row.address, `<a href="/mailboxes">Mailboxes</a>`, mailboxMain(row, rows, q, status)));
  });

  // GET /messages/:id — detail view; owner-or-admin else 404 (same rule as the API).
  app.get("/messages/:id", (c) => {
    const g = gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const id = c.req.param("id");
    if (!messageVisible(ctx, g.principal, id)) return c.text("Message not found", 404);
    const m = getMessage(ctx, id);
    if (!m) return c.text("Message not found", 404);
    return c.html(page(m.subject || "Message", `<a href="/">Mail</a>`, messageMain(ctx, g.principal, m)));
  });

  return app;
}

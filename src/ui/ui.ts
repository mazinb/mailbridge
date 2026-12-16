import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../context.js";
import { apiError } from "../auth.js";
import { replay } from "../inbound/dispatch.js";
import { adminKeyMatches, issueSession, requireSession, SESSION_COOKIE, type SessionVars } from "./session.js";
import { sanitizeHtml, sandboxedDocument } from "./sanitize.js";
import { deleteCookie } from "hono/cookie";
import { dbx } from "../store/repos/dbx.js";
import {
  attachmentsForMessage,
  getAttachment,
  getMessage,
  markRead as markReadRow,
  uiMailboxPage,
  type MessageRow,
} from "../store/repos/messages.js";
import { deliveriesPage, deliveryTarget } from "../store/repos/deliveries.js";
import { sendsPage } from "../store/repos/sends.js";
import { listWorkflowRuns, workflowRunsTableExists } from "../store/repos/runs.js";

const PAGE_SIZE = 20;

function esc(s: unknown): string {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

function fmtBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

function pageParam(raw: string | undefined): number {
  const p = Number(raw ?? 1);
  return Number.isFinite(p) && p >= 1 ? Math.floor(p) : 1;
}

function layout(title: string, active: string, body: string): string {
  const nav = [
    ["inbox", "/ui", "Inbox"],
    ["sent", "/ui/sent", "Sent"],
    ["events", "/ui/events", "Events"],
    ["failed", "/ui/failed", "Failed"],
    ["runs", "/ui/runs", "Runs"],
  ];
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(title)} · mailbridge</title>
<script src="/ui/static/htmx.min.js"></script>
<style>
:root { color-scheme: light dark; }
body { font: 15px/1.5 system-ui, sans-serif; margin: 0; background: #f6f7f9; color: #1c2430; }
header { background: #16324f; color: #fff; padding: .6rem 1.2rem; display: flex; gap: 1.2rem; align-items: center; }
header a { color: #cfe3f7; text-decoration: none; padding: .15rem .5rem; border-radius: 4px; }
header a.active, header a:hover { background: #2c4a6b; color: #fff; }
header form { margin-left: auto; display: flex; gap: .4rem; }
main { max-width: 60rem; margin: 1.2rem auto; padding: 0 1rem; }
table.list { width: 100%; border-collapse: collapse; background: #fff; border: 1px solid #d8dee6; border-radius: 6px; }
table.list td, table.list th { padding: .45rem .7rem; border-bottom: 1px solid #e7ecf2; text-align: left; vertical-align: top; }
table.list tr.unread { font-weight: 600; background: #fdffe8; }
a { color: #1d5c99; }
.muted { color: #68788c; font-weight: 400; }
.badge { display: inline-block; font-size: .72rem; padding: .05rem .45rem; border-radius: 99px; background: #dbe9f8; color: #1d5c99; }
.badge.ok { background: #ddf3e4; color: #1d7a3a; }
.badge.warn { background: #fdeecd; color: #92600a; }
.badge.err { background: #fbdcdc; color: #a12525; }
.btn { font: inherit; padding: .25rem .8rem; border: 1px solid #b9c4d0; border-radius: 5px; background: #fff; cursor: pointer; }
.btn:hover { background: #eef3f8; }
.pager { margin: .8rem 0; display: flex; gap: 1rem; }
iframe.mail { width: 100%; height: 34rem; border: 1px solid #d8dee6; border-radius: 6px; background: #fff; }
pre.text { white-space: pre-wrap; background: #fff; border: 1px solid #d8dee6; border-radius: 6px; padding: 1rem; }
dl.meta { display: grid; grid-template-columns: 9rem 1fr; gap: .15rem .8rem; background: #fff; border: 1px solid #d8dee6; border-radius: 6px; padding: .8rem; margin: 0 0 1rem; }
dl.meta dt { color: #68788c; } dl.meta dd { margin: 0; overflow-wrap: anywhere; }
.empty { padding: 2.5rem; text-align: center; color: #68788c; background: #fff; border: 1px dashed #c4cdd8; border-radius: 6px; }
.login { max-width: 22rem; margin: 4rem auto; background: #fff; border: 1px solid #d8dee6; border-radius: 8px; padding: 1.5rem; }
.login input { width: 100%; font: inherit; padding: .4rem; margin: .4rem 0 1rem; box-sizing: border-box; }
.err { color: #a12525; }
</style></head><body>
<header><strong>mailbridge</strong>${nav.map(([id, href, label]) => ` <a href="${href}"${id === active ? ` class="active"` : ""}>${label}</a>`).join("")}
<form action="/ui/logout" method="post"><button class="btn">Sign out</button></form></header>
<main>${body}</main></body></html>`;
}

function unreadBadge(m: Pick<MessageRow, "id" | "read_at">): string {
  return m.read_at ? `<span class="badge">read</span>` : `<span class="badge warn" data-readbadge="${esc(m.id)}">unread</span>`;
}

const iso = (v: string | Date): string => (v instanceof Date ? v.toISOString() : v);

async function inboxPage(ctx: Ctx, page: number, q: string, unreadOnly: boolean): Promise<string> {
  const { rows, total } = await uiMailboxPage(dbx(ctx), { q: q || undefined, unreadOnly }, PAGE_SIZE, (page - 1) * PAGE_SIZE);
  const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const qs = (p: number) => `/ui?page=${p}${q ? `&q=${encodeURIComponent(q)}` : ""}${unreadOnly ? "&unread=1" : ""}`;
  const body = `
<h1>Inbox <span class="muted">(${total})</span></h1>
<form method="get" action="/ui" style="margin-bottom:.8rem;display:flex;gap:.5rem">
  <input type="search" name="q" value="${esc(q)}" placeholder="Search subject, from or body…" style="flex:1;font:inherit;padding:.3rem .6rem">
  <label class="muted"><input type="checkbox" name="unread" value="1"${unreadOnly ? " checked" : ""}> unread only</label>
  <button class="btn">Search</button>
</form>
<table class="list"><tr><th>From</th><th>Subject</th><th>Received</th><th>Status</th></tr>
${rows
  .map(
    (m) => `<tr class="${m.read_at ? "" : "unread"}"><td>${esc(m.from_addr)}</td><td><a href="/ui/messages/${esc(m.id)}">${esc(m.subject || "(no subject)")}</a></td><td class="muted">${esc(m.received_at)}</td><td>${unreadBadge(m)} <span class="badge">${esc(m.status)}</span></td></tr>`,
  )
  .join("\n")}
${rows.length ? "" : `<tr><td colspan="4" class="empty">No messages${q ? ` matching “${esc(q)}”` : ""}.</td></tr>`}
</table>
<div class="pager">${page > 1 ? `<a href="${qs(page - 1)}">← Newer</a>` : ""}<span class="muted">page ${page} / ${pages}</span>${page < pages ? `<a href="${qs(page + 1)}">Older →</a>` : ""}</div>`;
  return layout("Inbox", "inbox", body);
}

async function messagePage(ctx: Ctx, m: MessageRow): Promise<string> {
  const to = m.to_json as string[];
  const cc = m.cc_json as string[];
  const atts = await attachmentsForMessage(dbx(ctx), m.id);
  const attRows = atts
    .map(
      (a) =>
        `<tr><td><a href="/ui/attachments/${esc(a.id)}?dl=1">${esc(a.filename)}</a></td><td>${esc(a.content_type)}</td><td class="muted">${fmtBytes(a.size)}</td><td class="muted" style="font-family:monospace;font-size:.75rem">${esc(a.sha256.slice(0, 16))}…</td></tr>`,
    )
    .join("");
  const readToggle = m.read_at
    ? `<button class="btn" hx-post="/ui/messages/${esc(m.id)}/read?unread=1" hx-target="closest span" hx-swap="outerHTML">Mark unread</button>`
    : `<button class="btn" hx-post="/ui/messages/${esc(m.id)}/read" hx-target="closest span" hx-swap="outerHTML">Mark read</button>`;
  const body = `
<p><a href="/ui">← Inbox</a></p>
<h1>${esc(m.subject || "(no subject)")}</h1>
<div style="margin:.4rem 0 1rem">${readToggle.replace("closest span", "closest div")} <span class="badge">${esc(m.status)}</span></div>
<dl class="meta">
<dt>Message-ID</dt><dd>${esc(m.message_id ?? "–")}</dd>
<dt>From</dt><dd>${esc(m.from_addr)}</dd>
<dt>To</dt><dd>${esc(to.join(", "))}</dd>
${cc.length ? `<dt>Cc</dt><dd>${esc(cc.join(", "))}</dd>` : ""}
<dt>Thread</dt><dd>${esc(m.thread_key ?? "–")}</dd>
<dt>Received</dt><dd>${esc(iso(m.received_at))}</dd>
<dt>Size</dt><dd>${fmtBytes(m.size)}</dd>
</dl>
<h2>Body</h2>
${m.html ? `<iframe class="mail" sandbox="allow-popups allow-popups-to-escape-sandbox" src="/ui/messages/${esc(m.id)}/html" title="HTML body"></iframe>` : ""}
${m.text ? `<pre class="text">${esc(m.text)}</pre>` : ""}
${!m.html && !m.text ? `<div class="empty">Empty body.</div>` : ""}
<h2>Attachments (${atts.length})</h2>
${atts.length ? `<table class="list"><tr><th>Filename</th><th>Type</th><th>Size</th><th>SHA-256</th></tr>${attRows}</table>` : `<div class="empty">No attachments.</div>`}`;
  return layout(m.subject || "Message", "inbox", body);
}
/** All /ui browser routes. HTML is server-rendered; interactivity is plain htmx over form posts. */
export function uiRoutes(ctx: Ctx): Hono<SessionVars> {
  const app = new Hono<SessionVars>();
  const auth = requireSession(ctx);

  const staticFile = (name: string, type: string) => (c: Context) => {
    // Vendored locally (no CDN): resolved next to the compiled module, with a src-tree fallback.
    const primary = join(dirname(fileURLToPath(import.meta.url)), "static", name);
    let body: Buffer;
    try {
      body = readFileSync(primary);
    } catch {
      body = readFileSync(join(process.cwd(), "src", "ui", "static", name));
    }
    return c.body(new Uint8Array(body), 200, { "content-type": type, "cache-control": "public, max-age=86400" });
  };
  app.get("/ui/static/htmx.min.js", staticFile("htmx.min.js", "text/javascript; charset=utf-8"));
  // Drawflow 0.0.59 (MIT, © Jero Soler) — vendored for the P3 workflow canvas editor.
  app.get("/ui/static/drawflow.min.js", staticFile("drawflow.min.js", "text/javascript; charset=utf-8"));
  app.get("/ui/static/drawflow.min.css", staticFile("drawflow.min.css", "text/css; charset=utf-8"));

  app.get("/ui/login", (c) => {
    const failed = c.req.query("error") ? `<p class="err">Invalid admin key.</p>` : "";
    return c.html(
      `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>Sign in · mailbridge</title></head>
<body style="font:15px system-ui;background:#f6f7f9"><div class="login"><h1>mailbridge</h1><p class="muted">Enter the admin API key.</p>
<form method="post" action="/ui/login"><label>Admin key<input name="key" type="password" autofocus></label><button class="btn">Sign in</button>${failed}</form></div></body></html>`,
    );
  });

  app.post("/ui/login", async (c) => {
    const form = await c.req.parseBody();
    const key = typeof form["key"] === "string" ? form["key"] : "";
    const name = adminKeyMatches(ctx, key.trim());
    if (!name) return c.redirect("/ui/login?error=1");
    issueSession(ctx, c, name);
    return c.redirect("/ui");
  });

  app.post("/ui/logout", (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.redirect("/ui/login");
  });

  app.get("/ui", auth, async (c) => c.html(await inboxPage(ctx, pageParam(c.req.query("page")), c.req.query("q") ?? "", c.req.query("unread") === "1")));

  app.get("/ui/messages/:id", auth, async (c) => {
    const m = await getMessage(dbx(ctx), c.req.param("id"));
    if (!m || m.deleted_at) return apiError(404, "not_found", "Message not found");
    return c.html(await messagePage(ctx, m));
  });

  /** Sanitized HTML body for the sandboxed iframe (scripts/styles/on* handlers stripped at serve time). */
  app.get("/ui/messages/:id/html", auth, async (c) => {
    const m = await getMessage(dbx(ctx), c.req.param("id"));
    if (!m) return apiError(404, "not_found", "Message not found");
    const safe = m.html ? sanitizeHtml(m.html) : `<pre>${esc(m.text ?? "")}</pre>`;
    return c.html(sandboxedDocument(safe));
  });

  app.post("/ui/messages/:id/read", auth, async (c) => {
    const id = c.req.param("id");
    const unread = c.req.query("unread") === "1";
    const ok = await markReadRow(dbx(ctx), id, !unread);
    if (!ok) return apiError(404, "not_found", "Message not found");
    return c.html(unread ? `<span class="badge warn" data-readbadge="${esc(id)}">unread</span>` : `<span class="badge" data-readbadge="${esc(id)}">read</span>`);
  });

  app.get("/ui/attachments/:id", auth, async (c) => {
    const a = await getAttachment(dbx(ctx), c.req.param("id"));
    if (!a) return apiError(404, "not_found", "Attachment not found");
    let body: Buffer;
    try {
      body = await ctx.store.get(a.object_key);
    } catch {
      return apiError(404, "not_found", "Attachment object missing");
    }
    const filename = a.filename.replace(/[^\w.\- ]/g, "_") || "attachment";
    return c.body(new Uint8Array(body), 200, {
      "content-type": a.content_type || "application/octet-stream",
      "content-disposition": `${c.req.query("dl") ? "attachment" : "inline"}; filename="${filename}"`,
      etag: `"${a.sha256}"`,
    });
  });

  app.get("/ui/sent", auth, async (c) => {
    const page = pageParam(c.req.query("page"));
    const { rows, total } = await sendsPage(dbx(ctx), PAGE_SIZE, (page - 1) * PAGE_SIZE);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const body = `
<h1>Sent <span class="muted">(${total})</span></h1>
<table class="list"><tr><th>From</th><th>To</th><th>Subject</th><th>Sent</th><th>Last event</th></tr>
${rows
  .map(
    (s) =>
      `<tr><td>${esc(s.from_addr)}</td><td>${esc(s.to.join(", "))}</td><td>${esc(s.subject ?? "")}</td><td class="muted">${esc(s.created_at)}</td><td><span class="badge">${esc(s.last_event)}</span></td></tr>`,
  )
  .join("\n")}
${rows.length ? "" : `<tr><td colspan="5" class="empty">Nothing sent yet.</td></tr>`}</table>
<div class="pager">${page > 1 ? `<a href="/ui/sent?page=${page - 1}">← Newer</a>` : ""}<span class="muted">page ${page} / ${pages}</span>${page < pages ? `<a href="/ui/sent?page=${page + 1}">Older →</a>` : ""}</div>`;
    return c.html(layout("Sent", "sent", body));
  });

  app.get("/ui/events", auth, async (c) => {
    const page = pageParam(c.req.query("page"));
    const { rows, total, table } = await deliveriesPage(dbx(ctx), undefined, PAGE_SIZE, (page - 1) * PAGE_SIZE);
    const pages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const statusBadge = (s: string) => `<span class="badge ${s === "ok" ? "ok" : s === "failed" ? "err" : "warn"}">${esc(s)}</span>`;
    const body = `
<h1>Events <span class="muted">(${total})</span></h1>
${table ? `<table class="list"><tr><th>When</th><th>Message</th><th>Target</th><th>Status</th><th>Attempts</th><th>HTTP</th><th>Error</th></tr>
${rows
  .map(
    (d) =>
      `<tr><td class="muted">${esc(d.updated_at)}</td><td><a href="/ui/messages/${esc(d.email_id)}">${esc(d.email_id.slice(0, 8))}…</a></td><td>${esc(d.target)}</td><td>${statusBadge(d.status)}</td><td>${d.attempts}</td><td>${d.last_http_status ?? "–"}</td><td class="muted">${esc(d.last_error ?? "")}</td></tr>`,
  )
  .join("\n")}
${rows.length ? "" : `<tr><td colspan="7" class="empty">No delivery events yet.</td></tr>`}</table>
<div class="pager">${page > 1 ? `<a href="/ui/events?page=${page - 1}">← Newer</a>` : ""}<span class="muted">page ${page} / ${pages}</span>${page < pages ? `<a href="/ui/events?page=${page + 1}">Older →</a>` : ""}</div>`
: `<div class="empty">The deliveries table does not exist in this deployment.</div>`}`;
    return c.html(layout("Events", "events", body));
  });

  app.get("/ui/failed", auth, async (c) => {
    const { rows, total, table } = await deliveriesPage(dbx(ctx), "failed", PAGE_SIZE, 0);
    const body = `
<h1>Failed deliveries <span class="muted">(${total})</span></h1>
${table && rows.length ? `<table class="list"><tr><th>Message</th><th>Target</th><th>Attempts</th><th>Last error</th><th></th></tr>
${rows
  .map(
    (d) =>
      `<tr><td><a href="/ui/messages/${esc(d.email_id)}">${esc(d.email_id.slice(0, 8))}…</a></td><td>${esc(d.target)}</td><td>${d.attempts}</td><td class="muted">${esc(d.last_error ?? "")}</td><td><form method="post" action="/ui/deliveries/${d.id}/replay"><button class="btn">Replay</button></form></td></tr>`,
  )
  .join("")}</table>`
: `<div class="empty">${table ? "No failed deliveries." : "The deliveries table does not exist in this deployment."}</div>`}`;
    return c.html(layout("Failed", "failed", body));
  });

  /** Re-queue a failed delivery via the existing replay path, then show the list again. */
  app.post("/ui/deliveries/:id/replay", auth, async (c) => {
    const row = await deliveryTarget(dbx(ctx), Number(c.req.param("id")));
    if (!row) return apiError(404, "not_found", "Delivery not found");
    await replay(ctx, row.email_id, row.target);
    return c.redirect("/ui/failed");
  });

  app.get("/ui/runs", auth, async (c) => {
    const db = dbx(ctx);
    const has = await workflowRunsTableExists(db);
    let rows = "";
    if (has) {
      const data = await listWorkflowRuns(db, undefined, 50);
      rows = `<table class="list"><tr>${Object.keys(data[0] ?? { id: "" }).map((k) => `<th>${esc(k)}</th>`).join("")}</tr>
${data.map((r) => `<tr>${Object.values(r).map((v) => `<td>${esc(v)}</td>`).join("")}</tr>`).join("\n")}</table>`;
    }
    const body = `
<h1>Workflow runs</h1>
${has ? rows : `<div class="empty">Workflow runs are not part of this build yet — the table appears once the workflows branch merges.</div>`}`;
    return c.html(layout("Runs", "runs", body));
  });

  return app;
}


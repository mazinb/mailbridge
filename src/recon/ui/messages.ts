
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
import { emptyState, fmtFull, fmtSize, fmtWhen, icon, messageList, parseFrom, statusBadge } from "./layout.js";
import { esc, page } from "./ui.js";

/**
 * Mailbox + message views (T11 + feat/recon-ui polish):
 *  - GET /mailboxes/:id  one mailbox's mail, search box (q) + status chips,
 *    Messages / Threads toggle.
 *  - GET /messages/:id   detail: headers, processing status, sanitized HTML
 *    body (existing allowlist sanitizer), attachments with download, raw view
 *    link, thread link, rule runs.
 *  - GET /messages/:id/raw     the original RFC822 source, rendered as text.
 *  - GET /messages/:id/thread  every in-scope message of this message's thread.
 * Same session-cookie gate as the other recon pages; scoped through scopeSql
 * exactly like /v1/messages (owner-or-admin, else 404).
 */

const STATUSES = ["unprocessed", "processed", "error", "pending", "skipped"] as const;

type ListRow = Pick<MessageRow, "id" | "from_addr" | "subject" | "received_at" | "processing_status" | "read_at" | "thread_key">;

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
      `SELECT m.id, m.from_addr, m.subject, m.received_at, m.processing_status, m.read_at, m.thread_key FROM inbound m ${join} ${whereSql}
       ORDER BY (m.read_at IS NULL) DESC, m.received_at DESC, m.rowid DESC LIMIT 100`,
    )
    .all(...params) as unknown as ListRow[];
};

type ThreadRow = { thread_key: string; id: string; from_addr: string; subject: string | null; received_at: string; processing_status: string | null; message_count: number; unread: number };

/** Thread groups inside one mailbox (scoped like the message list). */
const mailboxThreads = (ctx: Ctx, p: Principal, mailboxId: string, q: string | undefined): ThreadRow[] => {
  const where = ["m.deleted_at IS NULL", "m.thread_key IS NOT NULL"];
  const params: (string | number)[] = [];
  const match = ftsQuery(q ?? "");
  let join = "";
  if (match) {
    join = "JOIN (SELECT rowid FROM inbound_fts WHERE inbound_fts MATCH ?) f ON f.rowid = m.rowid";
    params.push(match);
  }
  const scope = scopeSql(p, "m");
  if (scope.sql) {
    where.push(scope.sql);
    params.push(...scope.params);
  }
  where.push("EXISTS (SELECT 1 FROM message_mailboxes mm WHERE mm.email_id = m.id AND mm.mailbox_id = ?)");
  params.push(mailboxId);
  const groups = ctx.db
    .prepare(
      `SELECT m.thread_key AS thread_key, COUNT(*) AS message_count, SUM(CASE WHEN m.read_at IS NULL THEN 1 ELSE 0 END) AS unread,
              MAX(m.received_at) AS last_received_at
       FROM inbound m ${join} WHERE ${where.join(" AND ")}
       GROUP BY m.thread_key ORDER BY MAX(m.received_at) DESC LIMIT 100`,
    )
    .all(...params) as unknown as { thread_key: string; message_count: number; unread: number; last_received_at: string }[];
  // Latest in-scope message of each thread, for the row's sender/subject/status.
  const latest = ctx.db.prepare(
    `SELECT m.id, m.from_addr, m.subject, m.received_at, m.processing_status FROM inbound m
     WHERE m.thread_key = ? AND m.deleted_at IS NULL ORDER BY m.received_at DESC, m.created_at DESC LIMIT 1`,
  );
  return groups.map((g) => {
    const l = latest.get(g.thread_key) as { id: string; from_addr: string; subject: string | null; received_at: string; processing_status: string | null };
    return { thread_key: g.thread_key, message_count: g.message_count, unread: g.unread, ...l };
  });
};

function mailboxMain(
  mailbox: { id: string; address: string; display_name: string | null },
  rows: ListRow[],
  threads: ThreadRow[] | null,
  q: string | undefined,
  status: string | undefined,
): string {
  const base = `/mailboxes/${esc(mailbox.id)}`;
  const chip = (value: string | undefined, label: string) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (value) params.set("status", value);
    const qs = params.toString();
    const active = (status ?? undefined) === value;
    return `<a class="chip${active ? " on" : ""}" href="${base}${qs ? `?${qs}` : ""}">${label}</a>`;
  };
  const viewQs = (view?: string) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (view) params.set("view", view);
    const qs = params.toString();
    return `${base}${qs ? `?${qs}` : ""}`;
  };
  const listHtml = threads
    ? messageList(
        threads.map((t) => ({
          id: t.id,
          from_addr: t.from_addr,
          subject: t.subject,
          received_at: t.received_at,
          processing_status: t.processing_status,
          read_at: t.unread > 0 ? null : "read",
          count: t.message_count,
          href: `/messages/${encodeURIComponent(t.id)}/thread`,
        })),
        emptyState(q ? "No threads match this search." : "No mail in this mailbox yet."),
      )
    : messageList(rows, emptyState(q || status ? "No mail matches this filter." : "No mail in this mailbox yet."));
  return `<main id="main">
<p class="crumb"><a href="/mailboxes">Mailboxes</a> <span>/</span> <span>${esc(mailbox.address)}</span></p>
<div class="page-head"><div><h1>${esc(mailbox.address)}</h1>${mailbox.display_name ? `<p class="sub">${esc(mailbox.display_name)}</p>` : ""}</div>
<div class="switch" role="tablist" aria-label="View"><a role="tab" class="${threads ? "" : "on"}" href="${viewQs()}">Messages</a><a role="tab" class="${threads ? "on" : ""}" href="${viewQs("threads")}">Threads</a></div></div>
<form method="get" action="${base}" class="filter">
${threads ? '<input type="hidden" name="view" value="threads">' : ""}
<span class="searchbox">${icon("search")}<input type="search" name="q" value="${esc(q ?? "")}" placeholder="Search subject, from, body…" aria-label="Search"></span>
<button class="btn">Search</button>
</form>
${
  threads
    ? ""
    : `<nav class="chips" aria-label="Filter by status">
${chip(undefined, "All")}
${STATUSES.map((s) => chip(s, s)).join("\n")}
</nav>`
}
${listHtml}
${(threads ? threads.length : rows.length) >= 100 ? '<p class="muted small" style="margin:.6rem .2rem">Showing the latest 100.</p>' : ""}
</main>`;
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

const threadSize = (ctx: Ctx, p: Principal, key: string | null): number => {
  if (!key) return 0;
  const scope = scopeSql(p, "m");
  return (
    ctx.db
      .prepare(`SELECT COUNT(*) AS n FROM inbound m WHERE m.thread_key = ? AND m.deleted_at IS NULL ${scope.sql ? `AND ${scope.sql}` : ""}`)
      .get(key, ...scope.params) as { n: number }
  ).n;
};

const mailboxLabel = (ctx: Ctx, id: string): { id: string; address: string } | undefined =>
  ctx.db.prepare("SELECT id, address FROM mailboxes WHERE id = ?").get(id) as { id: string; address: string } | undefined;

function bodyHtml(m: MessageRow): string {
  return m.html
    ? `<div class="mailbody">${sanitizeHtml(m.html)}</div>`
    : m.text
      ? `<pre class="mailtext">${esc(m.text)}</pre>`
      : `<p class="muted" style="padding:1rem 1.2rem;margin:0">No renderable body.</p>`;
}

function attachmentsHtml(m: MessageRow, atts: AttRow[]): string {
  if (!atts.length) return "";
  return `<h2>Attachments <span class="muted" style="font-weight:400">(${atts.length})</span></h2>
<div class="card">${atts
    .map(
      (a) => `<div class="att"><span class="fi">${icon("file")}</span><span class="nm"><a href="/v1/messages/${esc(m.id)}/attachments/${esc(a.id)}">${esc(a.filename)}</a><br><span class="muted small">${esc(a.content_type)} · ${fmtSize(a.size)}</span></span>
<a class="btn sm" href="/v1/messages/${esc(m.id)}/attachments/${esc(a.id)}" download>${icon("download")} Download</a></div>`,
    )
    .join("\n")}</div>`;
}

async function messageMain(ctx: Ctx, p: Principal, m: MessageRow): Promise<string> {
  const atts = attachmentsForMessage(ctx, m.id) as AttRow[];
  const runs = ruleRunsFor(ctx, m.id);
  let backId: string | undefined;
  for (const id of await mailboxIdsFor(ctx, m.id)) {
    if (await mailboxVisible(ctx, p, id)) {
      backId = id;
      break;
    }
  }
  const back = backId ? mailboxLabel(ctx, backId) : undefined;
  const to = JSON.parse(m.to_json) as string[];
  const cc = JSON.parse(m.cc_json) as string[];
  const f = parseFrom(m.from_addr);
  const tCount = threadSize(ctx, p, m.thread_key);
  const runRows = runs
    .map(
      (r) =>
        `<tr><td data-label="Workflow">${esc(r.workflow)}</td><td data-label="Action">${esc(r.action ?? "")}</td><td data-label="Status">${statusBadge(r.status === "ok" ? "processed" : r.status === "error" ? "error" : "pending")}</td><td class="muted" data-label="Attempts">${r.attempts}</td><td class="muted" data-label="Error">${esc(r.error ?? "")}</td><td class="muted" data-label="When" title="${esc(r.ts)}">${esc(fmtWhen(r.ts))}</td></tr>`,
    )
    .join("\n");
  return `<main id="main">
<p class="crumb"><a href="/">Dashboard</a>${back ? ` <span>/</span> <a href="/mailboxes/${esc(back.id)}">${esc(back.address)}</a>` : ""} <span>/</span> <span>Message</span></p>
<div class="card">
<div class="msg-head">
<h1>${esc(m.subject || "(no subject)")}</h1>
<div class="msg-meta"><span class="av">${esc(f.initial)}</span>
<div class="kv"><b>${esc(f.name)}</b> ${f.addr !== f.name ? `&lt;${esc(f.addr)}&gt;` : ""}<br>to ${esc(to.join(", "))}${cc.length ? `<br>cc: ${esc(cc.join(", "))}` : ""}<br><span title="${esc(m.received_at)}">${esc(fmtFull(m.received_at))}</span> · ${fmtSize(m.size)}</div>
<div class="msg-actions">
${tCount > 1 ? `<a class="btn sm" href="/messages/${esc(m.id)}/thread">${icon("thread")} Thread (${tCount})</a>` : ""}
<a class="btn sm" href="/messages/${esc(m.id)}/raw">${icon("code")} View raw</a>
</div></div>
<div class="status-line">${statusBadge(m.processing_status)}${m.processing_error && m.processing_status !== "processed" ? `<span>${esc(m.processing_error)}</span>` : ""}${
    m.processed_at ? `<span>· processed ${esc(fmtFull(m.processed_at))}</span>` : ""
  }</div>
</div>
${bodyHtml(m)}
</div>
${attachmentsHtml(m, atts)}
<h2>Rule runs</h2>
<div class="tablewrap"><table class="list stack"><tr class="head"><th>Workflow</th><th>Action</th><th>Status</th><th>Attempts</th><th>Error</th><th>When</th></tr>
${runRows}
${runs.length ? "" : `<tr><td colspan="6" class="empty">No rule runs for this message.</td></tr>`}
</table></div></main>`;
}

/** Mailbox + message browser routes (T11) plus raw and thread views. */
export function messagesUiRoutes(ctx: Ctx): Hono {
  const app = new Hono();

  const gate = async (cookie: string | undefined): Promise<{ principal: Principal; raw: string } | undefined> => {
    if (!cookie) return undefined;
    const p = await principalFromCookie(ctx, cookie);
    return p ? { principal: p, raw: cookie } : undefined;
  };

  const visibleMessage = async (p: Principal, id: string): Promise<MessageRow | undefined> => {
    if (!(await messageVisible(ctx, p, id))) return undefined;
    const m = getMessage(ctx, id);
    return m && !m.deleted_at ? m : undefined;
  };

  // GET /mailboxes/:id — one mailbox's mail, searchable + status-filtered.
  app.get("/mailboxes/:id", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const id = c.req.param("id");
    const row = ctx.db.prepare("SELECT id, address, display_name FROM mailboxes WHERE id = ?").get(id) as
      | { id: string; address: string; display_name: string | null }
      | undefined;
    if (!row || !(await mailboxVisible(ctx, g.principal, id))) return c.text("Mailbox not found", 404);

    const q = c.req.query("q")?.trim() || undefined;
    const statusParam = c.req.query("status");
    const status = statusParam && (STATUSES as readonly string[]).includes(statusParam) ? statusParam : undefined;
    const threads = c.req.query("view") === "threads" ? mailboxThreads(ctx, g.principal, id, q) : null;
    const rows = threads ? [] : mailboxRows(ctx, g.principal, id, q, status);
    return c.html(page(row.address, "", mailboxMain(row, rows, threads, q, status), { principal: g.principal, active: "mailboxes" }));
  });

  // GET /messages/:id — detail view; owner-or-admin else 404 (same rule as the API).
  app.get("/messages/:id", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const m = await visibleMessage(g.principal, c.req.param("id"));
    if (!m) return c.text("Message not found", 404);
    return c.html(page(m.subject || "Message", "", await messageMain(ctx, g.principal, m), { principal: g.principal }));
  });

  // GET /messages/:id/raw — original source as escaped text (download via the scoped API).
  app.get("/messages/:id/raw", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const m = await visibleMessage(g.principal, c.req.param("id"));
    if (!m) return c.text("Message not found", 404);
    const key = (ctx.db.prepare("SELECT s3_key FROM inbound WHERE id = ?").get(m.id) as { s3_key: string }).s3_key;
    let raw: string;
    try {
      raw = Buffer.from(await ctx.store.get(key)).toString("utf8");
    } catch {
      raw = "";
    }
    const LIMIT = 512 * 1024;
    const truncated = raw.length > LIMIT;
    const main = `<main id="main">
<p class="crumb"><a href="/">Dashboard</a> <span>/</span> <a href="/messages/${esc(m.id)}">${esc(m.subject || "Message")}</a> <span>/</span> <span>Raw</span></p>
<div class="page-head"><div><h1>Raw message</h1><p class="sub">Original source as received${truncated ? " (first 512 KB shown)" : ""}.</p></div>
<a class="btn sm" href="/v1/messages/${esc(m.id)}/raw" download="${esc(m.id)}.eml">${icon("download")} Download .eml</a></div>
${raw ? `<pre class="rawtext">${esc(truncated ? raw.slice(0, LIMIT) : raw)}</pre>` : `<div class="card">${emptyState("The raw source isn't available.", "", "file")}</div>`}
</main>`;
    return c.html(page("Raw message", "", main, { principal: g.principal }));
  });

  // GET /messages/:id/thread — all in-scope messages sharing this message's thread.
  app.get("/messages/:id/thread", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const m = await visibleMessage(g.principal, c.req.param("id"));
    if (!m) return c.text("Message not found", 404);
    const scope = scopeSql(g.principal, "m");
    const ids = m.thread_key
      ? (
          ctx.db
            .prepare(
              `SELECT m.id FROM inbound m WHERE m.thread_key = ? AND m.deleted_at IS NULL ${scope.sql ? `AND ${scope.sql}` : ""} ORDER BY m.received_at ASC, m.created_at ASC`,
            )
            .all(m.thread_key, ...scope.params) as { id: string }[]
        ).map((r) => r.id)
      : [m.id];
    const msgs = ids.map((id) => getMessage(ctx, id)).filter((x): x is MessageRow => !!x);
    const items = msgs
      .map((t) => {
        const f = parseFrom(t.from_addr);
        const to = JSON.parse(t.to_json) as string[];
        const atts = attachmentsForMessage(ctx, t.id) as AttRow[];
        return `<article class="tmsg${t.id === m.id ? " current" : ""}" id="m-${esc(t.id)}">
<div class="th"><span class="av">${esc(f.initial)}</span><div class="grow"><b>${esc(f.name)}</b> <span class="muted small">&lt;${esc(f.addr)}&gt;</span><br><span class="muted small">to ${esc(to.join(", "))} · ${esc(fmtFull(t.received_at))}</span></div>
${statusBadge(t.processing_status)}<a class="btn sm" href="/messages/${esc(t.id)}">Open</a></div>
${bodyHtml(t)}
${atts.length ? `<div style="border-top:1px solid var(--line)">${attachmentsHtml(t, atts).replace(/^<h2>.*?<\/h2>\n/, "")}</div>` : ""}
</article>`;
      })
      .join("\n");
    const main = `<main id="main">
<p class="crumb"><a href="/">Dashboard</a> <span>/</span> <a href="/messages/${esc(m.id)}">Message</a> <span>/</span> <span>Thread</span></p>
<div class="page-head"><div><h1>${esc(m.subject || "(no subject)")}</h1><p class="sub">${msgs.length} message${msgs.length === 1 ? "" : "s"} in this thread</p></div></div>
<div class="thread">${items}</div>
</main>`;
    return c.html(page("Thread", "", main, { principal: g.principal }));
  });

  return app;
}



import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../../context.js";
import type { MessageRow } from "../../store/repos/messages.js";
import { dbx } from "../../store/repos/dbx.js";
import * as messagesRepo from "../../store/repos/messages.js";
import * as mailboxesRepo from "../../store/repos/mailboxes.js";
import * as runsRepo from "../../store/repos/runs.js";
import { sanitizeHtml } from "../../ui/sanitize.js";
import { mailboxIdsFor, mailboxVisible, messageVisible, scopeSql } from "../scope.js";
import { SESSION_COOKIE, principalFromCookie, type Principal } from "../principal.js";
import { emptyState, fmtFull, fmtSize, fmtWhen, icon, messageList, parseFrom, statusBadge } from "./layout.js";
import { esc, page } from "./ui.js";
import { proposalMessageBox } from "./proposals.js";
import { csrfFor, csrfOk } from "./workflows.js";
import { rerunRulesForMessage } from "../rerun.js";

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
 *
 * Since recon P9 every query runs through the shared repositories on ctx.dbx —
 * search goes through the per-flavor branch in repos/messages (sqlite FTS5
 * MATCH / pg search_tsv @@ websearch_to_tsquery), and insertion-order tie-breaks
 * are rowid on sqlite, created_at on pg.
 */

const STATUSES = ["unprocessed", "processed", "error", "pending", "skipped"] as const;

/** pg timestamptz values arrive as Dates; normalize to the ISO strings sqlite stores. */
const iso = (v: unknown): string => (v instanceof Date ? (v as Date).toISOString() : (v as string));

const mailboxRows = async (ctx: Ctx, p: Principal, mailboxId: string, q: string | undefined, status: string | undefined) =>
  messagesRepo.uiMailboxRows(
    dbx(ctx),
    { q, processingStatus: status && (STATUSES as readonly string[]).includes(status) ? status : undefined, scope: scopeSql(p, "m"), mailboxId },
    100,
  );

type ThreadRow = messagesRepo.UiThreadRow;
type ListRow = messagesRepo.UiListRow;

/** Thread groups inside one mailbox (scoped like the message list). */
const mailboxThreads = (ctx: Ctx, p: Principal, mailboxId: string, q: string | undefined): Promise<ThreadRow[]> =>
  messagesRepo.uiThreadRows(dbx(ctx), { q, scope: scopeSql(p, "m"), mailboxId }, 100);

function mailboxMain(
  mailbox: { id: string; address: string; display_name: string | null },
  rows: messagesRepo.UiListRow[],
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

type RunRow = runsRepo.WorkflowRunUiRow;
type AttRow = { id: string; filename: string; content_type: string; size: number };

const ruleRunsFor = async (ctx: Ctx, emailId: string): Promise<RunRow[]> => {
  if (!(await runsRepo.workflowRunsTableExists(dbx(ctx)))) return [];
  return runsRepo.recentRunsForEmail(dbx(ctx), emailId, 50);
};

const threadSize = (ctx: Ctx, p: Principal, key: string | null): Promise<number> =>
  key ? messagesRepo.threadMessageCount(dbx(ctx), key, scopeSql(p, "m")) : Promise.resolve(0);

const mailboxLabel = async (ctx: Ctx, id: string): Promise<{ id: string; address: string } | undefined> => {
  const row = await mailboxesRepo.findById(dbx(ctx), id);
  return row ? { id: row.id, address: row.address } : undefined;
};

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

async function messageMain(ctx: Ctx, p: Principal, m: MessageRow, proposalBox = "", csrf = ""): Promise<string> {
  const atts = (await messagesRepo.attachmentsForMessage(dbx(ctx), m.id)) as unknown as AttRow[];
  const runs = await ruleRunsFor(ctx, m.id);
  let backId: string | undefined;
  for (const id of await mailboxIdsFor(ctx, m.id)) {
    if (await mailboxVisible(ctx, p, id)) {
      backId = id;
      break;
    }
  }
  const back = backId ? await mailboxLabel(ctx, backId) : undefined;
  const to = m.to_json as string[];
  const cc = m.cc_json as string[];
  const f = parseFrom(m.from_addr);
  const tCount = await threadSize(ctx, p, m.thread_key);
  const receivedIso = iso(m.received_at);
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
<div class="kv"><b>${esc(f.name)}</b> ${f.addr !== f.name ? `&lt;${esc(f.addr)}&gt;` : ""}<br>to ${esc(to.join(", "))}${cc.length ? `<br>cc: ${esc(cc.join(", "))}` : ""}<br><span title="${esc(receivedIso)}">${esc(fmtFull(receivedIso))}</span> · ${fmtSize(m.size)}</div>
<div class="msg-actions">
${tCount > 1 ? `<a class="btn sm" href="/messages/${esc(m.id)}/thread">${icon("thread")} Thread (${tCount})</a>` : ""}
<a class="btn sm" href="/messages/${esc(m.id)}/raw">${icon("code")} View raw</a>
${
    csrf
      ? `<form method="post" action="/messages/${esc(m.id)}/rerun" class="inline"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="btn sm" title="Run this mailbox's enabled rules on this message again">Re-run rules</button></form>`
      : ""
  }
</div></div>
<div class="status-line">${statusBadge(m.processing_status)}${m.processing_error && m.processing_status !== "processed" ? `<span>${esc(m.processing_error)}</span>` : ""}${
    m.processed_at ? `<span>· processed ${esc(fmtFull(iso(m.processed_at)))}</span>` : ""
  }</div>
</div>
${bodyHtml(m)}
</div>
${proposalBox}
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
    const m = await messagesRepo.getMessage(dbx(ctx), id);
    return m && !m.deleted_at ? m : undefined;
  };

  // GET /mailboxes/:id — one mailbox's mail, searchable + status-filtered.
  app.get("/mailboxes/:id", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const id = c.req.param("id");
    const mb = await mailboxesRepo.findById(dbx(ctx), id);
    const row = mb ? { id: mb.id, address: mb.address, display_name: mb.display_name } : undefined;
    if (!row || !(await mailboxVisible(ctx, g.principal, id))) return c.text("Mailbox not found", 404);

    const q = c.req.query("q")?.trim() || undefined;
    const statusParam = c.req.query("status");
    const status = statusParam && (STATUSES as readonly string[]).includes(statusParam) ? statusParam : undefined;
    const threads = c.req.query("view") === "threads" ? await mailboxThreads(ctx, g.principal, id, q) : null;
    const rows = threads ? [] : await mailboxRows(ctx, g.principal, id, q, status);
    return c.html(page(row.address, "", mailboxMain(row, rows, threads, q, status), { principal: g.principal, active: "mailboxes" }));
  });

  // GET /messages/:id — detail view; owner-or-admin else 404 (same rule as the API).
  app.get("/messages/:id", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const m = await visibleMessage(g.principal, c.req.param("id"));
    if (!m) return c.text("Message not found", 404);
    const box = await proposalMessageBox(ctx, g.principal, m.id, String(m.processing_status), csrfFor(ctx, g.raw));
    const flash = c.req.query("err")
      ? `<div class="pill error" style="margin:.4rem 0">${esc(c.req.query("err")!)}</div>`
      : c.req.query("msg")
        ? `<div class="pill ok" style="margin:.4rem 0">${esc(c.req.query("msg")!)}</div>`
        : "";
    return c.html(page(m.subject || "Message", "", flash + (await messageMain(ctx, g.principal, m, box, csrfFor(ctx, g.raw))), { principal: g.principal }));
  });

  // POST /messages/:id/rerun — the message-page "Re-run rules" button (P3.6).
  // Same session gate + CSRF as every other recon form; delegates to the shared
  // rerun core with source "ui" so the audit row reflects the UI origin.
  app.post("/messages/:id/rerun", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const id = c.req.param("id");
    const back = `/messages/${encodeURIComponent(id)}`;
    const form = await c.req.parseBody();
    if (!csrfOk(ctx, g.raw, form["csrf"])) return c.redirect(`${back}?err=${encodeURIComponent("Session expired – try again")}`, 302);
    try {
      const res = await rerunRulesForMessage(ctx, g.principal, id, "ui");
      if (!res) return c.redirect(`${back}?err=${encodeURIComponent("Message not found")}`, 302);
      const summary =
        res.failed > 0
          ? `Re-run finished: ${res.ran} action(s) run, ${res.failed} failed`
          : `Re-run finished: ${res.ran} action(s) run, ${res.skipped} already done`;
      const key = res.failed > 0 ? "err" : "msg";
      return c.redirect(`${back}?${key}=${encodeURIComponent(summary)}`, 302);
    } catch {
      return c.redirect(`${back}?err=${encodeURIComponent("Could not re-run rules")}`, 302);
    }
  });

  // GET /messages/:id/raw — original source as escaped text (download via the scoped API).
  app.get("/messages/:id/raw", async (c) => {
    const g = await gate(getCookie(c, SESSION_COOKIE));
    if (!g) return c.redirect("/login", 302);
    const m = await visibleMessage(g.principal, c.req.param("id"));
    if (!m) return c.text("Message not found", 404);
    const key = (await messagesRepo.messageS3Key(dbx(ctx), m.id))!;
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
    const ids = m.thread_key ? await messagesRepo.threadMessageIds(dbx(ctx), m.thread_key, scope) : [m.id];
    const msgs = (await Promise.all(ids.map((id) => messagesRepo.getMessage(dbx(ctx), id)))).filter((x): x is MessageRow => !!x);
    const items = (
      await Promise.all(
        msgs.map(async (t) => {
          const f = parseFrom(t.from_addr);
          const to = t.to_json as string[];
          const atts = (await messagesRepo.attachmentsForMessage(dbx(ctx), t.id)) as unknown as AttRow[];
          return `<article class="tmsg${t.id === m.id ? " current" : ""}" id="m-${esc(t.id)}">
<div class="th"><span class="av">${esc(f.initial)}</span><div class="grow"><b>${esc(f.name)}</b> <span class="muted small">&lt;${esc(f.addr)}&gt;</span><br><span class="muted small">to ${esc(to.join(", "))} · ${esc(fmtFull(iso(t.received_at)))}</span></div>
${statusBadge(t.processing_status)}<a class="btn sm" href="/messages/${esc(t.id)}">Open</a></div>
${bodyHtml(t)}
${atts.length ? `<div style="border-top:1px solid var(--line)">${attachmentsHtml(t, atts).replace(/^<h2>.*?<\/h2>\n/, "")}</div>` : ""}
</article>`;
        }),
      )
    ).join("\n");
    const main = `<main id="main">
<p class="crumb"><a href="/">Dashboard</a> <span>/</span> <a href="/messages/${esc(m.id)}">Message</a> <span>/</span> <span>Thread</span></p>
<div class="page-head"><div><h1>${esc(m.subject || "(no subject)")}</h1><p class="sub">${msgs.length} message${msgs.length === 1 ? "" : "s"} in this thread</p></div></div>
<div class="thread">${items}</div>
</main>`;
    return c.html(page("Thread", "", main, { principal: g.principal }));
  });

  return app;
}


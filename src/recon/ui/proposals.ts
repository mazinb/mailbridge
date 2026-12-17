import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { Context } from "hono";
import type { Ctx } from "../../context.js";
import { dbx } from "../../store/repos/dbx.js";
import * as messagesRepo from "../../store/repos/messages.js";
import * as mailboxesRepo from "../../store/repos/mailboxes.js";
import { listProposalsForEmail, getProposalById, type ProposalRow } from "../../store/repos/proposals.js";
import { getProposalFor, suggestProposal, reviseProposal, approveProposal, rejectProposal, proposalVisible } from "../proposals.js";
import { ruleDiagramData } from "../propview.js";
import { listSecrets } from "../secrets.js";
import { SESSION_COOKIE, principalFromCookie, type Principal } from "../principal.js";
import { esc, page } from "./ui.js";
import { fmtWhen, statusBadge } from "./layout.js";
import { csrfFor, csrfOk, ruleDiagramHtml, WORKFLOW_STYLE } from "./workflows.js";
import type { Rule } from "../rules.js";

/**
 * P3.5 recon web UI for AI rule proposals:
 *  - POST /messages/:id/suggest   the 'Suggest a rule' button on a To Review message
 *  - GET  /proposals/:id          proposal card: diagram + diff + dry run + decision
 *  - POST /proposals/:id/revise   refine by typed text/comment (web has NO mic and
 *                                 NO Web Speech API — voice dictation is iOS-only,
 *                                 and arrives here already transcribed)
 *  - POST /proposals/:id/approve  applies via the normal rule path (only way a
 *                                 proposal ever touches rules)
 *  - POST /proposals/:id/reject
 * Same session gate + CSRF as every other recon form.
 */

const REVIEWABLE = new Set(["unprocessed", "error", "pending"]);

const gate = async (ctx: Ctx, c: Context): Promise<{ p: Principal; raw: string; csrf: string } | undefined> => {
  const raw = getCookie(c, SESSION_COOKIE);
  if (!raw) return undefined;
  const p = await principalFromCookie(ctx, raw);
  return p ? { p, raw, csrf: csrfFor(ctx, raw) } : undefined;
};

const flash = (c: Context): string => {
  const err = c.req.query("err");
  const msg = c.req.query("msg");
  if (err) return `<div class="pill error" style="margin:.4rem 0">${esc(err)}</div>`;
  if (msg) return `<div class="pill ok" style="margin:.4rem 0">${esc(msg)}</div>`;
  return "";
};

function pseudoRule(row: ProposalRow): Rule {
  const now = row.created_at;
  return {
    id: row.id,
    user_id: row.proposed_by_actor_id,
    org_id: row.org_id,
    mailbox_id: (row.proposed_rule.mailbox_id as string | null) ?? null,
    name: String(row.proposed_rule.name ?? "proposal"),
    enabled: true,
    version: 1,
    priority: 100,
    trigger: "email.received",
    match: (row.proposed_rule.match ?? {}) as Rule["match"],
    actions: (row.proposed_rule.actions ?? []) as Rule["actions"],
    created_at: now,
    updated_at: row.decided_at ?? now,
  };
}

function diffTable(diff: ProposalRow["diff"]): string {
  if (!diff || !Object.keys(diff).length) return '<p class="muted small">No changes against the base — the proposal confirms the current rule.</p>';
  const label: Record<string, string> = { name: "Name", mailbox_id: "Mailbox", match: "Conditions", actions: "Actions" };
  const cell = (v: unknown) => `<pre class="dg-sub" style="margin:.1rem 0;white-space:pre-wrap">${esc(JSON.stringify(v, null, 1) ?? "")}</pre>`;
  return `<div class="tablewrap"><table class="list"><tr class="head"><th>Field</th><th>Before</th><th>After</th></tr>${Object.entries(diff)
    .map(([k, d]) => `<tr><td data-label="Field">${esc(label[k] ?? k)}</td><td data-label="Before">${cell(d.before)}</td><td data-label="After">${cell(d.after)}</td></tr>`)
    .join("")}</table></div>`;
}

async function dryRunHtml(ctx: Ctx, row: ProposalRow): Promise<string> {
  const dry = row.dry_run as { checked?: number; matched?: number; this_email_matches?: boolean | null; results?: { message_id: string; subject: string | null }[] };
  const checked = Number(dry.checked ?? 0);
  const matched = Number(dry.matched ?? 0);
  const thisEmail = dry.this_email_matches;
  const rows = (dry.results ?? [])
    .map((r) => `<tr><td data-label="Match"><a href="/messages/${esc(r.message_id)}">${esc(r.subject || "(no subject)")}</a></td></tr>`)
    .join("");
  return `<section class="card"><h2>Dry run <span class="muted" style="font-weight:400">(read-only, nothing sent)</span></h2>
<p>Would match <strong>${matched} of ${checked}</strong> recent emails${
    thisEmail === null || thisEmail === undefined ? "" : thisEmail ? " — <strong>including this one</strong>" : " — <strong>not this one</strong>"
  }.</p>
${rows ? `<div class="tablewrap"><table class="list"><tr class="head"><th>Would match</th></tr>${rows}</table></div>` : ""}</section>`;
}

async function proposalMain(ctx: Ctx, p: Principal, row: ProposalRow, csrf: string, flashHtml: string): Promise<string> {
  const validation = row.validation as Record<string, unknown>;
  const upd = validation.updates_existing as { id: string; name: string } | boolean | undefined;
  const heuristic = validation.source === "heuristic";
  const question = typeof validation.question === "string" ? validation.question : "";
  const mbRow = row.proposed_rule.mailbox_id ? await mailboxesRepo.findById(dbx(ctx), String(row.proposed_rule.mailbox_id)) : undefined;
  const secretNames = new Map<string, string>();
  if ((row.proposed_rule.actions as { type: string }[])?.some((a) => a?.type === "pdf_unlock") && p.userId) {
    for (const s of await listSecrets(ctx, p.userId)) secretNames.set(s.id, s.name);
  }
  const diagramData = ruleDiagramData(row.proposed_rule, secretNames, mbRow?.address ?? null);
  const statusPill =
    row.status === "pending"
      ? '<span class="pill stub">pending review</span>'
      : row.status === "approved"
        ? '<span class="pill ok">approved</span>'
        : row.status === "rejected"
          ? '<span class="pill error">rejected</span>'
          : `<span class="pill">${esc(row.status)}</span>`;
  const kindLabel = { suggest: "suggested from the email", text: "refined by typed text", comment: "refined by comment", voice: "refined from voice transcript" }[row.input_kind] ?? row.input_kind;
  const pendingForms =
    row.status !== "pending"
      ? ""
      : `<section class="card"><h2>Refine this proposal</h2>
<p class="muted small">Describe the change in plain words — the proposal is rebuilt with a fresh diff and dry run. (Voice dictation for this is in the iOS app; on the web, type it.)</p>
<form method="post" action="/proposals/${esc(row.id)}/revise" class="fld">
<input type="hidden" name="csrf" value="${esc(csrf)}">
<input type="hidden" name="input_kind" value="text">
<label for="prp-instruction">Change something…</label>
<textarea id="prp-instruction" name="instruction" rows="3" required placeholder="e.g. also match invoices from this sender and forward to accounting@example.com" style="width:100%;padding:.5rem;border:1px solid var(--line);border-radius:8px;font:inherit"></textarea>
<button class="btn primary" style="margin-top:.5rem">Refine proposal</button>
</form></section>
<section class="card"><h2>Decision</h2>
<form method="post" action="/proposals/${esc(row.id)}/approve" class="inline"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="btn primary">Approve & save rule</button></form>
<form method="post" action="/proposals/${esc(row.id)}/reject" class="inline" style="margin-left:.5rem"><input type="hidden" name="csrf" value="${esc(csrf)}"><input name="note" placeholder="optional note" style="padding:.45rem .55rem;border:1px solid var(--line);border-radius:8px;font:inherit"><button class="btn">Reject</button></form>
<p class="muted small" style="margin-top:.5rem">Nothing is saved to your rules until you press Approve.</p></section>`;

  const decidedIso = (v: string) => fmtWhen(v);
  const decided =
    row.status === "pending"
      ? ""
      : `<p class="muted small">${esc(row.status)} ${row.decided_at ? "· " + esc(decidedIso(String(row.decided_at))) : ""}${
          row.decision_note ? " · “" + esc(row.decision_note) + "”" : ""
        }</p>${row.status === "approved" && row.rule_id ? `<p><a class="btn" href="/workflows/${esc(row.rule_id)}">Open the saved rule</a></p>` : ""}`;

  const createdIso = String(row.created_at);
  return (
    WORKFLOW_STYLE +
    `<main id="main">
<p class="crumb"><a href="/">Dashboard</a> <span>/</span> <a href="/messages/${esc(row.source_email_id)}">Message</a> <span>/</span> <span>Rule proposal</span></p>
<div class="page-head"><div><h1>Rule proposal</h1><p class="sub">${esc(kindLabel)} · from <a href="/messages/${esc(row.source_email_id)}">this email</a> · ${esc(fmtWhen(createdIso))}</p></div>${statusPill}</div>
${flashHtml}
${heuristic ? `<div class="pill stub" style="margin:.4rem 0">heuristic fallback — the assistant was unavailable; edit before trusting</div>` : ""}
${question ? `<section class="card"><h2>Question</h2><p>${esc(question)}</p></section>` : ""}
<section class="card"><h2>Proposed rule <span class="muted" style="font-weight:400">${esc(String(row.proposed_rule.name ?? ""))}</span></h2>
<p class="muted small">${
      upd && typeof upd === "object"
        ? `Updates your existing rule <a href="/workflows/${esc(upd.id)}">${esc(upd.name)}</a> (v${row.base_version ?? "?"}) instead of creating a duplicate.`
        : "Creates a new rule."
    }</p>
${ruleDiagramHtml(pseudoRule(row), mbRow?.address ?? "all my mailboxes")}
</section>
<section class="card"><h2>What changes</h2>${diffTable(row.diff)}</section>
${await dryRunHtml(ctx, row)}
${pendingForms}
${decided}
</main>`
  );
}

export function proposalUiRoutes(ctx: Ctx): Hono {
  const app = new Hono();

  const backToMessage = (id: string, params: Record<string, string>) => {
    const qs = new URLSearchParams(params).toString();
    return `/messages/${encodeURIComponent(id)}${qs ? `?${qs}` : ""}`;
  };

  // 'Suggest a rule' — the only writer on the message page.
  app.post("/messages/:id/suggest", async (c) => {
    const g = await gate(ctx, c);
    if (!g) return c.redirect("/login", 302);
    const id = c.req.param("id");
    const form = await c.req.parseBody();
    if (!csrfOk(ctx, g.raw, form["csrf"])) return c.redirect(backToMessage(id, { err: "Session expired – try again" }), 302);
    try {
      const row = await suggestProposal(ctx, g.p, id, { inputKind: "suggest" });
      return c.redirect(`/proposals/${encodeURIComponent(row.id)}`, 302);
    } catch (e) {
      const re = e as { status?: number; message?: string };
      const msg = re?.message ?? "Could not build a proposal";
      if (typeof re?.status === "number" && re.status < 500) return c.redirect(backToMessage(id, { err: msg }), 302);
      console.error("proposal suggest:", e instanceof Error ? e.stack ?? e.message : e);
      return c.redirect(backToMessage(id, { err: "Could not build a proposal" }), 302);
    }
  });

  app.get("/proposals/:id", async (c) => {
    const g = await gate(ctx, c);
    if (!g) return c.redirect("/login", 302);
    const row = await getProposalFor(ctx, g.p, c.req.param("id"));
    if (!row) return c.text("Proposal not found", 404);
    return c.html(page("Rule proposal", "", await proposalMain(ctx, g.p, row, g.csrf, flash(c)), { principal: g.p }));
  });

  const withRow = async (c: Context) => {
    const g = await gate(ctx, c);
    if (!g) return { redirect: c.redirect("/login", 302) } as const;
    const row = await getProposalFor(ctx, g.p, c.req.param("id") ?? "");
    if (!row) return { redirect: c.text("Proposal not found", 404) } as const;
    return { g, row } as const;
  };

  const action = (path: string, run: (ctx: Ctx, p: Principal, id: string, form: Record<string, unknown>) => Promise<{ to: string }>) =>
    app.post(path, async (c) => {
      const w = await withRow(c);
      if ("redirect" in w) return w.redirect;
      const row0 = w.row;
      const form = (await c.req.parseBody()) as Record<string, unknown>;
      if (!csrfOk(ctx, w.g.raw, form["csrf"])) return c.redirect(`/proposals/${encodeURIComponent(row0.id)}?err=${encodeURIComponent("Session expired – try again")}`, 302);
      try {
        const res = await run(ctx, w.g.p, row0.id, form);
        return c.redirect(res.to, 302);
      } catch (e) {
        const re = e as { status?: number; message?: string };
        const msg = re?.message ?? "Could not update the proposal";
        if (typeof re?.status === "number" && re.status < 500) return c.redirect(`/proposals/${encodeURIComponent(row0.id)}?err=${encodeURIComponent(msg)}`, 302);
        console.error("proposal action:", e instanceof Error ? e.stack ?? e.message : e);
        return c.redirect(`/proposals/${encodeURIComponent(row0.id)}?err=${encodeURIComponent("Something went wrong – try again")}`, 302);
      }
    });

  action("/proposals/:id/revise", async (ctx2, p, id, form) => {
    const kind = form.input_kind === "comment" || form.input_kind === "voice" ? (form.input_kind as "comment" | "voice") : "text";
    const next = await reviseProposal(ctx2, p, id, String(form.instruction ?? ""), kind);
    return { to: `/proposals/${encodeURIComponent(next.id)}` };
  });

  action("/proposals/:id/approve", async (ctx2, p, id) => {
    const res = await approveProposal(ctx2, p, id);
    return { to: res.rule ? `/proposals/${encodeURIComponent(id)}?msg=${encodeURIComponent("Approved – rule saved")}` : `/proposals/${encodeURIComponent(id)}` };
  });

  action("/proposals/:id/reject", async (ctx2, p, id, form) => {
    await rejectProposal(ctx2, p, id, form.note ? String(form.note) : undefined);
    return { to: `/proposals/${encodeURIComponent(id)}?msg=${encodeURIComponent("Proposal rejected")}` };
  });

  return app;
}

/** Section rendered on the message page: existing proposals for this email + the
 * 'Suggest a rule' button (user sessions, reviewable statuses only). */
export async function proposalMessageBox(ctx: Ctx, p: Principal, messageId: string, status: string, csrf: string): Promise<string> {
  const rows = await listProposalsForEmail(dbx(ctx), messageId, 5);
  const visible: ProposalRow[] = [];
  for (const r of rows) if (await proposalVisible(ctx, p, r)) visible.push(r);
  const canSuggest = p.kind === "user" && REVIEWABLE.has(status);
  if (!visible.length && !canSuggest) return "";
  const items = visible
    .map(
      (r) =>
        `<div class="wf-item"><div><a href="/proposals/${esc(r.id)}"><strong>Rule proposal</strong></a> ${
          r.status === "pending" ? '<span class="pill stub">pending</span>' : r.status === "approved" ? '<span class="pill ok">approved</span>' : r.status === "rejected" ? '<span class="pill error">rejected</span>' : `<span class="pill">${esc(r.status)}</span>`
        }<div class="muted" style="font-size:.85rem">${esc(String(r.proposed_rule.name ?? ""))} · ${esc(r.input_kind)}</div></div>
<a class="btn sm" href="/proposals/${esc(r.id)}">Open</a></div>`,
    )
    .join("");
  return `<h2>Rule proposals</h2><div class="card">
${canSuggest ? `<form method="post" action="/messages/${esc(messageId)}/suggest" class="inline"><input type="hidden" name="csrf" value="${esc(csrf)}"><button class="btn primary">Suggest a rule</button><span class="muted small" style="margin-left:.6rem">Drafts a rule from this email for your review – nothing is applied until you approve it.</span></form>` : ""}
${items ? `<div style="margin-top:${canSuggest ? ".8rem" : "0"}">${items}</div>` : ""}
${!canSuggest && !items ? "" : ""}
</div>`;
}

// getProposalById re-export kept for parity with the API module
export { getProposalById };

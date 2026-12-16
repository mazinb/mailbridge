import { createHash, timingSafeEqual } from "node:crypto";
import { Hono, type Context } from "hono";
import { getCookie } from "hono/cookie";
import type { Ctx } from "../../context.js";
import { SESSION_COOKIE, principalFromCookie, type Principal } from "../principal.js";
import { dbx } from "../../store/repos/dbx.js";
import { createRule, deleteRule, getRule, listRules, RuleError, updateRule, type Rule } from "../rules.js";
import { createSecret, deleteSecret, listSecrets, secretsKey } from "../secrets.js";
import { ensureRulesSchema } from "../rules-schema.js";
import { emptyState, fmtFull, page } from "./layout.js";

/** Workflow screens (Mazin: build workflows, PDF passwords, run history) — server-rendered, same shell as the rest of recon. */

const esc = (s: unknown): string => String(s ?? "").replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
const csrfSecret = (ctx: Ctx): string => ctx.env["MAILBRIDGE_SESSION_SECRET"] || ctx.env["MAILBRIDGE_FILE_SECRET"] || "mailbridge-csrf-dev";
const csrfFor = (ctx: Ctx, raw: string): string => createHash("sha256").update("csrf:" + raw + ":" + csrfSecret(ctx)).digest("hex");
function csrfOk(ctx: Ctx, raw: string | undefined, presented: unknown): boolean {
  if (!raw || typeof presented !== "string") return false;
  const a = Buffer.from(csrfFor(ctx, raw));
  const b = Buffer.from(presented);
  return a.length === b.length && timingSafeEqual(a, b);
}
const isAdmin = (p: Principal) => p.kind === "system" || p.isAdmin;

type MB = { id: string; address: string; user_id: string; owner?: string };
async function myMailboxes(ctx: Ctx, p: Principal): Promise<MB[]> {
  if (isAdmin(p)) {
    return (await dbx(ctx).query("SELECT m.id, m.address, m.user_id, u.email AS owner FROM mailboxes m JOIN users u ON u.id = m.user_id WHERE m.released_at IS NULL ORDER BY m.address")) as unknown as MB[];
  }
  return (await dbx(ctx).query("SELECT id, address, user_id FROM mailboxes WHERE user_id = $1 AND released_at IS NULL ORDER BY address", [p.userId ?? ""])) as unknown as MB[];
}

const STYLE = "<style>.wf-grid{display:grid;gap:1rem}.card{background:#fff;border:1px solid var(--line);border-radius:14px;padding:1rem 1.1rem}.card h2{font-size:1.02rem;margin:0 0 .6rem}.row{display:flex;gap:.6rem;align-items:center;flex-wrap:wrap}.muted{color:var(--muted)}.pill{display:inline-block;padding:.1rem .5rem;border-radius:99px;font-size:.76rem;background:var(--surface-2);border:1px solid var(--line)}.pill.ok{background:var(--ok-bg);color:var(--ok)}.pill.error{background:#fdecec;color:#b42318}.pill.stub{background:#fff6e0;color:#8a5a00}.wf-item{display:flex;justify-content:space-between;gap:.8rem;padding:.65rem 0;border-top:1px solid var(--line);align-items:center}.wf-item:first-child{border-top:0}.fld{display:grid;gap:.25rem;margin:.5rem 0}.fld input,.fld select{padding:.45rem .55rem;border:1px solid var(--line);border-radius:8px;font:inherit}.acts{display:grid;gap:.5rem}.act{display:grid;grid-template-columns:1.4rem minmax(15.5rem,max-content) minmax(0,1fr);gap:.5rem;align-items:center;padding:.45rem;border:1px dashed var(--line);border-radius:10px}.act select,.act input{padding:.45rem .55rem;border:1px solid var(--line);border-radius:8px;font:inherit;max-width:100%}.act .act-type{width:100%}.act .act-fields{display:flex;gap:.5rem;align-items:center;flex-wrap:wrap;min-width:0}.act .act-fields>*{flex:1 1 12rem;min-width:0}.act .act-fields [hidden]{display:none!important}.act .act-note{font-size:.84rem}@media (max-width:760px){.act{grid-template-columns:1.4rem minmax(0,1fr)}.act .act-fields{grid-column:2}}.tbl{width:100%;border-collapse:collapse;font-size:.9rem}.tbl td,.tbl th{padding:.45rem .4rem;border-top:1px solid var(--line);text-align:left;vertical-align:top}form.inline{display:inline}</style>";

const ACTION_LABEL: Record<string, string> = { pdf_unlock: "Unlock PDF with stored password", parse: "Parse attachment (stub)", webhook: "Send to webhook", forward: "Forward to address", label: "Add label" };

function describeMatch(r: Rule): string {
  const m = r.match ?? {};
  const parts: string[] = [];
  if (m.from) parts.push("from contains " + m.from);
  if (m.subject_contains) parts.push("subject contains “" + m.subject_contains + "”");
  if (m.has_attachment) parts.push("has attachment");
  if (m.has_pdf) parts.push("has PDF");
  return parts.length ? parts.join(", ") : "any email";
}

export function workflowUiRoutes(ctx: Ctx): Hono {
  const app = new Hono();
  const gate = (c: Context) => {
    const raw = getCookie(c, SESSION_COOKIE);
    const p = raw ? principalFromCookie(ctx, raw) : undefined;
    return p && raw ? { p, raw, csrf: csrfFor(ctx, raw) } : undefined;
  };
  const needUser = (p: Principal) => p.kind === "user" && !!p.userId;

  // ---------- Workflows list ----------
  app.get("/workflows", async (c) => {
    const g = gate(c);
    if (!g) return c.redirect("/login", 302);
    const mbs = await myMailboxes(ctx, g.p);
    const rules = await listRules(ctx, g.p);
    const flash = c.req.query("msg");
    const sections = mbs.map((mb) => {
      const rs = rules.filter((r) => r.mailbox_id === mb.id || (r.mailbox_id === null && r.user_id === mb.user_id));
      const items = rs.length
        ? rs.map((r) => '<div class="wf-item"><div><a href="/workflows/' + esc(r.id) + '"><strong>' + esc(r.name) + "</strong></a> " +
            (r.enabled ? '<span class="pill ok">on</span>' : '<span class="pill">off</span>') + (r.mailbox_id === null ? ' <span class="pill">all my mailboxes</span>' : "") +
            '<div class="muted" style="font-size:.85rem">When email arrives · ' + esc(describeMatch(r)) + " · " + r.actions.length + " action" + (r.actions.length === 1 ? "" : "s") + "</div></div>" +
            '<div class="row"><a class="btn sm" href="/workflows/' + esc(r.id) + '">Edit</a>' +
            '<form class="inline" method="post" action="/workflows/' + esc(r.id) + '/delete" onsubmit="return confirm(\'Delete this workflow?\')"><input type="hidden" name="csrf" value="' + esc(g.csrf) + '"><button class="btn sm">Delete</button></form></div></div>').join("")
        : '<p class="muted">No workflows for this mailbox yet.</p>';
      return '<section class="card"><div class="row" style="justify-content:space-between"><h2>' + esc(mb.address) + (isAdmin(g.p) && mb.owner ? ' <span class="muted" style="font-weight:400">· ' + esc(mb.owner) + "</span>" : "") +
        '</h2><a class="btn sm primary" href="/workflows/new?mailbox=' + esc(mb.id) + '">New workflow</a></div>' + items + "</section>";
    }).join("");
    const main = STYLE + '<main class="wrap"><div class="row" style="justify-content:space-between"><h1>Workflows</h1><a class="btn" href="/workflows/runs">Run history</a></div>' +
      (flash ? '<p class="pill ok">' + esc(flash) + "</p>" : "") +
      (mbs.length ? '<div class="wf-grid">' + sections + "</div>" : emptyState("Claim a mailbox first to build workflows.", '<a class="btn primary" href="/mailboxes">Claim a mailbox</a>')) + "</main>";
    return c.html(page("Workflows", "", main, { principal: g.p, active: "workflows" }));
  });

  // ---------- Builder ----------
  const builder = async (g: { p: Principal; csrf: string }, r: Rule | null, mailboxPrefill: string | null, error?: string) => {
    const mbs = await myMailboxes(ctx, g.p);
    const ownerId = r ? r.user_id : g.p.userId ?? "";
    const secrets = needUser(g.p) || r ? await listSecrets(ctx, ownerId) : [];
    const m = r?.match ?? {};
    const acts = r?.actions ?? [];
    const mbSel = r ? r.mailbox_id : mailboxPrefill;
    const mbOpts = '<option value="">All my mailboxes</option>' + mbs.filter((x) => !r || x.user_id === r.user_id || isAdmin(g.p)).map((x) => '<option value="' + esc(x.id) + '"' + (mbSel === x.id ? " selected" : "") + ">" + esc(x.address) + "</option>").join("");
    const secOpts = (sel?: string) => '<option value="">Choose a stored password…</option>' + secrets.map((s) => '<option value="' + esc(s.id) + '"' + (sel === s.id ? " selected" : "") + ">" + esc(s.name) + "</option>").join("");
    const rows = [0, 1, 2, 3, 4].map((i) => {
      const a = acts[i] as Record<string, string> | undefined;
      const t = a?.type ?? "";
      const opt = (v: string) => '<option value="' + v + '"' + (t === v ? " selected" : "") + ">" + (v ? ACTION_LABEL[v] : "— none —") + "</option>";
      const show = (k: string) => (t === k ? "" : " hidden");
      return '<div class="act"><span class="muted">' + (i + 1) + '.</span><select class="act-type" name="a' + i + '_type" aria-label="Action ' + (i + 1) + '">' + ["", "pdf_unlock", "parse", "webhook", "forward", "label"].map(opt).join("") + "</select>" +
        '<div class="act-fields">' +
        '<select name="a' + i + '_secret" data-for="pdf_unlock" aria-label="Stored PDF password" title="Stored PDF password"' + show("pdf_unlock") + ">" + secOpts(a?.secret_id) + "</select>" +
        '<span class="muted act-note" data-for="parse"' + show("parse") + ">Parsing is a stub for now; nothing to configure.</span>" +
        '<input name="a' + i + '_url" data-for="webhook" type="url" aria-label="Webhook URL" placeholder="https://webhook.example/…" value="' + esc(a?.url ?? "") + '"' + show("webhook") + ">" +
        '<input name="a' + i + '_to" data-for="forward" type="email" aria-label="Forward to" placeholder="forward to@…" value="' + esc(a?.to ?? "") + '"' + show("forward") + ">" +
        '<input name="a' + i + '_tag" data-for="label" aria-label="Label" placeholder="label" value="' + esc(a?.tag ?? "") + '"' + show("label") + '></div></div>';
    }).join("");
    const action = r ? "/workflows/" + esc(r.id) : "/workflows";
    return STYLE + '<main class="wrap"><p><a href="/workflows">← Workflows</a></p><h1>' + (r ? "Edit workflow" : "New workflow") + "</h1>" +
      (error ? '<p class="pill error">' + esc(error) + "</p>" : "") +
      '<form method="post" action="' + action + '" class="wf-grid"><input type="hidden" name="csrf" value="' + esc(g.csrf) + '">' +
      '<section class="card"><h2>Trigger</h2><div class="row"><span class="pill">email.received</span><span>on</span><select name="mailbox_id" class="fld">' + mbOpts + "</select></div>" +
      '<div class="row"><label class="fld" style="flex:1">Name<input name="name" required maxlength="80" value="' + esc(r?.name ?? "") + '" placeholder="e.g. Bank statements"></label>' +
      '<label class="fld">Priority<input name="priority" type="number" value="' + esc(r?.priority ?? 100) + '" style="width:6rem"></label>' +
      '<label class="row"><input type="checkbox" name="enabled" value="1"' + (!r || r.enabled ? " checked" : "") + "> Enabled</label></div></section>" +
      '<section class="card"><h2>Conditions <span class="muted" style="font-weight:400">(all must match; leave empty for any email)</span></h2><div class="row">' +
      '<label class="fld">From contains<input name="from" value="' + esc(m.from ?? "") + '"></label>' +
      '<label class="fld">Subject contains<input name="subject_contains" value="' + esc(m.subject_contains ?? "") + '"></label>' +
      '<label class="row"><input type="checkbox" name="has_attachment" value="1"' + (m.has_attachment ? " checked" : "") + "> Has attachment</label>" +
      '<label class="row"><input type="checkbox" name="has_pdf" value="1"' + (m.has_pdf ? " checked" : "") + "> Has PDF</label></div></section>" +
      '<section class="card"><h2>Actions <span class="muted" style="font-weight:400">(run top to bottom)</span></h2><div class="acts">' + rows + "</div>" +
      '<p class="muted" style="font-size:.84rem">Unlock PDF uses a password from <a href="/secrets">PDF passwords</a>. Parse attachment is a stub for now.</p></section>' +
      '<script>(function(){function sync(sel){var row=sel.closest(".act");if(!row)return;row.querySelectorAll("[data-for]").forEach(function(el){el.hidden=el.getAttribute("data-for")!==sel.value;});}document.addEventListener("change",function(e){var t=e.target;if(t&&t.classList&&t.classList.contains("act-type"))sync(t);});document.querySelectorAll("select.act-type").forEach(sync);})();</script>' +
      '<div class="row"><button class="btn primary">' + (r ? "Save workflow" : "Create workflow") + '</button><a class="btn" href="/workflows">Cancel</a></div></form></main>';
  };

  const parseForm = (b: Record<string, unknown>) => {
    const actions: Record<string, unknown>[] = [];
    for (let i = 0; i < 5; i++) {
      const t = String(b["a" + i + "_type"] ?? "");
      if (!t) continue;
      actions.push({ type: t, secret_id: b["a" + i + "_secret"], url: b["a" + i + "_url"], to: b["a" + i + "_to"], tag: b["a" + i + "_tag"] });
    }
    return {
      name: b.name, mailbox_id: b.mailbox_id ? String(b.mailbox_id) : null, priority: b.priority, enabled: b.enabled === "1",
      match: { from: b.from, subject_contains: b.subject_contains, has_attachment: b.has_attachment === "1", has_pdf: b.has_pdf === "1" },
      actions,
    };
  };

  app.get("/workflows/new", async (c) => {
    const g = gate(c);
    if (!g) return c.redirect("/login", 302);
    return c.html(page("New workflow", "", await builder(g, null, c.req.query("mailbox") ?? null), { principal: g.p, active: "workflows" }));
  });
  app.post("/workflows", async (c) => {
    const g = gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    try {
      await createRule(ctx, g.p, parseForm(b));
      return c.redirect("/workflows?msg=" + encodeURIComponent("Workflow created"), 302);
    } catch (e) {
      const msg = e instanceof RuleError ? e.message : e instanceof Error ? e.message : "Could not save";
      return c.html(page("New workflow", "", await builder(g, null, null, msg), { principal: g.p, active: "workflows" }), 422);
    }
  });

  // ---------- Run history ----------
  app.get("/workflows/runs", async (c) => {
    const g = gate(c);
    if (!g) return c.redirect("/login", 302);
    await ensureRulesSchema(ctx);
    const admin = isAdmin(g.p);
    const rows = (await dbx(ctx).query(
      "SELECT rr.id, r.name AS rule_name, rr.email_id, m.subject, rr.action, rr.status, rr.detail, rr.ts, u.email AS owner FROM rule_runs rr LEFT JOIN rules r ON r.id = rr.rule_id LEFT JOIN inbound m ON m.id = rr.email_id LEFT JOIN users u ON u.id = rr.user_id" +
      (admin ? "" : " WHERE rr.user_id = $1") + " ORDER BY rr.id DESC LIMIT 200", admin ? [] : [g.p.userId ?? ""])) as Record<string, unknown>[];
    const trs = rows.map((r) => "<tr><td class=\"muted\">" + esc(fmtFull(String(r.ts))) + "</td><td>" + esc(r.rule_name ?? r.rule_id) + (admin && r.owner ? '<div class="muted">' + esc(r.owner) + "</div>" : "") + "</td><td>" +
      (r.email_id ? '<a href="/messages/' + esc(r.email_id) + '">' + esc(r.subject || "(no subject)") + "</a>" : "") + "</td><td>" + esc(ACTION_LABEL[String(r.action)] ?? r.action) + '</td><td><span class="pill ' + esc(r.status) + '">' + esc(r.status) + "</span></td><td class=\"muted\">" + esc(r.detail) + "</td></tr>").join("");
    const main = STYLE + '<main class="wrap"><p><a href="/workflows">← Workflows</a></p><h1>Run history</h1><section class="card">' +
      (rows.length ? '<table class="tbl"><thead><tr><th>When</th><th>Workflow</th><th>Email</th><th>Action</th><th>Status</th><th>Detail</th></tr></thead><tbody>' + trs + "</tbody></table>" : '<p class="muted">No workflow runs yet.</p>') + "</section></main>";
    return c.html(page("Run history", "", main, { principal: g.p, active: "workflows" }));
  });

  app.get("/workflows/:id", async (c) => {
    const g = gate(c);
    if (!g) return c.redirect("/login", 302);
    const r = await getRule(ctx, g.p, c.req.param("id"));
    if (!r) return c.text("Workflow not found", 404);
    return c.html(page("Edit workflow", "", await builder(g, r, null), { principal: g.p, active: "workflows" }));
  });
  app.post("/workflows/:id", async (c) => {
    const g = gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    const r = await getRule(ctx, g.p, c.req.param("id"));
    if (!r) return c.text("Workflow not found", 404);
    try {
      await updateRule(ctx, g.p, r.id, parseForm(b));
      return c.redirect("/workflows?msg=" + encodeURIComponent("Workflow saved"), 302);
    } catch (e) {
      const msg = e instanceof RuleError ? e.message : "Could not save";
      return c.html(page("Edit workflow", "", await builder(g, r, null, msg), { principal: g.p, active: "workflows" }), 422);
    }
  });
  app.post("/workflows/:id/delete", async (c) => {
    const g = gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    await deleteRule(ctx, g.p, c.req.param("id"));
    return c.redirect("/workflows?msg=" + encodeURIComponent("Workflow deleted"), 302);
  });

  // ---------- PDF passwords ----------
  const secretsPage = async (g: { p: Principal; csrf: string }, flash?: { err: boolean; text: string }) => {
    const admin = isAdmin(g.p);
    const rows = await listSecrets(ctx, admin ? null : g.p.userId ?? "");
    const trs = rows.map((s) => "<tr><td>" + esc(s.name) + "</td><td class=\"muted\">" + esc(s.kind) + "</td><td class=\"muted\">••••••••</td><td class=\"muted\">" + esc(fmtFull(s.created_at)) + "</td><td>" +
      '<form class="inline" method="post" action="/secrets/' + esc(s.id) + '/delete" onsubmit="return confirm(\'Delete this password?\')"><input type="hidden" name="csrf" value="' + esc(g.csrf) + '"><button class="btn sm">Delete</button></form></td></tr>').join("");
    const disabled = !secretsKey(ctx);
    return STYLE + '<main class="wrap"><h1>PDF passwords</h1><p class="muted">Stored encrypted. Values are write-only and never shown again; workflows use them to unlock PDF attachments.</p>' +
      (flash ? '<p class="pill ' + (flash.err ? "error" : "ok") + '">' + esc(flash.text) + "</p>" : "") +
      (disabled ? '<p class="pill error">Secret storage is not configured on the server.</p>' : "") +
      '<section class="card"><h2>Add a password</h2><form method="post" action="/secrets" class="row"><input type="hidden" name="csrf" value="' + esc(g.csrf) + '">' +
      '<label class="fld">Name<input name="name" required maxlength="80" placeholder="e.g. SCB statement"></label>' +
      '<label class="fld">Password<input name="value" type="password" required autocomplete="new-password"></label>' +
      '<button class="btn primary"' + (disabled || !needUser(g.p) ? " disabled" : "") + ">Save password</button></form></section>" +
      '<section class="card" style="margin-top:1rem"><h2>Saved passwords</h2>' + (rows.length ? '<table class="tbl"><thead><tr><th>Name</th><th>Kind</th><th>Value</th><th>Added</th><th></th></tr></thead><tbody>' + trs + "</tbody></table>" : '<p class="muted">No passwords saved yet.</p>') + "</section></main>";
  };
  app.get("/secrets", async (c) => {
    const g = gate(c);
    if (!g) return c.redirect("/login", 302);
    return c.html(page("PDF passwords", "", await secretsPage(g), { principal: g.p, active: "secrets" }));
  });
  app.post("/secrets", async (c) => {
    const g = gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    let flash: { err: boolean; text: string };
    if (!needUser(g.p)) flash = { err: true, text: "Sign in as a user to store passwords." };
    else if (!secretsKey(ctx)) flash = { err: true, text: "Secret storage is not configured." };
    else if (typeof b.name !== "string" || !b.name.trim() || typeof b.value !== "string" || !b.value) flash = { err: true, text: "Name and password are required." };
    else { await createSecret(ctx, g.p.userId!, b.name.trim().slice(0, 80), b.value); flash = { err: false, text: "Password saved." }; }
    return c.html(page("PDF passwords", "", await secretsPage(g, flash), { principal: g.p, active: "secrets" }), flash.err ? 422 : 200);
  });
  app.post("/secrets/:id/delete", async (c) => {
    const g = gate(c);
    if (!g) return c.redirect("/login", 302);
    const b = (await c.req.parseBody()) as Record<string, unknown>;
    if (!csrfOk(ctx, g.raw, b.csrf)) return c.text("Forbidden: missing or invalid CSRF token", 403);
    await deleteSecret(ctx, isAdmin(g.p) ? null : g.p.userId ?? "", c.req.param("id"));
    return c.redirect("/secrets", 302);
  });

  return app;
}

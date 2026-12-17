import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { EventBus } from "../src/events/bus.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { SESSION_COOKIE } from "../src/recon/principal.js";
import { dbx } from "../src/store/repos/dbx.js";
import { PG_URL, pgStore, resetMailboxes, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

/**
 * Workflow-builder P3 (recon UI): Drawflow canvas editor on /workflows/:id|new
 * (desktop only), canvas save through the shared create/update service path
 * (revision source "canvas", version bump, audit actor, base_version 409),
 * dry-run button writes nothing, mobile keeps the read-only view (no editor,
 * no edit form, no Edit/Delete, scrollable history).
 */

const DEV_KEY = "dev-secret-value";
const SECRETS_KEY = Buffer.from(randomBytes(32)).toString("base64");

function makeCtx(env: NodeJS.ProcessEnv = { MAILBRIDGE_KEY_DEV: DEV_KEY, MAILBRIDGE_SECRETS_KEY: SECRETS_KEY }, dbx?: Db) {
  const cfg = parseConfig(
    `
server: { base_url: "http://mb.test" }
send: { provider: log }
inbound: { accept: ["*@getzoro.com"], store: local }
api_keys:
  - name: dev-admin
    key_env: MAILBRIDGE_KEY_DEV
    scopes: [send, receive-read, admin]
recon:
  public_url: https://recon.test
  domain: getzoro.com
  allowed_signups: [mazinbot26@gmail.com, p3other@getzoro.com]
  admins: [mazin.biviji1@gmail.com]
`,
    env,
  );
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-p3ui-")), "http://mb.test", "file-secret"),
    sender: new LogSender(),
    bus: new EventBus(),
    env,
    fetch,
    log: () => {},
  };
  return ctx;
}

const json = async (res: Response): Promise<Record<string, unknown>> => (await res.json()) as Record<string, unknown>;
const cookieOf = (res: Response): string | undefined =>
  res.headers.get("set-cookie")?.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1];

async function login(app: ReturnType<typeof createApp>, email: string): Promise<string> {
  const res = await app.request("/auth/magic-link", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email }),
  });
  const { dev_link } = (await res.json()) as { dev_link?: string };
  if (!dev_link) throw new Error(`no dev_link for ${email}`);
  const cb = await app.request(dev_link.replace("https://recon.test", ""), { redirect: "manual" });
  const cookie = cookieOf(cb);
  if (!cookie) throw new Error(`no session cookie for ${email}`);
  return cookie;
}

const authed = (cookie: string) => ({ cookie: `${SESSION_COOKIE}=${cookie}` });
const J = (cookie: string, body?: unknown) => ({
  headers: { "content-type": "application/json", ...(authed(cookie) as Record<string, string>) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

async function claim(app: ReturnType<typeof createApp>, cookie: string, local_part: string): Promise<string> {
  const res = await app.request("/v1/mailboxes", { method: "POST", ...J(cookie, { local_part }) });
  expect(res.status).toBe(201);
  return ((await json(res)) as { id: string }).id;
}

interface RuleView {
  id: string;
  version: number;
  enabled: boolean;
  name: string;
  match: Record<string, unknown>;
  actions: { type: string }[];
}

/** SBI-style canvas body: subject + has_pdf, two ordered actions. */
const SBI_CANVAS = {
  name: "SBI statements",
  mailbox_id: null,
  priority: 100,
  enabled: true,
  match: { from: "", subject_contains: "SBI Mutual Funds", has_attachment: false, has_pdf: true },
  actions: [{ type: "forward", to: "acct@example.com" }, { type: "label", tag: "bank" }],
};

const canvasPost = (cookie: string, body: unknown, csrf?: string) => ({
  method: "POST" as const,
  headers: {
    "content-type": "application/json",
    ...(csrf ? { "x-csrf-token": csrf } : {}),
    ...(authed(cookie) as Record<string, string>),
  },
  body: JSON.stringify(body),
});

const csrfFrom = (html: string): string => (html.match(/name="csrf" value="([^"]+)"/) ?? [])[1] ?? "";

async function setup() {
  const ctx = makeCtx();
  const app = createApp(ctx);
  const user = await login(app, "mazinbot26@gmail.com");
  await claim(app, user, "p3box");
  const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };
  const count = async (sql: string, id: string): Promise<number> => Number((await dbx(ctx).one(sql, [id]))!.n);
  return { ctx, app, user, me, count };
}

/** The editor payload embedded in the page (what the canvas would load and save back). */
function editorData(html: string): { id: string | null; base_version: number | null; csrf: string; rule: Record<string, unknown> } {
  const m = html.match(/<script type="application\/json" id="wf-canvas-data">([\s\S]*?)<\/script>/);
  expect(m).toBeTruthy();
  return JSON.parse(m![1]!.replace(/\\u003c/g, "<"));
}

describe("P3 UI: canvas editor page (sqlite)", () => {
  it("edit + new pages carry the canvas, editor data matches the stored rule; mobile chrome is desk-only; history wraps", async () => {
    const { app, user } = await setup();
    const created = await app.request("/workflows/canvas", canvasPost(user, { rule: SBI_CANVAS }, csrfFrom(await (await app.request("/workflows/new", { headers: authed(user) })).text())));
    const createdBody = await created.text();
    if (created.status !== 200) console.error("CANVAS CREATE", created.status, createdBody);
    expect(created.status).toBe(200);
    const rule = (JSON.parse(createdBody) as { rule: unknown; id: string }).rule as unknown as RuleView;

    const page = await (await app.request(`/workflows/${rule.id}`, { headers: authed(user) })).text();
    expect(page).toContain("wf-canvas-card");
    expect(page).toContain("wf-canvas-grid");
    expect(page).toContain("wf-diagram-card"); // P3.7: read-only diagram card kept for mobile, hidden on desktop via CSS
    expect(page).toMatch(/@media \(min-width:901px\)[\s\S]*?\.wf-diagram-card\{display:none\}/);
    expect(page).toContain("dg-node"); // mobile still renders the read-only diagram chain
    expect(page).toContain('id="wf-canvas-edit"'); // P3.7: canvas starts read-only, Edit unlocks
    expect(page).toMatch(/id="wf-canvas-save" hidden/); // edit-only chrome hidden until Edit
    expect(page).toMatch(/id="wf-canvas-dry" hidden/);
    expect(page).toMatch(/id="wf-form-link" hidden/);
    expect(page).toContain("wf-back-canvas"); // form fallback keeps a way back to the canvas
    expect(page).not.toContain("wf-viewtabs"); // P3.7: Canvas editor/Simple form tabs removed
    expect(page).toContain("/ui/static/drawflow.min.js"); // loader target, injected only on desktop
    expect(page).toMatch(/matchMedia\("\(\s*min-width:901px\s*\)"\)/); // mobile never builds the canvas
    expect(page).toContain('id="wf-form"'); // simple view kept as fallback
    expect(page).toContain("wf-editform"); // mobile hides the edit form via CSS

    const data = editorData(page);
    const stored = (await json(await app.request(`/v1/rules/${rule.id}`, J(user)))) as unknown as RuleView;
    expect(data.id).toBe(stored.id);
    expect(data.base_version).toBe(stored.version);
    expect(data.rule).toMatchObject({ name: stored.name, match: stored.match, actions: stored.actions });

    // mobile: no edit form class on the page is enough via CSS; list Edit/Delete desk-only
    const list = await (await app.request("/workflows", { headers: authed(user) })).text();
    expect(list).toMatch(/class="btn sm desk-only"[^>]*>Edit</);
    expect(list).toMatch(/class="inline desk-only"/);
    expect(list).toContain("wf-canvas-wrap"); // no; list has no canvas — thumbnails only? (kept cheap)

    const hist = await (await app.request(`/workflows/${rule.id}/history`, { headers: authed(user) })).text();
    expect(hist).toContain("tbl-wrap");

    // new page: canvas present, form has no wf-editform (creation stays usable on mobile)
    const newPage = await (await app.request("/workflows/new", { headers: authed(user) })).text();
    expect(newPage).toContain("wf-canvas-card");
    expect(newPage).toMatch(/<form id="wf-form" method="post"[^>]*class="wf-grid">/); // no wf-editform on the creation form
    expect(editorData(newPage).id).toBeNull(); // P3.7: no rule yet -> canvas starts in edit mode client-side
  });

  it("canvas create -> round-trips; canvas save maps to the same JSON as the form would; revision+audit source canvas, version bumps, actor user", async () => {
    const { app, user, me, count } = await setup();
    const csrf = csrfFrom(await (await app.request("/workflows/new", { headers: authed(user) })).text());

    const created = await app.request("/workflows/canvas", canvasPost(user, { rule: SBI_CANVAS }, csrf));
    expect(created.status).toBe(200);
    const c1 = (await created.json()) as { ok: boolean; id: string; version: number };
    expect(c1.ok).toBe(true);
    expect(c1.version).toBe(1);

    // stored rule == the canvas body (normalized the same way validateRuleInput does for the form)
    const stored = (await json(await app.request(`/v1/rules/${c1.id}`, J(user)))) as unknown as Record<string, unknown>;
    expect(stored).toMatchObject({ name: "SBI statements", mailbox_id: null, match: { subject_contains: "sbi mutual funds".toLowerCase() === "sbi mutual funds" ? "SBI Mutual Funds" : "SBI Mutual Funds", has_pdf: true }, actions: [{ type: "forward" }, { type: "label" }] });

    // multi-action edit incl. reorder, saved from the "canvas state"
    const reordered = { ...SBI_CANVAS, actions: [SBI_CANVAS.actions[1], SBI_CANVAS.actions[0], { type: "webhook", url: "https://hook.example/x" }] };
    const upd = await app.request(`/workflows/${c1.id}/canvas`, canvasPost(user, { rule: reordered, base_version: 1 }, csrf));
    expect(upd.status).toBe(200);
    const u1 = (await upd.json()) as { ok: boolean; version: number };
    expect(u1.version).toBe(2);

    const after = (await json(await app.request(`/v1/rules/${c1.id}`, J(user)))) as unknown as RuleView;
    expect(after.actions.map((a) => a.type)).toEqual(["label", "forward", "webhook"]);

    // exactly one revision + one audit row per canvas mutation, source canvas, actor = user id
    expect(await count("SELECT COUNT(*) n FROM rule_revisions WHERE rule_id = $1", c1.id)).toBe(2);
    expect(await count("SELECT COUNT(*) n FROM audit_log WHERE target_id = $1", c1.id)).toBe(2);
    const revs = (await json(await app.request(`/v1/rules/${c1.id}/revisions`, J(user)))) as {
      data: { version: number; source: string; actor_type: string; actor_id: string }[];
    };
    expect(revs.data[0]).toMatchObject({ version: 2, source: "canvas", actor_type: "user", actor_id: me.id });
    expect(revs.data[1]).toMatchObject({ version: 1, source: "canvas" });
    const audit = (await json(await app.request(`/v1/audit?target_id=${c1.id}`, J(user)))) as {
      data: { action: string; source: string; actor_id: string }[];
    };
    expect(audit.data[0]).toMatchObject({ action: "rule.update", source: "canvas", actor_id: me.id });
    expect(audit.data[1]).toMatchObject({ action: "rule.create", source: "canvas" });

    // stale base_version -> 409 version_conflict; then the current one succeeds
    const stale = await app.request(`/workflows/${c1.id}/canvas`, canvasPost(user, { rule: SBI_CANVAS, base_version: 1 }, csrf));
    expect(stale.status).toBe(409);
    expect(((await stale.json()) as { error: string }).error).toBe("version_conflict");
    const fresh = await app.request(`/workflows/${c1.id}/canvas`, canvasPost(user, { rule: SBI_CANVAS, base_version: 2 }, csrf));
    expect(fresh.status).toBe(200);

    // invalid canvas body -> the same 422 validateRuleInput gives the form
    const bad = await app.request("/workflows/canvas", canvasPost(user, { rule: { ...SBI_CANVAS, actions: [] } }, csrf));
    expect(bad.status).toBe(422);
    expect(((await bad.json()) as { error: string }).error).toBe("invalid_actions");
    const badForm = await app.request("/workflows", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...(authed(user) as Record<string, string>) },
      body: new URLSearchParams({ csrf, name: "x", priority: "100" }).toString(),
      redirect: "manual",
    });
    expect(badForm.status).toBe(422); // form parity

    // CSRF missing -> 403
    expect((await app.request("/workflows/canvas", canvasPost(user, { rule: SBI_CANVAS }))).status).toBe(403);
    expect((await app.request(`/workflows/${c1.id}/canvas`, canvasPost(user, { rule: SBI_CANVAS }))).status).toBe(403);
  });

  it("editor state -> rule JSON -> editor round-trips (SBI + multi-action): re-saving the embedded editor data changes nothing but the version", async () => {
    const { app, user } = await setup();
    const csrf = csrfFrom(await (await app.request("/workflows/new", { headers: authed(user) })).text());
    const multi = {
      name: "Multi",
      mailbox_id: null,
      priority: 7,
      enabled: false,
      match: { from: "a@b.c", subject_contains: "statement", has_attachment: true, has_pdf: false },
      actions: [{ type: "label", tag: "t" }, { type: "parse" }, { type: "forward", to: "x@y.zz" }],
    };
    const c1 = (await (await app.request("/workflows/canvas", canvasPost(user, { rule: multi }, csrf))).json()) as { id: string; version: number };

    const page = await (await app.request(`/workflows/${c1.id}`, { headers: authed(user) })).text();
    const data = editorData(page);
    expect((data.rule as Record<string, unknown>).priority).toBe(7);
    // feed the exact editor state back through the canvas save path
    const again = await app.request(`/workflows/${c1.id}/canvas`, canvasPost(user, { rule: data.rule, base_version: data.base_version }, data.csrf));
    expect(again.status).toBe(200);
    const v2 = (await again.json()) as { version: number; rule: Record<string, unknown> };
    expect(v2.version).toBe(2);
    const stored = (await json(await app.request(`/v1/rules/${c1.id}`, J(user)))) as unknown as Record<string, unknown>;
    expect(stored).toMatchObject({ name: "Multi", priority: 7, enabled: false });
    expect(JSON.stringify(stored.actions)).toBe(JSON.stringify(v2.rule.actions));
    expect(JSON.stringify(stored.match)).toBe(JSON.stringify(v2.rule.match));
  });

  it("dry-run from the editor writes nothing (no revisions/audit delta) and reports matches", async () => {
    const { app, user, count } = await setup();
    const csrf = csrfFrom(await (await app.request("/workflows/new", { headers: authed(user) })).text());
    const c1 = (await (await app.request("/workflows/canvas", canvasPost(user, { rule: SBI_CANVAS }, csrf))).json()) as { id: string };

    const revsBefore = await count("SELECT COUNT(*) n FROM rule_revisions WHERE rule_id = $1", c1.id);
    const audBefore = await count("SELECT COUNT(*) n FROM audit_log WHERE target_id = $1", c1.id);

    const dry = await app.request("/v1/rules/dry-run", { method: "POST", ...J(user, { rule: SBI_CANVAS }) });
    expect(dry.status).toBe(200);
    const d = (await dry.json()) as { dry_run: boolean; checked: number; matched: number; results: unknown[] };
    expect(d.dry_run).toBe(true);
    expect(d.checked).toBe(0); // no messages yet in this fresh db
    expect(d.matched).toBe(0);

    expect(await count("SELECT COUNT(*) n FROM rule_revisions WHERE rule_id = $1", c1.id)).toBe(revsBefore);
    expect(await count("SELECT COUNT(*) n FROM audit_log WHERE target_id = $1", c1.id)).toBe(audBefore);
  });
});

describe("P3 UI on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("canvas save writes pg revision+audit rows (source canvas), version bumps, 409 on stale base_version", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY, MAILBRIDGE_SECRETS_KEY: SECRETS_KEY }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);

    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "p3pgbox");
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };
    const csrf = csrfFrom(await (await app.request("/workflows/new", { headers: authed(user) })).text());

    const c1 = (await (await app.request("/workflows/canvas", canvasPost(user, { rule: SBI_CANVAS }, csrf))).json()) as { id: string; version: number };
    expect(c1.version).toBe(1);

    const upd = await app.request(`/workflows/${c1.id}/canvas`, canvasPost(user, { rule: { ...SBI_CANVAS, name: "SBI renamed" }, base_version: 1 }, csrf));
    expect(upd.status).toBe(200);
    expect(((await upd.json()) as { version: number }).version).toBe(2);

    const revs = (await json(await app.request(`/v1/rules/${c1.id}/revisions`, J(user)))) as {
      data: { version: number; source: string; actor_id: string }[];
    };
    expect(revs.data).toHaveLength(2);
    expect(revs.data[0]).toMatchObject({ version: 2, source: "canvas", actor_id: me.id });

    const stale = await app.request(`/workflows/${c1.id}/canvas`, canvasPost(user, { rule: SBI_CANVAS, base_version: 1 }, csrf));
    expect(stale.status).toBe(409);

    const page = await (await app.request(`/workflows/${c1.id}`, { headers: authed(user) })).text();
    expect(page).toContain("wf-canvas-card");
    expect(page).toContain("SBI renamed");
  });
});

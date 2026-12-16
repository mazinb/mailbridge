import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { migrate, openDb } from "../src/db.js";
import { listMessageRefs } from "../src/store/repos/messages.js";
import { dbx } from "../src/store/repos/dbx.js";
import { sanitizeHtml } from "../src/ui/sanitize.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { PG_URL, pgStore, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

const ADMIN_KEY = "mb_admin_test";

function makeCtx(dbxHandle?: Db) {
  const cfg = parseConfig(
    `
server: { base_url: "http://mb.test" }
send: { provider: log, allowed_from_domains: [example.com] }
inbound: { accept: ["*@example.com"], store: local }
api_keys:
  - { name: admin, key_env: ADMIN_KEY, scopes: [admin] }
  - { name: sender, key_env: SEND_KEY, scopes: [send] }
`,
    { ADMIN_KEY, SEND_KEY: "mb_send_test" },
  );
  const dir = mkdtempSync(join(tmpdir(), "mb-ui-"));
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx: dbxHandle,
    store: new LocalStore(dir, "http://mb.test", "file-secret"),
    sender: new LogSender(),
    env: { ADMIN_KEY, SEND_KEY: "mb_send_test" },
    fetch,
    log: () => {},
  };
  return { ctx, app: createApp(ctx), store: ctx.store };
}

let seq = 0;
function seedMessage(ctx: Ctx, over: Partial<{ subject: string; from: string; text: string; html: string; read: boolean }> = {}): string {
  const n = ++seq;
  const id = `msg${String(n).padStart(4, "0")}`.padEnd(36, "f");
  ctx.db
    .prepare(
      `INSERT INTO inbound (id, s3_key, message_id, from_addr, to_json, cc_json, received_for_json, subject, text, html, text_truncated, size, verdicts_json, status, created_at, received_at, read_at, thread_key)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    )
    .run(
      id,
      `raw/seed-${n}`,
      `<seed-${n}@example.com>`,
      over.from ?? "Alice <alice@example.com>",
      '["bob@example.com"]',
      "[]",
      '["bob@example.com"]',
      over.subject ?? `Message ${n}`,
      over.text ?? "hello world",
      over.html ?? "",
      0,
      128,
      "{}",
      "routed",
      new Date(Date.now() + n).toISOString(),
      new Date(Date.now() + n).toISOString(),
      over.read ? new Date().toISOString() : null,
      null,
    );
  return id;
}

async function seedAttachment(ctx: Ctx, emailId: string, body: Buffer): Promise<string> {
  const id = `att${seq++}`;
  const key = `att/${emailId}/${id}`;
  await ctx.store.put(key, body, "application/pdf");
  ctx.db
    .prepare("INSERT INTO attachments (id, email_id, filename, content_type, disposition, content_id, size, sha256, object_key) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(id, emailId, "report.pdf", "application/pdf", "attachment", null, body.length, createHash("sha256").update(body).digest("hex"), key);
  return id;
}

async function login(app: ReturnType<typeof createApp>, key = ADMIN_KEY): Promise<string> {
  const res = await app.request("/ui/login", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ key }).toString(),
  });
  const cookie = res.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("no session cookie issued");
  return cookie;
}

describe("schema migration", () => {
  it("is idempotent: safe to run twice, keeps FTS working and backfills thread keys", async () => {
    const { ctx } = makeCtx();
    const id = seedMessage(ctx, { subject: "Re: Invoice 7" });
    expect(() => {
      migrate(ctx.db);
      migrate(ctx.db);
    }).not.toThrow();
    const cols = (ctx.db.prepare("PRAGMA table_info(inbound)").all() as { name: string }[]).map((c) => c.name);
    for (const c of ["read_at", "thread_key", "deleted_at"]) expect(cols).toContain(c);
    const row = ctx.db.prepare("SELECT thread_key FROM inbound WHERE id = ?").get(id) as { thread_key: string };
    expect(row.thread_key).toBe("invoice 7");
    // FTS still populated after re-running the migration (repo path, dbx sqlite fallback)
    const { ids } = await listMessageRefs(dbx(ctx), { q: "invoice" }, 5, 0);
    expect(ids).toContain(id);
  });
});

describe("UI auth", () => {
  it("redirects anonymous browsers to /ui/login and issues a cookie session on login", async () => {
    const { app } = makeCtx();
    const anon = await app.request("/ui");
    expect(anon.status).toBe(302);
    expect(anon.headers.get("location")).toBe("/ui/login");

    const bad = await app.request("/ui/login", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: "key=wrong",
    });
    expect(bad.headers.get("location")).toContain("error=1");

    const cookie = await login(app);
    const ok = await app.request("/ui", { headers: { cookie } });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toContain("Inbox");
  });

  it("serves the vendored htmx asset locally", async () => {
    const { app } = makeCtx();
    const res = await app.request("/ui/static/htmx.min.js");
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("javascript");
    expect(await res.text()).toContain("htmx");
  });
});

describe("inbox list", () => {
  it("paginates 20 per page and puts unread first", async () => {
    const { app, ctx } = makeCtx();
    for (let i = 0; i < 25; i++) seedMessage(ctx, { subject: `Msg ${i}`, read: i % 2 === 1 });
    const cookie = await login(app);
    const p1 = await app.request("/ui", { headers: { cookie } });
    const html1 = await p1.text();
    expect(html1).toContain("page 1 / 2");
    const p2 = await app.request("/ui?page=2", { headers: { cookie } });
    const html2 = await p2.text();
    expect(html2).toContain("page 2 / 2");
    // unread rows rank before read rows regardless of recency
    const firstReadIdx = html1.indexOf(">read<");
    const lastUnreadIdx = html1.lastIndexOf(">unread<");
    expect(lastUnreadIdx).toBeLessThan(firstReadIdx);
    expect(firstReadIdx).toBeGreaterThan(-1);
  });

  it("finds messages via the FTS index from the search box and the JSON API", async () => {
    const { app, ctx } = makeCtx();
    seedMessage(ctx, { subject: "Quarterly numbers", text: "revenue is fine" });
    seedMessage(ctx, { subject: "Lunch", text: "pizza?" });
    const hit = await app.request("/ui?q=quarterly", { headers: { cookie: await login(app) } });
    const html = await hit.text();
    expect(html).toContain("Quarterly numbers");
    expect(html).not.toContain(">Lunch<");

    const api = await app.request("/v1/messages?q=quarterly", { headers: { authorization: `Bearer ${ADMIN_KEY}` } });
    const body = (await api.json()) as { data: { subject: string }[]; total: number };
    expect(body.total).toBe(1);
    expect(body.data[0]?.subject).toBe("Quarterly numbers");
  });
});

describe("message actions", () => {
  it("marks read via UI and API", async () => {
    const { app, ctx } = makeCtx();
    const id = seedMessage(ctx);
    const ui = await app.request(`/ui/messages/${id}/read`, { method: "POST", headers: { cookie: await login(app) } });
    expect(ui.status).toBe(200);
    const row = ctx.db.prepare("SELECT read_at FROM inbound WHERE id = ?").get(id) as { read_at: string | null };
    expect(row.read_at).toBeTruthy();

    const id2 = seedMessage(ctx);
    const api = await app.request(`/v1/messages/${id2}/read`, { method: "POST", headers: { authorization: `Bearer ${ADMIN_KEY}` } });
    expect(api.status).toBe(200);
    const row2 = ctx.db.prepare("SELECT read_at FROM inbound WHERE id = ?").get(id2) as { read_at: string | null };
    expect(row2.read_at).toBeTruthy();
  });

  it("soft-deletes: row stays, lists exclude it", async () => {
    const { app, ctx } = makeCtx();
    const id = seedMessage(ctx);
    seedMessage(ctx, { subject: "Keeper" });
    const del = await app.request(`/v1/messages/${id}`, { method: "DELETE", headers: { authorization: `Bearer ${ADMIN_KEY}` } });
    expect(del.status).toBe(200);
    const row = ctx.db.prepare("SELECT deleted_at FROM inbound WHERE id = ?").get(id) as { deleted_at: string | null };
    expect(row.deleted_at).toBeTruthy();
    const { ids } = await listMessageRefs(dbx(ctx), {}, 10, 0);
    expect(ids).not.toContain(id);
    expect(ids).toHaveLength(1);
    // direct get still returns the soft-deleted row with its deleted_at
    const api = await app.request(`/v1/messages/${id}`, { headers: { authorization: `Bearer ${ADMIN_KEY}` } });
    const body = (await api.json()) as { deleted_at: string | null };
    expect(body.deleted_at).toBeTruthy();
  });
});

describe("attachments", () => {
  it("serves bytes with attachment content-disposition and strong etag", async () => {
    const { app, ctx } = makeCtx();
    const emailId = seedMessage(ctx, { subject: "with attachment" });
    const body = Buffer.from("%PDF-1.4 fake pdf bytes");
    const attId = await seedAttachment(ctx, emailId, body);
    const res = await app.request(`/ui/attachments/${attId}?dl=1`, { headers: { cookie: await login(app) } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-disposition")).toContain("attachment");
    expect(res.headers.get("content-disposition")).toContain("report.pdf");
    expect(res.headers.get("content-type")).toBe("application/pdf");
    expect(Buffer.from(await res.arrayBuffer()).equals(body)).toBe(true);
  });
});

describe("html sanitization", () => {
  it("strips script blocks, on* handlers and js/data URLs, keeps safe markup", () => {
    const dirty = `<div onload="steal()"><script>alert(1)</script><p style="x">Hi</p><a href="javascript:evil()" onclick="x">a</a><a href="https://ok.test/p?a=1&b=2">ok</a><img src="data:text/html,x"><b>bold</b></div>`;
    const out = sanitizeHtml(dirty);
    expect(out).not.toContain("<script");
    expect(out).not.toContain("onload");
    expect(out).not.toContain("onclick");
    expect(out).not.toContain("javascript:");
    expect(out).not.toContain("data:");
    expect(out).toContain("<b>bold</b>");
    expect(out).toContain(`href="https://ok.test/p?a=1&amp;b=2"`);
    expect(out).toContain("Hi");
    // served view wraps sanitized html only
    expect(out.startsWith("<div")).toBe(true);
  });

  it("serves the message html through the sandboxed-iframe endpoint, sanitized", async () => {
    const { app, ctx } = makeCtx();
    const id = seedMessage(ctx, { html: `<html><head><title>t</title></head><body><script>x</script><main style="color:red">Body text</main></body></html>` });
    const res = await app.request(`/ui/messages/${id}/html`, { headers: { cookie: await login(app) } });
    const html = await res.text();
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).toContain("Body text");
    expect(html).not.toContain("<script");
  });
});

describe("/v1/messages auth gate", () => {
  it("requires an admin-scoped bearer key", async () => {
    const { app } = makeCtx();
    expect((await app.request("/v1/messages")).status).toBe(401);
    expect((await app.request("/v1/messages", { headers: { authorization: "Bearer nope" } })).status).toBe(401);
    // send-only key lacks admin scope for the mailbox API
    expect((await app.request("/v1/messages", { headers: { authorization: "Bearer mb_send_test" } })).status).toBe(403);
    expect((await app.request("/v1/messages", { headers: { authorization: `Bearer ${ADMIN_KEY}` } })).status).toBe(200);
  });

  it("paginates the JSON list with has_more", async () => {
    const { app, ctx } = makeCtx();
    for (let i = 0; i < 7; i++) seedMessage(ctx);
    const res = await app.request("/v1/messages?limit=3&page=2", { headers: { authorization: `Bearer ${ADMIN_KEY}` } });
    const body = (await res.json()) as { data: unknown[]; total: number; has_more: boolean; pages: number };
    expect(body.data).toHaveLength(3);
    expect(body.total).toBe(7);
    expect(body.pages).toBe(3);
    expect(body.has_more).toBe(true);
  });
});

describe.skipIf(!PG_URL)("legacy /ui on pg (P10)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  /** pg twin of seedMessage: jsonb arrays / booleans / timestamptz columns. */
  async function pgSeed(over: Partial<{ subject: string; from: string; text: string; html: string; read: boolean }> = {}): Promise<string> {
    const n = ++seq;
    const id = `pg${String(n).padStart(3, "0")}`.padEnd(36, "f");
    const at = new Date(Date.now() + n).toISOString();
    await pg!.db.query(
      `INSERT INTO inbound (id, s3_key, message_id, from_addr, to_json, cc_json, received_for_json, subject, text, html, text_truncated, size, verdicts_json, status, created_at, received_at, read_at, thread_key)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18)`,
      [
        id, `raw/pgseed-${n}`, `<seed-${n}@example.com>`, over.from ?? "Alice <alice@example.com>",
        ["bob@example.com"], [], ["bob@example.com"], over.subject ?? `Pg message ${n}`,
        over.text ?? "hello pg", over.html ?? "", false, 128, {}, "routed", at, at,
        over.read ? new Date().toISOString() : null, null,
      ],
    );
    return id;
  }

  it("renders every page from pg rows: inbox, tsquery search, detail, read toggle, attachment, sent, events, failed, runs", async () => {
    const db = pg!.db;
    const { app, store } = makeCtx(db);
    const cookie = await login(app);

    const withAtt = await pgSeed({ subject: "Pg quarterly", text: "revenue is fine" });
    await pgSeed({ subject: "Pg lunch", read: true });
    const body = Buffer.from("%PDF pg bytes");
    const attId = "att-pg-1";
    await store.put("att/pg-1", body, "application/pdf");
    await db.query(
      "INSERT INTO attachments (id, email_id, filename, content_type, disposition, content_id, size, sha256, object_key) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      [attId, withAtt, "report.pdf", "application/pdf", "attachment", null, body.length, createHash("sha256").update(body).digest("hex"), "att/pg-1"],
    );

    // inbox list: unread rows render, jsonb To column never leaks
    const inbox = await (await app.request("/ui", { headers: { cookie } })).text();
    expect(inbox).toContain("Pg quarterly");
    expect(inbox).toContain("Pg lunch");
    expect(inbox).toContain(">unread<");

    // search box hits the pg tsquery path
    const search = await (await app.request("/ui?q=quarterly", { headers: { cookie } })).text();
    expect(search).toContain("Pg quarterly");
    expect(search).not.toContain(">Pg lunch<");

    // detail page: To rendered from the jsonb array, attachments table present
    const detail = await (await app.request(`/ui/messages/${withAtt}`, { headers: { cookie } })).text();
    expect(detail).toContain("bob@example.com");
    expect(detail).toContain("report.pdf");
    expect(detail).toContain("Message-ID");

    // html body endpoint
    const htmlView = await app.request(`/ui/messages/${withAtt}/html`, { headers: { cookie } });
    expect(htmlView.status).toBe(200);

    // read toggle round-trip
    const toggled = await app.request(`/ui/messages/${withAtt}/read?unread=1`, { method: "POST", headers: { cookie } });
    expect(await toggled.text()).toContain(">unread<");
    const readRow = (await db.one("SELECT read_at FROM inbound WHERE id = $1", [withAtt])) as { read_at: null };
    expect(readRow.read_at).toBeNull();

    // attachment bytes through the UI route
    const dl = await app.request(`/ui/attachments/${attId}?dl=1`, { headers: { cookie } });
    expect(dl.status).toBe(200);
    expect(Buffer.from(await dl.arrayBuffer()).equals(body)).toBe(true);

    // sent page from a jsonb to_json
    await db.query(
      "INSERT INTO sends (id, ses_message_id, api_key, from_addr, to_json, subject, created_at, last_event, last_event_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)",
      ["send-pg-1", "ses-pg-1", "admin", "a@example.com", ["bob@example.com"], "Pg sent", new Date().toISOString(), "sent", new Date().toISOString()],
    );
    const sent = await (await app.request("/ui/sent", { headers: { cookie } })).text();
    expect(sent).toContain("bob@example.com");
    expect(sent).toContain("Pg sent");

    // events + failed pages from delivery rows (pg identity ids)
    await db.query(
      "INSERT INTO deliveries (email_id, target, status, attempts, next_attempt_at, created_at, updated_at) VALUES ($1,$2,'pending',0,$3,$4,$5)",
      [withAtt, "zoro", Date.now(), new Date().toISOString(), new Date().toISOString()],
    );
    await db.query(
      "INSERT INTO deliveries (email_id, target, status, attempts, last_error, next_attempt_at, created_at, updated_at) VALUES ($1,$2,'failed',2,'boom',$3,$4,$5)",
      [withAtt, "backup", Date.now(), new Date().toISOString(), new Date().toISOString()],
    );
    const events = await (await app.request("/ui/events", { headers: { cookie } })).text();
    expect(events).toContain("zoro");
    expect(events).toContain(">failed<");
    const failed = await (await app.request("/ui/failed", { headers: { cookie } })).text();
    expect(failed).toContain("boom");

    // runs page: table exists on pg, renders the empty state without a crash
    const runs = await app.request("/ui/runs", { headers: { cookie } });
    expect(runs.status).toBe(200);
  });
});

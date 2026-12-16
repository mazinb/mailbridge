import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { EventBus } from "../src/events/bus.js";
import { processRawObject } from "../src/inbound/process.js";
import { LocalStore } from "../src/inbound/store.js";
import { buildMime } from "../src/send/mime.js";
import { LogSender } from "../src/send/log.js";
import { SESSION_COOKIE } from "../src/recon/principal.js";
import { PG_URL, pgStore, resetMailboxes, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

// T11 — recon UI mailbox + message views: scoped /mailboxes/:id list (search q,
// status chips) and /messages/:id detail (sanitized HTML, attachments, rule
// runs). Owner-or-admin else 404, same gate + scopeSql as the /v1 API.

function makeCtx(env: NodeJS.ProcessEnv = {}, dbx?: Db) {
  const cfg = parseConfig(
    `
server: { base_url: "http://mb.test" }
send: { provider: log }
inbound: { accept: ["*@getzoro.com"], store: local }
api_keys:
  - { name: dev-admin, key_env: MAILBRIDGE_KEY_DEV, scopes: [send, receive-read, admin] }
recon:
  public_url: https://recon.test
  domain: getzoro.com
  allowed_signups: [mazinbot26@gmail.com, carol@example.com, mazin.biviji1@gmail.com]
  admins: [mazin.biviji1@gmail.com]
`,
    { MAILBRIDGE_KEY_DEV: "dev-secret-value", ...env },
  );
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-uimsg-")), "http://mb.test", "file-secret"),
    sender: new LogSender(),
    bus: new EventBus(),
    env: { MAILBRIDGE_KEY_DEV: "dev-secret-value", ...env },
    fetch,
    log: () => {},
  };
  return ctx;
}

const cookieOf = (res: Response): string | undefined => res.headers.get("set-cookie")?.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1];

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

async function claim(app: ReturnType<typeof createApp>, cookie: string, localPart: string): Promise<string> {
  const res = await app.request("/v1/mailboxes", {
    method: "POST",
    headers: { "content-type": "application/json", ...authed(cookie) },
    body: JSON.stringify({ local_part: localPart }),
  });
  expect(res.status).toBe(201);
  const { id } = (await res.json()) as { id: string };
  return id;
}

let seq = 0;
/** Ingest one raw message through the real pipeline (stores + parses + links mailboxes). */
async function inject(ctx: Ctx, to: string, subject: string, html?: string): Promise<string> {
  const raw = await buildMime({ from: "T <t@example.net>", to, subject, text: "hello", ...(html ? { html } : {}) });
  const key = `raw/t11-${++seq}-${subject}`;
  await ctx.store.put(key, raw, "message/rfc822");
  return (await processRawObject(ctx, key)).emailId;
}

describe("recon ui: GET /mailboxes/:id", () => {
  it("redirects to /login without a session cookie", async () => {
    const app = createApp(makeCtx());
    const res = await app.request("/mailboxes/mb_x", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login");
  });

  it("lists only that mailbox's mail, with a search box and status filter chips", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    const mbx = await claim(app, user, "uiboxview");
    const other = await claim(app, user, "uiboxother");
    const keep = await inject(ctx, "uiboxview@getzoro.com", "t11 keep me");
    await inject(ctx, "uiboxother@getzoro.com", "t11 other box");
    ctx.db.prepare("UPDATE inbound SET processing_status = 'processed' WHERE id = ?").run(keep);

    const res = await app.request(`/mailboxes/${mbx}`, { headers: authed(user) });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("uiboxview@getzoro.com");
    expect(html).toContain("t11 keep me");
    expect(html).not.toContain("t11 other box");
    expect(html).toContain(`href="/messages/${keep}"`);
    expect(html).toMatch(/<input[^>]*name="q"/); // search box
    for (const s of ["unprocessed", "processed", "error", "pending", "skipped"]) {
      expect(html).toContain(`href="/mailboxes/${mbx}?status=${s}"`); // chips
    }
  });

  it("the q search box filters via FTS like the API, and status chips filter", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    const mbx = await claim(app, user, "uiboxfilter");
    const alpha = await inject(ctx, "uiboxfilter@getzoro.com", "t11 alpha unique");
    const beta = await inject(ctx, "uiboxfilter@getzoro.com", "t11 beta unique");
    ctx.db.prepare("UPDATE inbound SET processing_status = 'error', processing_error = 'boom' WHERE id = ?").run(beta);

    const searched = await (await app.request(`/mailboxes/${mbx}?q=alpha`, { headers: authed(user) })).text();
    expect(searched).toContain("t11 alpha unique");
    expect(searched).not.toContain("t11 beta unique");

    const errs = await (await app.request(`/mailboxes/${mbx}?status=error`, { headers: authed(user) })).text();
    expect(errs).toContain("t11 beta unique");
    expect(errs).toContain("badge err");
    expect(errs).not.toContain("t11 alpha unique");

    const ok = await (await app.request(`/mailboxes/${mbx}?status=processed`, { headers: authed(user) })).text();
    expect(ok).not.toContain("t11 beta unique");
  });

  it("a foreign non-admin user's mailbox view is 404; an admin may look", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const carol = await login(app, "carol@example.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const mbx = await claim(app, alice, "uiboxowner");

    expect((await app.request(`/mailboxes/${mbx}`, { headers: authed(carol), redirect: "manual" })).status).toBe(404);
    expect((await app.request(`/mailboxes/${mbx}`, { headers: authed(admin) })).status).toBe(200);
    expect((await app.request("/mailboxes/mb_nope", { headers: authed(alice) })).status).toBe(404);
  });
});

describe("recon ui: GET /messages/:id", () => {
  it("redirects to /login without a session cookie and 404s unknown ids", async () => {
    const app = createApp(makeCtx());
    expect((await app.request("/messages/nope", { redirect: "manual" })).status).toBe(302);
    const user = await login(app, "mazinbot26@gmail.com");
    expect((await app.request("/messages/mb_nope", { headers: authed(user) })).status).toBe(404);
  });

  it("B (non-admin) can't open A's message: 404; A and admin get 200", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const carol = await login(app, "carol@example.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    await claim(app, alice, "uipermsg");
    const id = await inject(ctx, "uipermsg@getzoro.com", "t11 private");

    expect((await app.request(`/messages/${id}`, { headers: authed(alice) })).status).toBe(200);
    expect((await app.request(`/messages/${id}`, { headers: authed(carol) })).status).toBe(404);
    expect((await app.request(`/messages/${id}`, { headers: authed(admin) })).status).toBe(200);
  });

  it("renders the detail page with subject, status and attachments", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "uidetail");
    const id = await inject(ctx, "uidetail@getzoro.com", "t11 detail page");
    ctx.db.prepare("UPDATE inbound SET processing_status = 'error', processing_error = 'boom' WHERE id = ?").run(id);
    ctx.db
      .prepare("INSERT INTO attachments (id, email_id, filename, content_type, disposition, content_id, size, sha256, object_key) VALUES (?,?,?,?,?,?,?,?,?)")
      .run("att_t11", id, "report.pdf", "application/pdf", "attachment", null, 12, "abc123", "raw/att_t11");

    const html = await (await app.request(`/messages/${id}`, { headers: authed(user) })).text();
    expect(html).toContain("t11 detail page");
    expect(html).toContain("badge err"); // processing status badge
    expect(html).toContain("boom");
    expect(html).toContain("report.pdf");
    expect(html).toContain(`href="/v1/messages/${id}/attachments/att_t11"`); // links, not duplicates
  });

  it("shows rule runs from workflow_runs joined via events.email_id", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "uiruns");
    const id = await inject(ctx, "uiruns@getzoro.com", "t11 rule runs");
    const ts = new Date().toISOString();
    ctx.db
      .prepare("INSERT INTO events (id, type, ts, email_id, source, subject, data_json) VALUES (?,?,?,?,?,?,?)")
      .run("ev_t11", "email.received", ts, id, "test", "t11 rule runs", "{}");
    ctx.db
      .prepare("INSERT INTO workflow_runs (workflow, event_id, event_type, action, status, attempts, error, ts) VALUES (?,?,?,?,?,?,?,?)")
      .run("tagger", "ev_t11", "email.received", "tag:t11", "ok", 1, null, ts);

    const html = await (await app.request(`/messages/${id}`, { headers: authed(user) })).text();
    expect(html).toContain("tagger");
    expect(html).toContain("tag:t11");
  });

  it("body HTML is sanitized through src/ui/sanitize.ts: script/style stripped, markup kept", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "uisane");
    const htmlBody = `<p>hello <b>world</b></p><script>alert(1)</script><style>.x{color:red}</style><a href="javascript:alert(1)">bad</a><a href="https://example.com">good</a>`;
    const id = await inject(ctx, "uisane@getzoro.com", "t11 sanitized", htmlBody);

    const res = await app.request(`/messages/${id}`, { headers: authed(user) });
    expect(res.status).toBe(200);
    const page = await res.text();
    const body = /<div class="mailbody">([\s\S]*?)<\/div>/.exec(page)?.[1] ?? "";
    expect(body).toContain("<p>hello <b>world</b></p>");
    expect(body).not.toContain("<script"); // script tags never survive as markup
    expect(body).not.toContain("<style");
    expect(body).toContain(`href="https://example.com"`); // safe scheme kept
    expect(body).toContain("alert(1)"); // script text flows through escaped, harmless
    expect(body).not.toMatch(/<script/i);
  });
});

// Mailbox/message views against the postgres adapter (recon P9): the list runs
// through repos/messages (pg branch: search_tsv @@ websearch_to_tsquery),
// insertion-order tie-breaks on created_at, detail on repos.getMessage.
describe("recon ui messages on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("lists pg mail, filters by pg full-text q and status chips, unread-first", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const pgui = await login(app, "mazinbot26@gmail.com");
    const mbx = await claim(app, pgui, "pguimsgA");

    const alpha = await inject(ctx, "pguimsga@getzoro.com", "pg t11 zebra uniquely");
    const beta = await inject(ctx, "pguimsga@getzoro.com", "pg t11 plain");
    await db.one("UPDATE inbound SET processing_status = $1, read_at = now() WHERE id = $2", ["processed", alpha]);

    const listRes = await app.request(`/mailboxes/${mbx}`, { headers: authed(pgui) });
    expect(listRes.status).toBe(200);
    const list = await listRes.text();
    expect(list).toContain("pg t11 zebra uniquely");
    expect(list).toContain("pg t11 plain");

    // full-text search through the pg tsvector branch
    const searchRes = await app.request(`/mailboxes/${mbx}?q=zebra`, { headers: authed(pgui) });
    const searched = await searchRes.text();
    expect(searched).toContain("pg t11 zebra uniquely");
    expect(searched).not.toContain("pg t11 plain");

    // status chip filter (processed row was marked read -> unread-first no longer applies to it)
    const statusRes = await app.request(`/mailboxes/${mbx}?status=processed`, { headers: authed(pgui) });
    const statusHtml = await statusRes.text();
    expect(statusHtml).toContain("pg t11 zebra uniquely");
    expect(statusHtml).not.toContain("pg t11 plain");

    // scope: a foreign principal gets 404, the owner's id is accepted
    const carol = await login(app, "carol@example.com");
    expect((await app.request(`/mailboxes/${mbx}`, { headers: authed(carol) })).status).toBe(404);

    void beta;
  });

  it.skipIf(!PG_URL)("renders the pg message detail, raw view and thread view; foreign principal 404s", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    const pgui = await login(app, "mazinbot26@gmail.com");

    const id = await inject(ctx, "pguimsga@getzoro.com", "pg t11 detail view");

    const detailRes = await app.request(`/messages/${id}`, { headers: authed(pgui) });
    expect(detailRes.status).toBe(200);
    const detail = await detailRes.text();
    expect(detail).toContain("pg t11 detail view");
    expect(detail).toContain("t@example.net"); // parsed From header

    const rawRes = await app.request(`/messages/${id}/raw`, { headers: authed(pgui) });
    expect(rawRes.status).toBe(200);
    expect(await rawRes.text()).toContain("Subject: pg t11 detail view");

    const threadRes = await app.request(`/messages/${id}/thread`, { headers: authed(pgui) });
    expect(threadRes.status).toBe(200);
    const threadHtml = await threadRes.text();
    expect(threadHtml).toContain("pg t11 detail view");
    expect(threadHtml).toContain("Thread"); // thread header chrome

    const carol = await login(app, "carol@example.com");
    expect((await app.request(`/messages/${id}`, { headers: authed(carol) })).status).toBe(404);
  });
});

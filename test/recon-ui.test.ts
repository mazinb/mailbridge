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

// T09 — recon UI: GET /login, GET / dashboard (cookie-gated), header actions.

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
  allowed_signups: [mazinbot26@gmail.com, mazin.biviji1@gmail.com]
  admins: [mazin.biviji1@gmail.com]
`,
    { MAILBRIDGE_KEY_DEV: "dev-secret-value", ...env },
  );
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-ui-")), "http://mb.test", "file-secret"),
    sender: new LogSender(),
    bus: new EventBus(),
    env: { MAILBRIDGE_KEY_DEV: "dev-secret-value", ...env },
    fetch,
    log: () => {},
  };
  return ctx;
}

const json = async (res: Response): Promise<Record<string, unknown>> => (await res.json()) as Record<string, unknown>;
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

async function inject(ctx: Ctx, to: string, subject: string): Promise<string> {
  const raw = await buildMime({ from: "T <t@example.net>", to, subject, text: "hello" });
  await ctx.store.put(`raw/${subject}`, raw, "message/rfc822");
  return (await processRawObject(ctx, `raw/${subject}`)).emailId;
}

const setStatus = (ctx: Ctx, id: string, status: string, error?: string) =>
  ctx.db.prepare("UPDATE inbound SET processing_status = ?, processing_error = ? WHERE id = ?").run(status, error ?? null, id);

describe("recon ui: GET /login", () => {
  it("renders the email form posting to /auth/magic-link", async () => {
    const app = createApp(makeCtx());
    const res = await app.request("/login");
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('action="/auth/magic-link"');
    expect(html).toContain('name="email"');
    expect(html).toContain("htmx.min.js");
  });

  it("form post (urlencoded, browser accept) lands on the check-your-inbox page and creates a token", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const res = await app.request("/auth/magic-link", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html" },
      body: "email=mazinbot26%40gmail.com",
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/html");
    expect(await res.text()).toContain("Check your inbox");
    const row = ctx.db.prepare("SELECT email FROM login_tokens WHERE email = ?").get("mazinbot26@gmail.com") as { email: string };
    expect(row.email).toBe("mazinbot26@gmail.com");
  });

  it("form post for an address outside allowed_signups still shows the page (no enumeration)", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const res = await app.request("/auth/magic-link", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "text/html" },
      body: "email=stranger%40example.net",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("Check your inbox");
    const row = ctx.db.prepare("SELECT email FROM login_tokens WHERE email = ?").get("stranger@example.net");
    expect(row).toBeUndefined();
  });
});

describe("recon ui: GET / dashboard", () => {
  it("redirects to /login without a session cookie", async () => {
    const app = createApp(makeCtx());
    const res = await app.request("/", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login");
  });

  it("renders the three tiles with the user's numbers and recent mail, scoped", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");

    const claim = await app.request("/v1/mailboxes", {
      method: "POST",
      headers: { "content-type": "application/json", ...authed(alice) },
      body: '{"local_part":"uibboxa"}',
    });
    expect(claim.status).toBe(201);
    const { id: boxA } = (await json(claim)) as { id: string };

    const mProcessed = await inject(ctx, "uibboxa@getzoro.com", "ui processed one");
    await inject(ctx, "uibboxa@getzoro.com", "ui unprocessed one");
    const mError = await inject(ctx, "uibboxa@getzoro.com", "ui error one");
    setStatus(ctx, mProcessed, "processed");
    setStatus(ctx, mError, "error", "HTTP 500");
    const otherBox = await inject(ctx, "nomansbox@getzoro.com", "ui unclaimed stray");

    const res = await app.request("/", { headers: authed(alice), redirect: "manual" });
    expect(res.status).toBe(200);
    const html = await res.text();
    for (const label of ["Processed", "Errors", "Unprocessed"]) expect(html).toContain(label);
    expect(html).toMatch(/data-status="processed" data-count="1"/);
    expect(html).toMatch(/data-status="error" data-count="1"/);
    expect(html).toMatch(/data-status="unprocessed" data-count="1"/);
    expect(html).toContain("ui processed one");
    expect(html).toContain("ui error one");
    expect(html).not.toContain("ui unclaimed stray"); // other box, no session sees it? (unclaimed -> not in user scope)
    expect(html).toContain('action="/auth/logout"');
    expect(html).toContain('name="mailbox"');
    expect(html).toContain("uibboxa@getzoro.com");
    expect(html).toContain("/ui/static/htmx.min.js"); // shared vendored asset
    void otherBox;
    void boxA;
  });

  it("recent list caps at 10 and honors the mailbox switcher filter", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const claim = (await json(
      await app.request("/v1/mailboxes", { method: "POST", headers: { "content-type": "application/json", ...authed(alice) }, body: '{"local_part":"uipagebox"}' }),
    )) as { id: string };
    for (let i = 0; i < 12; i++) await inject(ctx, "uipagebox@getzoro.com", `ui bulk ${i}`);

    const all = await app.request("/", { headers: authed(alice) });
    const allHtml = await all.text();
    expect(allHtml.match(/ui bulk \d+/g)?.length).toBe(10);

    const filtered = await app.request(`/?mailbox=${claim.id}`, { headers: authed(alice) });
    expect(filtered.status).toBe(200);
    expect(await filtered.text()).toMatch(/data-status="unprocessed" data-count="12"/);
  });

  it("admin sees the global view plus the unclaimed line", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    await inject(ctx, "nomansbox@getzoro.com", "ui admin stray");
    const res = await app.request("/", { headers: authed(admin) });
    const html = await res.text();
    expect(html).toMatch(/data-status="unprocessed" data-count="1"/);
    expect(html).toContain("unclaimed");
  });

  it("htmx swap requests get only the main fragment", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const res = await app.request("/", { headers: { ...authed(alice), "hx-request": "true" } });
    const html = await res.text();
    expect(html.trimStart().startsWith("<main")).toBe(true);
    expect(html).not.toContain("<html");
  });
});

describe("recon ui: sign-out round trip", () => {
  it("logout from the browser form redirects to /login and the session stops working", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    expect((await app.request("/", { headers: authed(alice), redirect: "manual" })).status).toBe(200);

    const out = await app.request("/auth/logout", {
      method: "POST",
      headers: { accept: "text/html", ...authed(alice) },
      redirect: "manual",
    });
    expect(out.status).toBe(302);
    expect(out.headers.get("location")).toBe("/login");
    expect((await app.request("/", { headers: authed(alice), redirect: "manual" })).status).toBe(302);
  });
});

// Dashboard against the postgres adapter (recon P9): tiles, recent list and the
// admin unclaimed link are computed by the stats repository over ctx.dbx.
describe("recon dashboard on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("renders tiles, the recent list and the admin unclaimed switcher entry from pg rows", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const bob = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");

    const claimRes = await app.request("/v1/mailboxes", {
      method: "POST",
      headers: { "content-type": "application/json", ...authed(bob) },
      body: JSON.stringify({ local_part: "pgdashA" }),
    });
    expect(claimRes.status).toBe(201);

    const a = await inject(ctx, "pgdashA@getzoro.com", "pg dashboard alpha");
    const b = await inject(ctx, "pgdashboardB@getzoro.com", "pg dashboard unlinked");
    await db.one("UPDATE inbound SET processing_status = $1 WHERE id = $2", ["processed", a]);
    await db.one("UPDATE inbound SET processing_status = $1 WHERE id = $2", ["error", b]);

    // user view: own tile numbers (the errored row is unlinked -> not in user scope), recent list, no unclaimed entry
    const userRes = await app.request("/", { headers: authed(bob) });
    const userHtml = await userRes.text();
    expect(userHtml).toContain('data-status="processed" data-count="1"');
    expect(userHtml).toContain('data-status="error" data-count="0"');
    expect(userHtml).toContain('data-status="unprocessed" data-count="0"');
    expect(userHtml).toContain("pg dashboard alpha");
    expect(userHtml).not.toContain("Unclaimed");
    expect(userHtml).toContain("pgdasha@getzoro.com");

    // mailbox focus through the ?mailbox= param narrows the tiles to that mailbox
    const mbx = await db.one("SELECT id FROM mailboxes WHERE address = $1", ["pgdasha@getzoro.com"]);
    const focusedRes = await app.request(`/?mailbox=${mbx!.id}`, { headers: authed(bob) });
    const focused = await focusedRes.text();
    expect(focused).toContain('data-status="error" data-count="0"'); // the error row belongs to the unlinked message
    expect(focused).toContain("pg dashboard alpha");

    // admin view: global tiles plus the Unclaimed switcher entry with a count and the owner lens
    const adminRes = await app.request("/", { headers: authed(admin) });
    const adminHtml = await adminRes.text();
    expect(adminHtml).toContain('data-status="error" data-count="1"');
    expect(adminHtml).toContain("Unclaimed");
    expect(adminHtml).toMatch(/<strong>1<\/strong> unclaimed</);
    expect(adminHtml).toContain("pgdasha@getzoro.com");
    expect(adminHtml).toContain("mazinbot26@gmail.com"); // owner email in the switcher
  });
});

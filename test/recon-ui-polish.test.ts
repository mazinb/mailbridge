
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

// feat/recon-ui — logged-in shell, admin lenses (all mailboxes, unclaimed),
// raw view and thread view. Scoping stays owner-or-admin, else 404.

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
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-uipolish-")), "http://mb.test", "file-secret"),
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
  return ((await res.json()) as { id: string }).id;
}

let seq = 0;
async function inject(ctx: Ctx, to: string, subject: string): Promise<string> {
  const raw = await buildMime({ from: "Sender <s@example.net>", to, subject, text: "hello polish" });
  const key = `raw/polish-${++seq}`;
  await ctx.store.put(key, raw, "message/rfc822");
  return (await processRawObject(ctx, key)).emailId;
}

describe("recon ui polish: logged out", () => {
  it("login page has no app navigation or sign-out", async () => {
    const res = await createApp(makeCtx()).request("/login");
    const html = await res.text();
    expect(res.status).toBe(200);
    expect(html).toContain('action="/auth/magic-link"');
    expect(html).not.toContain('action="/auth/logout"');
    expect(html).not.toContain('class="tabs"');
  });

  it("a logged-in visitor opening /login goes to the dashboard", async () => {
    const app = createApp(makeCtx());
    const u = await login(app, "mazinbot26@gmail.com");
    const res = await app.request("/login", { headers: authed(u), redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/");
  });

  it("raw and thread views redirect to /login when logged out", async () => {
    const app = createApp(makeCtx());
    for (const path of ["/messages/x/raw", "/messages/x/thread"]) {
      const res = await app.request(path, { redirect: "manual" });
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toBe("/login");
    }
  });
});

describe("recon ui polish: admin lenses", () => {
  it("admin switcher lists other users' mailboxes and the unclaimed bucket; users don't get unclaimed", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const bot = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    await claim(app, bot, "polishbot");
    await inject(ctx, "polishbot@getzoro.com", "polish bot mail");
    await inject(ctx, "polish-stray@getzoro.com", "polish stray unclaimed");

    const a = await (await app.request("/", { headers: authed(admin) })).text();
    expect(a).toContain("polishbot@getzoro.com");
    expect(a).toContain('value="unclaimed"');
    expect(a).toContain("polish stray unclaimed");

    const u = await (await app.request("/?mailbox=unclaimed", { headers: authed(admin) })).text();
    expect(u).toContain("polish stray unclaimed");
    expect(u).not.toContain("polish bot mail");

    const b = await (await app.request("/", { headers: authed(bot) })).text();
    expect(b).not.toContain('value="unclaimed"');
    expect(b).not.toContain("polish stray unclaimed");
    const b2 = await (await app.request("/?mailbox=unclaimed", { headers: authed(bot) })).text();
    expect(b2).not.toContain("polish stray unclaimed");
  });
});

describe("recon ui polish: raw + threads", () => {
  it("raw view shows the escaped source to the owner and admin, 404 to others", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const bot = await login(app, "mazinbot26@gmail.com");
    const carol = await login(app, "carol@example.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    await claim(app, bot, "polishraw");
    const id = await inject(ctx, "polishraw@getzoro.com", "polish raw subject");

    const res = await app.request(`/messages/${id}/raw`, { headers: authed(bot) });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Subject: polish raw subject");
    expect(html).toContain(`href="/v1/messages/${id}/raw"`);
    expect((await app.request(`/messages/${id}/raw`, { headers: authed(admin) })).status).toBe(200);
    expect((await app.request(`/messages/${id}/raw`, { headers: authed(carol) })).status).toBe(404);
  });

  it("thread view groups replies, scoped; mailbox Threads toggle lists threads", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const bot = await login(app, "mazinbot26@gmail.com");
    const carol = await login(app, "carol@example.com");
    const mbx = await claim(app, bot, "polishthread");
    const first = await inject(ctx, "polishthread@getzoro.com", "polish thread topic");
    await inject(ctx, "polishthread@getzoro.com", "Re: polish thread topic");

    const res = await app.request(`/messages/${first}/thread`, { headers: authed(bot) });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("2 messages in this thread");
    expect(html).toContain("polish thread topic");
    expect((await app.request(`/messages/${first}/thread`, { headers: authed(carol) })).status).toBe(404);

    const list = await (await app.request(`/mailboxes/${mbx}?view=threads`, { headers: authed(bot) })).text();
    expect(list).toContain(`href="/messages/`);
    expect(list).toContain("/thread\"");
    expect(list).toContain("polish thread topic");
    expect((await app.request(`/mailboxes/${mbx}?view=threads`, { headers: authed(carol) })).status).toBe(404);
  });
});

// Admin lenses against the postgres adapter (recon P9): the switcher comes from
// the mailbox repository on ctx.dbx, the unclaimed lens from the stats repo.
describe("recon ui polish on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("admin switcher lists every pg mailbox with owners + the unclaimed lens; users only their own", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const pgpol = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    await claim(app, pgpol, "pgpolishA");
    await inject(ctx, "pgpolishB@getzoro.com", "pg polish unlinked");

    const adminRes = await app.request("/", { headers: authed(admin) });
    const adminHtml = await adminRes.text();
    expect(adminHtml).toContain("pgpolisha@getzoro.com");
    expect(adminHtml).toContain("mazinbot26@gmail.com"); // owner lens
    expect(adminHtml).toContain("Unclaimed");
    expect(adminHtml).toMatch(/<strong>1<\/strong> unclaimed</);

    const unclaimedRes = await app.request("/?mailbox=unclaimed", { headers: authed(admin) });
    const unclaimedHtml = await unclaimedRes.text();
    expect(unclaimedRes.status).toBe(200);
    expect(unclaimedHtml).toContain("pg polish unlinked");
    expect(unclaimedHtml).not.toContain("Unclaimed</span>"); // already inside the lens

    const userRes = await app.request("/", { headers: authed(pgpol) });
    const userHtml = await userRes.text();
    expect(userHtml).toContain("pgpolisha@getzoro.com");
    expect(userHtml).not.toContain("mailbox=unclaimed"); // the lens link is admin-only
    expect(userHtml).not.toContain("Unclaimed");
  });
});


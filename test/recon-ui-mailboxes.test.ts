import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { EventBus } from "../src/events/bus.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { SESSION_COOKIE } from "../src/recon/principal.js";
import { PG_URL, pgStore, resetMailboxes, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

// T10 — recon UI claim screen: GET /mailboxes, form claim POST, htmx live
// availability, release-with-confirm, CSRF-protected POSTs.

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
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-uibox-")), "http://mb.test", "file-secret"),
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

const form = (fields: Record<string, string>, cookie?: string): RequestInit => ({
    method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded", ...(cookie ? authed(cookie) : {}) },
  body: new URLSearchParams(fields).toString(),
});

/** Pull the CSRF token out of a rendered /mailboxes page. */
const csrfOf = (html: string): string => /name="csrf" value="([^"]+)"/.exec(html)?.[1] ?? "";

async function claimViaApi(app: ReturnType<typeof createApp>, cookie: string, localPart: string): Promise<string> {
  const res = await app.request("/v1/mailboxes", {
    method: "POST",
    headers: { "content-type": "application/json", ...authed(cookie) },
    body: JSON.stringify({ local_part: localPart }),
  });
  expect(res.status).toBe(201);
    const { id } = (await json(res)) as { id: string };
  return id;
}

describe("recon ui: GET /mailboxes", () => {
  it("redirects to /login without a session cookie", async () => {
    const app = createApp(makeCtx());
    const res = await app.request("/mailboxes", { redirect: "manual" });
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe("/login");
  });

  it("renders my mailboxes, the claim form with live htmx availability, and per-row release buttons", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const id = await claimViaApi(app, alice, "uiboxpage");

    const res = await app.request("/mailboxes", { headers: authed(alice) });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("uiboxpage@getzoro.com");
    expect(html).toContain(`action="/mailboxes/${id}/release"`);
    expect(html).toContain("confirm("); // release asks for confirmation
    expect(html).toContain('action="/mailboxes"'); // claim form
    expect(html).toContain('name="local_part"');
    expect(html).toContain('hx-get="/v1/mailboxes/availability"'); // live availability
    expect(html).toMatch(/name="csrf" value="[0-9a-f]{64}"/);
    expect(html).toContain("/ui/static/htmx.min.js");
  });

  it("never shows another user's mailboxes", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const bob = await login(app, "mazin.biviji1@gmail.com");
    await claimViaApi(app, alice, "uiboxalice");

    // bob is the admin: sees other users' mailboxes in the admin section.
    const html = await (await app.request("/mailboxes", { headers: authed(bob) })).text();
    expect(html).toContain("uiboxalice@getzoro.com");
    expect(html).toContain("Other users");
    // a normal user never sees another user's mailboxes
    await claimViaApi(app, bob, "uiboxbob");
    const aliceHtml = await (await app.request("/mailboxes", { headers: authed(alice) })).text();
    expect(aliceHtml).not.toContain("uiboxbob@getzoro.com");
    expect(aliceHtml).not.toContain("Other users");
  });
});

describe("recon ui: claim form POST /mailboxes", () => {
  it("claims with a valid CSRF token and shows the new address", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const pageHtml = await (await app.request("/mailboxes", { headers: authed(alice) })).text();

    const res = await app.request("/mailboxes", form({ csrf: csrfOf(pageHtml), local_part: "uiformclaim" }, alice));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Claimed uiformclaim@getzoro.com");
    const row = ctx.db.prepare("SELECT user_id, released_at FROM mailboxes WHERE address = ?").get("uiformclaim@getzoro.com") as
      | { user_id: string; released_at: string | null }
      | undefined;
    expect(row?.released_at).toBeNull();
    expect(row?.user_id).toBeTruthy();
  });

  it("lower-cases and trims input like the API", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const pageHtml = await (await app.request("/mailboxes", { headers: authed(alice) })).text();
    const res = await app.request("/mailboxes", form({ csrf: csrfOf(pageHtml), local_part: "  UiMixedCase  " }, alice));
    const html = await res.text();
    expect(html).toContain("Claimed uimixedcase@getzoro.com");
  });

  it("a taken name re-renders the page with the taken error", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const bob = await login(app, "mazin.biviji1@gmail.com");
    await claimViaApi(app, alice, "uiboxtaken");

    const pageHtml = await (await app.request("/mailboxes", { headers: authed(bob) })).text();
    const res = await app.request("/mailboxes", form({ csrf: csrfOf(pageHtml), local_part: "uiboxtaken" }, bob));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("already claimed");
    expect(html).toContain("flash-err");
  });

  it("validation and reserved names surface as inline errors", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const pageHtml = await (await app.request("/mailboxes", { headers: authed(alice) })).text();
    const csrf = csrfOf(pageHtml);

    const bad = await app.request("/mailboxes", form({ csrf, local_part: "ab" }, alice));
    expect(await bad.text()).toContain("invalid_local_part");

    const reserved = await app.request("/mailboxes", form({ csrf, local_part: "Admin" }, alice));
    expect(await reserved.text()).toContain("reserved_local_part");
  });

  it("a missing CSRF token is a 403", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const res = await app.request("/mailboxes", form({ local_part: "nocsrf" }, alice));
    expect(res.status).toBe(403);
  });

  it("a wrong or foreign-session CSRF token is a 403", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const bob = await login(app, "mazin.biviji1@gmail.com");
    const alicePage = await (await app.request("/mailboxes", { headers: authed(alice) })).text();

    const wrong = await app.request("/mailboxes", form({ csrf: "deadbeef".repeat(8), local_part: "x" }, alice));
    expect(wrong.status).toBe(403);

    // Alice's token does not authorize Bob's POST: tokens are bound to the session.
    const foreign = await app.request("/mailboxes", form({ csrf: csrfOf(alicePage), local_part: "x" }, bob));
    expect(foreign.status).toBe(403);
  });
});

describe("recon ui: release POST /mailboxes/:id/release", () => {
  it("releases with confirm + CSRF, then the row is released and gone from the list", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const id = await claimViaApi(app, alice, "uiboxrelease");
    const pageHtml = await (await app.request("/mailboxes", { headers: authed(alice) })).text();

    const res = await app.request(`/mailboxes/${id}/release`, form({ csrf: csrfOf(pageHtml) }, alice));
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain("Released uiboxrelease@getzoro.com");
    const row = ctx.db.prepare("SELECT released_at FROM mailboxes WHERE id = ?").get(id) as { released_at: string | null };
    expect(row.released_at).not.toBeNull();
    expect(html).not.toMatch(/<strong>uiboxrelease@getzoro\.com<\/strong>/);
  });

  it("release without CSRF is 403; an admin may release another user's mailbox", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const foreignId = await claimViaApi(app, alice, "uiboxforeign");
    const adminPage = await (await app.request("/mailboxes", { headers: authed(admin) })).text();

    const noCsrf = await app.request(`/mailboxes/${foreignId}/release`, form({}, alice));
    expect(noCsrf.status).toBe(403);

    const foreign = await app.request(`/mailboxes/${foreignId}/release`, form({ csrf: csrfOf(adminPage) }, admin));
    expect(foreign.status).toBe(200);
    const row = ctx.db.prepare("SELECT released_at FROM mailboxes WHERE id = ?").get(foreignId) as { released_at: string | null };
    expect(row.released_at).not.toBeNull();
  });

  it("an unknown mailbox id is 404", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const pageHtml = await (await app.request("/mailboxes", { headers: authed(alice) })).text();
    const res = await app.request("/mailboxes/mbx_nope/release", form({ csrf: csrfOf(pageHtml) }, alice));
    expect(res.status).toBe(404);
  });
});

// Claim screen against the postgres adapter (recon P9): the mine/others lists
// and the release round-trip run on the mailbox repository over ctx.dbx.
describe("recon ui claim screen on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("lists pg mailboxes with owner lens and releases through the CSRF form against pg", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const bob = await login(app, "mazinbot26@gmail.com");
    const id = await claimViaApi(app, bob, "pguiboxA");

    // owner list: the claimed pg mailbox with its (empty) message count + release form
    const bobRes = await app.request("/mailboxes", { headers: authed(bob) });
    const bobHtml = await bobRes.text();
    expect(bobHtml).toContain("pguiboxa@getzoro.com");
    expect(bobHtml).toContain(`/mailboxes/${id}/release`);
    expect(csrfOf(bobHtml)).toBeTruthy();

    // admin lens: another user's mailbox shows up with the owner email
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const adminRes = await app.request("/mailboxes", { headers: authed(admin) });
    const adminHtml = await adminRes.text();
    expect(adminHtml).toContain("pguiboxa@getzoro.com");
    expect(adminHtml).toContain("mazinbot26@gmail.com");

    // release via the CSRF form, then the mailbox leaves the active lists
    const rel = await app.request(`/mailboxes/${id}/release`, form({ csrf: csrfOf(bobHtml) }, bob));
    expect(rel.status).toBe(200);
    expect(await rel.text()).toContain("Released");
    const row = await db.one("SELECT released_at FROM mailboxes WHERE id = $1", [id]);
    expect(row?.released_at != null).toBe(true);
    const afterRes = await app.request("/mailboxes", { headers: authed(bob) });
    const afterHtml = await afterRes.text();
    expect(afterHtml).not.toContain(`/mailboxes/${id}/release`);
  });
});

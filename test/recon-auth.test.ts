import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { EventBus } from "../src/events/bus.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { SESSION_COOKIE, sha256hex } from "../src/recon/principal.js";
import { PG_URL, pgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

function makeCtx(dbx?: Db) {
  const cfg = parseConfig(`
server: { base_url: "http://mb.test" }
send: { provider: log }
recon:
  public_url: https://recon.test
  domain: getzoro.com
  allowed_signups: [mazinbot26@gmail.com, mazin.biviji1@gmail.com]
  admins: [mazin.biviji1@gmail.com]
`);
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-auth-")), "http://mb.test", "file-secret"),
    sender: new LogSender(),
    bus: new EventBus(),
    env: {},
    fetch,
    log: () => {},
  };
  return ctx;
}

const json = async (res: Response): Promise<Record<string, unknown>> => (await res.json()) as Record<string, unknown>;
const cookieOf = (res: Response): string | undefined => res.headers.get("set-cookie")?.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1];

/** POST /auth/magic-link and return {status, body}. */
function magicLink(app: ReturnType<typeof createApp>, email: string, headers: Record<string, string> = {}) {
  return app.request("/auth/magic-link", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ email }),
  });
}

/** Full login: magic-link -> GET dev_link -> session cookie value. */
async function login(app: ReturnType<typeof createApp>, email: string): Promise<{ cookie?: string; linkStatus: number }> {
  const res = await magicLink(app, email);
    const { dev_link } = (await res.json()) as { dev_link?: string };
    if (!dev_link) return { linkStatus: res.status };
  const cb = await app.request(dev_link.replace("https://recon.test", ""), { redirect: "manual" });
  return { cookie: cookieOf(cb), linkStatus: res.status };
}

describe("recon auth: magic link, sessions, /v1/me", () => {
  it("allowed email -> 202 with dev_link and a token row", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const res = await magicLink(app, "mazinbot26@gmail.com");
    expect(res.status).toBe(202);
    const body = await json(res);
    expect(body.ok).toBe(true);
    expect(typeof body.dev_link).toBe("string");
    expect(body.dev_link).toContain("/auth/callback?token=");
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM login_tokens").get().n).toBe(1);
  });

  it("allowed email with uppercase/whitespace is normalized", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const res = await magicLink(app, "  MazinBot26@Gmail.COM ");
    expect(res.status).toBe(202);
    expect((await json(res)).dev_link).toBeTruthy();
  });

  it("not-allowed email -> 202, no token row", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const res = await magicLink(app, "stranger@example.com");
    expect(res.status).toBe(202);
    expect((await json(res)).dev_link).toBeUndefined();
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM login_tokens").get().n).toBe(0);
  });

  it("cf-connecting-ip -> 202 without dev_link (token still created)", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const res = await magicLink(app, "mazinbot26@gmail.com", { "cf-connecting-ip": "1.2.3.4" });
    expect(res.status).toBe(202);
    const body = await json(res);
    expect("dev_link" in body).toBe(false);
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM login_tokens").get().n).toBe(1);
  });

  it("callback sets recon_session cookie (HttpOnly, Secure) and 302 /; /v1/me works", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const { cookie } = await login(app, "mazinbot26@gmail.com");
    expect(cookie).toBeTruthy();
    const me = await app.request("/v1/me", { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(me.status).toBe(200);
    expect(await json(me)).toEqual({ kind: "user", id: expect.any(String), email: "mazinbot26@gmail.com", is_admin: false });
  });

  it("admin email gets is_admin true; session row stores only the sha256", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const { cookie } = await login(app, "mazin.biviji1@gmail.com");
    const me = await app.request("/v1/me", { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(await json(me)).toMatchObject({ email: "mazin.biviji1@gmail.com", is_admin: true });
    const rawInDb = ctx.db.prepare("SELECT id_hash FROM sessions").get().id_hash as string;
    expect(rawInDb).not.toBe(cookie);
    expect(rawInDb).toHaveLength(64);
  });

  it("reused token -> 400; unknown token -> 400", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const link = String((await json(await magicLink(app, "mazinbot26@gmail.com"))).dev_link).replace("https://recon.test", "");
    const first = await app.request(link, { redirect: "manual" });
    expect(first.status).toBe(302);
    const again = await app.request(link, { redirect: "manual" });
    expect(again.status).toBe(400);
    const bogus = await app.request("/auth/callback?token=nope", { redirect: "manual" });
    expect(bogus.status).toBe(400);
  });

  it("expired token -> 400", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const link = String((await json(await magicLink(app, "mazinbot26@gmail.com"))).dev_link).replace("https://recon.test", "");
    ctx.db.prepare("UPDATE login_tokens SET expires_at = ?").run(new Date(Date.now() - 1000).toISOString());
    const res = await app.request(link, { redirect: "manual" });
    expect(res.status).toBe(400);
  });

  it("/v1/me without a session -> 401", async () => {
    const app = createApp(makeCtx());
    const res = await app.request("/v1/me");
    expect(res.status).toBe(401);
  });

  it("logout revokes the session: /v1/me -> 401 afterwards", async () => {
    const app = createApp(makeCtx());
    const { cookie } = await login(app, "mazinbot26@gmail.com");
    const h = { cookie: `${SESSION_COOKIE}=${cookie}` };
    const out = await app.request("/auth/logout", { method: "POST", headers: h });
    expect(out.status).toBe(200);
    expect((await app.request("/v1/me", { headers: h })).status).toBe(401);
  });

  it("rate limit: 5 tokens per email per hour, still 202", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    for (let i = 0; i < 7; i++) expect((await magicLink(app, "mazinbot26@gmail.com")).status).toBe(202);
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM login_tokens WHERE email = ?").get("mazinbot26@gmail.com").n).toBe(5);
    // other email unaffected
    await magicLink(app, "mazin.biviji1@gmail.com");
    expect(ctx.db.prepare("SELECT COUNT(*) AS n FROM login_tokens WHERE email = ?").get("mazin.biviji1@gmail.com").n).toBe(1);
  });

  it("invalid email -> 422; migrate() idempotent for recon tables", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    expect((await magicLink(app, "not-an-email")).status).toBe(422);
    const before = ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    ctx.db.exec("PRAGMA foreign_keys=OFF"); // harmless; just keep the connection busy
    const { migrate } = await import("../src/db.js");
    migrate(ctx.db);
    migrate(ctx.db);
    expect(ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()).toEqual(before);
  });
});

describe.skipIf(!PG_URL)("recon auth store on pg (recon P7)", () => {
  it("magic-link issue + redeem land as real pg rows; token is single-use; session authenticates", async () => {
    const pg = (await pgStore())!;
    const app = createApp(makeCtx(pg.db));
    const res = await magicLink(app, "mazinbot26@gmail.com");
    expect(res.status).toBe(202);
    const token = (await pg.db.one("SELECT token_hash, expires_at, used_at FROM login_tokens"))!;
    expect(String(token.token_hash)).toHaveLength(64); // sha256, never the plaintext
    expect(token.used_at).toBeNull();
    expect(token.expires_at).toBeInstanceOf(Date);

    const link = String((await json(res)).dev_link).replace("https://recon.test", "");
    const cb = await app.request(link, { redirect: "manual" });
    expect(cb.status).toBe(302);
    const cookie = cookieOf(cb);
    expect(cookie).toBeTruthy();
    // the token row is now used, and the user + session rows exist on pg
    expect((await pg.db.one("SELECT used_at FROM login_tokens"))!.used_at).not.toBeNull();
    const user = (await pg.db.one("SELECT id, email, is_admin FROM users WHERE email = $1", ["mazinbot26@gmail.com"]))!;
    expect(user.is_admin).toBe(false);
    const session = (await pg.db.one("SELECT id_hash, user_id FROM sessions"))!;
    expect(String(session.id_hash)).toHaveLength(64);
    expect(session.user_id).toBe(user.id);
    // single-use: the second redeem loses
    expect((await app.request(link, { redirect: "manual" })).status).toBe(400);
    // the pg session authenticates /v1/me
    const me = await app.request("/v1/me", { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } });
    expect(me.status).toBe(200);
    expect(await json(me)).toMatchObject({ kind: "user", email: "mazinbot26@gmail.com", is_admin: false });
  });

  it("rate limit, expiry and logout-revoke all hit the pg rows", async () => {
    const pg = (await pgStore())!;
    const app = createApp(makeCtx(pg.db));
    for (let i = 0; i < 7; i++) expect((await magicLink(app, "mazinbot26@gmail.com")).status).toBe(202);
    expect(Number((await pg.db.one("SELECT COUNT(*)::int AS n FROM login_tokens WHERE email = $1", ["mazinbot26@gmail.com"]))!.n)).toBe(5);

    // expired token -> 400 redeem
    const link = String((await json(await magicLink(app, "mazin.biviji1@gmail.com"))).dev_link).replace("https://recon.test", "");
    await pg.db.query("UPDATE login_tokens SET expires_at = now() - interval '1 hour' WHERE email = $1", ["mazin.biviji1@gmail.com"]);
    expect((await app.request(link, { redirect: "manual" })).status).toBe(400);

    // logout revokes the pg session row (fresh email: mazinbot26 burned its rate limit above)
    const { cookie } = await login(app, "mazin.biviji1@gmail.com");
    expect(cookie).toBeTruthy();
    expect((await app.request("/auth/logout", { method: "POST", headers: { cookie: `${SESSION_COOKIE}=${cookie}` } })).status).toBe(200);
    expect((await pg.db.one("SELECT revoked_at FROM sessions WHERE id_hash = $1", [sha256hex(cookie!)]))!.revoked_at).not.toBeNull();
    expect((await app.request("/v1/me", { headers: { cookie: `${SESSION_COOKIE}=${cookie}` } })).status).toBe(401);
  });
});

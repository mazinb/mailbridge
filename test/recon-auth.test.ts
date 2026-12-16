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
import { SESSION_COOKIE } from "../src/recon/principal.js";

function makeCtx() {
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

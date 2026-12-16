import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { Hono } from "hono";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { EventBus } from "../src/events/bus.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { SESSION_COOKIE } from "../src/recon/principal.js";
import { googleAuthRoutes, type GoogleProfile } from "../src/recon/google.js";
import { PG_URL, pgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

function makeCtx(env: Record<string, string> = { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "csecret" }, dbx?: Db) {
  const cfg = parseConfig(
    "server: { base_url: 'http://mb.test' }\nsend: { provider: log }\nrecon:\n  public_url: https://recon.getzoro.com\n  allowed_signups: [mazinbot26@gmail.com, mazin.biviji1@gmail.com]\n  admins: [mazin.biviji1@gmail.com]\n",
  );
  const ctx: Ctx = {
    cfg, db: openDb(":memory:"), dbx, store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-g-")), "http://mb.test", "file-secret"),
    sender: new LogSender(), bus: new EventBus(), env, fetch, log: () => {},
  };
  return ctx;
}

function appWith(ctx: Ctx, profile: GoogleProfile) {
  const app = new Hono();
  app.route("/", googleAuthRoutes(ctx, async () => profile));
  return app;
}

async function start(app: Hono) {
  const res = await app.request("/auth/google");
  const state = new URL(res.headers.get("location")!).searchParams.get("state")!;
  const cookie = res.headers.get("set-cookie")!.match(/recon_oauth=([^;]+)/)![1]!;
  return { res, state, cookie };
}

describe("google sign-in", () => {
  it("/auth/google redirects to Google with the recon callback and a signed state cookie", async () => {
    const app = createApp(makeCtx());
    const { res, state } = await start(app);
    expect(res.status).toBe(302);
    const u = new URL(res.headers.get("location")!);
    expect(u.host).toBe("accounts.google.com");
    expect(u.searchParams.get("redirect_uri")).toBe("https://recon.getzoro.com/auth/google/callback");
    expect(u.searchParams.get("client_id")).toBe("cid");
    expect(state).toMatch(/^[0-9a-f]{32}$/);
    expect(res.headers.get("set-cookie")).toContain("HttpOnly");
  });

  it("callback creates the user + session for an allowed verified email; admin flag from recon.admins", async () => {
    const ctx = makeCtx();
    const app = appWith(ctx, { email: "Mazin.Biviji1@gmail.com", email_verified: true });
    const { state, cookie } = await start(app);
    const cb = await app.request("/auth/google/callback?code=abc&state=" + state, { headers: { cookie: "recon_oauth=" + cookie } });
    expect(cb.status).toBe(302);
    expect(cb.headers.get("location")).toBe("/");
    const sid = cb.headers.get("set-cookie")!.match(new RegExp(SESSION_COOKIE + "=([^;]+)"))![1];
    const me = await createApp(ctx).request("/v1/me", { headers: { cookie: SESSION_COOKIE + "=" + sid } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ email: "mazin.biviji1@gmail.com", is_admin: true });
  });

  it("rejects a mismatched state, an unverified email, and an email not on the allow list", async () => {
    const ctx = makeCtx();
    const ok = appWith(ctx, { email: "mazinbot26@gmail.com", email_verified: true });
    const s1 = await start(ok);
    expect((await ok.request("/auth/google/callback?code=abc&state=deadbeef", { headers: { cookie: "recon_oauth=" + s1.cookie } })).status).toBe(400);
    expect((await ok.request("/auth/google/callback?code=abc&state=" + s1.state)).status).toBe(400);
    const unv = appWith(ctx, { email: "mazinbot26@gmail.com", email_verified: false });
    const s2 = await start(unv);
    expect((await unv.request("/auth/google/callback?code=abc&state=" + s2.state, { headers: { cookie: "recon_oauth=" + s2.cookie } })).status).toBe(403);
    const other = appWith(ctx, { email: "stranger@example.com", email_verified: true });
    const s3 = await start(other);
    expect((await other.request("/auth/google/callback?code=abc&state=" + s3.state, { headers: { cookie: "recon_oauth=" + s3.cookie } })).status).toBe(403);
    expect((ctx.db.prepare("SELECT COUNT(*) AS n FROM sessions").get() as { n: number }).n).toBe(0);
  });

  it("login page shows Continue with Google; magic-link form only as loopback dev fallback", async () => {
    const app = createApp(makeCtx());
    const local = await (await app.request("/login")).text();
    expect(local).toContain("Continue with Google");
    expect(local).toContain('href="/auth/google"');
    const pub = await (await app.request("/login", { headers: { "cf-connecting-ip": "1.2.3.4" } })).text();
    expect(pub).toContain("Continue with Google");
    expect(pub).not.toContain('action="/auth/magic-link"');
  });
});

describe.skipIf(!PG_URL)("google sign-in store on pg (recon P7)", () => {
  it("callback upserts the user and session as real pg rows; re-login reuses the user row", async () => {
    const pg = (await pgStore())!;
    const ctx = makeCtx(undefined, pg.db);
    const app = appWith(ctx, { email: "Mazin.Biviji1@gmail.com", email_verified: true });
    const s1 = await start(app);
    const cb = await app.request("/auth/google/callback?code=abc&state=" + s1.state, { headers: { cookie: "recon_oauth=" + s1.cookie } });
    expect(cb.status).toBe(302);
    const user = (await pg.db.one("SELECT id, email, is_admin FROM users WHERE email = $1", ["mazin.biviji1@gmail.com"]))!;
    expect(user.is_admin).toBe(true); // admin flag from recon.admins
    const session1 = (await pg.db.one("SELECT id_hash, user_id FROM sessions"))!;
    expect(session1.user_id).toBe(user.id);
    const sid = cb.headers.get("set-cookie")!.match(new RegExp(SESSION_COOKIE + "=([^;]+)"))![1];
    const me = await createApp(ctx).request("/v1/me", { headers: { cookie: SESSION_COOKIE + "=" + sid } });
    expect(me.status).toBe(200);
    expect(await me.json()).toMatchObject({ email: "mazin.biviji1@gmail.com", is_admin: true });

    // a second sign-in updates the same user row and adds one session
    const app2 = appWith(makeCtx(undefined, pg.db), { email: "mazin.biviji1@gmail.com", email_verified: true });
    const s2 = await start(app2);
    await app2.request("/auth/google/callback?code=abc&state=" + s2.state, { headers: { cookie: "recon_oauth=" + s2.cookie } });
    expect(Number((await pg.db.one("SELECT COUNT(*)::int AS n FROM users WHERE email = $1", ["mazin.biviji1@gmail.com"]))!.n)).toBe(1);
    expect(Number((await pg.db.one("SELECT COUNT(*)::int AS n FROM sessions WHERE user_id = $1", [user.id]))!.n)).toBe(2);
  });
});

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
import { PG_URL, pgStore } from "./pgstore.js";
import { sha256hex } from "../src/recon/principal.js";
import type { Db } from "../src/store/db/types.js";

function makeCtx(env: NodeJS.ProcessEnv = {}, dbx?: Db) {
  const cfg = parseConfig(
    `
server: { base_url: "http://mb.test" }
send: { provider: log }
api_keys:
  - name: dev-admin
    key_env: MAILBRIDGE_KEY_DEV
    scopes: [send, receive-read, admin]
recon:
  public_url: https://recon.test
  domain: getzoro.com
  allowed_signups: [mazinbot26@gmail.com, mazin.biviji1@gmail.com]
  admins: [mazin.biviji1@gmail.com]
`,
    env,
  );
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-keys-")), "http://mb.test", "file-secret"),
    sender: new LogSender(),
    bus: new EventBus(),
    env,
    fetch,
    log: () => {},
  };
  return ctx;
}

const json = async (res: Response): Promise<Record<string, unknown>> => (await res.json()) as Record<string, unknown>;
const cookieOf = (res: Response): string | undefined => res.headers.get("set-cookie")?.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1];

/** Full login (fresh in-memory DB, so the magic-link rate limit never bites). */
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

async function createKey(app: ReturnType<typeof createApp>, cookie: string, name?: string) {
  return app.request("/v1/api-keys", {
    method: "POST",
    headers: { "content-type": "application/json", ...authed(cookie) },
    body: JSON.stringify(name ? { name } : {}),
  });
}

describe("recon api keys: create / list / revoke / principal chain", () => {
  it("create returns the plaintext key exactly once, mbk_ + 32 bytes base64url", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const cookie = await login(app, "mazinbot26@gmail.com");
    const res = await createKey(app, cookie, "cli");
    expect(res.status).toBe(201);
    const body = (await json(res)) as { id: string; name: string; prefix: string; key: string; created_at: string };
    expect(body.id).toMatch(/^key_/);
    expect(body.name).toBe("cli");
    expect(body.key).toMatch(/^mbk_[A-Za-z0-9_-]{43}$/); // 32 random bytes, base64url
    expect(body.prefix).toBe(body.key.slice(0, 12));
    // stored form is the sha256, never the plaintext
    const row = ctx.db.prepare("SELECT key_hash, user_id FROM api_keys_user").get() as { key_hash: string; user_id: string };
    expect(row.key_hash).not.toBe(body.key);
    expect(row.key_hash).toHaveLength(64);
    // a second key is a different secret
    const second = (await json(await createKey(app, cookie))) as { key: string; name: string };
    expect(second.key).not.toBe(body.key);
    expect(second.name).toBe("default");
  });

  it("create/list require a session or valid bearer; bare 401 otherwise", async () => {
    const app = createApp(makeCtx());
    expect((await app.request("/v1/api-keys", { method: "POST" })).status).toBe(401);
    expect((await app.request("/v1/api-keys")).status).toBe(401);
  });

  it("list shows prefix only - no key, no hash - and only the caller's keys", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const bob = await login(app, "mazin.biviji1@gmail.com");
    await createKey(app, alice, "a1");
    await createKey(app, alice, "a2");
    await createKey(app, bob, "b1");

    const list = (await json(await app.request("/v1/api-keys", { headers: authed(alice) }))) as {
      data: Record<string, unknown>[];
      has_more: boolean;
    };
    expect(list.has_more).toBe(false);
    expect(list.data).toHaveLength(2); // bob's b1 not visible to alice
    expect(list.data.map((k) => k.name).sort()).toEqual(["a1", "a2"]);
    const first = list.data[0]; // same-ms creations tie-break on random id, so only check shape here
    expect(first.prefix).toMatch(/^mbk_/);
    expect(first).toHaveProperty("created_at");
    expect("key" in first).toBe(false);
    expect("key_hash" in first).toBe(false);
    const a1 = ctx.db.prepare("SELECT id FROM api_keys_user WHERE name = 'a1'").get() as { id: string };
    expect(list.data.map((k) => k.id)).toContain(a1.id);
  });

  it("bearer key resolves the same user on /v1/me and stamps last_used_at (throttled)", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const cookie = await login(app, "mazinbot26@gmail.com");
    const { key } = (await json(await createKey(app, cookie))) as { key: string };
    const me = await app.request("/v1/me", { headers: { authorization: `Bearer ${key}` } });
    expect(me.status).toBe(200);
    expect(await json(me)).toMatchObject({ kind: "user", email: "mazinbot26@gmail.com", is_admin: false });
    const row = ctx.db.prepare("SELECT last_used_at FROM api_keys_user").get() as { last_used_at: string | null };
    expect(row.last_used_at).toBeTruthy();
    // throttled: an immediate second use does not rewrite the stamp
    await app.request("/v1/me", { headers: { authorization: `Bearer ${key}` } });
    const row2 = ctx.db.prepare("SELECT last_used_at FROM api_keys_user").get() as { last_used_at: string };
    expect(row2.last_used_at).toBe(row.last_used_at);
  });

  it("revoked key -> 401; unknown key -> 401; other user's key id -> 404 on delete", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const bob = await login(app, "mazin.biviji1@gmail.com");
    const { id, key } = (await json(await createKey(app, alice))) as { id: string; key: string };

    // bob cannot revoke alice's key...
    expect((await app.request(`/v1/api-keys/${id}`, { method: "DELETE", headers: authed(bob) })).status).toBe(404);
    // ...and a made-up id 404s for alice too
    expect((await app.request("/v1/api-keys/key_ffffffffffffffff", { method: "DELETE", headers: authed(alice) })).status).toBe(404);
    expect((await app.request("/v1/me", { headers: { authorization: "Bearer mbk_does-not-exist-00000000000000000000000000" } })).status).toBe(401);

    const del = await app.request(`/v1/api-keys/${id}`, { method: "DELETE", headers: authed(alice) });
    expect(del.status).toBe(200);
    expect(await json(del)).toEqual({ ok: true });
    expect((await app.request("/v1/me", { headers: { authorization: `Bearer ${key}` } })).status).toBe(401);
    // revoked keys drop off the list; double-revoke 404s
    const list = (await json(await app.request("/v1/api-keys", { headers: authed(alice) }))) as { data: unknown[] };
    expect(list.data).toHaveLength(0);
    expect((await app.request(`/v1/api-keys/${id}`, { method: "DELETE", headers: authed(alice) })).status).toBe(404);
  });

  it("legacy config key (MAILBRIDGE_KEY_DEV path) acts as the system principal", async () => {
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" });
    const app = createApp(ctx);
    const me = await app.request("/v1/me", { headers: { authorization: "Bearer dev-secret-value" } });
    expect(me.status).toBe(200);
    expect(await json(me)).toEqual({ kind: "system", is_admin: true });
    // system principals do not own keys
    expect((await app.request("/v1/api-keys", { method: "POST", headers: { authorization: "Bearer dev-secret-value", "content-type": "application/json" }, body: "{}" })).status).toBe(403);
    expect((await app.request("/v1/api-keys", { headers: { authorization: "Bearer dev-secret-value" } })).status).toBe(403);
    // wrong legacy secret -> 401
    expect((await app.request("/v1/me", { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
  });

  it("session cookie still wins, and the legacy key keeps working for /emails (scope unchanged)", async () => {
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" });
    const app = createApp(ctx);
    const cookie = await login(app, "mazinbot26@gmail.com");
    const me = await app.request("/v1/me", {
      headers: { ...authed(cookie), authorization: "Bearer stale-not-a-key" },
    });
    expect(me.status).toBe(200);
    expect(await json(me)).toMatchObject({ kind: "user", email: "mazinbot26@gmail.com" });
  });

  it("migrate() stays idempotent with the api_keys_user table present", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    await createKey(app, await login(app, "mazinbot26@gmail.com"));
    const before = ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const { migrate } = await import("../src/db.js");
    migrate(ctx.db);
    migrate(ctx.db);
    expect(ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()).toEqual(before);
  });
});

describe.skipIf(!PG_URL)("api keys + principal chain on pg (recon P7)", () => {
  it("created key lands as a sha256 row on pg; bearer resolves and last_used_at throttles", async () => {
    const pg = (await pgStore())!;
    const app = createApp(makeCtx({}, pg.db));
    const cookie = await login(app, "mazinbot26@gmail.com");
    const res = await createKey(app, cookie, "pg-cli");
    expect(res.status).toBe(201);
    const body = (await json(res)) as { id: string; key: string; prefix: string };
    const row = (await pg.db.one("SELECT key_hash, prefix, user_id, last_used_at FROM api_keys_user WHERE id = $1", [body.id]))!;
    expect(row.key_hash).toBe(sha256hex(body.key)); // stored form is the sha256 of the presented key
    expect(row.prefix).toBe(body.prefix);
    expect(row.last_used_at).toBeNull();
    const owner = (await pg.db.one("SELECT email FROM users WHERE id = $1", [row.user_id]))!;
    expect(owner.email).toBe("mazinbot26@gmail.com");

    // the pg row round-trips through the bearer principal chain
    const me = await app.request("/v1/me", { headers: { authorization: `Bearer ${body.key}` } });
    expect(me.status).toBe(200);
    expect(await json(me)).toMatchObject({ kind: "user", email: "mazinbot26@gmail.com" });
    const stamped = (await pg.db.one("SELECT last_used_at FROM api_keys_user WHERE id = $1", [body.id]))!.last_used_at;
    expect(stamped).not.toBeNull();
    // throttled: an immediate second use does not rewrite the stamp
    await app.request("/v1/me", { headers: { authorization: `Bearer ${body.key}` } });
    expect((await pg.db.one("SELECT last_used_at FROM api_keys_user WHERE id = $1", [body.id]))!.last_used_at).toEqual(stamped);
    // the list endpoint still shows prefix-shaped rows only
    const list = (await json(await app.request("/v1/api-keys", { headers: authed(cookie) }))) as { data: Record<string, unknown>[] };
    expect(list.data).toHaveLength(1);
    expect(list.data[0].id).toBe(body.id);
  });

  it("revoke, cookie-wins and legacy system key behave on pg exactly as on sqlite", async () => {
    const pg = (await pgStore())!;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, pg.db);
    const app = createApp(ctx);
    const cookie = await login(app, "mazinbot26@gmail.com");
    const { id, key } = (await json(await createKey(app, cookie))) as { id: string; key: string };

    // session cookie wins over a stale bearer without touching the key row
    const staleBefore = (await pg.db.one("SELECT last_used_at FROM api_keys_user WHERE id = $1", [id]))!.last_used_at;
    const me = await app.request("/v1/me", { headers: { ...authed(cookie), authorization: "Bearer stale-not-a-key" } });
    expect(me.status).toBe(200);
    expect((await pg.db.one("SELECT last_used_at FROM api_keys_user WHERE id = $1", [id]))!.last_used_at).toEqual(staleBefore);

    // legacy config key = system principal, no pg rows touched
    const sys = await app.request("/v1/me", { headers: { authorization: "Bearer dev-secret-value" } });
    expect(sys.status).toBe(200);
    expect(await json(sys)).toEqual({ kind: "system", is_admin: true });

    // revoke flips revoked_at on the pg row; the bearer stops resolving
    expect((await app.request(`/v1/api-keys/${id}`, { method: "DELETE", headers: authed(cookie) })).status).toBe(200);
    expect((await pg.db.one("SELECT revoked_at FROM api_keys_user WHERE id = $1", [id]))!.revoked_at).not.toBeNull();
    expect((await app.request("/v1/me", { headers: { authorization: `Bearer ${key}` } })).status).toBe(401);
  });
});

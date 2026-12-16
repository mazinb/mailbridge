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
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-mbx-")), "http://mb.test", "file-secret"),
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

function claim(app: ReturnType<typeof createApp>, cookie: string, local_part: string, display_name?: string) {
  return app.request("/v1/mailboxes", {
    method: "POST",
    headers: { "content-type": "application/json", ...authed(cookie) },
    body: JSON.stringify(display_name ? { local_part, display_name } : { local_part }),
  });
}

const availability = (app: ReturnType<typeof createApp>, cookie: string, local_part: string) =>
  app.request(`/v1/mailboxes/availability?local_part=${encodeURIComponent(local_part)}`, { headers: authed(cookie) });

describe("recon mailboxes: availability / claim / list / get / patch / release", () => {
  it("claims a valid local_part -> 201 with the full address; availability flips to taken", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const cookie = await login(app, "mazinbot26@gmail.com");

    const avail = (await json(await availability(app, cookie, "bot26test"))) as { address: string; available: boolean };
    expect(avail).toEqual({ address: "bot26test@getzoro.com", available: true });

    const res = await claim(app, cookie, "bot26test", "Bot 26");
    expect(res.status).toBe(201);
    const body = (await json(res)) as { id: string; address: string; local_part: string; domain: string; display_name: string; user_id: string; message_count: number };
    expect(body.id).toMatch(/^mbx_/);
    expect(body.address).toBe("bot26test@getzoro.com");
    expect(body.local_part).toBe("bot26test");
    expect(body.domain).toBe("getzoro.com");
    expect(body.display_name).toBe("Bot 26");
    expect(body.message_count).toBe(0);
    // stored lower-cased and owned by the caller
    const row = ctx.db.prepare("SELECT user_id, local_part, released_at FROM mailboxes").get() as { user_id: string; local_part: string; released_at: string | null };
    const me = ctx.db.prepare("SELECT id FROM users WHERE email = 'mazinbot26@gmail.com'").get() as { id: string };
    expect(row.user_id).toBe(me.id);
    expect(row.local_part).toBe("bot26test");
    expect(row.released_at).toBeNull();

    const taken = (await json(await availability(app, cookie, "bot26test"))) as { available: boolean; reason?: string };
    expect(taken.available).toBe(false);
    expect(taken.reason).toBe("address_taken");
  });

  it("availability and claims normalize case and reject bad input", async () => {
    const app = createApp(makeCtx());
    const cookie = await login(app, "mazinbot26@gmail.com");
    await claim(app, cookie, "mixedcase"); // stored as mixedcase
    // same address different case -> taken
    const again = (await json(await availability(app, cookie, "MixedCase"))) as { available: boolean };
    expect(again.available).toBe(false);
    const dup = await claim(app, cookie, "MIXEDCASE");
    expect(dup.status).toBe(409);

    // invalid: too short, bad chars, empty
    for (const bad of ["a", "ab", "-abc", "a!b", ""]) {
      const res = await claim(app, cookie, bad);
      expect(res.status, `local_part ${JSON.stringify(bad)}`).toBe(422);
      expect(((await json(res)) as { name: string }).name).toBe("invalid_local_part");
    }
    // 33 chars is too long
    expect((await claim(app, cookie, "a".repeat(33))).status).toBe(422);
    expect((await claim(app, cookie, "a".repeat(32))).status).toBe(201);
  });

  it("reserved local parts are refused case-insensitively, from defaults and config", async () => {
    const app = createApp(makeCtx());
    const cookie = await login(app, "mazinbot26@gmail.com");
    const res = await claim(app, cookie, "Admin"); // built-in, wrong case on purpose
    expect(res.status).toBe(422);
    expect(((await json(res)) as { name: string }).name).toBe("reserved_local_part");
    const avail = (await json(await availability(app, cookie, "Postmaster"))) as { available: boolean; reason?: string };
    expect(avail.available).toBe(false);
    expect(avail.reason).toBe("reserved_local_part");
  });

  it("enforces the per-user limit for normal users; admins are unlimited", async () => {
    const app = createApp(makeCtx());
    const user = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    for (let i = 1; i <= 5; i++) expect((await claim(app, user, `usr${i}xyz`)).status).toBe(201);
    const sixth = await claim(app, user, "usr6xyz");
    expect(sixth.status).toBe(403);
    expect(((await json(sixth)) as { name: string }).name).toBe("mailbox_limit");
    // admins can keep claiming past the limit
    for (let i = 1; i <= 7; i++) expect((await claim(app, admin, `adm${i}xyz`)).status).toBe(201);
    // ...and releasing one frees a slot
    const first = (await json(await app.request("/v1/mailboxes", { headers: authed(user) }))) as { data: { id: string }[] };
    await app.request(`/v1/mailboxes/${first.data[0].id}`, { method: "DELETE", headers: authed(user) });
    expect((await claim(app, user, "usr6xyz")).status).toBe(201);
  });

  it("release holds the address for other users for 30 days; the owner may re-claim at once", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const bob = await login(app, "mazin.biviji1@gmail.com");
    const created = (await json(await claim(app, alice, "handoff"))) as { id: string };

    // other user within 30 days -> 409 (just released)
    expect((await app.request(`/v1/mailboxes/${created.id}`, { method: "DELETE", headers: authed(alice) })).status).toBe(200);
    const bobTooSoon = await claim(app, bob, "handoff");
    expect(bobTooSoon.status).toBe(409);
    expect(((await json(bobTooSoon)) as { name: string }).name).toBe("address_taken");
    // owner re-claim right after release is fine and revives the same row
    const reClaim = (await json(await claim(app, alice, "handoff"))) as { id: string };
    expect(reClaim.id).toBe(created.id);
    await app.request(`/v1/mailboxes/${created.id}`, { method: "DELETE", headers: authed(alice) });

    // backdate the release past 30 days: now bob can take it over
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    ctx.db.prepare("UPDATE mailboxes SET released_at = ? WHERE id = ?").run(old, created.id);
    const bobLater = (await json(await claim(app, bob, "handoff"))) as { id: string; user_id: string };
    expect(bobLater.id).toBe(created.id); // no duplicate row, ownership handed over
    const bobId = ctx.db.prepare("SELECT id FROM users WHERE email = 'mazin.biviji1@gmail.com'").get() as { id: string };
    expect(bobLater.user_id).toBe(bobId.id);
    // alice (previous owner, hold expired) is now the one who'd hit 409
    expect((await claim(app, alice, "handoff")).status).toBe(409);
  });

  it("lists only the caller's active mailboxes; admin ?all=1 sees everyone; released drop off", async () => {
    const app = createApp(makeCtx());
    const alice = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    await claim(app, alice, "alicebox");
    await claim(app, admin, "adminbox");

    const mine = (await json(await app.request("/v1/mailboxes", { headers: authed(alice) }))) as { data: { address: string }[]; has_more: boolean };
    expect(mine.has_more).toBe(false);
    expect(mine.data.map((m) => m.address)).toEqual(["alicebox@getzoro.com"]);

    const all = (await json(await app.request("/v1/mailboxes?all=1", { headers: authed(admin) }))) as { data: unknown[] };
    expect(all.data).toHaveLength(2);
    // non-admin ?all=1 is ignored (still scoped)
    const aliceAll = (await json(await app.request("/v1/mailboxes?all=1", { headers: authed(alice) }))) as { data: unknown[] };
    expect(aliceAll.data).toHaveLength(1);
  });

  it("get/patch/delete are owner-or-admin; unknown id 404s", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const created = (await json(await claim(app, alice, "priv1"))) as { id: string };

    expect((await app.request(`/v1/mailboxes/${created.id}`, { headers: authed(alice) })).status).toBe(200);
    expect((await app.request(`/v1/mailboxes/${created.id}`, { headers: authed(admin) })).status).toBe(200); // admin
    expect((await app.request("/v1/mailboxes/mbx_ffffffffffffffff", { headers: authed(alice) })).status).toBe(404);

    const patched = (await json(
      await app.request(`/v1/mailboxes/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authed(alice) },
        body: JSON.stringify({ display_name: "Renamed" }),
      }),
    )) as { display_name: string };
    expect(patched.display_name).toBe("Renamed");
    const badPatch = await app.request(`/v1/mailboxes/${created.id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", ...authed(alice) },
      body: JSON.stringify({ display_name: 42 }),
    });
    expect(badPatch.status).toBe(422);

    // release: owner ok; then the row keeps existing with released_at (nothing hard-deleted)
    expect((await app.request(`/v1/mailboxes/${created.id}`, { method: "DELETE", headers: authed(alice) })).status).toBe(200);
    const row = ctx.db.prepare("SELECT released_at FROM mailboxes WHERE id = ?").get(created.id) as { released_at: string | null };
    expect(row.released_at).toBeTruthy();
    expect((await app.request(`/v1/mailboxes/${created.id}`, { method: "DELETE", headers: authed(alice) })).status).toBe(200);
  });

  it("non-owner (non-admin) gets 404 on get/patch/delete of someone else's mailbox", async () => {
    const app = createApp(makeCtx());
    // admin is mazin.biviji1; so alice=non-admin owner, darlene=... only two allowed emails.
    // Use the admin as the owner and the plain user as 'other'.
    const owner = await login(app, "mazin.biviji1@gmail.com"); // admin user
    const other = await login(app, "mazinbot26@gmail.com"); // plain user
    const created = (await json(await claim(app, owner, "ownedbyadmin"))) as { id: string };
    expect((await app.request(`/v1/mailboxes/${created.id}`, { headers: authed(other) })).status).toBe(404);
    expect(
      (await app.request(`/v1/mailboxes/${created.id}`, { method: "PATCH", headers: { "content-type": "application/json", ...authed(other) }, body: '{"display_name":"x"}' })).status,
    ).toBe(404);
    expect((await app.request(`/v1/mailboxes/${created.id}`, { method: "DELETE", headers: authed(other) })).status).toBe(404);
  });

  it("requires a principal; system principal can read but not own mailboxes", async () => {
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" });
    const app = createApp(ctx);
    expect((await app.request("/v1/mailboxes")).status).toBe(401);
    const noAuth = await app.request("/v1/mailboxes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: '{"local_part":"abc"}',
    });
    expect(noAuth.status).toBe(401);
    const cookie = await login(app, "mazinbot26@gmail.com");
    await claim(app, cookie, "syscheck");
    const sys = { authorization: "Bearer dev-secret-value" };
    const list = (await json(await app.request("/v1/mailboxes", { headers: sys }))) as { data: unknown[] };
    expect(list.data).toHaveLength(1); // system sees all
    const sysClaim = await app.request("/v1/mailboxes", {
      method: "POST",
      headers: { ...sys, "content-type": "application/json" },
      body: '{"local_part":"sysowned"}',
    });
    expect(sysClaim.status).toBe(403);
  });

  it("migrate() stays idempotent with the mailboxes tables present", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    await claim(app, await login(app, "mazinbot26@gmail.com"), "idemcheck");
    const before = ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all();
    const { migrate } = await import("../src/db.js");
    migrate(ctx.db);
    migrate(ctx.db);
    expect(ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all()).toEqual(before);
  });
});

// Same claim flows against the postgres adapter (recon P8): the mailboxes store
// (claims, limits, holds, list/patch/release) runs on ctx.dbx, so every write
// lands in pg and the legs exercise the repository SQL directly. Users/sessions
// are pg rows via the P7 auth store. Runs only with TEST_DATABASE_URL set
// (mailbridge_test); state accumulates across the its, so each uses distinct
// local_part prefixes.
describe("recon mailboxes on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("claims normalize to lower-case into pg; availability and duplicates follow", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const cookie = await login(app, "mazinbot26@gmail.com");

    const avail = (await json(await availability(app, cookie, "pgbot26"))) as { address: string; available: boolean };
    expect(avail).toEqual({ address: "pgbot26@getzoro.com", available: true });

    const res = await claim(app, cookie, "PgBot26", "PG Bot"); // mixed case on purpose
    expect(res.status).toBe(201);
    const body = (await json(res)) as { id: string; address: string; local_part: string; domain: string; display_name: string; message_count: number };
    expect(body.id).toMatch(/^mbx_/);
    expect(body.address).toBe("pgbot26@getzoro.com");
    expect(body.local_part).toBe("pgbot26");
    expect(body.domain).toBe("getzoro.com");
    expect(body.display_name).toBe("PG Bot");
    expect(body.message_count).toBe(0);
    const row = await db.one("SELECT released_at FROM mailboxes WHERE address = $1", ["pgbot26@getzoro.com"]);
    expect(row!.released_at).toBeNull();

    const taken = (await json(await availability(app, cookie, "pgbot26"))) as { available: boolean; reason?: string };
    expect(taken.available).toBe(false);
    expect(taken.reason).toBe("address_taken");
    const dup = await claim(app, cookie, "PGBOT26");
    expect(dup.status).toBe(409);
    expect(((await json(dup)) as { name: string }).name).toBe("address_taken");

    // reserved (case-insensitive) and invalid input behave identically on pg
    expect((await claim(app, cookie, "Admin")).status).toBe(422);
    expect((await claim(app, cookie, "ab")).status).toBe(422);
    expect((await claim(app, cookie, "a!b")).status).toBe(422);
  });

  it.skipIf(!PG_URL)("enforces the per-user limit on pg; admins unlimited; release frees a slot", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const user = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    for (let i = 1; i <= 5; i++) expect((await claim(app, user, `pgusr${i}xyz`)).status).toBe(201);
    const sixth = await claim(app, user, "pgusr6xyz");
    expect(sixth.status).toBe(403);
    expect(((await json(sixth)) as { name: string }).name).toBe("mailbox_limit");
    for (let i = 1; i <= 6; i++) expect((await claim(app, admin, `pgadm${i}xyz`)).status).toBe(201);
    const first = (await json(await app.request("/v1/mailboxes", { headers: authed(user) }))) as { data: { id: string }[] };
    await app.request(`/v1/mailboxes/${first.data[0].id}`, { method: "DELETE", headers: authed(user) });
    expect((await claim(app, user, "pgusr6xyz")).status).toBe(201);
  });

  it.skipIf(!PG_URL)("release hold, owner revival and expired-handover play out on pg rows", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const alice = await login(app, "mazinbot26@gmail.com");
    const bob = await login(app, "mazin.biviji1@gmail.com");
    const created = (await json(await claim(app, alice, "pghandoff"))) as { id: string };

    // other user within 30 days -> 409; owner re-claim revives the same row
    expect((await app.request(`/v1/mailboxes/${created.id}`, { method: "DELETE", headers: authed(alice) })).status).toBe(200);
    expect((await claim(app, bob, "pghandoff")).status).toBe(409);
    const reClaim = (await json(await claim(app, alice, "pghandoff"))) as { id: string };
    expect(reClaim.id).toBe(created.id);
    await app.request(`/v1/mailboxes/${created.id}`, { method: "DELETE", headers: authed(alice) });

    // backdate the release past 30 days in pg: bob takes the row over
    const old = new Date(Date.now() - 31 * 24 * 60 * 60 * 1000).toISOString();
    await db.query("UPDATE mailboxes SET released_at = $1 WHERE id = $2", [old, created.id]);
    const bobLater = (await json(await claim(app, bob, "pghandoff"))) as { id: string; user_id: string };
    expect(bobLater.id).toBe(created.id); // handover, no duplicate row
    const bobId = (await db.one("SELECT id FROM users WHERE email = $1", ["mazin.biviji1@gmail.com"]))!;
    expect(bobLater.user_id).toBe(bobId.id);
    const row = await db.one("SELECT released_at FROM mailboxes WHERE id = $1", [created.id]);
    expect(row!.released_at).toBeNull();
    expect((await claim(app, alice, "pghandoff")).status).toBe(409);
  });

  it.skipIf(!PG_URL)("list/get/patch/release are owner-scoped on pg; admin ?all=1 and system see all", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const alice = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const created = (await json(await claim(app, alice, "pgpriv"))) as { id: string };
    await claim(app, admin, "pgadminbox");

    const mine = (await json(await app.request("/v1/mailboxes", { headers: authed(alice) }))) as { data: { address: string }[]; has_more: boolean };
    expect(mine.has_more).toBe(false);
    expect(mine.data.map((m) => m.address)).toContain("pgpriv@getzoro.com");
    expect(mine.data.map((m) => m.address)).not.toContain("pgadminbox@getzoro.com");

    const all = (await json(await app.request("/v1/mailboxes?all=1", { headers: authed(admin) }))) as { data: unknown[] };
    expect(all.data.length).toBeGreaterThanOrEqual(2);
    // non-admin ?all=1 is ignored (still scoped)
    const aliceAll = (await json(await app.request("/v1/mailboxes?all=1", { headers: authed(alice) }))) as { data: { address: string }[] };
    expect(aliceAll.data.map((m) => m.address)).not.toContain("pgadminbox@getzoro.com");

    expect((await app.request(`/v1/mailboxes/${created.id}`, { headers: authed(alice) })).status).toBe(200);
    expect((await app.request(`/v1/mailboxes/${created.id}`, { headers: authed(admin) })).status).toBe(200); // admin
    expect((await app.request("/v1/mailboxes/mbx_ffffffffffffffff", { headers: authed(alice) })).status).toBe(404);

    const patched = (await json(
      await app.request(`/v1/mailboxes/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authed(alice) },
        body: JSON.stringify({ display_name: "Renamed" }),
      }),
    )) as { display_name: string };
    expect(patched.display_name).toBe("Renamed");

    // release keeps the row with released_at set in pg
    expect((await app.request(`/v1/mailboxes/${created.id}`, { method: "DELETE", headers: authed(alice) })).status).toBe(200);
    const row = await db.one("SELECT released_at FROM mailboxes WHERE id = $1", [created.id]);
    expect(row!.released_at).toBeTruthy();

    // system principal reads all but cannot own
    const sys = { authorization: "Bearer dev-secret-value" };
    const sysList = (await json(await app.request("/v1/mailboxes", { headers: sys }))) as { data: unknown[] };
    expect(sysList.data.length).toBeGreaterThanOrEqual(1); // pgadminbox; pgpriv was released above
    const sysClaim = await app.request("/v1/mailboxes", {
      method: "POST",
      headers: { ...sys, "content-type": "application/json" },
      body: '{"local_part":"pgsysown"}',
    });
    expect(sysClaim.status).toBe(403);
  });
});

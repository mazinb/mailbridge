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
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-stats-")), "http://mb.test", "file-secret"),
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
const sys = { authorization: "Bearer dev-secret-value" };

async function inject(ctx: Ctx, to: string, subject: string): Promise<string> {
  const raw = await buildMime({ from: "T <t@example.net>", to, subject, text: "hello" });
  await ctx.store.put(`raw/${subject}`, raw, "message/rfc822");
  return (await processRawObject(ctx, `raw/${subject}`)).emailId;
}

const setStatus = (ctx: Ctx, id: string, status: string, error?: string) =>
  ctx.db.prepare("UPDATE inbound SET processing_status = ?, processing_error = ? WHERE id = ?").run(status, error ?? null, id);

const backdate = (ctx: Ctx, id: string, iso: string) =>
  ctx.db.prepare("UPDATE inbound SET received_at = ? WHERE id = ?").run(iso, id);

interface StatsBody {
  scope: string;
  total: number;
  processed: number;
  error: number;
  unprocessed: number;
  pending: number;
  skipped: number;
  last_received_at: string | null;
  by_mailbox: { mailbox_id: string; address: string; total: number; processed: number; error: number; unprocessed: number }[];
  unclaimed?: number;
}

const stats = (app: ReturnType<typeof createApp>, headers: Record<string, string>, query = "") =>
  app.request(`/v1/stats${query}`, { headers }) as Promise<Response>;

describe("recon stats: GET /v1/stats", () => {
  it("counts match the fixture rows per status; identity total = processed+error+unprocessed+pending holds; skipped stays out of total", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");

    // one mailbox with one message per status (skipped set by hand, the rest via recompute/default)
    const claim = await app.request("/v1/mailboxes", {
      method: "POST",
      headers: { "content-type": "application/json", ...authed(alice) },
      body: '{"local_part":"alicebox"}',
    });
    expect(claim.status).toBe(201);

    const mProcessed = await inject(ctx, "alicebox@getzoro.com", "s processed");
    const mUnprocessed = await inject(ctx, "alicebox@getzoro.com", "s unprocessed");
    const mError = await inject(ctx, "alicebox@getzoro.com", "s error");
    const mPending = await inject(ctx, "alicebox@getzoro.com", "s pending");
    const mSkipped = await inject(ctx, "alicebox@getzoro.com", "s skipped");
    setStatus(ctx, mProcessed, "processed");
    setStatus(ctx, mError, "error", "HTTP 500");
    setStatus(ctx, mPending, "pending");
    setStatus(ctx, mSkipped, "skipped");

    const body = (await json(await stats(app, authed(alice)))) as unknown as StatsBody;
    expect(body.processed).toBe(1);
    expect(body.error).toBe(1);
    expect(body.unprocessed).toBe(1);
    expect(body.pending).toBe(1);
    expect(body.skipped).toBe(1);
    expect(body.total).toBe(4); // skipped excluded
    expect(body.total).toBe(body.processed + body.error + body.unprocessed + body.pending);
    expect(body.last_received_at).toBeTruthy();
    // per-mailbox row mirrors the totals for the single mailbox
    expect(body.by_mailbox).toHaveLength(1);
    expect(body.by_mailbox[0].address).toBe("alicebox@getzoro.com");
    expect(body.by_mailbox[0].total).toBe(4);
    expect(body.by_mailbox[0].processed).toBe(1);
    expect(body.by_mailbox[0].error).toBe(1);
    expect(body.by_mailbox[0].unprocessed).toBe(1);
    expect(body.scope).toBe("user");
    expect(body.unclaimed).toBeUndefined(); // user principals get no unclaimed bucket
  });

  it("user scope excludes other users' mail; admin sees global counts plus unclaimed", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");

    const claimA = (await json(
      await app.request("/v1/mailboxes", { method: "POST", headers: { "content-type": "application/json", ...authed(alice) }, body: '{"local_part":"statboxa"}' }),
    )) as { id: string };
    const claimB = (await json(
      await app.request("/v1/mailboxes", { method: "POST", headers: { "content-type": "application/json", ...authed(admin) }, body: '{"local_part":"statboxb"}' }),
    )) as { id: string };

    await inject(ctx, "statboxa@getzoro.com", "s alice 1");
    await inject(ctx, "statboxa@getzoro.com", "s alice 2");
    await inject(ctx, "statboxb@getzoro.com", "s admin box");
    const orphan = await inject(ctx, "nomansbox@getzoro.com", "s unclaimed"); // no mailbox claimed -> unclaimed bucket

    const aliceStats = (await json(await stats(app, authed(alice)))) as unknown as StatsBody;
    expect(aliceStats.total).toBe(2);
    expect(aliceStats.by_mailbox.map((b) => b.address)).toEqual(["statboxa@getzoro.com"]);

    const adminStats = (await json(await stats(app, authed(admin)))) as unknown as StatsBody;
    expect(adminStats.scope).toBe("global");
    expect(adminStats.total).toBe(4); // 2 alice + 1 admin box + 1 unclaimed orphan
    expect(adminStats.unclaimed).toBe(1);
    expect(adminStats.by_mailbox.map((b) => b.address).sort()).toEqual(["statboxa@getzoro.com", "statboxb@getzoro.com"]);

    // system principal (legacy key) sees the same global view
    const sysStats = (await json(await stats(app, sys))) as unknown as StatsBody;
    expect(sysStats.scope).toBe("global");
    expect(sysStats.total).toBe(4);

    // admin ?scope=unclaimed-style lens: the unclaimed mail is linked to no mailbox
    const orphanRow = ctx.db.prepare("SELECT COUNT(*) AS n FROM message_mailboxes WHERE email_id = ?").get(orphan) as { n: number };
    expect(orphanRow.n).toBe(0);

    void claimA;
    void claimB;
  });

  it("?mailbox_id filters; invisible mailboxes 404", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");

    const boxA = (await json(
      await app.request("/v1/mailboxes", { method: "POST", headers: { "content-type": "application/json", ...authed(alice) }, body: '{"local_part":"filterboxa"}' }),
    )) as { id: string };
    const boxB = (await json(
      await app.request("/v1/mailboxes", { method: "POST", headers: { "content-type": "application/json", ...authed(admin) }, body: '{"local_part":"filterboxb"}' }),
    )) as { id: string };

    await inject(ctx, "filterboxa@getzoro.com", "f a1");
    await inject(ctx, "filterboxa@getzoro.com", "f a2");
    await inject(ctx, "filterboxb@getzoro.com", "f b1");

    const onlyA = (await json(await stats(app, authed(alice), `?mailbox_id=${boxA.id}`))) as unknown as StatsBody;
    expect(onlyA.total).toBe(2);
    expect(onlyA.by_mailbox).toHaveLength(1);

    // alice cannot filter on admin's mailbox -> 404; admin can
    expect((await stats(app, authed(alice), `?mailbox_id=${boxB.id}`)).status).toBe(404);
    const adminOnB = (await json(await stats(app, authed(admin), `?mailbox_id=${boxB.id}`))) as unknown as StatsBody;
    expect(adminOnB.total).toBe(1);
    // unknown id 404s too
    expect((await stats(app, authed(alice), "?mailbox_id=mbx_deadbeefdeadbeef")).status).toBe(404);
  });

  it("?since filters by received_at", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const alice = await login(app, "mazinbot26@gmail.com");
    await app.request("/v1/mailboxes", { method: "POST", headers: { "content-type": "application/json", ...authed(alice) }, body: '{"local_part":"sincebox"}' });

    const old1 = await inject(ctx, "sincebox@getzoro.com", "old one");
    await inject(ctx, "sincebox@getzoro.com", "recent one");
    backdate(ctx, old1, new Date(Date.now() - 2 * 3600_000).toISOString());

    const all = (await json(await stats(app, authed(alice)))) as unknown as StatsBody;
    expect(all.total).toBe(2);

    const recent = (await json(await stats(app, authed(alice), `?since=${encodeURIComponent(new Date(Date.now() - 3600_000).toISOString())}`))) as unknown as StatsBody;
    expect(recent.total).toBe(1);
    expect(recent.processed + recent.error + recent.unprocessed + recent.pending).toBe(1);
    expect(recent.last_received_at).toBe(all.last_received_at); // the recent one is the latest overall
  });

  it("requires a principal", async () => {
    const app = createApp(makeCtx());
    const res = await app.request("/v1/stats");
    expect(res.status).toBe(401);
    expect(((await json(res)) as { name: string }).name).toBe("unauthorized");
  });
});

// Same rollups against the postgres adapter (recon P9): /v1/stats runs on the
// stats repository over ctx.dbx, so every count/breakdown/unclaimed bucket is
// computed from pg rows. Runs only with TEST_DATABASE_URL (mailbridge_test);
// state accumulates across the its, so each uses distinct mailboxes.
describe("recon stats on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("scopes per-status counts and the mailbox breakdown to the caller's pg mailboxes", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const cookie = await login(app, "mazinbot26@gmail.com");

    const claimRes = await app.request("/v1/mailboxes", {
      method: "POST",
      headers: { "content-type": "application/json", ...authed(cookie) },
      body: JSON.stringify({ local_part: "pgstatsA" }),
    });
    expect(claimRes.status).toBe(201);
    const mbx = (await json(claimRes)) as { id: string };

    const a = await inject(ctx, "pgstatsA@getzoro.com", "pg t07 alpha");
    const b = await inject(ctx, "pgstatsA@getzoro.com", "pg t07 beta");
    await inject(ctx, "pgstatsB@getzoro.com", "pg t07 unlinked");
    await db.one("UPDATE inbound SET processing_status = $1 WHERE id = $2", ["processed", a]);
    await db.one("UPDATE inbound SET processing_status = $1 WHERE id = $2", ["error", b]);

    const body = (await json(await app.request("/v1/stats", { headers: authed(cookie) }))) as {
      scope: string;
      total: number;
      processed: number;
      error: number;
      unprocessed: number;
      pending: number;
      skipped: number;
      unclaimed?: number;
      last_received_at: string | null;
      by_mailbox: { mailbox_id: string; address: string; total: number; processed: number; error: number }[];
    };
    expect(body.scope).toBe("user");
    expect(body.processed).toBe(1);
    expect(body.error).toBe(1);
    expect(body.total).toBe(2);
    expect(body.unclaimed).toBeUndefined(); // user principals get no unclaimed bucket
    expect(body.last_received_at).toBeTruthy();
    const row = body.by_mailbox.find((r) => r.mailbox_id === mbx.id)!;
    expect(row.address).toBe("pgstatsa@getzoro.com");
    expect(row.total).toBe(2);
    expect(row.processed).toBe(1);
    expect(row.error).toBe(1);

    // mailbox filter narrows to that mailbox only
    const filtered = (await json(await app.request(`/v1/stats?mailbox_id=${mbx.id}`, { headers: authed(cookie) }))) as { total: number };
    expect(filtered.total).toBe(2);
  });

  it.skipIf(!PG_URL)("admins get the global scope, the unclaimed bucket and since filtering on pg; unknown mailbox 404s", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: "dev-secret-value" }, db);
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");

    // make the third (unlinked) row actionable so the global total is predictable
    await db.one("UPDATE inbound SET processing_status = $1 WHERE subject = $2", ["pending", "pg t07 unlinked"]);

    const adminBody = (await json(await app.request("/v1/stats", { headers: authed(admin) }))) as {
      scope: string;
      total: number;
      unclaimed: number;
    };
    expect(adminBody.scope).toBe("global");
    expect(adminBody.total).toBe(3); // every non-deleted pg row: the linked pair + the unlinked one
    expect(adminBody.unclaimed).toBe(1); // pg t07 unlinked has no active-mailbox link

    // since in the far future excludes everything; far past keeps all three
    const future = (await json(await app.request("/v1/stats?since=2099-01-01T00:00:00Z", { headers: authed(admin) }))) as { total: number };
    const past = (await json(await app.request("/v1/stats?since=2000-01-01T00:00:00Z", { headers: authed(admin) }))) as { total: number };
    expect(future.total).toBe(0);
    expect(past.total).toBe(3);

    // an admin may focus any mailbox by id; an unknown id is a 404 for its owner
    const mbx = await db.one("SELECT id FROM mailboxes WHERE address = $1", ["pgstatsa@getzoro.com"]);
    const focused = (await json(await app.request(`/v1/stats?mailbox_id=${mbx!.id}`, { headers: authed(admin) }))) as { total: number };
    expect(focused.total).toBe(2);
    const noAccess = await app.request(`/v1/stats?mailbox_id=mbx_missing`, { headers: authed(user) });
    expect(noAccess.status).toBe(404);
  });
});

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { EventBus } from "../src/events/bus.js";
import { processRawObject } from "../src/inbound/process.js";
import { deliverDue, RETRY_SCHEDULE_S } from "../src/inbound/dispatch.js";
import { LocalStore } from "../src/inbound/store.js";
import { buildMime } from "../src/send/mime.js";
import { LogSender } from "../src/send/log.js";
import { verifySvix } from "../src/svix.js";
import { SESSION_COOKIE } from "../src/recon/principal.js";
import { PG_URL, pgStore, resetMailboxes, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

const DEV_KEY = "dev-secret-value";
/** 32 bytes, base64 — exactly what secretsKey() accepts for MAILBRIDGE_SECRETS_KEY. */
const SECRETS_KEY = Buffer.from(randomBytes(32)).toString("base64");

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string;
}

/** Fake ctx.fetch: records every POST, answers `status` (default 200). */
function recordFetch(ctx: Ctx, status = 200): RecordedRequest[] {
  const calls: RecordedRequest[] = [];
  ctx.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    calls.push({ url: String(input), method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : "" });
    return new Response("ok", { status });
  }) as typeof fetch;
  return calls;
}

function makeCtx(env: NodeJS.ProcessEnv = { MAILBRIDGE_KEY_DEV: DEV_KEY, MAILBRIDGE_SECRETS_KEY: SECRETS_KEY }, dbx?: Db) {
  const cfg = parseConfig(
    `
server: { base_url: "http://mb.test" }
send: { provider: log }
inbound: { accept: ["*@getzoro.com"], store: local }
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
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-whk-")), "http://mb.test", "file-secret"),
    sender: new LogSender(),
    bus: new EventBus(),
    env,
    fetch,
    log: () => {},
  };
  return ctx;
}

const json = async (res: Response): Promise<Record<string, unknown>> => (await res.json()) as Record<string, unknown>;
const cookieOf = (res: Response): string | undefined =>
  res.headers.get("set-cookie")?.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1];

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

let seq = 0;
/** Ingest one raw message through the real pipeline (stores + parses + links mailboxes + fan-out). */
async function inject(ctx: Ctx, to: string, subject: string): Promise<string> {
  const raw = await buildMime({ from: "T <t@example.net>", to, subject, text: "hello" });
  const key = `raw/t13-${++seq}-${subject}`;
  await ctx.store.put(key, raw, "message/rfc822");
  return (await processRawObject(ctx, key)).emailId;
}

async function claim(app: ReturnType<typeof createApp>, cookie: string, local_part: string): Promise<string> {
  const res = await app.request("/v1/mailboxes", {
    method: "POST",
    headers: { "content-type": "application/json", ...authed(cookie) },
    body: JSON.stringify({ local_part }),
  });
  expect(res.status).toBe(201);
  return ((await json(res)) as { id: string }).id;
}

interface WhView {
  id: string;
  url: string;
  events: string[];
  mailbox_ids: string[] | null;
  enabled: boolean;
  secret?: string;
}

async function createWebhook(app: ReturnType<typeof createApp>, cookie: string, body: Record<string, unknown>): Promise<WhView> {
  const res = await app.request("/v1/webhooks", {
    method: "POST",
    headers: { "content-type": "application/json", ...authed(cookie) },
    body: JSON.stringify(body),
  });
  expect(res.status).toBe(201);
  return (await json(res)) as WhView;
}

const signedHeaders = (c: RecordedRequest) => ({ id: c.headers["svix-id"], ts: c.headers["svix-timestamp"], sig: c.headers["svix-signature"] });

describe("recon webhooks: CRUD, fan-out, signed delivery (sqlite)", () => {
  it("owner's mail -> exactly one svix-signed POST verifying with the create secret; other user's mail -> none", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    const other = await login(app, "mazin.biviji1@gmail.com");
    const mbx = await claim(app, user, "whkbox");
    const otherMbx = await claim(app, other, "whkother");

    const created = await createWebhook(app, user, { url: "http://listener.test/hook", events: ["email.received"] });
    expect(created.id).toMatch(/^whk_/);
    expect(created.secret).toMatch(/^whsec_/);
    expect(created.events).toEqual(["email.received"]);
    expect(created.mailbox_ids).toBeNull(); // absent = all my mailboxes

    // other user's mail first: no delivery for my webhook
    await inject(ctx, "whkother@getzoro.com", "t13 not mine");
    const otherCalls = recordFetch(ctx);
    await deliverDue(ctx);
    expect(otherCalls).toHaveLength(0);

    // my mail: queued at ingest (email.received fan-out), delivered signed
    const emailId = await inject(ctx, "whkbox@getzoro.com", "t13 mine");
    const calls = recordFetch(ctx);
    await deliverDue(ctx);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://listener.test/hook");
    const { id, ts, sig } = signedHeaders(calls[0]);
    expect(id).toBe(emailId);
    expect(verifySvix({ id, timestamp: ts, signature: sig, body: calls[0].body, secret: created.secret! })).toBe(true);
    // tampered body fails verification
    expect(verifySvix({ id, timestamp: ts, signature: sig, body: calls[0].body + "x", secret: created.secret! })).toBe(false);
    const payload = JSON.parse(calls[0].body) as { type: string; data: { email_id: string; subject: string } };
    expect(payload.type).toBe("email.received");
    expect(payload.data.email_id).toBe(emailId);
    expect(payload.data.subject).toBe("t13 mine");

    // settled ok -> processing recompute crossed into processed -> message.processed emitted once
    const row = ctx.db.prepare("SELECT processing_status FROM inbound WHERE id = ?").get(emailId) as { processing_status: string };
    expect(row.processing_status).toBe("processed");
    const evts = ctx.db.prepare("SELECT type, COUNT(*) n FROM events WHERE email_id = ? AND type IN ('message.processed','message.error') GROUP BY type").all(emailId);
    expect(evts).toEqual([{ type: "message.processed", n: 1 }]);
    const dlv = ctx.db.prepare("SELECT target, status FROM deliveries WHERE email_id = ?").all(emailId) as { target: string; status: string }[];
    expect(dlv).toEqual([{ target: `wh:${created.id}:email.received`, status: "ok" }]);
    void mbx;
  });

  it("per-event deliveries: payload matches the subscribing event, one delivery per event (F1/F2)", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "whkfixbox");

    const procOnly = await createWebhook(app, user, { url: "http://proc.test/h", events: ["message.processed"] });
    const both = await createWebhook(app, user, { url: "http://both.test/h", events: ["email.received", "message.processed"] });

    // ingest fan-out: only the email.received leg of the both-webhook queues
    const emailId = await inject(ctx, "whkfixbox@getzoro.com", "t13 per-event");
    const targets = () => ctx.db.prepare("SELECT target, status FROM deliveries WHERE email_id = ?").all(emailId) as { target: string; status: string }[];
    expect(targets()).toEqual([{ target: `wh:${both.id}:email.received`, status: "pending" }]);

    let calls = recordFetch(ctx);
    await deliverDue(ctx);
    expect(calls).toHaveLength(1);
    expect((JSON.parse(calls[0].body) as { type: string }).type).toBe("email.received");

    // ok delivery -> processed -> fan-out queues the message.processed leg of BOTH webhooks
    expect(targets().map((r) => r.target).sort()).toEqual(
      [`wh:${both.id}:email.received`, `wh:${both.id}:message.processed`, `wh:${procOnly.id}:message.processed`].sort(),
    );
    calls = recordFetch(ctx);
    await deliverDue(ctx);
    expect(calls).toHaveLength(2);
    for (const c of calls) expect((JSON.parse(c.body) as { type: string }).type).toBe("message.processed"); // F1: not email.received

    // F2: one delivery per (webhook, event) — 3 rows, all settled ok
    expect(targets().map((r) => [r.target, r.status]).sort()).toEqual(
      [
        [`wh:${both.id}:email.received`, "ok"],
        [`wh:${both.id}:message.processed`, "ok"],
        [`wh:${procOnly.id}:message.processed`, "ok"],
      ].sort(),
    );
  });

  it("message.error payload carries the processing error (F1)", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "whkerrbox");
    await createWebhook(app, user, { url: "http://fail.test/h", events: ["email.received"] });
    const errWh = await createWebhook(app, user, { url: "http://err.test/h", events: ["message.error"] });

    await inject(ctx, "whkerrbox@getzoro.com", "t13 err payload");
    recordFetch(ctx, 500);
    let now = Date.now();
    for (let i = 0; i <= RETRY_SCHEDULE_S.length; i++) {
      await deliverDue(ctx, now);
      now += ((RETRY_SCHEDULE_S[i] ?? 1) + 1) * 1000;
    } // final attempt folds the message into error -> message.error fan-out

    recordFetch(ctx); // back to 200 for the error webhook's own delivery
    const calls = recordFetch(ctx);
    await deliverDue(ctx, now);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("http://err.test/h");
    const payload = JSON.parse(calls[0].body) as { type: string; data: { email_id: string; error: string } };
    expect(payload.type).toBe("message.error");
    expect(payload.data.email_id).toBeTruthy();
    expect(payload.data.error).toBe("HTTP 500");
    void errWh;
  });

  it("CRUD scoping: list own only (admin sees all), secret never in reads, PATCH, soft DELETE, test endpoint signs", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const mbx = await claim(app, user, "whkadmbox");

    const mine = await createWebhook(app, user, { url: "http://a.test/x", events: ["message.processed"], mailbox_ids: [mbx] });
    const adminWh = await createWebhook(app, admin, { url: "http://b.test/y", events: ["email.received", "message.error"] });

    // list: user sees only theirs; admin sees both; secret only on create response
    const userList = (await json(await app.request("/v1/webhooks", { headers: authed(user) }))) as { data: WhView[] };
    expect(userList.data.map((w) => w.id)).toEqual([mine.id]);
    expect(userList.data[0].secret).toBeUndefined();
    expect(userList.data[0].mailbox_ids).toEqual([mbx]);
    const adminList = (await json(await app.request("/v1/webhooks", { headers: authed(admin) }))) as { data: WhView[] };
    expect(adminList.data.map((w) => w.id).sort()).toEqual([mine.id, adminWh.id].sort());

    // cross-user read 404s; owner reads
    expect((await app.request(`/v1/webhooks/${adminWh.id}`, { headers: authed(user) })).status).toBe(404);
    expect((await app.request(`/v1/webhooks/${mine.id}`, { headers: authed(user) })).status).toBe(200);

    // invalid payloads
    expect((await app.request("/v1/webhooks", { method: "POST", headers: { "content-type": "application/json", ...authed(user) }, body: JSON.stringify({ url: "ftp://x", events: ["email.received"] }) })).status).toBe(422);
    expect((await app.request("/v1/webhooks", { method: "POST", headers: { "content-type": "application/json", ...authed(user) }, body: JSON.stringify({ url: "http://x", events: ["nope"] }) })).status).toBe(422);
    expect((await app.request("/v1/webhooks", { method: "POST", headers: { "content-type": "application/json", ...authed(user) }, body: JSON.stringify({ url: "http://x", events: ["email.received"], mailbox_ids: ["whk-not-yours"] }) })).status).toBe(422);

    // test endpoint: one signed sample, verifiable with the create secret
    const calls = recordFetch(ctx);
    const test = (await json(await app.request(`/v1/webhooks/${mine.id}/test`, { method: "POST", headers: authed(user) }))) as { ok: boolean };
    expect(test.ok).toBe(true);
    expect(calls).toHaveLength(1);
    const { id, ts, sig } = signedHeaders(calls[0]);
    expect(verifySvix({ id, timestamp: ts, signature: sig, body: calls[0].body, secret: mine.secret! })).toBe(true);

    // PATCH disables + rewrites scope to all mailboxes
    const patched = (await json(
      await app.request(`/v1/webhooks/${mine.id}`, { method: "PATCH", headers: { "content-type": "application/json", ...authed(user) }, body: JSON.stringify({ enabled: false, mailbox_ids: null }) }),
    )) as WhView;
    expect(patched.enabled).toBe(false);
    expect(patched.mailbox_ids).toBeNull();

    // disabled webhook: fan-out queues nothing
    await inject(ctx, "whkadmbox@getzoro.com", "t13 disabled");
    await deliverDue(ctx);
    const pending = ctx.db.prepare("SELECT COUNT(*) n FROM deliveries WHERE target = ?").get(`wh:${mine.id}`) as { n: number };
    expect(pending.n).toBe(0);

    // soft delete: gone from list/detail, row retained with deleted_at
    expect((await json(await app.request(`/v1/webhooks/${mine.id}`, { method: "DELETE", headers: authed(user) })))).toMatchObject({ ok: true });
    expect((await app.request(`/v1/webhooks/${mine.id}`, { headers: authed(user) })).status).toBe(404);
    const row = ctx.db.prepare("SELECT deleted_at FROM webhooks_user WHERE id = ?").get(mine.id) as { deleted_at: string | null };
    expect(row.deleted_at).toBeTruthy();
  });

  it("secret-requiring endpoints 503 secrets_disabled without MAILBRIDGE_SECRETS_KEY", async () => {
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY });
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    const res = await app.request("/v1/webhooks", {
      method: "POST",
      headers: { "content-type": "application/json", ...authed(user) },
      body: JSON.stringify({ url: "http://x.test/h", events: ["email.received"] }),
    });
    expect(res.status).toBe(503);
    expect(await json(res)).toMatchObject({ name: "secrets_disabled" });
  });

  it("failing endpoint follows the retry schedule then marks the delivery (and message) error", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "whkfailbox");
    const wh = await createWebhook(app, user, { url: "http://flaky.test/h", events: ["email.received"] });
    const emailId = await inject(ctx, "whkfailbox@getzoro.com", "t13 failing");
    recordFetch(ctx, 500);

    // walk the full retry ladder: attempts 1..8 reschedule, attempt 9 exhausts -> failed
    let now = Date.now();
    for (let i = 0; i <= RETRY_SCHEDULE_S.length; i++) {
      await deliverDue(ctx, now);
      now += ((RETRY_SCHEDULE_S[i] ?? 1) + 1) * 1000;
    }
    const dlv = ctx.db.prepare("SELECT status, attempts, last_error FROM deliveries WHERE email_id = ? AND target = ?").get(emailId, `wh:${wh.id}:email.received`) as {
      status: string;
      attempts: number;
      last_error: string;
    };
    expect(dlv.status).toBe("failed");
    expect(dlv.attempts).toBe(RETRY_SCHEDULE_S.length + 1);
    expect(dlv.last_error).toBe("HTTP 500");
    // failed delivery folded the message into error, announced exactly once
    const row = ctx.db.prepare("SELECT processing_status, processing_error FROM inbound WHERE id = ?").get(emailId) as { processing_status: string; processing_error: string };
    expect(row.processing_status).toBe("error");
    expect(row.processing_error).toBe("HTTP 500");
    const evts = ctx.db.prepare("SELECT COUNT(*) n FROM events WHERE email_id = ? AND type = 'message.error'").get(emailId) as { n: number };
    expect(evts.n).toBe(1);
  });
});

// Same core path on the postgres adapter (TEST_DATABASE_URL): pg JSONB rows, the
// 0003 migration, fan-out and signed delivery must behave identically.
describe("recon webhooks on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("create -> owner's mail -> one signed pg-backed delivery; other user's mail none", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY, MAILBRIDGE_SECRETS_KEY: SECRETS_KEY }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const user = await login(app, "mazinbot26@gmail.com");
    const other = await login(app, "mazin.biviji1@gmail.com");
    await claim(app, user, "pgwhkbox");
    await claim(app, other, "pgwhkother");

    const created = await createWebhook(app, user, { url: "http://pglistener.test/hook", events: ["email.received", "message.processed"] });
    const row = await db.one("SELECT events_json, enabled, secret_enc FROM webhooks_user WHERE id = $1", [created.id]);
    expect(row!.enabled).toBe(true);
    expect(Array.isArray(row!.events_json)).toBe(true); // jsonb comes back parsed, never double-encoded

    await inject(ctx, "pgwhkother@getzoro.com", "pg t13 not mine");
    const otherCalls = recordFetch(ctx);
    await deliverDue(ctx);
    expect(otherCalls).toHaveLength(0);

    const emailId = await inject(ctx, "pgwhkbox@getzoro.com", "pg t13 mine");
    const calls = recordFetch(ctx);
    await deliverDue(ctx);
    expect(calls).toHaveLength(1);
    const { id, ts, sig } = signedHeaders(calls[0]);
    expect(verifySvix({ id, timestamp: ts, signature: sig, body: calls[0].body, secret: created.secret! })).toBe(true);
    const dlv = await db.one("SELECT status FROM deliveries WHERE email_id = $1 AND target = $2", [emailId, `wh:${created.id}:email.received`]);
    expect(dlv!.status).toBe("ok");
    const proc = await db.one("SELECT processing_status FROM inbound WHERE id = $1", [emailId]);
    expect(proc!.processing_status).toBe("processed");

    // F1/F2 on pg: the ok delivery's recompute fans out a second, per-event
    // delivery whose payload is message.processed (never email.received).
    const calls2 = recordFetch(ctx);
    await deliverDue(ctx);
    expect(calls2).toHaveLength(1);
    expect((JSON.parse(calls2[0].body) as { type: string }).type).toBe("message.processed");
    const dlv2 = await db.one("SELECT status FROM deliveries WHERE email_id = $1 AND target = $2", [emailId, `wh:${created.id}:message.processed`]);
    expect(dlv2!.status).toBe("ok");
    const n = await db.one("SELECT count(*)::int AS n FROM deliveries WHERE email_id = $1", [emailId]);
    expect(n!.n).toBe(2); // one delivery per event, not one per message
  });
});

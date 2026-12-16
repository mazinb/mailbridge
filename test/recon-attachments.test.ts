import { createHash } from "node:crypto";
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
import { PG_URL, copyAccounts, pgStore, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

const DEV_KEY = "dev-secret-value";
const sha256hex = (buf: Buffer | ArrayBuffer): string => createHash("sha256").update(buf as never).digest("hex");

function makeCtx(env: NodeJS.ProcessEnv = { MAILBRIDGE_KEY_DEV: DEV_KEY }, dbx?: Db) {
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
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-t08-")), "http://mb.test", "file-secret"),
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
const PDF = Buffer.from("%PDF-1.4\n%t08-test-attachment-bytes\n%%EOF\n", "utf8");

/** Ingest one raw message through the real pipeline; `attach` adds one PDF attachment. */
async function inject(ctx: Ctx, to: string, subject: string, attach = false): Promise<string> {
  const raw = await buildMime({
    from: "T <t@example.net>",
    to,
    subject,
    text: "hello",
    ...(attach
      ? { attachments: [{ filename: "t08.pdf", content: PDF.toString("base64"), content_type: "application/pdf" }] }
      : {}),
  });
  const key = `raw/t08-${++seq}-${subject}`;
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

interface AttMeta {
  id: string;
  filename: string;
  content_type: string;
  size: number;
  sha256: string;
}

describe("recon t08: scoped raw + attachments", () => {
  it("owner downloads attachment bytes matching sha256; strangers and cross-message ids 404", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, admin, "attbox");
    await claim(app, user, "attuserbox");
    const emailId = await inject(ctx, "attbox@getzoro.com", "t08 att", true);
    const otherId = await inject(ctx, "attuserbox@getzoro.com", "t08 other", true);

    // attachment metadata via the message detail, then the list endpoint
    const detail = (await json(await app.request(`/v1/messages/${emailId}`, { headers: authed(admin) }))) as {
      attachments: AttMeta[];
    };
    expect(detail.attachments).toHaveLength(1);
    const att = detail.attachments[0];
    expect(att.sha256).toBe(sha256hex(PDF));

    const list = (await json(await app.request(`/v1/messages/${emailId}/attachments`, { headers: authed(admin) }))) as {
      total: number;
      data: AttMeta[];
    };
    expect(list.total).toBe(1);
    expect(list.data[0].id).toBe(att.id);
    expect(list.data[0]).toEqual(expect.not.objectContaining({ object_key: expect.anything() }));

    // bytes: sha256 matches, attachment disposition, real content type
    const dl = await app.request(`/v1/messages/${emailId}/attachments/${att.id}`, { headers: authed(admin) });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toContain("attachment");
    expect(dl.headers.get("content-type")).toContain("application/pdf");
    const bytes = Buffer.from(await dl.arrayBuffer());
    expect(sha256hex(bytes)).toBe(att.sha256);
    expect(bytes.equals(PDF)).toBe(true);

    // another user: no visibility on admin's message -> 404 for list, bytes, raw
    expect((await app.request(`/v1/messages/${emailId}/attachments`, { headers: authed(user) })).status).toBe(404);
    expect((await app.request(`/v1/messages/${emailId}/attachments/${att.id}`, { headers: authed(user) })).status).toBe(404);
    expect((await app.request(`/v1/messages/${emailId}/raw`, { headers: authed(user) })).status).toBe(404);

    // attachment id belonging to a different message -> 404 even in scope
    const otherAtt = ((await json(await app.request(`/v1/messages/${otherId}`, { headers: authed(user) }))) as {
      attachments: AttMeta[];
    }).attachments[0];
    expect((await app.request(`/v1/messages/${emailId}/attachments/${otherAtt.id}`, { headers: authed(admin) })).status).toBe(404);

    // unknown attachment id -> 404; unauthenticated -> 401
    expect((await app.request(`/v1/messages/${emailId}/attachments/nope`, { headers: authed(admin) })).status).toBe(404);
    expect((await app.request(`/v1/messages/${emailId}/attachments/${att.id}`)).status).toBe(401);
  });

  it("raw returns the original message/rfc822 object starting with the original headers", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    await claim(app, admin, "rawbox");
    const emailId = await inject(ctx, "rawbox@getzoro.com", "t08 raw headers");

    const res = await app.request(`/v1/messages/${emailId}/raw`, { headers: authed(admin) });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("message/rfc822");
    const text = Buffer.from(await res.arrayBuffer()).toString("utf8");
    const headerBlock = text.slice(0, 600).split(/\r?\n\r?\n/)[0];
    expect(headerBlock).toMatch(/^From:/m);
    expect(headerBlock).toContain("Subject: t08 raw headers");
    expect(headerBlock).toContain("To: rawbox@getzoro.com");
    // byte-identical with the stored object
    const row = ctx.db.prepare("SELECT s3_key FROM inbound WHERE id = ?").get(emailId) as { s3_key: string };
    expect(text).toBe((await ctx.store.get(row.s3_key)).toString("utf8"));

    // admin scope=unclaimed style access is not part of raw; system key sees it too
    const legacy = await app.request(`/v1/messages/${emailId}/raw`, { headers: { authorization: `Bearer ${DEV_KEY}` } });
    expect(legacy.status).toBe(200);
    expect((await app.request(`/v1/messages/${emailId}/raw`)).status).toBe(401);
  });
});

describe("recon t08: scoped threads", () => {
  it("groups by thread_key within scope; thread detail is scoped and ordered", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, admin, "thra");
    await claim(app, user, "thrb");
    const m1 = await inject(ctx, "thra@getzoro.com", "t08 topic");
    const m2 = await inject(ctx, "thra@getzoro.com", "Re: t08 topic");
    const m3 = await inject(ctx, "thra@getzoro.com", "FWD: t08 topic"); // same normalized key
    const other = await inject(ctx, "thrb@getzoro.com", "t08 user thread");

    const adminThreads = (await json(await app.request("/v1/threads", { headers: authed(admin) }))) as {
      total: number;
      data: { thread_key: string; message_count: number; unread: number; subject: string | null }[];
    };
    const mine = adminThreads.data.find((t) => t.thread_key === "t08 topic");
    expect(mine?.message_count).toBe(3);
    expect(mine?.unread).toBe(3);
    expect(mine?.subject).toBe("FWD: t08 topic"); // latest message's subject
    expect(adminThreads.data.find((t) => t.thread_key === "t08 user thread")?.message_count).toBe(1);

    // user scope: only their own thread
    const userThreads = (await json(await app.request("/v1/threads", { headers: authed(user) }))) as {
      data: { thread_key: string }[];
    };
    expect(userThreads.data.map((t) => t.thread_key)).toEqual(["t08 user thread"]);

    // thread detail: scoped, oldest first, normalized key shared by re:/fwd: variants
    const detail = (await json(
      await app.request(`/v1/threads/${encodeURIComponent("t08 topic")}`, { headers: authed(admin) }),
    )) as { object: string; thread_key: string; message_count: number; data: { id: string }[] };
    expect(detail.object).toBe("thread");
    expect(detail.message_count).toBe(3);
    expect(detail.data.map((m) => m.id)).toEqual([m1, m2, m3]);

    // stranger gets 404 for a thread they cannot see; unknown key 404; unauth 401
    expect(
      (await app.request(`/v1/threads/${encodeURIComponent("t08 topic")}`, { headers: authed(user) })).status,
    ).toBe(404);
    expect((await app.request("/v1/threads/no-such-thread", { headers: authed(admin) })).status).toBe(404);
    expect((await app.request("/v1/threads")).status).toBe(401);

    // mailbox_id filter narrows the grouping
    const mbxList = (await json(await app.request("/v1/mailboxes", { headers: authed(user) }))) as {
      data: { id: string; address: string }[];
    };
    const userMbxId = mbxList.data.find((m) => m.address === "thrb@getzoro.com")!.id;
    const byMbx = (await json(
      await app.request(`/v1/threads?mailbox_id=${userMbxId}`, { headers: authed(admin) }),
    )) as { data: { thread_key: string }[] };
    expect(byMbx.data.map((t) => t.thread_key)).toEqual(["t08 user thread"]);
    // read state reflects in unread counts
    await app.request(`/v1/messages/${other}/read`, { method: "POST", headers: authed(user) });
    const after = (await json(await app.request("/v1/threads", { headers: authed(user) }))) as {
      data: { unread: number }[];
    };
    expect(after.data[0].unread).toBe(0);
  });
});

// Same scenarios against the postgres adapter (recon P4): attachments metadata +
// bytes, raw, and thread grouping must behave identically on ctx.dbx = postgres.
// Runs only with TEST_DATABASE_URL set (mailbridge_test); principals/claims stay
// on the leg's sync sqlite auth store (copyAccounts mirrors users+mailboxes).
describe("recon t08 on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("serves attachment metadata + bytes and raw with scoped 404s, from pg rows", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY }, db);
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, admin, "pgattbox");
    await claim(app, user, "pgattuserbox");
    await copyAccounts(db, ctx.db);
    const emailId = await inject(ctx, "pgattbox@getzoro.com", "pg t08 att", true);
    const otherId = await inject(ctx, "pgattuserbox@getzoro.com", "pg t08 other", true);

    const detail = (await json(await app.request(`/v1/messages/${emailId}`, { headers: authed(admin) }))) as {
      attachments: AttMeta[];
    };
    expect(detail.attachments).toHaveLength(1);
    const att = detail.attachments[0];
    expect(att.sha256).toBe(sha256hex(PDF));

    const list = (await json(await app.request(`/v1/messages/${emailId}/attachments`, { headers: authed(admin) }))) as {
      total: number;
      data: AttMeta[];
    };
    expect(list.total).toBe(1);
    expect(list.data[0].id).toBe(att.id);
    expect(list.data[0]).toEqual(expect.not.objectContaining({ object_key: expect.anything() }));

    const dl = await app.request(`/v1/messages/${emailId}/attachments/${att.id}`, { headers: authed(admin) });
    expect(dl.status).toBe(200);
    expect(dl.headers.get("content-disposition")).toContain("attachment");
    const bytes = Buffer.from(await dl.arrayBuffer());
    expect(sha256hex(bytes)).toBe(att.sha256);

    // raw: original headers, byte-identical with the stored object (key from pg)
    const raw = await app.request(`/v1/messages/${emailId}/raw`, { headers: authed(admin) });
    expect(raw.status).toBe(200);
    expect(raw.headers.get("content-type")).toContain("message/rfc822");
    const text = Buffer.from(await raw.arrayBuffer()).toString("utf8");
    expect(text).toContain("Subject: pg t08 att");
    const row = await db.one("SELECT s3_key FROM inbound WHERE id = $1", [emailId]);
    expect(text).toBe((await ctx.store.get(row!.s3_key as string)).toString("utf8"));

    // cross-user 404s and foreign attachment ids, mirroring the sqlite leg
    expect((await app.request(`/v1/messages/${emailId}/attachments`, { headers: authed(user) })).status).toBe(404);
    expect((await app.request(`/v1/messages/${emailId}/attachments/${att.id}`, { headers: authed(user) })).status).toBe(404);
    expect((await app.request(`/v1/messages/${emailId}/raw`, { headers: authed(user) })).status).toBe(404);
    const otherAtt = ((await json(await app.request(`/v1/messages/${otherId}`, { headers: authed(user) }))) as {
      attachments: AttMeta[];
    }).attachments[0];
    expect((await app.request(`/v1/messages/${emailId}/attachments/${otherAtt.id}`, { headers: authed(admin) })).status).toBe(404);
    expect((await app.request(`/v1/messages/${emailId}/attachments/${att.id}`)).status).toBe(401);
  });

  it.skipIf(!PG_URL)("groups threads by thread_key within scope with unread counts, from pg rows", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY }, db);
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, admin, "pgthra");
    await claim(app, user, "pgthrb");
    await copyAccounts(db, ctx.db);
    const m1 = await inject(ctx, "pgthra@getzoro.com", "pg t08 topic");
    const m2 = await inject(ctx, "pgthra@getzoro.com", "Re: pg t08 topic");
    const m3 = await inject(ctx, "pgthra@getzoro.com", "FWD: pg t08 topic"); // same normalized key
    const other = await inject(ctx, "pgthrb@getzoro.com", "pg t08 user thread");

    const adminThreads = (await json(await app.request("/v1/threads", { headers: authed(admin) }))) as {
      total: number;
      data: { thread_key: string; message_count: number; unread: number; subject: string | null }[];
    };
    const mine = adminThreads.data.find((t) => t.thread_key === "pg t08 topic");
    expect(mine?.message_count).toBe(3);
    expect(mine?.unread).toBe(3);
    expect(mine?.subject).toBe("FWD: pg t08 topic"); // latest message's subject
    expect(adminThreads.data.find((t) => t.thread_key === "pg t08 user thread")?.message_count).toBe(1);

    // user scope: only their own thread
    const userThreads = (await json(await app.request("/v1/threads", { headers: authed(user) }))) as {
      data: { thread_key: string }[];
    };
    expect(userThreads.data.map((t) => t.thread_key)).toEqual(["pg t08 user thread"]);

    // thread detail: scoped, oldest first, normalized key shared by re:/fwd: variants
    const detail = (await json(
      await app.request(`/v1/threads/${encodeURIComponent("pg t08 topic")}`, { headers: authed(admin) }),
    )) as { object: string; thread_key: string; message_count: number; data: { id: string }[] };
    expect(detail.object).toBe("thread");
    expect(detail.message_count).toBe(3);
    expect(detail.data.map((m) => m.id)).toEqual([m1, m2, m3]);

    // stranger 404; unknown key 404; unauth 401
    expect(
      (await app.request(`/v1/threads/${encodeURIComponent("pg t08 topic")}`, { headers: authed(user) })).status,
    ).toBe(404);
    expect((await app.request("/v1/threads/no-such-thread", { headers: authed(admin) })).status).toBe(404);
    expect((await app.request("/v1/threads")).status).toBe(401);

    // read state reflects in unread counts
    await app.request(`/v1/messages/${other}/read`, { method: "POST", headers: authed(user) });
    const after = (await json(await app.request("/v1/threads", { headers: authed(user) }))) as {
      data: { unread: number }[];
    };
    expect(after.data[0].unread).toBe(0);
  });
});

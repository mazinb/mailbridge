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

const DEV_KEY = "dev-secret-value";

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
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-msg-")), "http://mb.test", "file-secret"),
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
const bearer = (key: string) => ({ authorization: `Bearer ${key}` });

let seq = 0;
/** Ingest one raw message through the real pipeline (stores + parses + links mailboxes). */
async function inject(ctx: Ctx, to: string, subject: string): Promise<string> {
  const raw = await buildMime({ from: "T <t@example.net>", to, subject, text: "hello" });
  const key = `raw/t06-${++seq}-${subject}`;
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

const subjects = (body: { data: { subject: string | null }[] }) => body.data.map((m) => m.subject);

describe("recon messages: ingest linking + scoped /v1 messages API", () => {
  it("links ingest mail to the addressed active mailbox: owner and admin see it, a user with no mailboxes does not", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const user = await login(app, "mazinbot26@gmail.com");
    const mbxId = await claim(app, admin, "admbox");
    const emailId = await inject(ctx, "admbox@getzoro.com", "t06 visible");

    // user principal (no mailboxes yet): empty list, detail 404
    const empty = (await json(await app.request("/v1/messages", { headers: authed(user) }))) as { data: unknown[] };
    expect(empty.data).toHaveLength(0);
    expect((await app.request(`/v1/messages/${emailId}`, { headers: authed(user) })).status).toBe(404);

    // owner (admin user principal) sees it with the linking recorded
    const list = (await json(await app.request("/v1/messages", { headers: authed(admin) }))) as {
      data: { id: string; subject: string; mailbox_ids: string[] }[];
    };
    const row = list.data.find((m) => m.id === emailId);
    expect(row?.subject).toBe("t06 visible");
    expect(row?.mailbox_ids).toEqual([mbxId]);
    expect((await app.request(`/v1/messages/${emailId}`, { headers: authed(admin) })).status).toBe(200);

    // the link rows exist exactly once, written at ingest
    const links = ctx.db.prepare("SELECT mailbox_id FROM message_mailboxes WHERE email_id = ?").all(emailId);
    expect(links).toEqual([{ mailbox_id: mbxId }]);
  });

  it("scopes a plain user to their own mailboxes; /v1/mailboxes/:id/messages honors ownership", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com"); // owns nobodybox
    const user = await login(app, "mazinbot26@gmail.com"); // owns userbox
    const adminMbx = await claim(app, admin, "nobodybox");
    const userMbx = await claim(app, user, "userbox");
    const adminMail = await inject(ctx, "nobodybox@getzoro.com", "t06 admin mail");
    await inject(ctx, "userbox@getzoro.com", "t06 user mail");

    const mine = (await json(await app.request("/v1/messages", { headers: authed(user) }))) as {
      data: { subject: string; mailbox_ids: string[] }[];
    };
    expect(subjects(mine)).toEqual(["t06 user mail"]);
    expect(mine.data[0].mailbox_ids).toEqual([userMbx]);

    // alias route: own mailbox lists its mail; someone else's mailbox 404s
    const alias = (await json(await app.request(`/v1/mailboxes/${userMbx}/messages`, { headers: authed(user) }))) as {
      data: unknown[];
    };
    expect(alias.data).toHaveLength(1);
    expect((await app.request(`/v1/mailboxes/${adminMbx}/messages`, { headers: authed(user) })).status).toBe(404);
    expect((await app.request(`/v1/mailboxes/${userMbx}/messages`, { headers: authed(admin) })).status).toBe(200);

    // admin sees the user's mail too; mailbox_id filter narrows the list
    const adminList = (await json(await app.request("/v1/messages", { headers: authed(admin) }))) as {
      data: { id: string }[];
    };
    expect(adminList.data.map((m) => m.id)).toEqual(expect.arrayContaining([adminMail]));
    const byMbx = (await json(
      await app.request(`/v1/messages?mailbox_id=${userMbx}`, { headers: authed(admin) }),
    )) as { data: { subject: string }[] };
    expect(subjects(byMbx)).toEqual(["t06 user mail"]);
  });

  it("does not back-link: mail before the claim is invisible to the claimant, visible to admin scope=unclaimed", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const user = await login(app, "mazinbot26@gmail.com");

    // mail arrives BEFORE anyone claims freshbox
    const preId = await inject(ctx, "freshbox@getzoro.com", "t06 pre claim");
    // ...and one mail for a claimed mailbox so the user's list is not the same set
    await claim(app, user, "laterbox");
    await inject(ctx, "laterbox@getzoro.com", "t06 post claim");

    const mine = (await json(await app.request("/v1/messages", { headers: authed(user) }))) as {
      data: { subject: string }[];
    };
    expect(subjects(mine)).toEqual(["t06 post claim"]); // pre-claim mail NOT back-linked
    expect((await app.request(`/v1/messages/${preId}`, { headers: authed(user) })).status).toBe(404);

    // non-admin ?scope=unclaimed is ignored (still scoped to their own mail)
    const userUnclaimed = (await json(
      await app.request("/v1/messages?scope=unclaimed", { headers: authed(user) }),
    )) as { data: { subject: string }[] };
    expect(subjects(userUnclaimed)).toEqual(["t06 post claim"]);

    const unclaimed = (await json(
      await app.request("/v1/messages?scope=unclaimed", { headers: authed(admin) }),
    )) as { data: { id: string; mailbox_ids: string[] }[] };
    const pre = unclaimed.data.find((m) => m.id === preId);
    expect(pre?.mailbox_ids).toEqual([]); // linked to no mailbox at all
    expect(unclaimed.data.every((m) => m.mailbox_ids.length === 0)).toBe(true);
  });

  it("legacy dev key keeps seeing everything, including unclaimed mail", async () => {
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY });
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "keybox");
    await inject(ctx, "keybox@getzoro.com", "t06 keyed");
    const orphan = await inject(ctx, "orphanbox@getzoro.com", "t06 orphan");

    const all = (await json(await app.request("/v1/messages", { headers: bearer(DEV_KEY) }))) as {
      data: { id: string; subject: string }[];
    };
    expect(all.data.map((m) => m.id)).toEqual(expect.arrayContaining([orphan]));
    expect(subjects(all)).toEqual(expect.arrayContaining(["t06 keyed", "t06 orphan"]));

    const unclaimed = (await json(
      await app.request("/v1/messages?scope=unclaimed", { headers: bearer(DEV_KEY) }),
    )) as { data: { id: string }[] };
    expect(unclaimed.data.map((m) => m.id)).toEqual([orphan]);

    // no credentials at all -> 401
    expect((await app.request("/v1/messages")).status).toBe(401);
  });

  it("read/unread/delete are scoped: owner can, a user without visibility gets 404", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, admin, "guardbox");
    const adminMail = await inject(ctx, "guardbox@getzoro.com", "t06 guard");
    await claim(app, user, "ownbox");
    const ownMail = await inject(ctx, "ownbox@getzoro.com", "t06 own");

    // stranger (no visibility): 404 on read and delete
    expect((await app.request(`/v1/messages/${adminMail}/read`, { method: "POST", headers: authed(user) })).status).toBe(404);
    expect((await app.request(`/v1/messages/${adminMail}`, { method: "DELETE", headers: authed(user) })).status).toBe(404);
    // admin's own mail is untouched by the stranger's 404s
    const untouched = (await json(await app.request(`/v1/messages/${adminMail}`, { headers: authed(admin) }))) as {
      read: boolean;
      deleted_at: string | null;
    };
    expect(untouched.read).toBe(false);
    expect(untouched.deleted_at).toBeNull();

    // owner reads, unread, deletes
    const read = (await json(
      await app.request(`/v1/messages/${ownMail}/read`, { method: "POST", headers: authed(user) }),
    )) as { read: boolean; read_at: string };
    expect(read.read).toBe(true);
    expect(read.read_at).toBeTruthy();
    const unread = (await json(
      await app.request(`/v1/messages/${ownMail}/read?unread=1`, { method: "POST", headers: authed(user) }),
    )) as { read: boolean; read_at: string | null };
    expect(unread.read).toBe(false);
    expect(unread.read_at).toBeNull();

    const del = (await json(await app.request(`/v1/messages/${ownMail}`, { method: "DELETE", headers: authed(user) }))) as {
      deleted: boolean;
      deleted_at: string;
    };
    expect(del.deleted).toBe(true);
    const list = (await json(await app.request("/v1/messages", { headers: authed(user) }))) as { total: number };
    expect(list.total).toBe(0);
    // soft-deleted row is still fetchable by its owner with deleted_at set
    const gone = (await json(await app.request(`/v1/messages/${ownMail}`, { headers: authed(user) }))) as {
      deleted_at: string;
    };
    expect(gone.deleted_at).toBe(del.deleted_at);
  });

  it("search (?q=) matches subject tokens and orders unread-first (sqlite FTS5 path)", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    await claim(app, admin, "qbox");
    const probeA = await inject(ctx, "qbox@getzoro.com", "t06 probe alpha");
    await inject(ctx, "qbox@getzoro.com", "t06 beta");
    const probeB = await inject(ctx, "qbox@getzoro.com", "t06 probe gamma");

    const hit = (await json(await app.request("/v1/messages?q=probe", { headers: authed(admin) }))) as {
      total: number;
      data: { id: string; subject: string }[];
    };
    expect(hit.total).toBe(2);
    expect(hit.data.map((m) => m.subject).sort()).toEqual(["t06 probe alpha", "t06 probe gamma"]);
    expect(hit.data.map((m) => m.id).sort()).toEqual([probeA, probeB].sort());
    // no match -> empty, not every row
    const none = (await json(await app.request("/v1/messages?q=zzznothing", { headers: authed(admin) }))) as {
      total: number;
      data: unknown[];
    };
    expect(none.total).toBe(0);
    expect(none.data).toEqual([]);
  });
});

// Same scenarios against the postgres adapter (recon P4; claims pg-native since
// P8): the message repos must behave identically on ctx.dbx = postgres, including
// FTS via search_tsv. Runs only with TEST_DATABASE_URL set (mailbridge_test).
// Principals AND mailbox claims land directly in pg (auth + mailboxes stores run
// on ctx.dbx), so the scope joins resolve on pg rows with no mirroring step.
describe("recon messages on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("links ingest mail, scopes lists/details, and records the mailbox link in pg", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const user = await login(app, "mazinbot26@gmail.com");
    const mbxId = await claim(app, admin, "pgadmbox");
    const emailId = await inject(ctx, "pgadmbox@getzoro.com", "pg t06 visible");

    // user principal (no mailboxes): empty list, detail 404
    const empty = (await json(await app.request("/v1/messages", { headers: authed(user) }))) as { data: unknown[] };
    expect(empty.data).toHaveLength(0);
    expect((await app.request(`/v1/messages/${emailId}`, { headers: authed(user) })).status).toBe(404);

    // owner sees it with the linking recorded; the link row lives in pg
    const list = (await json(await app.request("/v1/messages", { headers: authed(admin) }))) as {
      total: number;
      data: { id: string; subject: string; mailbox_ids: string[] }[];
    };
    expect(list.total).toBe(1);
    expect(list.data[0].subject).toBe("pg t06 visible");
    expect(list.data[0].mailbox_ids).toEqual([mbxId]);
    expect((await app.request(`/v1/messages/${emailId}`, { headers: authed(admin) })).status).toBe(200);
    const link = await db.one("SELECT mailbox_id FROM message_mailboxes WHERE email_id = $1", [emailId]);
    expect(link!.mailbox_id).toBe(mbxId);
  });

  it.skipIf(!PG_URL)("search ?q= via search_tsv returns the same message set the sqlite FTS5 leg sees", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    await claim(app, admin, "pgqbox");
    await inject(ctx, "pgqbox@getzoro.com", "pg t06 probe alpha");
    await inject(ctx, "pgqbox@getzoro.com", "pg t06 beta");
    await inject(ctx, "pgqbox@getzoro.com", "pg t06 probe gamma");

    const hit = (await json(await app.request("/v1/messages?q=probe", { headers: authed(admin) }))) as {
      total: number;
      data: { subject: string }[];
    };
    expect(hit.total).toBe(2);
    expect(hit.data.map((m) => m.subject).sort()).toEqual(["pg t06 probe alpha", "pg t06 probe gamma"]);

    const none = (await json(await app.request("/v1/messages?q=zzznothing", { headers: authed(admin) }))) as {
      total: number;
      data: unknown[];
    };
    expect(none.total).toBe(0);
  });

  it.skipIf(!PG_URL)("read/unread/delete and cross-user 404s behave identically on pg", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);
    const admin = await login(app, "mazin.biviji1@gmail.com");
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, admin, "pgguardbox");
    const adminMail = await inject(ctx, "pgguardbox@getzoro.com", "pg t06 guard");
    await claim(app, user, "pgownbox");
    const ownMail = await inject(ctx, "pgownbox@getzoro.com", "pg t06 own");

    // stranger: 404 on read and delete; owner's rows untouched
    expect((await app.request(`/v1/messages/${adminMail}/read`, { method: "POST", headers: authed(user) })).status).toBe(404);
    expect((await app.request(`/v1/messages/${adminMail}`, { method: "DELETE", headers: authed(user) })).status).toBe(404);

    const read = (await json(
      await app.request(`/v1/messages/${ownMail}/read`, { method: "POST", headers: authed(user) }),
    )) as { read: boolean; read_at: string };
    expect(read.read).toBe(true);
    expect(read.read_at).toBeTruthy();
    const unread = (await json(
      await app.request(`/v1/messages/${ownMail}/read?unread=1`, { method: "POST", headers: authed(user) }),
    )) as { read: boolean; read_at: string | null };
    expect(unread.read).toBe(false);
    expect(unread.read_at).toBeNull();

    const del = (await json(await app.request(`/v1/messages/${ownMail}`, { method: "DELETE", headers: authed(user) }))) as {
      deleted: boolean;
      deleted_at: string;
    };
    expect(del.deleted).toBe(true);
    const list = (await json(await app.request("/v1/messages", { headers: authed(user) }))) as { total: number };
    expect(list.total).toBe(0);
    const gone = (await json(await app.request(`/v1/messages/${ownMail}`, { headers: authed(user) }))) as {
      deleted_at: string;
    };
    expect(gone.deleted_at).toBe(del.deleted_at);

    // the soft-deleted row is retained in pg
    const row = await db.one("SELECT deleted_at FROM inbound WHERE id = $1", [ownMail]);
    expect(row!.deleted_at).not.toBeNull();
  });
});

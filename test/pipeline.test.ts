import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { EventBus } from "../src/events/bus.js";
import { deliverDue } from "../src/inbound/dispatch.js";
import { processRawObject } from "../src/inbound/process.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { buildMime } from "../src/send/mime.js";
import { verifySvix } from "../src/svix.js";
import { PG_URL, pgStore, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

const SECRET = "whsec_" + Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");

function makeCtx(fetchImpl: typeof fetch, dbx?: Db) {
  const cfg = parseConfig(`
server: { base_url: "http://mb.test" }
send: { provider: log, allowed_from_domains: ["example.com"] }
inbound: { accept: ["*@example.com"], store: local }
api_keys:
  - { name: app, key_env: APP_KEY, scopes: [send, receive-read] }
targets:
  zoro: { url: "https://zoro.test/api/hook", secret_env: HOOK_SECRET }
routes:
  - { name: all, match: { to: ["*@example.com"] }, targets: [zoro] }
`, { APP_KEY: "mb_test", HOOK_SECRET: SECRET });
  const dir = mkdtempSync(join(tmpdir(), "mb-"));
  const store = new LocalStore(dir, "http://mb.test", "file-secret");
  const sender = new LogSender();
  const ctx: Ctx = { cfg, db: openDb(":memory:"), dbx, store, sender, bus: new EventBus(), env: { APP_KEY: "mb_test", HOOK_SECRET: SECRET }, fetch: fetchImpl, log: () => {} };
  return { ctx, store, sender };
}

describe("POST /emails (Resend-compatible)", () => {
  it("requires auth, enforces from-domain, sends MIME with attachment", async () => {
    const { ctx, sender } = makeCtx(fetch);
    const app = createApp(ctx);
    const body = { from: "Zoro <admin@example.com>", to: ["a@gmail.test"], subject: "Hi", text: "hello", attachments: [{ filename: "a.pdf", content: Buffer.from("PDFDATA").toString("base64"), content_type: "application/pdf" }] };
    const post = (b: unknown, key?: string) => app.request("/emails", { method: "POST", headers: { "content-type": "application/json", ...(key ? { authorization: "Bearer " + key } : {}) }, body: JSON.stringify(b) });
    expect((await post(body)).status).toBe(401);
    expect((await post({ ...body, from: "x@evil.test" }, "mb_test")).status).toBe(403);
    const ok = await post(body, "mb_test");
    expect(ok.status).toBe(200);
    expect(((await ok.json()) as { id: string }).id).toMatch(/^[0-9a-f-]{36}$/);
    expect(sender.sent).toHaveLength(1);
    expect(sender.sent[0]?.raw.toString()).toContain("a.pdf");
  });
});

describe("inbound pipeline", () => {
  it("parses raw MIME with a 5 MB attachment, signs a webhook with a working download_url, retries on failure", async () => {
    const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
    let fail = true;
    const fakeFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, headers: init.headers as Record<string, string>, body: String(init.body) });
      return new Response("{}", { status: fail ? 500 : 200 });
    }) as unknown as typeof fetch;
    const { ctx, store } = makeCtx(fakeFetch);
    const pdf = Buffer.alloc(5 * 1024 * 1024, 7);
    const raw = await buildMime({ from: "Mazin <mazin@gmail.test>", to: "alice@example.com", subject: "Statement", text: "see attached", attachments: [{ filename: "stmt.pdf", content: pdf.toString("base64"), content_type: "application/pdf" }] });
    await store.put("raw/msg1", raw, "message/rfc822");

    const res = await processRawObject(ctx, "raw/msg1");
    expect(res.status).toBe("routed");
    expect((await processRawObject(ctx, "raw/msg1")).status).toBe("duplicate");

    const t0 = Date.now();
    await deliverDue(ctx, t0);
    expect(calls).toHaveLength(1);
    expect(await deliverDue(ctx, t0 + 1000)).toBe(0); // backoff not elapsed
    fail = false;
    await deliverDue(ctx, t0 + 6000);
    expect(calls).toHaveLength(2);

    const c = calls[1]!;
    const ts = c.headers["svix-timestamp"]!;
    expect(verifySvix({ id: c.headers["svix-id"]!, timestamp: ts, signature: c.headers["svix-signature"]!, body: c.body, secret: SECRET, now: Number(ts) })).toBe(true);
    const payload = JSON.parse(c.body);
    expect(payload.type).toBe("email.received");
    expect(payload.data.to).toEqual(["alice@example.com"]);
    const att = payload.data.attachments[0];
    expect(att.size).toBe(pdf.length);
    expect(att.sha256).toBe(createHash("sha256").update(pdf).digest("hex"));

    // The URL in the webhook actually serves the bytes.
    const app = createApp(ctx);
    const u = new URL(att.download_url);
    const dl = await app.request(u.pathname + u.search);
    expect(dl.status).toBe(200);
    expect(Buffer.from(await dl.arrayBuffer()).equals(pdf)).toBe(true);

    // Resend-compatible receiving API
    const list = await app.request(`/emails/receiving/${payload.data.email_id}/attachments`, { headers: { authorization: "Bearer mb_test" } });
    expect(((await list.json()) as { data: { filename: string }[] }).data[0]?.filename).toBe("stmt.pdf");
  });

  it("ignores mail for unaccepted domains", async () => {
    const { ctx, store } = makeCtx(fetch);
    await store.put("raw/other", await buildMime({ from: "a@b.test", to: "x@elsewhere.test", subject: "s", text: "t" }), "message/rfc822");
    expect((await processRawObject(ctx, "raw/other")).status).toBe("ignored");
  });
});

// Same pipeline against the postgres adapter (recon P3): the repo SQL must be
// dialect-neutral. Runs only with TEST_DATABASE_URL set (mailbridge_test).
describe("inbound pipeline on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("stores, queues a delivery and reports duplicates through the repos", async () => {
    const db = pg!.db;
    const { ctx, store } = makeCtx(fetch, db);
    const raw = await buildMime({ from: "Mazin <mazin@gmail.test>", to: "alice@example.com", subject: "P3 pg pipeline probe", text: "hello pg" });
    await store.put("raw/pg-p3", raw, "message/rfc822");

    const res = await processRawObject(ctx, "raw/pg-p3");
    expect(res.status).toBe("routed");
    expect(res.deliveries).toEqual(["zoro"]);
    expect((await processRawObject(ctx, "raw/pg-p3")).status).toBe("duplicate");

    const row = await db.one("SELECT subject, status, text_truncated, size FROM inbound WHERE s3_key = $1", ["raw/pg-p3"]);
    expect(row!.subject).toBe("P3 pg pipeline probe");
    expect(row!.status).toBe("routed");
    expect(row!.text_truncated).toBe(false);
    expect(row!.size).toBe(Buffer.from(raw).length);

    const delivery = await db.one("SELECT target, status FROM deliveries WHERE email_id = $1", [res.emailId]);
    expect(delivery).toEqual({ target: "zoro", status: "pending" });
  });

  it.skipIf(!PG_URL)("ignores mail for unaccepted domains", async () => {
    const db = pg!.db;
    const { ctx, store } = makeCtx(fetch, db);
    await store.put("raw/pg-other", await buildMime({ from: "a@b.test", to: "x@elsewhere.test", subject: "s", text: "t" }), "message/rfc822");
    expect((await processRawObject(ctx, "raw/pg-other")).status).toBe("ignored");
    const row = await db.one("SELECT status FROM inbound WHERE s3_key = $1", ["raw/pg-other"]);
    expect(row!.status).toBe("ignored");
  });
});

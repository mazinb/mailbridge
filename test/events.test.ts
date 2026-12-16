import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { EventBus } from "../src/events/bus.js";
import { emitEvent } from "../src/events/store.js";
import { deliverDue } from "../src/inbound/dispatch.js";
import { handleSesEvent } from "../src/inbound/ses-events.js";
import { processRawObject } from "../src/inbound/process.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { buildMime } from "../src/send/mime.js";
import { PG_URL, pgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

const KEY = "mb_admin";

function makeCtx(fetchImpl: typeof fetch = fetch, cfgYaml?: string, dbx?: Db) {
  const cfg = parseConfig(
    cfgYaml ??
      `
server: { base_url: "http://mb.test" }
send: { provider: log, allowed_from_domains: ["example.com"] }
inbound: { accept: ["*@example.com"], store: local }
api_keys:
  - { name: admin, key_env: ADMIN_KEY, scopes: [admin] }
  - { name: app, key_env: APP_KEY, scopes: [send, receive-read] }
targets:
  zoro: { url: "https://zoro.test/hook", secret_env: HOOK_SECRET }
routes:
  - { name: all, match: { to: ["*@example.com"] }, targets: [zoro] }
`,
    { ADMIN_KEY: KEY, APP_KEY: "mb_send", HOOK_SECRET: "whsec_x" },
  );
  const store = new LocalStore(mkdtempSync(join(tmpdir(), "mb-ev-")), "http://mb.test", "file-secret");
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store,
    sender: new LogSender(),
    bus: new EventBus(),
    env: { ADMIN_KEY: KEY, APP_KEY: "mb_send", HOOK_SECRET: "whsec_x" },
    fetch: fetchImpl,
    log: () => {},
  };
  return ctx;
}

const auth = { authorization: `Bearer ${KEY}` };

describe("event bus", () => {
  it("preserves ordering across subscribers and isolates handler errors", async () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.on("*", () => {
      throw new Error("boom"); // must not break later handlers
    });
    bus.on(["email.received"], async (e) => {
      await Promise.resolve();
      seen.push(`a:${e.type}:${e.data.n}`);
    });
    bus.on("email.sent", (e) => seen.push(`b:${e.type}`));
    await bus.emit({ type: "email.received", ts: "t", email_id: null, source: "s", subject: null, data: { n: 1 } });
    await bus.emit({ type: "email.sent", ts: "t", email_id: null, source: "s", subject: null, data: {} });
    expect(seen).toEqual(["a:email.received:1", "b:email.sent"]);
    expect(bus.listenerCount("email.received")).toBe(2); // wildcard + typed
    const off = bus.on("*", () => seen.push("c"));
    off();
    await bus.emit({ type: "email.received", ts: "t", email_id: null, source: "s", subject: null, data: { n: 2 } });
    expect(seen).toEqual(["a:email.received:1", "b:email.sent", "a:email.received:2"]);
  });

  it("rejecting handlers do not prevent later handlers from running", async () => {
    const bus = new EventBus();
    const seen: string[] = [];
    bus.on("*", async () => {
      await new Promise((_, rej) => setTimeout(() => rej(new Error("async boom")), 1));
    });
    bus.on("*", (e) => seen.push(e.id));
    await bus.emit({ type: "email.received", ts: "t", email_id: null, source: "s", subject: null, data: {} });
    expect(seen).toHaveLength(1);
  });
});

describe("emit points", () => {
  it("email.received / ignored / quarantined from the inbound pipeline", async () => {
    const ctx = makeCtx();
    const events: string[] = [];
    ctx.bus.on("*", (e) => void events.push(e.type));
    const mk = async (to: string, from = "Mazin <mazin@gmail.test>", verdicts: Record<string, string> = {}) =>
      buildMime({
        from,
        to,
        subject: "s",
        text: "b",
        headers: Object.fromEntries(Object.entries(verdicts).map(([k, v]) => [k.replace("x-ses-", "X-SES-"), v])),
      });

    const raw1 = await mk("alice@example.com");
    const store1 = ctx.store as unknown as { put: (k: string, c: Buffer | string, t: string) => Promise<void> };
    await store1.put("raw/r1", raw1, "message/rfc822");
    expect((await processRawObject(ctx, "raw/r1")).status).toBe("routed");

    const raw2 = await mk("nobody@outside.test");
    await store1.put("raw/r2", raw2, "message/rfc822");
    expect((await processRawObject(ctx, "raw/r2")).status).toBe("ignored");

    const raw3 = await mk("alice@example.com", "Mazin <mazin@gmail.test>", { "x-ses-spam-verdict": "FAIL" });
    await store1.put("raw/r3", raw3, "message/rfc822");
    expect((await processRawObject(ctx, "raw/r3")).status).toBe("quarantined");

    expect(events).toEqual(["email.received", "email.ignored", "email.quarantined"]);
    const rows = ctx.db.prepare("SELECT type, email_id FROM events ORDER BY id").all() as { type: string; email_id: string | null }[];
    expect(rows).toHaveLength(3);
    expect(rows.every((r) => typeof r.email_id === "string" && r.email_id.length > 0)).toBe(true);
  });

  it("email.received fires for unrouted mail (accepted recipient, no matching route)", async () => {
    const ctx = makeCtx(
      undefined,
      `
server: { base_url: "http://mb.test" }
send: { provider: log, allowed_from_domains: ["example.com"] }
inbound: { accept: ["*@example.com"], store: local }
api_keys:
  - { name: admin, key_env: ADMIN_KEY, scopes: [admin] }
targets:
  zoro: { url: "https://zoro.test/hook", secret_env: HOOK_SECRET }
routes:
  - { name: alice-only, match: { to: ["alice@example.com"] }, targets: [zoro] }
`,
    );
    const types: string[] = [];
    ctx.bus.on("*", (e) => void types.push(e.type));
    const raw = await buildMime({ from: "Mazin <mazin@gmail.test>", to: "bob@example.com", subject: "unrouted", text: "b" });
    await (ctx.store as unknown as { put: (k: string, c: Buffer, t: string) => Promise<void> }).put("raw/u1", raw, "message/rfc822");
    const res = await processRawObject(ctx, "raw/u1");
    expect(res.status).toBe("unrouted");
    expect(res.deliveries).toEqual([]);
    expect(types).toEqual(["email.received"]);
    const row = ctx.db.prepare("SELECT type, email_id FROM events").get() as { type: string; email_id: string };
    expect(row).toEqual({ type: "email.received", email_id: res.emailId });
  });

  it("email.sent fires on the send API path", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const seen: string[] = [];
    ctx.bus.on("*", (e) => void seen.push(e.type));
    const res = await app.request("/emails", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: "Bearer mb_send" },
      body: JSON.stringify({ from: "a@example.com", to: ["b@x.test"], subject: "hi", text: "yo" }),
    });
    expect(res.status).toBe(200);
    expect(seen).toEqual(["email.sent"]);
    const row = ctx.db.prepare("SELECT type, source, subject FROM events").get() as { type: string; source: string; subject: string };
    expect(row).toMatchObject({ type: "email.sent", source: "api", subject: "hi" });
  });

  it("email.delivered/bounced/complained/delayed from SES events, with send linkage", async () => {
    const ctx = makeCtx();
    const types: string[] = [];
    ctx.bus.on("*", (e) => void types.push(`${e.type}:${e.email_id}`));
    ctx.db.prepare("INSERT INTO sends (id, ses_message_id, api_key, from_addr, to_json, subject, created_at, last_event, last_event_at) VALUES (?,?,?,?,?,?,?,?,?)")
      .run("send1", "ses-1", "app", "a@example.com", "[]", "Sub", new Date().toISOString(), "sent", new Date().toISOString());

    handleSesEvent(ctx, { eventType: "Send", mail: { messageId: "ses-1" } }); // not emitted
    handleSesEvent(ctx, { eventType: "Delivery", mail: { messageId: "ses-1", destination: ["b@x.test"] } });
    handleSesEvent(ctx, { eventType: "Bounce", bounceType: "Permanent", mail: { messageId: "ses-1" }, bounce: { bounceType: "Permanent", bouncedRecipients: [{ emailAddress: "b@x.test" }] } });
    handleSesEvent(ctx, { eventType: "Complaint", mail: { messageId: "ses-1" }, complaint: { complainedRecipients: [{ emailAddress: "b@x.test" }] } });
    handleSesEvent(ctx, { eventType: "DeliveryDelay", mail: { messageId: "ses-1" }, delay: { delayType: "Temporary" } });
    handleSesEvent(ctx, { eventType: "Delivery", mail: { messageId: "unknown-ses" } }); // no send row: still emitted, email_id null
    await new Promise((r) => setTimeout(r, 5)); // let fire-and-forget emits land

    expect(types).toEqual([
      "email.delivered:send1",
      "email.bounced:send1",
      "email.complained:send1",
      "email.delayed:send1",
      "email.delivered:null",
    ]);
    const bounced = ctx.db.prepare("SELECT data_json FROM events WHERE type='email.bounced'").get() as { data_json: string };
    expect(JSON.parse(bounced.data_json)).toMatchObject({ bounce_type: "Permanent", recipients: ["b@x.test"] });
    const count = (ctx.db.prepare("SELECT COUNT(*) AS n FROM events").get() as { n: number }).n;
    expect(count).toBe(5);
  });

  it("delivery.failed fires when webhook retries are exhausted", async () => {
    let calls = 0;
    const fakeFetch = (async () => {
      calls++;
      return new Response("{}", { status: 500 });
    }) as unknown as typeof fetch;
    const ctx = makeCtx(fakeFetch);
    const seen: string[] = [];
    ctx.bus.on("*", (e) => void seen.push(e.type));
    const raw = await buildMime({ from: "a@example.com", to: "alice@example.com", subject: "s", text: "b" });
    await (ctx.store as unknown as { put: (k: string, c: Buffer, t: string) => Promise<void> }).put("raw/f1", raw, "message/rfc822");
    await processRawObject(ctx, "raw/f1");
    seen.length = 0;

    let t = Date.now();
    for (let i = 0; i < 9; i++) {
      await deliverDue(ctx, t);
      t += 100_000_000; // 100 ks in ms: exceeds every single backoff entry (max 86400 s), so the next attempt is always due
    }
    expect(calls).toBe(9); // initial attempt + 8 retries, then permanent failure
    expect(seen).toEqual(["delivery.failed"]);
    const row = ctx.db.prepare("SELECT email_id, data_json FROM events WHERE type='delivery.failed'").get() as { email_id: string; data_json: string };
    expect(JSON.parse(row.data_json)).toMatchObject({ target: "zoro", attempts: 9 });
    expect(row.email_id).toBeTruthy();
  });
});

describe("events API", () => {
  it("lists, filters, 404s and requires admin auth", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    for (let i = 0; i < 3; i++) {
      await emitEvent(ctx, "email.received", { emailId: `e${i}`, source: "inbound", subject: `s${i}`, data: { i } });
    }
    await emitEvent(ctx, "email.sent", { emailId: "s1", source: "api", subject: "sent", data: {} });

    const noAuth = await app.request("/v1/events");
    expect(noAuth.status).toBe(401);

    const all = (await (await app.request("/v1/events?limit=2", { headers: auth })).json()) as { object: string; has_more: boolean; data: { type: string; data: unknown }[] };
    expect(all.object).toBe("list");
    expect(all.has_more).toBe(true);
    expect(all.data).toHaveLength(2);

    const filtered = (await (await app.request("/v1/events?type=email.sent", { headers: auth })).json()) as { data: { type: string }[] };
    expect(filtered.data.map((x) => x.type)).toEqual(["email.sent"]);

    const since = (await (await app.request(`/v1/events?type=email.received&since=${new Date(Date.now() + 60_000).toISOString()}`, { headers: auth })).json()) as { data: unknown[] };
    expect(since.data).toHaveLength(0);

    const one = (await (await app.request("/v1/events/evt_missing", { headers: auth })).status) as number;
    const got = await app.request(`/v1/events/${((await (await app.request("/v1/events?type=email.sent", { headers: auth })).json()) as { data: { id: string }[] }).data[0]!.id}`, { headers: auth });
    expect(got.status).toBe(200);
    expect(((await got.json()) as { object: string }).object).toBe("event");
    expect(one).toBe(404);
  });

  it("SSE stream delivers events emitted after subscribe", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const res = await app.request("/v1/events/stream?type=email.sent", { headers: { ...auth } });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const body = res.body!;
    const reader = (body as ReadableStream<Uint8Array>).getReader();
    const decoder = new TextDecoder();

    // Emit once subscribers exist (bus.on happens inside the stream handler; give it a microtask + tick).
    await new Promise((r) => setTimeout(r, 20));
    await emitEvent(ctx, "email.received", { source: "inbound", data: {} }); // filtered out
    await emitEvent(ctx, "email.sent", { emailId: "x", source: "api", subject: "live", data: { ok: 1 } });

    let buf = "";
    const deadline = Date.now() + 2000;
    while (!buf.includes("email.sent") && Date.now() < deadline) {
      const chunk = await Promise.race([reader.read(), new Promise<null>((r) => setTimeout(() => r(null), 500))]);
      if (!chunk) break;
      if (chunk.value) buf += decoder.decode(chunk.value, { stream: true });
    }
    await reader.cancel();
    expect(buf).toContain("event: email.sent");
    expect(buf).toContain('"subject":"live"');
    expect(buf).not.toContain("email.received"); // type filter applied
  });

  it("fetches a single event by id, 404 on missing", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const rec = await emitEvent(ctx, "email.sent", { emailId: "x", source: "api", data: {} });
    const got = await app.request(`/v1/events/${rec!.id}`, { headers: auth });
    expect(got.status).toBe(200);
    expect(((await got.json()) as { object: string; id: string }).id).toBe(rec!.id);
    expect((await app.request("/v1/events/evt_missing", { headers: auth })).status).toBe(404);
  });
});

describe.skipIf(!PG_URL)("events store on pg (recon P5)", () => {
  it("emitEvent persists through the events repo; /v1/events reads serve identical shapes from pg", async () => {
    const pg = (await pgStore())!;
    const ctx = makeCtx(undefined, undefined, pg.db);
    const app = createApp(ctx);

    // emit path: insert lands in pg AND the bus still publishes (SSE fan-out source).
    const seen: string[] = [];
    ctx.bus.on("email.sent", (e) => void seen.push(e.id));
    for (let i = 0; i < 3; i++) {
      await emitEvent(ctx, "email.received", { emailId: `e${i}`, source: "inbound", subject: `s${i}`, data: { i } });
      await new Promise((r) => setTimeout(r, 2)); // distinct ts so the ordering assert is deterministic
    }
    const sent = await emitEvent(ctx, "email.sent", { emailId: "s1", source: "api", subject: "sent", data: { ok: 1 } });
    expect(sent).not.toBeNull();
    expect(seen).toEqual([sent!.id]);

    // raw pg row: data_json is a real jsonb object (never a pre-stringified string), ts is timestamptz
    const raw = (await pg.db.one(
      "SELECT data_json, pg_typeof(ts)::text AS ts_kind FROM events WHERE id = $1",
      [sent!.id],
    )) as { data_json: unknown; ts_kind: string };
    expect(raw.ts_kind).toBe("timestamp with time zone");
    expect(raw.data_json).toEqual({ ok: 1 });

    // list endpoint: identical envelope + record shape as the sqlite legs
    const noAuth = await app.request("/v1/events");
    expect(noAuth.status).toBe(401);
    const page = (await (await app.request("/v1/events?limit=2", { headers: auth })).json()) as {
      object: string;
      has_more: boolean;
      data: { id: string; type: string; ts: string; email_id: string | null; source: string; subject: string | null; data: Record<string, unknown> }[];
    };
    expect(page.object).toBe("list");
    expect(page.has_more).toBe(true);
    expect(page.data).toHaveLength(2);
    for (const rec of [...page.data]) {
      expect(Object.keys(rec).sort()).toEqual(["data", "email_id", "id", "source", "subject", "ts", "type"]);
      expect(typeof rec.ts).toBe("string");
      expect(new Date(rec.ts).toISOString()).toBe(rec.ts); // normalized ISO, not a Date
      expect(typeof rec.data).toBe("object");
    }
    expect(page.data.map((r) => r.type)).toEqual(["email.sent", "email.received"]); // ts DESC

    // filters: type, past since (text param vs timestamptz), future since
    const filtered = (await (await app.request("/v1/events?type=email.sent", { headers: auth })).json()) as { data: { type: string }[] };
    expect(filtered.data.map((x) => x.type)).toEqual(["email.sent"]);
    const sincePast = (await (await app.request(`/v1/events?since=${new Date(Date.now() - 60_000).toISOString()}`, { headers: auth })).json()) as { data: unknown[] };
    expect(sincePast.data).toHaveLength(4);
    const sinceFuture = (await (await app.request(`/v1/events?since=${new Date(Date.now() + 60_000).toISOString()}`, { headers: auth })).json()) as { data: unknown[] };
    expect(sinceFuture.data).toHaveLength(0);

    // single fetch + 404 through the repo read
    const got = await app.request(`/v1/events/${sent!.id}`, { headers: auth });
    expect(got.status).toBe(200);
    const one = (await got.json()) as { object: string; id: string; data: Record<string, unknown> };
    expect(one.object).toBe("event");
    expect(one.id).toBe(sent!.id);
    expect(one.data).toEqual({ ok: 1 });
    expect((await app.request("/v1/events/evt_missing", { headers: auth })).status).toBe(404);
  });
});

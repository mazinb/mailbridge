import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { migrate, openDb } from "../src/db.js";
import { EventBus } from "../src/events/bus.js";
import { deliverDue } from "../src/inbound/dispatch.js";
import { processRawObject } from "../src/inbound/process.js";
import { LocalStore } from "../src/inbound/store.js";
import { buildMime } from "../src/send/mime.js";
import { LogSender } from "../src/send/log.js";
import { replay } from "../src/inbound/dispatch.js";
import { PG_URL, pgStore, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

function makeCtx(fetchImpl: typeof fetch, dbx?: Db) {
  const cfg = parseConfig(`
server: { base_url: "http://mb.test" }
send: { provider: log, allowed_from_domains: ["example.com"] }
inbound: { accept: ["*@example.com"], store: local }
api_keys:
  - { name: app, key_env: APP_KEY, scopes: [admin] }
targets:
  zoro: { url: "https://zoro.test/api/hook", secret_env: HOOK_SECRET }
routes:
  # only alice is routed: mail to any other accepted address stays unrouted
  - { name: alice, match: { to: ["alice@example.com"] }, targets: [zoro] }
`, { APP_KEY: "mb_test", HOOK_SECRET: "whsec_test" });
  const dir = mkdtempSync(join(tmpdir(), "mb-proc-"));
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(dir, "http://mb.test", "file-secret"),
    sender: new LogSender(),
    bus: new EventBus(),
    env: { APP_KEY: "mb_test", HOOK_SECRET: "whsec_test" },
    fetch: fetchImpl,
    log: () => {},
  };
  return ctx;
}

const statusOf = (ctx: Ctx, emailId: string): { processing_status: string | null; processing_error: string | null; processed_at: string | null } =>
  ctx.db.prepare("SELECT processing_status, processing_error, processed_at FROM inbound WHERE id = ?").get(emailId) as never;

async function inject(ctx: Ctx, to: string, subject: string): Promise<string> {
  const raw = await buildMime({ from: "T <t@example.net>", to, subject, text: "hello" });
  await ctx.store.put(`raw/${subject}`, raw, "message/rfc822");
  return (await processRawObject(ctx, `raw/${subject}`)).emailId;
}

describe("processing_status per message", () => {
  it("a: unrouted mail with no workflow -> unprocessed", async () => {
    const ctx = makeCtx(fetch);
    const id = await inject(ctx, "bob@example.com", "t02 unrouted");
    expect(ctx.db.prepare("SELECT status FROM inbound WHERE id = ?").get(id).status).toBe("unrouted");
    expect(statusOf(ctx, id).processing_status).toBe("unprocessed");
    expect(statusOf(ctx, id).processing_error).toBeNull();
  });

  it("b: routed + delivery 200 -> processed with processed_at", async () => {
    const calls: unknown[] = [];
    const okFetch = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = makeCtx(okFetch);
    const id = await inject(ctx, "alice@example.com", "t02 routed ok");
    expect(statusOf(ctx, id).processing_status).toBe("pending"); // delivery queued, not yet attempted
    await deliverDue(ctx);
    expect(calls).toHaveLength(1);
    const s = statusOf(ctx, id);
    expect(s.processing_status).toBe("processed");
    expect(s.processed_at).toBeTruthy();
  });

  it("c: delivery fails all attempts -> error with processing_error", async () => {
    const failFetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
    const ctx = makeCtx(failFetch);
    const id = await inject(ctx, "alice@example.com", "t02 delivery fail");
    const t0 = Date.now();
    for (let i = 0; i < 10; i++) await deliverDue(ctx, t0 + i * 200_000_000); // 55 h steps: exhaust RETRY_SCHEDULE_S
    expect(ctx.db.prepare("SELECT status FROM deliveries WHERE email_id = ?").get(id).status).toBe("failed");
    const s = statusOf(ctx, id);
    expect(s.processing_status).toBe("error");
    expect(s.processing_error).toBe("HTTP 500");
  });

  it("d: ignored -> skipped", async () => {
    const ctx = makeCtx(fetch);
    const id = await inject(ctx, "x@elsewhere.test", "t02 ignored");
    expect(ctx.db.prepare("SELECT status FROM inbound WHERE id = ?").get(id).status).toBe("ignored");
    expect(statusOf(ctx, id).processing_status).toBe("skipped");
  });

  it("e: migrate() twice is a no-op", async () => {
    const ctx = makeCtx(fetch);
    await inject(ctx, "bob@example.com", "t02 mf a");
    await inject(ctx, "x@elsewhere.test", "t02 mf b");
    const snap = () => ctx.db.prepare("SELECT id, processing_status, processing_error, processed_at FROM inbound ORDER BY id").all();
    const before = snap();
    for (const row of before as { processing_status: string | null }[]) expect(row.processing_status).not.toBeNull();
    migrate(ctx.db);
    migrate(ctx.db);
    expect(snap()).toEqual(before);
  });

  it("messages API exposes processing_status and filters by it", async () => {
    const ctx = makeCtx(fetch);
    const app = createApp(ctx);
    await inject(ctx, "bob@example.com", "t02 api a");
    await inject(ctx, "x@elsewhere.test", "t02 api b");
    const list = JSON.parse(await (await app.request("/v1/messages?limit=50", { headers: { authorization: "Bearer mb_test" } })).text()) as {
      data: { processing_status: string | null }[];
    };
    expect(list.data.length).toBe(2);
    expect(list.data.every((m) => m.processing_status !== null)).toBe(true);
    const un = JSON.parse(await (await app.request("/v1/messages?processing_status=unprocessed", { headers: { authorization: "Bearer mb_test" } })).text()) as {
      total: number;
    };
    expect(un.total).toBe(1);
    const sk = JSON.parse(await (await app.request("/v1/messages?processing_status=skipped", { headers: { authorization: "Bearer mb_test" } })).text()) as {
      total: number;
    };
    expect(sk.total).toBe(1);
  });
});

/** processing state as stored in pg (pg legs read the repo-written rows, never the sync sqlite handle). */
const pgStatus = async (pg: PgStore, emailId: string) =>
  (await pg.db.one("SELECT processing_status, processing_error, processed_at FROM inbound WHERE id = $1", [emailId]))!;

const pgDelivery = async (pg: PgStore, emailId: string) =>
  (await pg.db.one("SELECT status, attempts, next_attempt_at FROM deliveries WHERE email_id = $1", [emailId]))!;

describe.skipIf(!PG_URL)("processing + dispatch on pg (recon P6)", () => {
  it("ingest queues a pg delivery (pending) and a 200 dispatch settles it processed", async () => {
    const pg = (await pgStore())!;
    const calls: unknown[] = [];
    const okFetch = (async (url: unknown, init: RequestInit) => {
      calls.push({ url, init });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = makeCtx(okFetch, pg.db);

    const id = await inject(ctx, "alice@example.com", "p6 pg ok");
    let d = await pgDelivery(pg, id);
    expect(d.status).toBe("pending");
    expect(Number(d.attempts)).toBe(0);
    expect(Number(d.next_attempt_at)).toBeLessThanOrEqual(Date.now()); // epoch-ms, due now
    expect((await pgStatus(pg, id)).processing_status).toBe("pending");

    await deliverDue(ctx);
    expect(calls).toHaveLength(1);
    d = await pgDelivery(pg, id);
    expect(d).toMatchObject({ status: "ok", attempts: 1 });
    const s = await pgStatus(pg, id);
    expect(s.processing_status).toBe("processed");
    expect(s.processed_at).not.toBeNull();
  });

  it("delivery failure exhausts RETRY_SCHEDULE_S on pg (epoch-ms backoff) -> error with last error", async () => {
    const pg = (await pgStore())!;
    const failFetch = (async () => new Response("{}", { status: 500 })) as unknown as typeof fetch;
    const ctx = makeCtx(failFetch, pg.db);
    const id = await inject(ctx, "alice@example.com", "p6 pg fail");
    const t0 = Date.now();

    await deliverDue(ctx, t0);
    let d = await pgDelivery(pg, id);
    expect(d.status).toBe("pending"); // retried, not dead
    expect(Number(d.attempts)).toBe(1);
    expect(Number(d.next_attempt_at)).toBe(t0 + 5_000); // RETRY_SCHEDULE_S[0], epoch-ms round-trip

    for (let i = 1; i <= 9; i++) await deliverDue(ctx, t0 + i * 200_000_000); // 55 h steps: exhaust the schedule
    d = await pgDelivery(pg, id);
    expect(d.status).toBe("failed");
    const s = await pgStatus(pg, id);
    expect(s.processing_status).toBe("error");
    expect(s.processing_error).toBe("HTTP 500");
  });

  it("replay requeues a settled delivery and recompute follows on pg", async () => {
    const pg = (await pgStore())!;
    const okFetch = (async () => new Response("{}", { status: 200 })) as unknown as typeof fetch;
    const ctx = makeCtx(okFetch, pg.db);
    const id = await inject(ctx, "alice@example.com", "p6 pg replay");
    await deliverDue(ctx);
    expect((await pgDelivery(pg, id)).status).toBe("ok");

    expect(await replay(ctx, id)).toBe(1);
    const d = await pgDelivery(pg, id);
    expect(d).toMatchObject({ status: "pending", attempts: 0 });
    // replay is a pure requeue (no recompute of its own, matching the sqlite path);
    // the next dispatch attempt settles the row again
    expect((await pgStatus(pg, id)).processing_status).toBe("processed");
    await deliverDue(ctx);
    expect(await pgDelivery(pg, id)).toMatchObject({ status: "ok", attempts: 1 });
    expect((await pgStatus(pg, id)).processing_status).toBe("processed");
  });

  it("unrouted -> unprocessed and ignored -> skipped on pg", async () => {
    const pg = (await pgStore())!;
    const ctx = makeCtx(fetch, pg.db);
    const unrouted = await inject(ctx, "bob@example.com", "p6 pg unrouted");
    expect((await pgStatus(pg, unrouted)).processing_status).toBe("unprocessed");
    const ignored = await inject(ctx, "x@elsewhere.test", "p6 pg ignored");
    expect((await pgStatus(pg, ignored)).processing_status).toBe("skipped");
  });
});

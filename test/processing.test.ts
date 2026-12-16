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

function makeCtx(fetchImpl: typeof fetch) {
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

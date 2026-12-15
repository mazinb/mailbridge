import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { r2PullOnce, r2PullSource, type R2PullClient } from "../src/inbound/r2.js";
import { createSources, type InboundSource } from "../src/inbound/sources.js";
import { EventBus } from "../src/events/bus.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { buildMime } from "../src/send/mime.js";

/** In-memory R2 stand-in. */
class FakeR2 implements R2PullClient {
  objects = new Map<string, Buffer>();
  deleted: string[] = [];
  failGet = new Set<string>();
  async listKeys(prefix: string): Promise<string[]> {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix)).sort();
  }
  async get(key: string): Promise<Buffer> {
    if (this.failGet.has(key)) throw new Error("boom");
    const v = this.objects.get(key);
    if (!v) throw new Error("NoSuchKey " + key);
    return v;
  }
  async del(key: string): Promise<void> {
    this.deleted.push(key);
    this.objects.delete(key);
  }
}

function makeCtx(sources: string[]) {
  const cfg = parseConfig(`
send: { provider: log, allowed_from_domains: ["example.com"] }
inbound: { accept: ["*@example.com"], store: local, sources: ${JSON.stringify(sources)} }
targets:
  zoro: { url: "https://zoro.test/api/hook", secret_env: HOOK_SECRET }
routes:
  - { name: all, match: { to: ["*@example.com"] }, targets: [zoro] }
`, { HOOK_SECRET: "whsec_x" });
  const dir = mkdtempSync(join(tmpdir(), "mb-src-"));
  const ctx: Ctx = { cfg, db: openDb(":memory:"), store: new LocalStore(dir, "http://mb.test", "file-secret"), sender: new LogSender(), bus: new EventBus(), env: {}, fetch: fetch, log: () => {} };
  return ctx;
}

const eml = (to: string, subject: string) => buildMime({ from: "mazin@gmail.test", to, subject, text: "x" });

describe("r2-pull source", () => {
  const opts = { prefix: "raw/", intervalMs: 3_600_000, deleteAfterProcess: true };

  it("pulls, stores, runs the pipeline and deletes; retries failed objects", async () => {
    const ctx = makeCtx(["r2-pull"]);
    const r2 = new FakeR2();
    r2.objects.set("raw/a.eml", await eml("alice@example.com", "a"));
    r2.objects.set("raw/b.eml", await eml("bob@example.com", "b"));
    r2.objects.set("raw/c.eml", await eml("carol@example.com", "c"));
    r2.failGet.add("raw/c.eml");

    const seen = new Set<string>();
    expect(await r2PullOnce(ctx, r2, opts, seen)).toBe(2); // c failed, stays for retry
    expect((ctx.db.prepare("SELECT COUNT(*) n FROM inbound").get() as { n: number }).n).toBe(2);
    expect(r2.deleted.sort()).toEqual(["raw/a.eml", "raw/b.eml"]);

    r2.failGet.clear();
    expect(await r2PullOnce(ctx, r2, opts, seen)).toBe(1);
    expect((ctx.db.prepare("SELECT COUNT(*) n FROM inbound").get() as { n: number }).n).toBe(3);
    expect(await r2PullOnce(ctx, r2, opts, seen)).toBe(0); // drained
  });

  it("is duplicate-safe when objects reappear without deletion", async () => {
    const ctx = makeCtx(["r2-pull"]);
    const r2 = new FakeR2();
    const body = await eml("alice@example.com", "again");
    r2.objects.set("raw/a.eml", body);
    const seen = new Set<string>();
    const noDelete = { ...opts, deleteAfterProcess: false };

    expect(await r2PullOnce(ctx, r2, noDelete, seen)).toBe(1);
    expect(await r2PullOnce(ctx, r2, { ...noDelete, intervalMs: 1 }, new Set<string>())).toBe(1); // re-listed, processed as duplicate
    expect((ctx.db.prepare("SELECT COUNT(*) n FROM inbound").get() as { n: number }).n).toBe(1);
    expect((ctx.db.prepare("SELECT COUNT(*) n FROM deliveries").get() as { n: number }).n).toBe(1);
  });

  it("respects the prefix and starts/stops cleanly from config", async () => {
    const ctx = makeCtx(["r2-pull"]);
    const r2 = new FakeR2();
    r2.objects.set("att/x", Buffer.from("not mail"));
    r2.objects.set("raw/a.eml", await eml("alice@example.com", "a"));
    const seen = new Set<string>();
    expect(await r2PullOnce(ctx, r2, opts, seen)).toBe(1);

    const source = r2PullSource(ctx, r2, { ...opts, intervalMs: 10 });
    source.start();
    source.start(); // idempotent
    await new Promise((r) => setTimeout(r, 50));
    await source.stop();
    await source.stop(); // safe twice
  });
});

describe("source registry", () => {
  it("defaults to http-ingest only", () => {
    expect(parseConfig("").inbound.sources).toEqual(["http-ingest"]);
  });

  it("builds configured sources, skips unknown names, and lifecycle is safe", async () => {
    const ctx = makeCtx(["http-ingest", "sqs", "r2-pull", "carrier-pigeon"]);
    const sources: InboundSource[] = createSources(ctx);
    expect(sources.map((s) => s.name)).toEqual(["http-ingest", "sqs", "r2-pull"]);
    for (const s of sources) await s.start(); // no queues / no r2 config: idle, must not throw
    for (const s of sources) await s.stop();
    await stopTwice(sources);
  });

  async function stopTwice(sources: InboundSource[]) {
    for (const s of sources) await s.stop();
  }
});

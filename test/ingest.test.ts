import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHmac } from "node:crypto";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { canonicalString, sha256Hex, signIngest, verifyIngestSignature, withinClockSkew } from "../src/ingest/sign.js";
import { EventBus } from "../src/events/bus.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { buildMime } from "../src/send/mime.js";
import { PG_URL, pgStore, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

const SECRET = "ingest-secret-for-tests";

function makeCtx(env: NodeJS.ProcessEnv = { INGEST_SECRET: SECRET, HOOK_SECRET: "whsec_x" }, dbx?: Db) {
  const cfg = parseConfig(
    `
server: { base_url: "http://mb.test" }
send: { provider: log, allowed_from_domains: ["example.com"] }
ingest: { rate_limit_per_minute: ${Number(env.RATE_LIMIT ?? 120)} }
inbound: { accept: ["*@example.com"], store: local }
targets:
  zoro: { url: "https://zoro.test/api/hook", secret_env: HOOK_SECRET }
routes:
  - { name: all, match: { to: ["*@example.com"] }, targets: [zoro] }
`,
    env,
  );
  const dir = mkdtempSync(join(tmpdir(), "mb-ingest-"));
  const ctx: Ctx = { cfg, db: openDb(":memory:"), dbx, store: new LocalStore(dir, "http://mb.test", "file-secret"), sender: new LogSender(), bus: new EventBus(), env, fetch: fetch, log: () => {} };
  return { ctx };
}

/** Signs with an independent crypto callsite (not signIngest) so the tests cross-check the impl. */
function signedPost(app: ReturnType<typeof createApp>, body: Buffer | string, opts: { ts?: number; secret?: string; headers?: Record<string, string> } = {}) {
  const ts = String(opts.ts ?? Math.floor(Date.now() / 1000));
  const sig = createHmac("sha256", opts.secret ?? SECRET).update(`${ts}:${sha256Hex(body)}`).digest("hex");
  return app.request("/ingest/raw", {
    method: "POST",
    headers: { "x-mailbridge-timestamp": ts, "x-mailbridge-signature": sig, ...(opts.headers ?? {}) },
    body,
  });
}

const smallEml = async () =>
  buildMime({ from: "Mazin <mazin@gmail.test>", to: "alice@example.com", subject: "Hello ingest", text: "hi" });

describe("ingest signing", () => {
  it("uses the Worker-shared canonical string `${ts}:${sha256hex}` and matches an independent HMAC", () => {
    expect(canonicalString(1700000000, "abc")).toBe("1700000000:abc");
    const body = Buffer.from("hello body");
    const sig = signIngest("sekrit", 1700000000, sha256Hex(body));
    // Hardcoded vector: HMAC-SHA256("sekrit", "1700000000:" + sha256hex("hello body"))
    expect(sig).toBe("f6f73658ab7546dab748f5a4b2bdd8a6e5e269ff4d3be4fca0fb35668a178559");
    expect(verifyIngestSignature("sekrit", 1700000000, sha256Hex(body), sig)).toBe(true);
    expect(verifyIngestSignature("other", 1700000000, sha256Hex(body), sig)).toBe(false);
    expect(verifyIngestSignature("sekrit", 1700000001, sha256Hex(body), sig)).toBe(false);
    expect(verifyIngestSignature("sekrit", 1700000000, sha256Hex("tampered"), sig)).toBe(false);
  });

  it("compares constant-time and survives wrong-length signatures", () => {
    const ts = 1700000000;
    const sha = sha256Hex("x");
    expect(verifyIngestSignature("s", ts, sha, "abc")).toBe(false); // shorter
    expect(verifyIngestSignature("s", ts, sha, `${signIngest("s", ts, sha)}ff`)).toBe(false); // longer
    expect(verifyIngestSignature("s", ts, sha, "z".repeat(64))).toBe(false); // same length, wrong
  });

  it("enforces the ±skew window edges", () => {
    const now = 1_700_000_000;
    expect(withinClockSkew(now - 300, now, 300)).toBe(true);
    expect(withinClockSkew(now + 300, now, 300)).toBe(true);
    expect(withinClockSkew(now - 301, now, 300)).toBe(false);
    expect(withinClockSkew(now + 301, now, 300)).toBe(false);
    expect(withinClockSkew(Number.NaN, now, 300)).toBe(false);
  });
});

describe("POST /ingest/raw", () => {
  it("stores raw, runs the pipeline once, and replays idempotently", async () => {
    const { ctx } = makeCtx();
    const app = createApp(ctx);
    const raw = await smallEml();

    const ok = await signedPost(app, raw);
    expect(ok.status).toBe(200);
    const first = (await ok.json()) as { email_id: string; status: string; deliveries: string[]; idempotent: boolean };
    expect(first.idempotent).toBe(false);
    expect(first.status).toBe("routed");
    expect(first.deliveries).toEqual(["zoro"]);

    // Raw object stored under the content sha; pipeline produced exactly one row + one delivery.
    const sha = sha256Hex(raw);
    expect((await ctx.store.get(`raw/ingest/${sha}`)).equals(Buffer.from(raw))).toBe(true);
    expect((ctx.db.prepare("SELECT COUNT(*) n FROM inbound").get() as { n: number }).n).toBe(1);
    expect((ctx.db.prepare("SELECT COUNT(*) n FROM deliveries").get() as { n: number }).n).toBe(1);

    const replay = await signedPost(app, raw);
    expect(replay.status).toBe(200);
    const again = (await replay.json()) as typeof first;
    expect(again).toEqual({ ...first, idempotent: true });
    expect((ctx.db.prepare("SELECT COUNT(*) n FROM inbound").get() as { n: number }).n).toBe(1);
    expect((ctx.db.prepare("SELECT COUNT(*) n FROM deliveries").get() as { n: number }).n).toBe(1);
  });

  it("rejects missing/malformed headers, stale timestamps, bad signatures and oversize bodies", async () => {
    const { ctx } = makeCtx();
    const app = createApp(ctx);
    const raw = await smallEml();

    const bare = await app.request("/ingest/raw", { method: "POST", headers: { "x-mailbridge-timestamp": "1" }, body: raw });
    expect(bare.status).toBe(400);
    const noTs = await app.request("/ingest/raw", { method: "POST", headers: { "x-mailbridge-signature": "x".repeat(64) }, body: raw });
    expect(noTs.status).toBe(400);
    const badTs = await app.request("/ingest/raw", {
      method: "POST",
      headers: { "x-mailbridge-timestamp": "soon", "x-mailbridge-signature": "x".repeat(64) },
      body: raw,
    });
    expect(badTs.status).toBe(400);

    const now = Math.floor(Date.now() / 1000);
    expect((await signedPost(app, raw, { ts: now - 301 })).status).toBe(401); // just outside window
    expect((await signedPost(app, raw, { ts: now + 400 })).status).toBe(401);
    expect((await signedPost(app, raw, { secret: "wrong-secret" })).status).toBe(401);

    const big = Buffer.alloc(25 * 1024 * 1024 + 1, 1);
    expect((await signedPost(app, big)).status).toBe(413);
  });

  it("accepts a signature at the exact window edge and is rate limited per config", async () => {
    const { ctx } = makeCtx({ INGEST_SECRET: SECRET, HOOK_SECRET: "whsec_x", RATE_LIMIT: "2" });
    const app = createApp(ctx);
    const raw = await smallEml();

    expect((await signedPost(app, raw, { ts: Math.floor(Date.now() / 1000) - 300 })).status).toBe(200);
    // New body each time so only the rate limiter can reject.
    const eml = (i: number) => buildMime({ from: "mazin@gmail.test", to: "alice@example.com", subject: `r${i}`, text: "x" });
    expect((await signedPost(app, await eml(1))).status).toBe(200);
    expect((await signedPost(app, await eml(2))).status).toBe(429);
  });

  it("end-to-end: signs a 5 MB synthetic .eml and stores it through the app", async () => {
    const { ctx } = makeCtx();
    const app = createApp(ctx);
    const pdf = Buffer.alloc(5 * 1024 * 1024, 7);
    const raw = await buildMime({
      from: "Mazin <mazin@gmail.test>",
      to: "alice@example.com",
      subject: "Statement",
      text: "see attached",
      attachments: [{ filename: "stmt.pdf", content: pdf.toString("base64"), content_type: "application/pdf" }],
    });

    const res = await signedPost(app, raw);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { email_id: string; status: string };
    expect(body.status).toBe("routed");

    const row = ctx.db.prepare("SELECT id, size, message_id FROM inbound WHERE id = ?").get(body.email_id) as { id: string; size: number; message_id: string | null };
    expect(row.size).toBe(Buffer.from(raw).length);
    expect(row.message_id).toBeTruthy();

    const att = ctx.db.prepare("SELECT size, sha256, object_key FROM attachments WHERE email_id = ?").get(body.email_id) as { size: number; sha256: string; object_key: string };
    expect(att.size).toBe(pdf.length);
    expect(att.sha256).toBe(sha256Hex(pdf));
    expect((await ctx.store.get(att.object_key)).equals(pdf)).toBe(true);

    const replay = await signedPost(app, raw);
    expect(((await replay.json()) as { idempotent: boolean; email_id: string }).idempotent).toBe(true);
  });

  it("is absent when the http-ingest source is disabled", async () => {
    const { ctx } = makeCtx();
    ctx.cfg.inbound.sources = [];
    const app = createApp(ctx);
    expect((await app.request("/ingest/raw", { method: "POST", body: "x" })).status).toBe(404);
  });
});

// Same route against the postgres adapter (recon P3): the dedupe lookup and the
// idempotent replay read the pg rows through the repos.
describe("POST /ingest/raw on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("stores via the repos, dedupes on the pg row and replays idempotently", async () => {
    const db = pg!.db;
    const { ctx } = makeCtx(undefined, db);
    const app = createApp(ctx);
    const raw = await smallEml();

    const ok = await signedPost(app, raw);
    expect(ok.status).toBe(200);
    const first = (await ok.json()) as { email_id: string; status: string; deliveries: string[]; idempotent: boolean };
    expect(first.status).toBe("routed");
    expect(first.deliveries).toEqual(["zoro"]);
    expect(first.idempotent).toBe(false);

    const sha = sha256Hex(raw);
    const row = await db.one("SELECT id, status FROM inbound WHERE s3_key = $1", [`raw/ingest/${sha}`]);
    expect(row!.id).toBe(first.email_id);
    expect(row!.status).toBe("routed");
    const delivery = await db.one("SELECT target, status FROM deliveries WHERE email_id = $1", [first.email_id]);
    expect(delivery).toEqual({ target: "zoro", status: "pending" });

    const replay = await signedPost(app, raw);
    expect(replay.status).toBe(200);
    const again = (await replay.json()) as typeof first;
    expect(again).toEqual({ ...first, idempotent: true });
    const n = await db.one("SELECT count(*)::int AS n FROM inbound WHERE s3_key = $1", [`raw/ingest/${sha}`]);
    expect(n!.n).toBe(1);
  });
});

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { describe, expect, it, beforeAll, afterAll } from "vitest";
import { createApp } from "../src/app.js";
import { EventBus } from "../src/events/bus.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { injectRawMessage } from "../src/dev/inject.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { PG_URL, pgStore, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

const ADMIN_KEY = "mb_dev_admin";

function makeCtx(dbx?: Db) {
  const cfg = parseConfig(
    `
server: { base_url: "http://mb.test" }
send: { provider: log, allowed_from_domains: [example.com] }
inbound: { accept: ["*@example.com"], store: local }
api_keys:
  - { name: dev-admin, key_env: ADMIN_KEY, scopes: [admin] }
targets:
  sink: { url: "http://sink.test/hook", secret_env: HOOK_SECRET }
routes:
  - { name: all, match: { to: ["*@example.com"] }, targets: [sink] }
`,
    { ADMIN_KEY, HOOK_SECRET: "whsec_dev" },
  );
  const dir = mkdtempSync(join(tmpdir(), "mb-inject-"));
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(dir, "http://mb.test", "file-secret"),
    sender: new LogSender(),
    bus: new EventBus(),
    env: { ADMIN_KEY, HOOK_SECRET: "whsec_dev" },
    fetch,
    log: () => {},
  };
  return { ctx, app: createApp(ctx) };
}

describe("dev injector (in-process, no network)", () => {
  it("injects the 5 MB pdf fixture end-to-end: message + attachment stored, sha256 matches", async () => {
    const { ctx } = makeCtx();
    const raw = readFileSync(new URL("./fixtures/pdf-5mb.eml", import.meta.url));
    const res = await injectRawMessage(ctx, raw);
    expect(res.status).toBe("routed");
    expect(res.deliveries).toEqual(["sink"]);

    const msg = ctx.db.prepare("SELECT subject, size FROM inbound WHERE id = ?").get(res.emailId) as { subject: string; size: number };
    expect(msg.subject).toBe("Statement with big PDF");
    expect(msg.size).toBeGreaterThan(5 * 1024 * 1024);

    const att = ctx.db.prepare("SELECT filename, size, sha256, object_key, content_type FROM attachments WHERE email_id = ?").get(res.emailId) as {
      filename: string;
      size: number;
      sha256: string;
      object_key: string;
      content_type: string;
    };
    expect(att.filename).toBe("statement.pdf");
    expect(att.content_type).toBe("application/pdf");
    expect(att.size).toBe(5242892); // the fixture's exact PDF payload size

    const stored = await ctx.store.get(att.object_key);
    expect(stored.length).toBe(5242892);
    expect(createHash("sha256").update(stored).digest("hex")).toBe(att.sha256);

    // a pending webhook delivery was queued for the configured target
    const d = ctx.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE email_id = ?").get(res.emailId) as { n: number };
    expect(d.n).toBe(1);
  });

  it("injects the inline-image fixture with a content-id attachment", async () => {
    const { ctx } = makeCtx();
    const res = await injectRawMessage(ctx, readFileSync(new URL("./fixtures/inline-image.eml", import.meta.url)));
    const att = ctx.db.prepare("SELECT filename, content_id, disposition FROM attachments WHERE email_id = ?").get(res.emailId) as {
      filename: string;
      content_id: string | null;
      disposition: string | null;
    };
    expect(att.filename).toBe("logo.png");
    expect(att.content_id).toContain("logo1");
  });
});

describe("POST /dev/inbound", () => {
  it("requires the admin key and ingests a raw .eml body", async () => {
    const { app, ctx } = makeCtx();
    const raw = readFileSync(new URL("./fixtures/plain.eml", import.meta.url));

    const noAuth = await app.request("/dev/inbound", { method: "POST", headers: { "content-type": "message/rfc822" }, body: raw });
    expect(noAuth.status).toBe(401);
    const badKey = await app.request("/dev/inbound", { method: "POST", headers: { authorization: "Bearer nope" }, body: raw });
    expect(badKey.status).toBe(401);
    const empty = await app.request("/dev/inbound", { method: "POST", headers: { authorization: `Bearer ${ADMIN_KEY}` }, body: "" });
    expect(empty.status).toBe(400);

    const ok = await app.request("/dev/inbound", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN_KEY}`, "content-type": "message/rfc822" },
      body: raw,
    });
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { id: string; status: string };
    expect(body.status).toBe("routed");
    const msg = ctx.db.prepare("SELECT subject FROM inbound WHERE id = ?").get(body.id) as { subject: string };
    expect(msg.subject).toBe("Plain text hello");
  });
});

// Same injector against the postgres adapter (recon P3): the ingest pipeline the
// /dev/inbound route rides must write the identical rows through the repos.
describe("dev injector on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("injects the plain fixture into the pg store via the repos", async () => {
    const db = pg!.db;
    const { ctx } = makeCtx(db);
    const res = await injectRawMessage(ctx, readFileSync(new URL("./fixtures/plain.eml", import.meta.url)));
    expect(res.status).toBe("routed");

    const row = await db.one("SELECT subject FROM inbound WHERE id = $1", [res.emailId]);
    expect(row!.subject).toBe("Plain text hello");
    const delivery = await db.one("SELECT target, status FROM deliveries WHERE email_id = $1", [res.emailId]);
    expect(delivery).toEqual({ target: "sink", status: "pending" });
  });
});

describe("docker-compose.dev.yml", () => {
  it("is valid YAML with a loopback-only service on 8790, 256m limit and ./data volume", () => {
    const doc = parseYaml(readFileSync("docker-compose.dev.yml", "utf8")) as {
      services: Record<string, { ports?: string[]; mem_limit?: string; volumes?: string[]; build?: string }>;
    };
    const svc = doc.services["mailbridge-dev"];
    expect(svc).toBeTruthy();
    expect(svc.build).toBe(".");
    expect(svc.ports).toContain("127.0.0.1:8790:8787");
    expect(svc.mem_limit).toBe("256m");
    expect(svc.volumes?.some((v) => v.startsWith("./data"))).toBe(true);
    // every published port is bound to loopback
    for (const p of svc.ports ?? []) expect(p.startsWith("127.0.0.1:")).toBe(true);
  });
});

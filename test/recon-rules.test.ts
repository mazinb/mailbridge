import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { EventBus } from "../src/events/bus.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { SESSION_COOKIE } from "../src/recon/principal.js";
import { buildMime } from "../src/send/mime.js";

const KEY = randomBytes(32).toString("base64");

function makeCtx(env: NodeJS.ProcessEnv = { MAILBRIDGE_SECRETS_KEY: KEY }) {
  const cfg = parseConfig(
    "server: { base_url: 'http://mb.test' }\nsend: { provider: log }\nrecon:\n  public_url: https://recon.test\n  domain: getzoro.com\n  allowed_signups: [mazinbot26@gmail.com, mazin.biviji1@gmail.com]\n  admins: [mazin.biviji1@gmail.com]\n",
    env,
  );
  const ctx: Ctx = { cfg, db: openDb(":memory:"), store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-rules-")), "http://mb.test", "file-secret"), sender: new LogSender(), bus: new EventBus(), env, fetch, log: () => {} };
  return ctx;
}
const cookieOf = (res: Response) => res.headers.get("set-cookie")?.match(new RegExp(SESSION_COOKIE + "=([^;]+)"))?.[1];
async function login(app: ReturnType<typeof createApp>, email: string) {
  const res = await app.request("/auth/magic-link", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
  const { dev_link } = (await res.json()) as { dev_link?: string };
  const cb = await app.request(dev_link!.replace("https://recon.test", ""), { redirect: "manual" });
  return SESSION_COOKIE + "=" + cookieOf(cb);
}
const J = (cookie: string, body?: unknown) => ({ headers: { cookie, "content-type": "application/json" }, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) });

describe("T12 rules + secrets", () => {
  it("secrets are write-only, encrypted at rest, scoped per user", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const u2 = await login(app, "mazinbot26@gmail.com");
    const u1 = await login(app, "mazin.biviji1@gmail.com");
    const res = await app.request("/v1/secrets", { method: "POST", ...J(u2, { name: "scb", kind: "pdf_password", value: "pw-test-123" }) });
    expect(res.status).toBe(201);
    const created = (await res.json()) as Record<string, unknown>;
    expect(created.value).toBeUndefined();
    const row = ctx.db.prepare("SELECT ciphertext FROM secrets WHERE id = ?").get(created.id) as { ciphertext: string };
    expect(row.ciphertext).not.toContain("pw-test-123");
    const list = await (await app.request("/v1/secrets", J(u2))).text();
    expect(list).not.toContain("pw-test-123");
    expect(list).not.toContain("ciphertext");
    const other = (await (await app.request("/v1/secrets", J(u1))).json()) as { data: unknown[] };
    expect(other.data.length).toBe(0);
    // another user cannot use this secret in a rule
    const bad = await app.request("/v1/rules", { method: "POST", ...J(u1, { name: "x", actions: [{ type: "pdf_unlock", secret_id: created.id }] }) });
    expect(bad.status).toBe(422);
  });

  it("secrets disabled without key", async () => {
    const ctx = makeCtx({});
    const app = createApp(ctx);
    const u2 = await login(app, "mazinbot26@gmail.com");
    expect((await app.request("/v1/secrets", { method: "POST", ...J(u2, { name: "a", value: "b" }) })).status).toBe(503);
  });

  it("rules CRUD scoped: owner sees own, other user 404, admin sees all", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const u2 = await login(app, "mazinbot26@gmail.com");
    const u1 = await login(app, "mazin.biviji1@gmail.com");
    const mb = (await (await app.request("/v1/mailboxes", { method: "POST", ...J(u2, { local_part: "bot26rules" }) })).json()) as { id: string };
    const c = await app.request("/v1/rules", { method: "POST", ...J(u2, { name: "label it", mailbox_id: mb.id, match: { subject_contains: "stmt" }, actions: [{ type: "label", tag: "bank" }, { type: "parse" }] }) });
    expect(c.status).toBe(201);
    const rule = (await c.json()) as { id: string; actions: unknown[] };
    expect(rule.actions.length).toBe(2);
    expect((await app.request("/v1/rules/" + rule.id, J(u1))).status).toBe(200); // admin
    const forged = await app.request("/v1/rules", { method: "POST", ...J(u1, { name: "steal", mailbox_id: mb.id, actions: [{ type: "label", tag: "x" }] }) });
    expect(forged.status).toBe(422); // admin's own user does not own that mailbox
    const p = await app.request("/v1/rules/" + rule.id, { method: "PATCH", ...J(u2, { enabled: false }) });
    expect(((await p.json()) as { enabled: boolean }).enabled).toBe(false);
    const adminList = (await (await app.request("/v1/rules", J(u1))).json()) as { data: unknown[] };
    expect(adminList.data.length).toBe(1);
    expect((await app.request("/v1/rules/" + rule.id, { method: "DELETE", ...J(u2) })).status).toBe(200);
    expect((await app.request("/v1/rules/" + rule.id, J(u2))).status).toBe(404);
  });

  it("incoming mail to a claimed mailbox runs matching rules: label + parse stub, status processed", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const u2 = await login(app, "mazinbot26@gmail.com");
    await app.request("/v1/mailboxes", { method: "POST", ...J(u2, { local_part: "bot26run" }) });
    await app.request("/v1/rules", { method: "POST", ...J(u2, { name: "run", match: { subject_contains: "stmt" }, actions: [{ type: "label", tag: "bank" }, { type: "parse" }] }) });
    const raw = await buildMime({ from: "bank@example.net", to: "bot26run@getzoro.com", subject: "Your stmt", text: "hi" });
    const { processRawObject } = await import("../src/inbound/process.js");
    await ctx.store.put("raw/r1", raw, "message/rfc822");
    const r = await processRawObject(ctx, "raw/r1");
    await new Promise((res) => setTimeout(res, 300));
    const runs = (await (await app.request("/v1/rule-runs", J(u2))).json()) as { data: { action: string; status: string }[] };
    expect(runs.data.map((x) => x.action + ":" + x.status).sort()).toEqual(["label:ok", "parse:stub"]);
    const tag = ctx.db.prepare("SELECT tag FROM email_tags WHERE email_id = ?").get(r.emailId) as { tag: string } | undefined;
    expect(tag?.tag).toBe("bank");
    const st = ctx.db.prepare("SELECT processing_status FROM inbound WHERE id = ?").get(r.emailId) as { processing_status: string };
    expect(st.processing_status).toBe("processed");
  });

  it("UI screens render for a signed-in user", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const u2 = await login(app, "mazinbot26@gmail.com");
    for (const p of ["/workflows", "/workflows/new", "/workflows/runs", "/secrets"]) {
      const res = await app.request(p, { headers: { cookie: u2 } });
      expect(res.status, p).toBe(200);
    }
    expect((await app.request("/workflows")).status).toBe(302);
    const dash = await (await app.request("/", { headers: { cookie: u2 } })).text();
    expect(dash).toContain('href="/workflows"');
    expect(dash).toContain('href="/secrets"');
  });
});

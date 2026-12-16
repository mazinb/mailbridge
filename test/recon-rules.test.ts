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
import { createSecret, deleteSecret, listSecrets as listSecretMetas, readSecretValue, secretOwnedBy } from "../src/recon/secrets.js";
import {
  derivedAttachmentFile,
  derivedAttachmentIdFor,
  derivedAttachmentsForEmail,
  getRuleById,
  insertDerivedAttachment,
  insertRule,
  insertRuleRun,
  listRuleRuns,
  listRules,
  mailboxOwnerId,
  ruleRunOutcomesForEmail,
  ruleRunStatusesForEmail,
  softDeleteRule,
  updateRule as updateRuleRow,
} from "../src/store/repos/rules.js";
import { PG_URL, pgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

const KEY = randomBytes(32).toString("base64");

function makeCtx(env: NodeJS.ProcessEnv = { MAILBRIDGE_SECRETS_KEY: KEY }, dbx?: Db) {
  const cfg = parseConfig(
    "server: { base_url: 'http://mb.test' }\nsend: { provider: log }\nrecon:\n  public_url: https://recon.test\n  domain: getzoro.com\n  allowed_signups: [mazinbot26@gmail.com, mazin.biviji1@gmail.com]\n  admins: [mazin.biviji1@gmail.com]\n",
    env,
  );
  const ctx: Ctx = { cfg, db: openDb(":memory:"), dbx, store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-rules-")), "http://mb.test", "file-secret"), sender: new LogSender(), bus: new EventBus(), env, fetch, log: () => {} };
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

describe.skipIf(!PG_URL)("T12 rules store on pg (recon P6b)", () => {
  it("rule CRUD via the repositories lands as real pg rows with boolean enabled", async () => {
    const pg = (await pgStore())!;
    const now = new Date().toISOString();
    const user = "usr_pg_rules";
    await pg.db.query("INSERT INTO users (id, email, is_admin, created_at) VALUES ($1, $2, FALSE, $3)", [user, "p6b-rules@example.com", now]);
    await pg.db.query("INSERT INTO mailboxes (id, user_id, local_part, domain, address, created_at) VALUES ($1, $2, $3, $4, $5, $6)", [
      "mbx_pg_rules", user, "p6b", "getzoro.com", "p6b@getzoro.com", now,
    ]);
    expect(await mailboxOwnerId(pg.db, "mbx_pg_rules")).toBe(user);
    expect(await mailboxOwnerId(pg.db, "mbx_missing")).toBeUndefined();

    const rule = {
      id: "rul_pg_1", user_id: user, mailbox_id: "mbx_pg_rules", name: "pg rule", enabled: true, priority: 7, trigger: "email.received",
      match: { subject_contains: "stmt", has_pdf: true }, actions: [{ type: "label", tag: "bank" }, { type: "parse" }],
      created_at: now, updated_at: now,
    };
    await insertRule(pg.db, rule);

    const got = (await getRuleById(pg.db, "rul_pg_1"))!;
    expect(got).toMatchObject({ id: "rul_pg_1", user_id: user, mailbox_id: "mbx_pg_rules", name: "pg rule", priority: 7, trigger: "email.received" });
    expect(typeof got.enabled).toBe("boolean");
    expect(got.enabled).toBe(true); // INTEGER 1 on pg reads back as boolean domain value
    expect(got.match).toEqual({ subject_contains: "stmt", has_pdf: true });
    expect(got.actions).toEqual([{ type: "label", tag: "bank" }, { type: "parse" }]);

    // owner + mailbox scopes (mailbox filter includes unbound rules)
    expect((await listRules(pg.db, { user_id: user })).map((r) => r.id)).toEqual(["rul_pg_1"]);
    expect(await listRules(pg.db, { user_id: "usr_other" })).toHaveLength(0);
    await insertRule(pg.db, { ...rule, id: "rul_pg_2", mailbox_id: null });
    expect((await listRules(pg.db, { mailbox_id: "mbx_pg_rules" })).map((r) => r.id).sort()).toEqual(["rul_pg_1", "rul_pg_2"]);
    expect((await listRules(pg.db, {})).length).toBeGreaterThanOrEqual(2);

    await updateRuleRow(pg.db, "rul_pg_1", { name: "pg rule v2", mailbox_id: null, enabled: false, priority: 9, match: {}, actions: [{ type: "parse" }], updated_at: now });
    const upd = (await getRuleById(pg.db, "rul_pg_1"))!;
    expect(upd.enabled).toBe(false);
    expect(typeof upd.enabled).toBe("boolean");
    expect(upd).toMatchObject({ name: "pg rule v2", priority: 9 });
    expect(upd.actions).toEqual([{ type: "parse" }]);

    await softDeleteRule(pg.db, "rul_pg_2", now);
    expect(await getRuleById(pg.db, "rul_pg_2")).toBeUndefined(); // hidden, not deleted
    const raw = (await pg.db.one("SELECT enabled, deleted_at FROM rules WHERE id = $1", ["rul_pg_2"]))!;
    expect(Number(raw.enabled)).toBe(0); // soft delete also disables
    expect(raw.deleted_at).toBe(now);
  });

  it("rule_runs insert/list: BIGINT identity ids come back as numbers, newest first", async () => {
    const pg = (await pgStore())!;
    const now = new Date().toISOString();
    await insertRuleRun(pg.db, { rule_id: "rul_r1", user_id: "usr_r1", email_id: "eml_r1", action: "label", status: "ok", detail: "labelled bank", ts: now });
    await insertRuleRun(pg.db, { rule_id: "rul_r1", user_id: "usr_r1", email_id: "eml_r1", action: "parse", status: "stub", detail: "stub", ts: now });
    await insertRuleRun(pg.db, { rule_id: "rul_r2", user_id: "usr_r2", email_id: "eml_r1", action: "webhook", status: "error", detail: "HTTP 500", ts: now });

    const runs = await listRuleRuns(pg.db, { user_id: "usr_r1", limit: 50 });
    expect(runs.map((r) => r.action)).toEqual(["parse", "label"]); // id DESC
    for (const r of runs) {
      expect(typeof r.id).toBe("number"); // BIGINT identity -> number, like sqlite rowid
      expect(Number.isSafeInteger(r.id)).toBe(true);
      expect(r.rule_name).toBeNull(); // LEFT JOIN with no rules row
      expect(r.subject).toBeNull();
      expect(r.owner).toBeUndefined(); // owner join only when requested
    }
    expect(runs[0]!.id).toBeGreaterThan(runs[1]!.id);

    const withOwner = await listRuleRuns(pg.db, { email_id: "eml_r1", limit: 10, owner: true });
    expect(withOwner).toHaveLength(3);
    expect(withOwner.every((r) => typeof r.id === "number")).toBe(true);
    expect(withOwner.map((r) => r.status)).toContain("error");

    const outcomes = await ruleRunOutcomesForEmail(pg.db, "eml_r1", 20);
    expect(outcomes).toHaveLength(3);
    expect(outcomes[0]).toMatchObject({ rule_id: "rul_r2", status: "error", detail: "HTTP 500" });
    expect(Object.keys(outcomes[0]!).sort()).toEqual(["action", "detail", "rule_id", "status", "ts"]); // same shape as before P6b

    const statuses = await ruleRunStatusesForEmail(pg.db, "eml_r1");
    expect(statuses).toHaveLength(3);
    expect(await ruleRunStatusesForEmail(pg.db, "eml_none")).toHaveLength(0);
    expect((await pg.db.one("SELECT id FROM rule_runs WHERE action = $1", ["webhook"]))!.id).toBeTypeOf("string"); // raw pg driver: int8 as string
  });

  it("derived_attachments insert/read round-trips on pg", async () => {
    const pg = (await pgStore())!;
    const now = new Date().toISOString();
    const att = { id: "der_pg_1", email_id: "eml_d1", source_attachment_id: "att_1", rule_id: "rul_d1", filename: "stmt-unlocked.pdf", content_type: "application/pdf", size: 1234, sha256: "abc123", object_key: "derived/eml_d1/der_pg_1.pdf", kind: "pdf_unlocked", created_at: now };
    await insertDerivedAttachment(pg.db, att);

    expect(await derivedAttachmentIdFor(pg.db, "att_1", "rul_d1")).toBe("der_pg_1");
    expect(await derivedAttachmentIdFor(pg.db, "att_1", "rul_other")).toBeUndefined();

    const listed = await derivedAttachmentsForEmail(pg.db, "eml_d1");
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: "der_pg_1", source_attachment_id: "att_1", size: 1234, kind: "pdf_unlocked" });
    expect(await derivedAttachmentsForEmail(pg.db, "eml_none")).toHaveLength(0);

    const file = (await derivedAttachmentFile(pg.db, "der_pg_1", "eml_d1"))!;
    expect(file).toEqual({ filename: "stmt-unlocked.pdf", content_type: "application/pdf", object_key: "derived/eml_d1/der_pg_1.pdf" });
    expect(await derivedAttachmentFile(pg.db, "der_pg_1", "eml_other")).toBeUndefined(); // scoped to the email
  });

  it("secrets write+read round-trip on pg: encrypted at rest, plaintext only via the engine path", async () => {
    const pg = (await pgStore())!;
    const ctx = makeCtx({ MAILBRIDGE_SECRETS_KEY: randomBytes(32).toString("base64") }, pg.db);
    const meta = await createSecret(ctx, "usr_pg_sec", "scb p6b", "pw-p6b-secret");
    const row = (await pg.db.one("SELECT ciphertext, iv, tag, kind, user_id FROM secrets WHERE id = $1", [meta.id]))!;
    expect(row.ciphertext).toBeTypeOf("string");
    expect(String(row.ciphertext).length).toBeGreaterThan(0);
    expect(String(row.ciphertext)).not.toBe("pw-p6b-secret"); // stored encrypted, not plaintext
    expect(row.kind).toBe("pdf_password");
    expect(row.user_id).toBe("usr_pg_sec");

    const list = await listSecretMetas(ctx, "usr_pg_sec");
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: meta.id, name: "scb p6b", kind: "pdf_password" });
    expect(Object.keys(list[0]!).sort()).toEqual(["created_at", "id", "kind", "name", "user_id"]); // metadata only, no cipher parts

    await expect(readSecretValue(ctx, "usr_pg_sec", meta.id)).resolves.toBe("pw-p6b-secret");
    await expect(readSecretValue(ctx, "usr_other", meta.id)).resolves.toBeUndefined(); // scoped
    await expect(secretOwnedBy(ctx, "usr_pg_sec", meta.id)).resolves.toBe(true);
    await expect(deleteSecret(ctx, "usr_pg_sec", meta.id)).resolves.toBe(true);
    await expect(secretOwnedBy(ctx, "usr_pg_sec", meta.id)).resolves.toBe(false); // soft-deleted
    const raw = (await pg.db.one("SELECT deleted_at FROM secrets WHERE id = $1", [meta.id]))!;
    expect(raw.deleted_at).not.toBeNull();
  });
});

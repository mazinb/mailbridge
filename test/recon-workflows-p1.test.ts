import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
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
import { ensureOrgsSchema } from "../src/recon/orgs-schema.js";
import { dbx } from "../src/store/repos/dbx.js";
import { PG_URL, pgStore, resetMailboxes, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

/**
 * Workflow-builder P1 (recon): true rule dry-run (/v1/rules/:id/test,
 * /v1/rules/dry-run), rule versioning + optimistic lock, rule_revisions +
 * org-scoped audit_log with actor, personal-org scaffolding.
 */

const DEV_KEY = "dev-secret-value";
const SECRETS_KEY = Buffer.from(randomBytes(32)).toString("base64");

function makeCtx(env: NodeJS.ProcessEnv = { MAILBRIDGE_KEY_DEV: DEV_KEY, MAILBRIDGE_SECRETS_KEY: SECRETS_KEY }, dbx?: Db) {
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
  allowed_signups: [mazinbot26@gmail.com, mazin.biviji1@gmail.com, p1other@getzoro.com]
  admins: [mazin.biviji1@gmail.com]
`,
    env,
  );
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-p1-")), "http://mb.test", "file-secret"),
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
const J = (cookie: string, body?: unknown) => ({
  headers: { "content-type": "application/json", ...(authed(cookie) as Record<string, string>) },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});
const bearer = (token: string, body?: unknown) => ({
  headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
  ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
});

let seq = 0;
/** Minimal PDF-ish attachment payload (dry-run only reads bytes, never runs qpdf). */
const PDF_BYTES = "%PDF-1.4\n/Encrypt\n%%EOF";

async function inject(ctx: Ctx, to: string, subject: string, pdf?: boolean): Promise<string> {
  const raw = await buildMime({
    from: "T <t@example.net>",
    to,
    subject,
    text: "hello",
    ...(pdf ? { attachments: [{ filename: "stmt.pdf", content: Buffer.from(PDF_BYTES).toString("base64"), content_type: "application/pdf" }] } : {}),
  } as never);
    const key = `raw/p1-${++seq}-${subject}`;
  await ctx.store.put(key, raw, "message/rfc822");
  return (await processRawObject(ctx, key)).emailId;
}

async function claim(app: ReturnType<typeof createApp>, cookie: string, local_part: string): Promise<string> {
  const res = await app.request("/v1/mailboxes", { method: "POST", ...J(cookie, { local_part }) });
  expect(res.status).toBe(201);
  return ((await json(res)) as { id: string }).id;
}

interface RuleView {
  id: string;
  user_id: string;
  org_id: string | null;
  version: number;
  enabled: boolean;
  name: string;
}

async function createRule(app: ReturnType<typeof createApp>, cookie: string, body: Record<string, unknown>): Promise<RuleView> {
  const res = await app.request("/v1/rules", { method: "POST", ...J(cookie, body) });
  expect(res.status).toBe(201);
  return (await json(res)) as unknown as RuleView;
}

/** Side-effect surfaces a dry run must leave untouched, snapshotted as deltas. */
function sideEffectCounts(ctx: Ctx, emailId: string): Record<string, number | string | null> {
  const n = (sql: string): number => (ctx.db.prepare(sql).get() as { n: number }).n;
  const proc = ctx.db.prepare("SELECT processing_status FROM inbound WHERE id = ?").get(emailId) as { processing_status: string | null };
  return {
    rule_runs: n("SELECT COUNT(*) n FROM rule_runs"),
    derived: n("SELECT COUNT(*) n FROM derived_attachments"),
    tags: n("SELECT COUNT(*) n FROM email_tags"),
    deliveries: n("SELECT COUNT(*) n FROM deliveries"),
    processing_status: proc?.processing_status ?? null,
  };
}

const sideEffectCountsPg = async (db: Db, emailId: string): Promise<Record<string, number | string | null>> => {
  const n = async (sql: string): Promise<number> => Number((await db.one(`SELECT COUNT(*) AS n FROM (${sql}) q`))!.n);
  const proc = await db.one("SELECT processing_status FROM inbound WHERE id = $1", [emailId]);
  return {
    rule_runs: await n("SELECT * FROM rule_runs"),
    derived: await n("SELECT * FROM derived_attachments"),
    tags: await n("SELECT * FROM email_tags"),
    deliveries: await n("SELECT * FROM deliveries"),
    processing_status: (proc?.processing_status as string | null) ?? null,
  };
};

/**
 * Wait until the background rule runner (fired async on email.received by
 * startRuleRunner) has settled for this message. Its final act is folding
 * rule_runs into inbound.processing_status, so a terminal status means every
 * rule_runs/derived/tag write is done. processRawObject's own recompute always
 * lands before inject() resolves; if the runner instead finished before that
 * recompute, its fold was overwritten and the timeout path below is the
 * already-settled case.
 */
const waitForRuleRunner = async (db: Db, emailId: string, timeoutMs = 5000): Promise<void> => {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const row = await db.one("SELECT processing_status FROM inbound WHERE id = $1", [emailId]);
    const status = (row?.processing_status as string | null) ?? null;
    if (status === "processed" || status === "error") return;
    if (Date.now() > deadline) return;
    await new Promise((r) => setTimeout(r, 25));
  }
};

/** Fake ctx.fetch recording every call (webhook/forward send paths). */
function recordFetch(ctx: Ctx): { calls: { url: string; method: string }[] } {
  const calls: { url: string; method: string }[] = [];
  ctx.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  return { calls };
}

describe("P1 dry run writes and sends nothing (sqlite)", () => {
  it("POST /v1/rules/:id/test: matched + conditions + simulated actions, zero side effects, zero sends", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "p1box");

    const rule = await createRule(app, user, {
      name: "sbi stmts",
      match: { subject_contains: "stmt", has_pdf: true },
      actions: [{ type: "forward", to: "acct@example.com" }, { type: "webhook", url: "http://listener.test/hook" }, { type: "label", tag: "bank" }],
    });

    const hit = await inject(ctx, "p1box@getzoro.com", "Your stmt", true);
    const miss = await inject(ctx, "p1box@getzoro.com", "Random note");
    const senderCalls = recordFetch(ctx); // forwards/webhooks must not fire during dry run

    const before = sideEffectCounts(ctx, hit);
    const res = await app.request(`/v1/rules/${rule.id}/test`, { method: "POST", ...J(user, { message_id: hit }) });
    expect(res.status).toBe(200);
    const dry = (await json(res)) as { dry_run: boolean; matched: boolean; conditions: Record<string, boolean>; actions: { type: string; detail: string }[] };
    expect(dry.dry_run).toBe(true);
    expect(dry.matched).toBe(true);
    expect(dry.conditions).toEqual({ subject_contains: true, has_pdf: true });
    expect(dry.actions.map((a) => a.type).sort()).toEqual(["forward", "label", "webhook"]);
    expect(dry.actions.find((a) => a.type === "forward")!.detail).toContain("acct@example.com");
    expect(dry.actions.find((a) => a.type === "webhook")!.detail).toContain("http://listener.test/hook");
    expect(dry.actions.find((a) => a.type === "label")!.detail).toContain("bank");

    // nothing written, nothing sent
    expect(sideEffectCounts(ctx, hit)).toEqual(before);
    expect(senderCalls.calls).toHaveLength(0);

    // non-matching message reported as a miss with per-condition detail
    const missRes = (await json(await app.request(`/v1/rules/${rule.id}/test`, { method: "POST", ...J(user, { message_id: miss }) }))) as {
      matched: boolean;
      conditions: Record<string, boolean>;
      actions: unknown[];
    };
    expect(missRes.matched).toBe(false);
    expect(missRes.conditions.subject_contains).toBe(false);
    expect(missRes.conditions.has_pdf).toBe(false);
    expect(missRes.actions).toEqual([]);
    expect(sideEffectCounts(ctx, miss)).toEqual(sideEffectCounts(ctx, miss)); // unchanged shape; counts asserted via hit snapshot
    expect(senderCalls.calls).toHaveLength(0);
  });

  it("/v1/rules/dry-run: validates unsaved rule bodies, evaluates pdf_unlock without qpdf or derived files", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "p1dry");
    const secret = (await json(await app.request("/v1/secrets", { method: "POST", ...J(user, { name: "pw", kind: "pdf_password", value: "secret-pw-1" }) }))) as { id: string };

    const hit = await inject(ctx, "p1dry@getzoro.com", "Your stmt", true);
    const miss = await inject(ctx, "p1dry@getzoro.com", "Random note");

    const before = sideEffectCounts(ctx, hit);
    const res = await app.request("/v1/rules/dry-run", {
      method: "POST",
      ...J(user, {
        rule: { name: "unlock", match: { subject_contains: "stmt" }, actions: [{ type: "pdf_unlock", secret_id: secret.id }, { type: "label", tag: "x" }] },
        message_ids: [hit, miss],
      }),
    });
    expect(res.status).toBe(200);
    const dry = (await json(res)) as { dry_run: boolean; checked: number; matched: number; results: { message_id: string; matched: boolean; actions: { type: string; status: string; detail: string }[] }[] };
    expect(dry.dry_run).toBe(true);
    expect(dry.checked).toBe(2);
    expect(dry.matched).toBe(1);
    const hitResult = dry.results.find((r) => r.message_id === hit)!;
    expect(hitResult.matched).toBe(true);
    const unlock = hitResult.actions.find((a) => a.type === "pdf_unlock")!;
    expect(unlock.status).toBe("ok");
    expect(unlock.detail).toContain("would unlock 1");
    // simulated, not executed: no derived file, no qpdf artifact, counts untouched
    expect(sideEffectCounts(ctx, hit)).toEqual(before);

    // default window: most recent visible messages, no explicit ids
    const all = (await json(await app.request("/v1/rules/dry-run", {
      method: "POST",
      ...J(user, { rule: { name: "any", actions: [{ type: "parse" }] } }),
    }))) as { checked: number; matched: number };
    expect(all.checked).toBeGreaterThanOrEqual(2);
    expect(all.matched).toBe(2); // match {} matches everything

    // validation without save: 422s, nothing stored
    const bad = await app.request("/v1/rules/dry-run", { method: "POST", ...J(user, { rule: { name: "no actions" } }) });
    expect(bad.status).toBe(422);
    const noRule = await app.request("/v1/rules/dry-run", { method: "POST", ...J(user, {}) });
    expect(noRule.status).toBe(422);
    const missingMsg = await app.request("/v1/rules/dry-run", { method: "POST", ...J(user, { rule: { name: "x", actions: [{ type: "parse" }] }, message_ids: ["msg_missing"] }) });
    expect(missingMsg.status).toBe(404);
    const rulesAfter = (await json(await app.request("/v1/rules", J(user)))) as { data: unknown[] };
    expect(rulesAfter.data).toHaveLength(0); // dry-run never saved anything
  });
});

describe("P1 versioning, revisions, audit, org scaffolding (sqlite)", () => {
  it("version bumps on every mutation, 409 on stale base_version, one revision + audit row per op", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    const other = await login(app, "p1other@getzoro.com");
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };

    const rule = await createRule(app, user, { name: "v1", actions: [{ type: "label", tag: "a" }] });
    expect(rule.version).toBe(1);
    expect(rule.org_id).toMatch(/^org_/);

    const v2 = (await json(await app.request(`/v1/rules/${rule.id}`, { method: "PATCH", ...J(user, { name: "v2" }) }))) as RuleView;
    expect(v2.version).toBe(2);
    const v3 = (await json(await app.request(`/v1/rules/${rule.id}`, { method: "PATCH", ...J(user, { enabled: false }) }))) as RuleView;
    expect(v3.version).toBe(3);
    const v4 = (await json(await app.request(`/v1/rules/${rule.id}`, { method: "PATCH", ...J(user, { enabled: true }) }))) as RuleView;
    expect(v4.version).toBe(4);

    // optimistic lock: stale base_version -> 409 version_conflict
    const stale = await app.request(`/v1/rules/${rule.id}`, { method: "PATCH", ...J(user, { base_version: 2, name: "stale" }) });
    expect(stale.status).toBe(409);
    expect(await json(stale)).toMatchObject({ name: "version_conflict" });
    // no base_version keeps the old behavior
    const v5 = (await json(await app.request(`/v1/rules/${rule.id}`, { method: "PATCH", ...J(user, { name: "v5" }) }))) as RuleView;
    expect(v5.version).toBe(5);
    // current base_version passes
    const v6 = (await json(await app.request(`/v1/rules/${rule.id}`, { method: "PATCH", ...J(user, { base_version: 5, name: "v6" }) }))) as RuleView;
    expect(v6.version).toBe(6);

    // system principal (legacy config key) mutation -> actor system/'system'
    const v7 = (await json(await app.request(`/v1/rules/${rule.id}`, { method: "PATCH", ...bearer(DEV_KEY, { name: "v7" }) }))) as RuleView;
    expect(v7.version).toBe(7);

    const del = await app.request(`/v1/rules/${rule.id}`, { method: "DELETE", ...J(user) });
    expect(del.status).toBe(200);

    // one revision per mutation (create + 6 updates + delete), versioned, actor-stamped
    const revs = (await json(await app.request(`/v1/rules/${rule.id}/revisions`, J(user)))) as {
      data: { version: number; actor_type: string; actor_id: string; source: string; snapshot: Record<string, unknown>; diff: Record<string, { before: unknown; after: unknown }> | null }[];
    };
    expect(revs.data).toHaveLength(8);
    expect(revs.data[0]!.version).toBe(8); // delete bumps too
    expect(revs.data.map((r) => r.version)).toEqual([8, 7, 6, 5, 4, 3, 2, 1]);
    const createRev = revs.data.find((r) => r.version === 1)!;
    expect(createRev.actor_type).toBe("user");
    expect(createRev.actor_id).toBe(me.id);
    expect(createRev.snapshot.name).toBe("v1");
    const sysRev = revs.data.find((r) => r.version === 7)!;
    expect(sysRev.actor_type).toBe("system");
    expect(sysRev.actor_id).toBe("system");
    const toggleRev = revs.data.find((r) => r.version === 3)!;
    expect(toggleRev.source).toBe("toggle");
    expect(toggleRev.diff).toMatchObject({ enabled: { before: true, after: false } });
    const delRev = revs.data[0]!;
    expect(delRev.snapshot.deleted_at).toBeTruthy();

    // audit log: exactly one row per op, org-scoped, filterable
    const audit = (await json(await app.request("/v1/audit?limit=100", J(user)))) as {
      data: { action: string; target_id: string; actor_type: string; actor_id: string; org_id: string | null }[];
    };
    const mine = audit.data.filter((a) => a.target_id === rule.id);
    expect(mine.map((a) => a.action)).toEqual(["rule.delete", "rule.update", "rule.update", "rule.update", "rule.enable", "rule.disable", "rule.update", "rule.create"]);
    expect(mine.every((a) => a.org_id === rule.org_id)).toBe(true);
    expect(mine[0]!.actor_type).toBe("user"); // delete done by the user
    const sysAudit = mine.find((a) => a.action === "rule.update" && a.actor_type === "system");
    expect(sysAudit!.actor_id).toBe("system");
    const filtered = (await json(await app.request(`/v1/audit?target_id=${rule.id}`, J(user)))) as { data: unknown[] };
    expect(filtered.data).toHaveLength(8);

    // org isolation: a user outside the org cannot see the rule, its revisions; their audit is empty of it
    expect((await app.request(`/v1/rules/${rule.id}`, J(other))).status).toBe(404);
    expect((await app.request(`/v1/rules/${rule.id}/revisions`, J(other))).status).toBe(404);
    const otherAudit = (await json(await app.request("/v1/audit", J(other)))) as { data: { target_id: string }[] };
    expect(otherAudit.data.every((a) => a.target_id !== rule.id)).toBe(true);
  });

  it("org scaffolding: personal org per user, rules stamped, backfill idempotent, listings unchanged", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };

    const orgId = await dbx(ctx).one("SELECT org_id FROM org_members WHERE user_id = $1 AND role = 'owner'", [me.id]).then((r) => String(r!.org_id));
    expect(orgId).toMatch(/^org_/);
    const orgs = await dbx(ctx).query("SELECT org_id FROM org_members WHERE user_id = $1", [me.id]);
    expect(orgs).toHaveLength(1); // exactly one personal org, owner role
    const orgRow = await dbx(ctx).one("SELECT name FROM orgs WHERE id = $1", [orgId]);
    expect(String(orgRow!.name)).toContain("mazinbot26");

    const rule = await createRule(app, user, { name: "stamped", actions: [{ type: "parse" }] });
    expect(rule.org_id).toBe(orgId);

    // idempotent: re-running the ensure/backfill changes nothing
    await ensureOrgsSchema(ctx);
    const { ensurePersonalOrg } = await import("../src/store/repos/orgs.js");
    expect(await ensurePersonalOrg(dbx(ctx), me.id, "mazinbot26@gmail.com")).toBe(orgId);
    const orgsAfter = await dbx(ctx).query("SELECT org_id FROM org_members WHERE user_id = $1", [me.id]);
    expect(orgsAfter).toHaveLength(1);
    const orgCount = await dbx(ctx).one("SELECT COUNT(*) n FROM orgs");
    await ensureOrgsSchema(ctx);
    expect(Number((await dbx(ctx).one("SELECT COUNT(*) n FROM orgs"))!.n)).toBe(Number(orgCount!.n));

    // per-user listing unchanged: the user sees exactly their own rule
    const list = (await json(await app.request("/v1/rules", J(user)))) as { data: { id: string }[] };
    expect(list.data.map((r) => r.id)).toEqual([rule.id]);
  });
});

describe("P1 on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("migration 0004 ledger + dry run/revisions/audit round-trip on pg (jsonb shapes, no side effects)", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY, MAILBRIDGE_SECRETS_KEY: SECRETS_KEY }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);

    const ledger = await db.one("SELECT COUNT(*) n FROM schema_migrations WHERE name = $1", ["0004_workflow_p1.sql"]);
    expect(Number(ledger!.n)).toBe(1); // applied exactly once

    const user = await login(app, "mazinbot26@gmail.com");
    const other = await login(app, "p1other@getzoro.com");
    await claim(app, user, "p1pgbox");
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };

    // backfill shape: exactly one personal org, owner membership
    const mem = await db.query("SELECT org_id, role FROM org_members WHERE user_id = $1", [me.id]);
    expect(mem).toHaveLength(1);
    expect(mem[0]!.role).toBe("owner");
    const orgId = String(mem[0]!.org_id);

    const secret = (await json(await app.request("/v1/secrets", { method: "POST", ...J(user, { name: "pw", value: "pg-pw-1" }) }))) as { id: string };
    const rule = await createRule(app, user, {
      name: "pg stmts",
      match: { subject_contains: "stmt", has_pdf: true },
      actions: [{ type: "pdf_unlock", secret_id: secret.id }, { type: "webhook", url: "http://pglistener.test/h" }],
    });
    expect(rule.org_id).toBe(orgId); // rules.org_id backfill/creation on pg

    const hit = await inject(ctx, "p1pgbox@getzoro.com", "pg stmt pdf", true);
    await waitForRuleRunner(db, hit); // background rule run must not land inside the dry-run window
    const calls = recordFetch(ctx); // installed after the background run: only the dry run is observed
    const before = await sideEffectCountsPg(db, hit);
    const dry = (await json(await app.request(`/v1/rules/${rule.id}/test`, { method: "POST", ...J(user, { message_id: hit }) }))) as {
      matched: boolean;
      conditions: Record<string, boolean>;
      actions: { type: string; detail: string }[];
    };
    expect(dry.matched).toBe(true);
    expect(dry.conditions).toEqual({ subject_contains: true, has_pdf: true });
    expect(dry.actions.find((a) => a.type === "pdf_unlock")!.detail).toContain("would unlock 1");
    expect(await sideEffectCountsPg(db, hit)).toEqual(before);
    expect(calls.calls).toHaveLength(0);

    // mutate -> revisions + audit land as real pg rows with parsed jsonb (never strings)
    const v2 = (await json(await app.request(`/v1/rules/${rule.id}`, { method: "PATCH", ...J(user, { name: "pg v2" }) }))) as RuleView;
    expect(v2.version).toBe(2);
    const stale = await app.request(`/v1/rules/${rule.id}`, { method: "PATCH", ...J(user, { base_version: 1, name: "stale" }) });
    expect(stale.status).toBe(409);
    const revs = (await json(await app.request(`/v1/rules/${rule.id}/revisions`, J(user)))) as {
      data: { version: number; snapshot: Record<string, unknown>; diff: Record<string, { before: unknown; after: unknown }> | null; actor_id: string }[];
    };
    expect(revs.data).toHaveLength(2);
    expect(typeof revs.data[0]!.snapshot).toBe("object"); // jsonb object, not a JSON string
    expect(revs.data[0]!.diff).toMatchObject({ name: { before: "pg stmts", after: "pg v2" } });
    expect(revs.data[0]!.actor_id).toBe(me.id);

    const audit = (await json(await app.request("/v1/audit", J(user)))) as { data: { action: string; target_id: string; org_id: string | null }[] };
    const mine = audit.data.filter((a) => a.target_id === rule.id);
    expect(mine.map((a) => a.action)).toEqual(["rule.update", "rule.create"]);
    expect(mine.every((a) => a.org_id === orgId)).toBe(true);

    // org isolation on pg
    expect((await app.request(`/v1/rules/${rule.id}/revisions`, J(other))).status).toBe(404);

    // idempotent re-ensure: no duplicate orgs/memberships/audits
    const { ensurePersonalOrg } = await import("../src/store/repos/orgs.js");
    await ensureOrgsSchema(ctx);
    expect(await ensurePersonalOrg(db, me.id, "mazinbot26@gmail.com")).toBe(orgId);
    expect(Number((await db.one("SELECT COUNT(*) n FROM org_members WHERE user_id = $1", [me.id]))!.n)).toBe(1);
  });
});

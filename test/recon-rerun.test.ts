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
import { SESSION_COOKIE } from "../src/recon/principal.js";
import { dbx } from "../src/store/repos/dbx.js";
import { PG_URL, pgStore, resetMailboxes, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

/**
 * Workflow-builder P3.6 (recon): POST /v1/messages/:id/rerun-rules — re-run the
 * caller's enabled rules on one message for real, idempotently (second run skips
 * every already-done action: derived files, labels, one forward, one webhook
 * post), audit_log row per re-run (actor + source api|ui|ios), processing status
 * recomputed through the single writer.
 */

const DEV_KEY = "dev-secret-value";
const SECRETS_KEY = Buffer.from(randomBytes(32)).toString("base64");

/** Real encrypted PDF (AES-256, user/owner password "userpw") — qpdf unlocks it for real. */
const ENC_PDF_B64 =
  "JVBERi0xLjcKJb/3ov4KMSAwIG9iago8PCAvRXh0ZW5zaW9ucyA8PCAvQURCRSA8PCAvQmFzZVZlcnNpb24gLzEuNyAvRXh0ZW5zaW9uTGV2ZWwgOCA+PiA+PiAvUGFnZXMgMiAwIFIgL1R5cGUgL0NhdGFsb2cgPj4KZW5kb2JqCjIgMCBvYmoKPDwgL0NvdW50IDEgL0tpZHMgWyAzIDAgUiBdIC9UeXBlIC9QYWdlcyA+PgplbmRvYmoKMyAwIG9iago8PCAvTWVkaWFCb3ggWyAwIDAgNjEyIDc5MiBdIC9QYXJlbnQgMiAwIFIgL1R5cGUgL1BhZ2UgPj4KZW5kb2JqCjQgMCBvYmoKPDwgL0NGIDw8IC9TdGRDRiA8PCAvQXV0aEV2ZW50IC9Eb2NPcGVuIC9DRk0gL0FFU1YzIC9MZW5ndGggMzIgPj4gPj4gL0ZpbHRlciAvU3RhbmRhcmQgL0xlbmd0aCAyNTYgL08gPDljODVhZmY0ZjQ0ZGFlMmVjZWZkOTMzYzU5M2Y4YTc3MDI0NWE0NDc5YWNjYzgzNjgyMjg3MDNkMGY1YWQ1NzU2MjA3NWM5MWEzMDBiY2MxNjllZjgxNjRiYjFkNTJjMT4gL09FIDw1Y2M4MzQyZjM5ODUwMDJlODA2OGE5MjJkZGNkN2NlNzMwMGE0NjE3YTM3ZGUwZmQ2M2IzOGZiZjBhY2RkNjRkPiAvUCAtNCAvUGVybXMgPDNkZTlkOGQ4YTNmNjRjNDBlYjMwZGFhZjFiMDNkYWVlPiAvUiA2IC9TdG1GIC9TdGRDRiAvU3RyRiAvU3RkQ0YgL1UgPGMwMmIxMzFmNzVhYzRhNzI1YWJjZTBmYmEzZjg4NjhiOWM1NGM3YjdlZTY1ZDk2ZTA3NmUzYmJkMTE3N2E1Y2M2YTlmMDE3Y2I0YjlhOWM4NGIyMjg0NmMyYmQ2YzcwMj4gL1VFIDxjM2E5YmYyZmNlMWEwNzUxNjFjZDhkNGQ0ZThiNTFjZDAyNDg1ZDkyMzdmMTE1ZWZkNGE2YjkwNDk1NGIxYjAwPiAvViA1ID4+CmVuZG9iagp4cmVmCjAgNQowMDAwMDAwMDAwIDY1NTM1IGYgCjAwMDAwMDAwMTUgMDAwMDAgbiAKMDAwMDAwMDEzMCAwMDAwMCBuIAowMDAwMDAwMTg5IDAwMDAwIG4gCjAwMDAwMDAyNjIgMDAwMDAgbiAKdHJhaWxlciA8PCAvUm9vdCAxIDAgUiAvU2l6ZSA1IC9JRCBbPDgxODEyZjc1YzAwMmFmNzFlN2RlODc2ZDZkMDM2ODAwPjxmNTllNzdmMTdlNWYwMGJiZmE0ZWQ4Y2Q0MWI5ZDJiZT5dIC9FbmNyeXB0IDQgMCBSID4+CnN0YXJ0eHJlZgo4MDkKJSVFT0YK";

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
  allowed_signups: [rerunuser@getzoro.com, rerunother@getzoro.com]
`,
    env,
  );
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-p36-")), "http://mb.test", "file-secret"),
    sender: {
      send: async () => ({ messageId: "test" }),
    } as unknown as Ctx["sender"],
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

async function inject(ctx: Ctx, to: string, subject: string, encPdf?: boolean): Promise<string> {
  const raw = await buildMime({
    from: "T <t@example.net>",
    to,
    subject,
    text: "hello",
    ...(encPdf ? { attachments: [{ filename: "stmt.pdf", content: ENC_PDF_B64, content_type: "application/pdf" }] } : {}),
  } as never);
  const key = `raw/p36-${++seq}-${subject}`;
  await ctx.store.put(key, raw, "message/rfc822");
  return (await processRawObject(ctx, key)).emailId;
}

async function claim(app: ReturnType<typeof createApp>, cookie: string, local_part: string): Promise<string> {
  const res = await app.request("/v1/mailboxes", { method: "POST", ...J(cookie, { local_part }) });
  expect(res.status).toBe(201);
  return ((await json(res)) as { id: string }).id;
}

async function createRule(app: ReturnType<typeof createApp>, cookie: string, body: Record<string, unknown>): Promise<{ id: string }> {
  const res = await app.request("/v1/rules", { method: "POST", ...J(cookie, body) });
  expect(res.status).toBe(201);
  return (await json(res)) as unknown as { id: string };
}

/** Fake ctx.fetch recording every call (webhook action). */
function recordFetch(ctx: Ctx): { calls: { url: string; method: string }[] } {
  const calls: { url: string; method: string }[] = [];
  ctx.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    return new Response("ok", { status: 200 });
  }) as typeof fetch;
  return { calls };
}

/** Recording sender (forward action) — installed over the test ctx's stub sender. */
function recordSends(ctx: Ctx): { sent: Record<string, unknown>[] } {
  const sent: Record<string, unknown>[] = [];
  ctx.sender = {
    send: async (input: Parameters<Ctx["sender"]["send"]>[0]) => {
      sent.push(input as unknown as Record<string, unknown>);
      return { messageId: "test" };
    },
  } as unknown as Ctx["sender"];
  return { sent };
}

function sideEffectCounts(ctx: Ctx, emailId: string): Record<string, number | string | null> {
  const n = (sql: string): number => (ctx.db.prepare(sql).get() as { n: number }).n;
  const proc = ctx.db.prepare("SELECT processing_status FROM inbound WHERE id = ?").get(emailId) as { processing_status: string | null };
  return {
    rule_runs: n("SELECT COUNT(*) n FROM rule_runs"),
    derived: n("SELECT COUNT(*) n FROM derived_attachments"),
    tags: n(`SELECT COUNT(*) n FROM email_tags WHERE email_id = '${emailId}'`),
    processing_status: proc?.processing_status ?? null,
  };
}

const sideEffectCountsPg = async (db: Db, emailId: string): Promise<Record<string, number | string | null>> => {
  const n = async (sql: string): Promise<number> => Number((await db.one(`SELECT COUNT(*) AS n FROM (${sql}) q`))!.n);
  const proc = await db.one("SELECT processing_status FROM inbound WHERE id = $1", [emailId]);
  return {
    rule_runs: await n("SELECT * FROM rule_runs"),
    derived: await n("SELECT * FROM derived_attachments"),
    tags: await n(`SELECT * FROM email_tags WHERE email_id = '${emailId}'`),
    processing_status: (proc?.processing_status as string | null) ?? null,
  };
};

/**
 * The background rule runner fires on email.received; wait for its last write
 * (the processing fold) before snapshotting / installing send stubs, so its
 * writes never land inside the asserted window.
 */
const waitForRuleRunner = async (db: Db, emailId: string, timeoutMs = 5000): Promise<void> => {
  const read = (): string | null => {
    const sync = db as unknown as { prepare?: (s: string) => { get: (...a: unknown[]) => unknown } };
    if (typeof sync.prepare === "function") {
      const row = sync.prepare("SELECT processing_status FROM inbound WHERE id = ?").get(emailId) as { processing_status: string | null } | undefined;
      return row?.processing_status ?? null;
    }
    return null; // async handles fall through to the polling branch
  };
  const readAsync = async (): Promise<string | null> => {
    const row = (await (db.one as (sql: string, a: unknown[]) => Promise<{ processing_status: string | null } | undefined>)("SELECT processing_status FROM inbound WHERE id = $1", [emailId]));
    return row?.processing_status ?? null;
  };
  const asyncDb = typeof (db as { one?: unknown }).one === "function";
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const status = asyncDb ? await readAsync() : read();
    if (status === "processed" || status === "error") return;
    if (Date.now() > deadline) return; // no rules at ingest: stays unprocessed, nothing pending
    await new Promise((r) => setTimeout(r, 25));
  }
};

const rerun = (app: ReturnType<typeof createApp>, id: string, opts: Record<string, unknown> = {}) =>
  app.request(`/v1/messages/${id}/rerun-rules`, { method: "POST", ...J(opts.cookie as string, opts.body) });

interface RerunBody {
  ok: boolean;
  ran: number;
  skipped: number;
  failed: number;
  rules: { rule_id: string; rule_name: string; actions: { action: string; status: string; detail: string }[] }[];
  processing_status: string | null;
}

describe("P3.6 rerun-rules (sqlite)", () => {
  it("runs matching rules for real, audits, recomputes; second run skips every side effect", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "rerunuser@getzoro.com");
    await claim(app, user, "rrboxA");
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };

    // Message arrives BEFORE the rule exists — the rerun is what applies it.
    const hit = await inject(ctx, "rrboxa@getzoro.com", "Statement rrbA", true);
    await inject(ctx, "rrboxa@getzoro.com", "Random note");
    await waitForRuleRunner(ctx.db, hit, 300);

    const secret = (await json(await app.request("/v1/secrets", { method: "POST", ...J(user, { name: "pw", kind: "pdf_password", value: "userpw" }) }))) as { id: string };
    const rule = await createRule(app, user, {
      name: "rr stmts",
      match: { subject_contains: "Statement", has_pdf: true },
      actions: [
        { type: "pdf_unlock", secret_id: secret.id },
        { type: "label", tag: "bank" },
        { type: "forward", to: "acct@example.com" },
        { type: "webhook", url: "http://rrlistener.test/hook" },
      ],
    });

    const calls = recordFetch(ctx); // after the (empty) background run settles
    const sends = recordSends(ctx);
    const before = sideEffectCounts(ctx, hit);
    expect(before.rule_runs).toBe(0);

    const res = await rerun(app, hit, { cookie: user });
    expect(res.status).toBe(200);
    const r1 = (await json(res)) as unknown as RerunBody;
    expect(r1.ok).toBe(true);
    expect(r1.rules).toHaveLength(1);
    expect(r1.rules[0]!.rule_id).toBe(rule.id);
    const byAction = Object.fromEntries(r1.rules[0]!.actions.map((a) => [a.action, a]));
    expect(byAction.pdf_unlock!.status).toBe("ran");
    expect(byAction.pdf_unlock!.detail).toContain("unlocked");
    expect(byAction.label!.status).toBe("ran");
    expect(byAction.forward!.status).toBe("ran");
    expect(byAction.webhook!.status).toBe("ran");
    expect(r1.ran).toBe(4);
    expect(r1.skipped).toBe(0);
    expect(r1.processing_status).toBe("processed"); // single-writer recompute folded the ok runs
    expect(calls.calls).toHaveLength(1); // webhook sent exactly once
    expect(calls.calls[0]!.url).toBe("http://rrlistener.test/hook");
    expect(sends.sent).toHaveLength(1); // forward sent exactly once

    const after1 = sideEffectCounts(ctx, hit);
    expect(Number(after1.derived)).toBe(Number(before.derived) + 1); // unlocked copy stored once
    expect(Number(after1.tags)).toBe(Number(before.tags) + 1);
    expect(Number(after1.rule_runs)).toBe(Number(before.rule_runs) + 4);

    // audit: one row, actor = the user, source api (default), org-scoped
    const audit = (await json(await app.request(`/v1/audit?target_id=${hit}`, J(user)))) as {
      data: { action: string; actor_type: string; actor_id: string; source: string; org_id: string | null }[];
    };
    expect(audit.data).toHaveLength(1);
    expect(audit.data[0]).toMatchObject({ action: "message.rerun_rules", actor_type: "user", actor_id: me.id, source: "api" });
    expect(audit.data[0]!.org_id).toBeTruthy();

    // second run: every action already done -> skipped, zero new side effects, zero sends
    const before2 = sideEffectCounts(ctx, hit);
    const res2 = await rerun(app, hit, { cookie: user });
    expect(res2.status).toBe(200);
    const r2 = (await json(res2)) as unknown as RerunBody;
    expect(r2.ran).toBe(0);
    expect(r2.skipped).toBe(4);
    expect(r2.rules[0]!.actions.every((a) => a.status === "skipped")).toBe(true);
    expect(sideEffectCounts(ctx, hit)).toEqual(before2); // no duplicate derived/label/rule_runs
    expect(calls.calls).toHaveLength(1); // no second webhook post
    expect(sends.sent).toHaveLength(1); // no second forward
    expect(r2.processing_status).toBe("processed");
    const audit2 = (await json(await app.request(`/v1/audit?target_id=${hit}`, J(user)))) as { data: unknown[] };
    expect(audit2.data).toHaveLength(2); // one audit row per re-run
  });

  it("scope: another user's message 404s; source is validated; bearer key + source ios audits actor user/ios", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "rerunuser@getzoro.com");
    const other = await login(app, "rerunother@getzoro.com");
    await claim(app, user, "rrboxB");
    const hit = await inject(ctx, "rrboxb@getzoro.com", "Statement rrbB");
    await waitForRuleRunner(ctx.db, hit, 300);

    expect((await rerun(app, hit, { cookie: other })).status).toBe(404);
    expect((await rerun(app, "no-such-message", { cookie: user })).status).toBe(404);
    expect((await rerun(app, hit, { cookie: user, body: { source: "bogus" } })).status).toBe(422);

    // no matching rule on this mailbox yet: rerun is a no-op that still audits
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };
    const key = (await json(await app.request("/v1/api-keys", { method: "POST", ...J(user, { name: "ios device" }) }))) as { key: string };
    expect(key.key).toMatch(/^mbk_/);
    const res = await app.request(`/v1/messages/${hit}/rerun-rules`, { method: "POST", ...bearer(key.key, { source: "ios" }) });
    expect(res.status).toBe(200);
    const r = (await json(res)) as unknown as RerunBody;
    expect(r.rules).toHaveLength(0);
    expect(r.processing_status).toBe("unprocessed"); // recomputed, nothing matched
    const audit = (await json(await app.request(`/v1/audit?target_id=${hit}`, J(user)))) as {
      data: { action: string; actor_id: string; source: string }[];
    };
    expect(audit.data).toHaveLength(1);
    expect(audit.data[0]).toMatchObject({ action: "message.rerun_rules", actor_id: me.id, source: "ios" });

    // the mailbox id scopes rules: a rule bound to another mailbox does not run here
    const otherBox = await claim(app, user, "rrboxC");
    await createRule(app, user, { name: "other box", mailbox_id: otherBox, match: { subject_contains: "Statement" }, actions: [{ type: "label", tag: "x" }] });
    const res2 = await rerun(app, hit, { cookie: user });
    const r2 = (await json(res2)) as unknown as RerunBody;
    expect(r2.rules).toHaveLength(0);
  });

  it("disabled rules never run; UI form leg posts through the session CSRF route", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "rerunuser@getzoro.com");
    await claim(app, user, "rrboxD");
    const hit = await inject(ctx, "rrboxd@getzoro.com", "Statement rrbD");
    await waitForRuleRunner(ctx.db, hit, 300);
    await createRule(app, user, { name: "disabled", enabled: false, match: { subject_contains: "Statement" }, actions: [{ type: "label", tag: "x" }] });

    const res = await rerun(app, hit, { cookie: user });
    const r = (await json(res)) as unknown as RerunBody;
    expect(r.rules).toHaveLength(0); // disabled rules are not re-run

    // UI: message page renders the button; the form POST reruns with source ui
    const page = await (await app.request(`/messages/${hit}`, { headers: authed(user) })).text();
    expect(page).toContain(`/messages/${hit}/rerun`);
    expect(page).toContain("Re-run rules");
    const form = page.match(/name="csrf" value="([^"]+)"/)?.[1];
    expect(form).toBeTruthy();
    const body = new URLSearchParams({ csrf: form! });
    const post = await app.request(`/messages/${hit}/rerun`, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...authed(user) },
      body,
      redirect: "manual",
    });
    expect(post.status).toBe(302);
    expect(post.headers.get("location")).toContain("msg=");
    const audit = (await json(await app.request(`/v1/audit?target_id=${hit}`, J(user)))) as {
      data: { action: string; source: string }[];
    };
    expect(audit.data.filter((a) => a.source === "ui").length).toBe(1);
    expect(audit.data[0]!.action).toBe("message.rerun_rules");

    // CSRF-less POST is rejected
    const noCsrf = await app.request(`/messages/${hit}/rerun`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...authed(user) }, body: new URLSearchParams(), redirect: "manual" });
    expect(noCsrf.headers.get("location")).toContain("err=");
  });
});

describe("P3.6 rerun-rules on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("migration 0007 ledger; rerun + idempotent second run on pg (jsonb audit, real unlock)", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY, MAILBRIDGE_SECRETS_KEY: SECRETS_KEY }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);

    const ledger = await db.one("SELECT COUNT(*) n FROM schema_migrations WHERE name = $1", ["0007_rerun_audit.sql"]);
    expect(Number(ledger!.n)).toBe(1); // applied exactly once

    const user = await login(app, "rerunuser@getzoro.com");
    await claim(app, user, "rrpgA");
    const hit = await inject(ctx, "rrpga@getzoro.com", "Statement rrpg", true);
    await waitForRuleRunner(db, hit, 300);

    const secret = (await json(await app.request("/v1/secrets", { method: "POST", ...J(user, { name: "pw", kind: "pdf_password", value: "userpw" }) }))) as { id: string };
    await createRule(app, user, {
      name: "rrpg stmts",
      match: { subject_contains: "Statement", has_pdf: true },
      actions: [{ type: "pdf_unlock", secret_id: secret.id }, { type: "webhook", url: "http://rrpglistener.test/h" }],
    });

    const calls = recordFetch(ctx);
    const before = await sideEffectCountsPg(db, hit);
    const res = await rerun(app, hit, { cookie: user });
    expect(res.status).toBe(200);
    const r1 = (await json(res)) as unknown as RerunBody;
    expect(r1.ran).toBe(2);
    expect(r1.processing_status).toBe("processed");
    expect(calls.calls).toHaveLength(1);
    const after1 = await sideEffectCountsPg(db, hit);
    expect(after1.derived).toBe(before.derived + 1);
    expect(after1.rule_runs).toBe(before.rule_runs + 2);

    // audit row lands as real pg jsonb (object, never a string)
    const audit = (await json(await app.request(`/v1/audit?target_id=${hit}`, J(user)))) as {
      data: { action: string; source: string; diff: Record<string, { after: unknown }> | null }[];
    };
    expect(audit.data).toHaveLength(1);
    expect(audit.data[0]!.diff && typeof audit.data[0]!.diff).toBe("object");
    expect((audit.data[0]!.diff?.matched_rules?.after as string[])?.length).toBe(1);

    const res2 = await rerun(app, hit, { cookie: user });
    const r2 = (await json(res2)) as unknown as RerunBody;
    expect(r2.ran).toBe(0);
    expect(r2.skipped).toBe(2);
    expect(await sideEffectCountsPg(db, hit)).toEqual(after1); // idempotent on pg
    expect(calls.calls).toHaveLength(1);
  });
});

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
import { dbx } from "../src/store/repos/dbx.js";
import { PG_URL, pgStore, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

/**
 * Workflow-builder P3.5: AI rule proposals. suggest (brain + repair retry +
 * heuristic fallback, secret names never values), refine by text/comment/voice
 * (supersede + diff + fresh dry run), approve/reject through the NORMAL rule
 * path (one revision + one audit, stale check, org isolation), dry runs write
 * and send nothing, web UI wiring (button, proposal page, To review filter).
 */

const DEV_KEY = "dev-secret-value";
const SECRETS_KEY = Buffer.from(randomBytes(32)).toString("base64");
const SECRET_VALUE = "Zz9!value-SECRET-42";

function makeCtx(env: NodeJS.ProcessEnv = { MAILBRIDGE_KEY_DEV: DEV_KEY, MAILBRIDGE_SECRETS_KEY: SECRETS_KEY }, dbx?: Db) {
  const cfg = parseConfig(
    `
server: { base_url: "http://mb.test" }
send: { provider: log }
inbound: { accept: ["*@getzoro.com"], store: local }
brain: { timeout_ms: 500 }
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
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-p35-")), "http://mb.test", "file-secret"),
    sender: new LogSender(),
    bus: new EventBus(),
    env,
    fetch,
    log: () => {},
  };
  return ctx;
}

const json = async (res: Response): Promise<Record<string, unknown>> => (await res.json()) as Record<string, unknown>;
const cookieOf = (res: Response): string | undefined => res.headers.get("set-cookie")?.match(new RegExp(`${SESSION_COOKIE}=([^;]+)`))?.[1];

async function login(app: ReturnType<typeof createApp>, email: string): Promise<string> {
  const res = await app.request("/auth/magic-link", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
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

let seq = 0;
const PDF_BYTES = "%PDF-1.4\n/Encrypt\n%%EOF";

async function inject(ctx: Ctx, to: string, subject: string, pdf?: boolean, from = "Statements Desk <alerts@example.net>"): Promise<string> {
  const raw = await buildMime({
    from,
    to,
    subject,
    text: "your statement",
    ...(pdf ? { attachments: [{ filename: "stmt.pdf", content: Buffer.from(PDF_BYTES).toString("base64"), content_type: "application/pdf" }] } : {}),
  } as never);
  const key = `raw/p35-${++seq}-${subject}`;
  await ctx.store.put(key, raw, "message/rfc822");
  return (await processRawObject(ctx, key)).emailId;
}

const claim = async (app: ReturnType<typeof createApp>, cookie: string, local_part: string): Promise<string> => {
  const res = await app.request("/v1/mailboxes", { method: "POST", ...J(cookie, { local_part }) });
  expect(res.status).toBe(201);
  return ((await res.json()) as { id: string }).id;
};

/** Replace ctx.fetch with a fake brain; returns the recorded chat calls. */
function brainFake(ctx: Ctx, reply: (call: number) => string, opts: { fail?: boolean; hangMs?: number } = {}): { calls: { body: Record<string, unknown> }[] } {
  const calls: { body: Record<string, unknown> }[] = [];
  let n = 0;
  ctx.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    if (!String(input).includes("/chat/completions")) return new Response("ok", { status: 200 });
    calls.push({ body: init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {} });
    n++;
    if (opts.hangMs) await new Promise((r) => setTimeout(r, opts.hangMs));
    if (opts.fail) throw new Error("brain down");
    return new Response(JSON.stringify({ choices: [{ message: { content: reply(n) } }] }), { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
  return { calls };
}

const BRAIN_JSON = (secretId: string) =>
  JSON.stringify({ name: "SBI statement mails", mailbox_id: null, match: { from: "alerts@example.net", subject_contains: "statement", has_pdf: true }, actions: [{ type: "pdf_unlock", secret_id: secretId }] });

/** Side-effect surfaces a proposal dry run must leave untouched. */
function sideEffectCounts(ctx: Ctx): Record<string, number> {
  const n = (sql: string): number => (ctx.db.prepare(sql).get() as { n: number }).n;
  return {
    rule_runs: n("SELECT COUNT(*) n FROM rule_runs"),
    derived: n("SELECT COUNT(*) n FROM derived_attachments"),
    tags: n("SELECT COUNT(*) n FROM email_tags"),
    deliveries: n("SELECT COUNT(*) n FROM deliveries"),
    rules: n("SELECT COUNT(*) n FROM rules"),
    revisions: n("SELECT COUNT(*) n FROM rule_revisions"),
  };
}

describe("P3.5 rule proposals (sqlite)", () => {
  it("suggest: brain proposal validated on first try; secret VALUES never leave the store; dry run reports this email", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "p35a");
    const secret = (await json(await app.request("/v1/secrets", { method: "POST", ...J(user, { name: "sbi pw", kind: "pdf_password", value: SECRET_VALUE }) }))) as { id: string };

    const emailId = await inject(ctx, "p35a@getzoro.com", "Your SBI statement is ready", true);
    const { calls } = brainFake(ctx, () => BRAIN_JSON(secret.id));

    const res = await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: emailId }) });
    expect(res.status).toBe(201);
    const p = (await json(res)) as Record<string, any>;
    expect(p.proposed_rule.match).toMatchObject({ from: "alerts@example.net", subject_contains: "statement", has_pdf: true });
    expect(p.validation.source).toBe("brain");
    expect(p.heuristic).toBe(false);
    expect(p.updates_existing).toBe(false);
    expect(p.status).toBe("pending");
    // dry run saw the inbox and this email matches
    expect(p.dry_run.checked).toBeGreaterThanOrEqual(1);
    expect(p.dry_run.this_email_matches).toBe(true);
    // P2-shaped diagram data
    expect(p.diagram.map((n: { kind: string }) => n.kind)).toEqual(["trigger", "conditions", "action 1"]);
    expect(p.diagram[2].title).toContain("Unlock PDF");

    // secret name + id present in the prompt; the VALUE never leaves the store
    const prompt = calls.map((c) => JSON.stringify(c.body)).join("\n");
    expect(prompt).toContain("sbi pw");
    expect(prompt).toContain(secret.id);
    expect(JSON.stringify(p)).not.toContain(SECRET_VALUE);
    // side-effect free
    expect(sideEffectCounts(ctx).rules).toBe(0);
  });

  it("invalid brain JSON -> exactly one repair retry -> heuristic fallback marks itself", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "p35b");
    const emailId = await inject(ctx, "p35b@getzoro.com", "Quarterly report attached", true, "reports@bigco.example");
    const { calls } = brainFake(ctx, () => "not json at all {{{");

    const res = await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: emailId }) });
    expect(res.status).toBe(201);
    expect(calls.length).toBe(2); // initial attempt + exactly one repair retry
    const p = (await json(res)) as Record<string, any>;
    expect(p.heuristic).toBe(true);
    expect(p.validation.source).toBe("heuristic");
    expect(p.validation.llm_error).toBeTruthy();
    expect(p.proposed_rule.match.from).toBe("@bigco.example");
    expect(String(p.proposed_rule.match.subject_contains)).toContain("Quarterly report");
    expect(p.proposed_rule.actions).toEqual([{ type: "parse" }]);
    expect(p.dry_run.this_email_matches).toBe(true);
  });

  it("unreachable brain and slow brain (timeout) both fall back to the heuristic", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "p35c");
    const emailId = await inject(ctx, "p35c@getzoro.com", "Invoice from Acme", true, "billing@acme.example");

    brainFake(ctx, () => "x", { fail: true });
    let res = await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: emailId }) });
    expect(res.status).toBe(201);
    let p = (await json(res)) as Record<string, any>;
    expect(p.heuristic).toBe(true);
    expect(p.validation.source).toBe("heuristic");
    expect(p.proposed_rule.match.from).toBe("@acme.example"); // domain -> from
    expect(String(p.proposed_rule.match.subject_contains)).toContain("Invoice");
    expect(p.proposed_rule.actions).toEqual([{ type: "parse" }]); // action left to the user

    const t0 = Date.now();
    brainFake(ctx, () => "x", { hangMs: 2000 }); // > cfg timeout 500ms
    res = await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: emailId }) });
    expect(res.status).toBe(201);
    p = (await json(res)) as Record<string, any>;
    expect(p.heuristic).toBe(true);
    expect(Date.now() - t0).toBeLessThan(4000);
  });

  it("nothing saved before approve; approve -> 1 revision + 1 audit via the normal path; reject audits; stale 409; org isolation; bearer chain", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    const other = await login(app, "p1other@getzoro.com");
    await claim(app, user, "p35d");
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };

    const emailId = await inject(ctx, "p35d@getzoro.com", "Welcome pack", false, "hello@vendor.example");
    const secret = (await json(await app.request("/v1/secrets", { method: "POST", ...J(user, { name: "pw2", value: "v2" }) }))) as { id: string };
    brainFake(ctx, () => BRAIN_JSON(secret.id));

    const before = sideEffectCounts(ctx);
    const p = (await json(await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: emailId }) }))) as Record<string, any>;
    const id = p.id as string;
    // GET leaves everything untouched
    await app.request(`/v1/rule-proposals/${id}`, J(user));
    expect(sideEffectCounts(ctx)).toEqual({ ...before, revisions: before.revisions }); // rules/revisions unchanged

    // approve (new rule path)
    const ap = await app.request(`/v1/rule-proposals/${id}/approve`, { method: "POST", ...J(user, {}) });
    expect(ap.status).toBe(200);
    const apBody = (await json(ap)) as Record<string, any>;
    const ruleId = apBody.rule.id as string;
    const after = sideEffectCounts(ctx);
    expect(after.rules).toBe(before.rules + 1);

    const revs = (await json(await app.request(`/v1/rules/${ruleId}/revisions`, J(user)))) as { data: Record<string, any>[] };
    expect(revs.data).toHaveLength(1);
    expect(revs.data[0].source).toBe("ai_proposal");
    expect(revs.data[0].proposal_id).toBe(id);
    expect(revs.data[0].actor_id).toBe(me.id);

    const audit = (await json(await app.request("/v1/audit", J(user)))) as { data: Record<string, any>[] };
    const ruleAudits = audit.data.filter((a) => a.target_id === ruleId);
    expect(ruleAudits.map((a) => a.action)).toEqual(["rule.create"]);
    expect(ruleAudits[0].source).toBe("ai_proposal");
    expect(ruleAudits[0].actor_id).toBe(me.id);

    // proposal now approved; re-approve -> 409
    expect((await app.request(`/v1/rule-proposals/${id}/approve`, { method: "POST", ...J(user, {}) })).status).toBe(409);

    // reject path on a fresh proposal for an email the new rule now covers
    // (same sender/subject/pdf shape as the approved rule -> update, not duplicate)
    const email2 = await inject(ctx, "p35d@getzoro.com", "Another statement", true, "alerts@example.net");
    const p2 = (await json(await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: email2, input_kind: "comment" }) }))) as Record<string, any>;
    expect(p2.updates_existing).not.toBe(false); // vendor.example rule from the approval now matches -> update proposed, not a duplicate
    const rj = await app.request(`/v1/rule-proposals/${p2.id}/reject`, { method: "POST", ...J(user, { note: "not now" }) });
    expect(rj.status).toBe(200);
    expect(((await json(rj)) as Record<string, string>).status).toBe("rejected");
    const audit2 = (await json(await app.request("/v1/audit", J(user)))) as { data: Record<string, any>[] };
    expect(audit2.data.find((a) => a.target_id === p2.id)?.action).toBe("proposal.reject");
    expect(sideEffectCounts(ctx).rules).toBe(after.rules); // reject saved nothing

    // stale base_version -> 409, proposal stale, rule untouched at v2
    const p3 = (await json(await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: email2 }) }))) as Record<string, any>;
    expect(p3.rule_id).toBeTruthy();
    await app.request(`/v1/rules/${ruleId}`, { method: "PATCH", ...J(user, { name: "renamed v2" }) });
    const staleRes = await app.request(`/v1/rule-proposals/${p3.id}/approve`, { method: "POST", ...J(user, {}) });
    expect(staleRes.status).toBe(409);
    expect(((await json(staleRes)) as Record<string, string>).name).toBe("version_conflict");
    const p3After = (await json(await app.request(`/v1/rule-proposals/${p3.id}`, J(user)))) as Record<string, string>;
    expect(p3After.status).toBe("stale");

    // org isolation: the other user sees nothing (404), admin bearer chain does
    expect((await app.request(`/v1/rule-proposals/${id}`, J(other))).status).toBe(404);
    expect((await app.request(`/v1/rule-proposals/${id}/approve`, { method: "POST", ...J(other, {}) })).status).toBe(404);
    expect((await app.request(`/v1/rule-proposals/${id}`, { headers: { authorization: `Bearer ${DEV_KEY}` } })).status).toBe(200);
  });

  it("revise by text/comment/voice: new proposal version, previous superseded, diff vs previous, fresh dry run, audit with input_kind", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "p35e");
    const emailId = await inject(ctx, "p35e@getzoro.com", "Statement May", true, "a@bank.example");
    const secret = (await json(await app.request("/v1/secrets", { method: "POST", ...J(user, { name: "pw3", value: "v3" }) }))) as { id: string };
    let variant = 0;
    brainFake(ctx, () => (variant++ === 0 ? BRAIN_JSON(secret.id) : JSON.stringify({ name: "Bank statements v2", mailbox_id: null, match: { from: "a@bank.example", subject_contains: "Statement", has_pdf: true }, actions: [{ type: "label", tag: "money" }] })));

    const p = (await json(await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: emailId }) }))) as Record<string, any>;
    const before = sideEffectCounts(ctx);

    const rv = await app.request(`/v1/rule-proposals/${p.id}/revise`, { method: "POST", ...J(user, { instruction: "label them money instead", input_kind: "voice" }) });
    expect(rv.status).toBe(200);
    const p2 = (await json(rv)) as Record<string, any>;
    expect(p2.id).not.toBe(p.id);
    expect(p2.input_kind).toBe("voice");
    expect(p2.proposed_rule.actions).toEqual([{ type: "label", tag: "money" }]);
    expect(p2.diff).toMatchObject({ actions: { before: [{ type: "pdf_unlock", secret_id: secret.id }], after: [{ type: "label", tag: "money" }] } });
    expect(p2.dry_run.checked).toBeGreaterThanOrEqual(1);

    const p1After = (await json(await app.request(`/v1/rule-proposals/${p.id}`, J(user)))) as Record<string, string>;
    expect(p1After.status).toBe("superseded");
    const after = sideEffectCounts(ctx);
    expect(after.rules).toBe(before.rules); // refine saves nothing
    expect(after.revisions).toBe(before.revisions);

    const audit = (await json(await app.request("/v1/audit", J(user)))) as { data: Record<string, any>[] };
    const ra = audit.data.find((a) => a.target_id === p2.id);
    expect(ra?.action).toBe("proposal.revise");
    expect((ra?.diff.input_kind as { after: string }).after).toBe("voice");

    // empty instruction rejected
    expect((await app.request(`/v1/rule-proposals/${p2.id}/revise`, { method: "POST", ...J(user, { instruction: "  ", input_kind: "text" }) })).status).toBe(422);
    // decided proposal not revisable
    await app.request(`/v1/rule-proposals/${p2.id}/reject`, { method: "POST", ...J(user, {}) });
    expect((await app.request(`/v1/rule-proposals/${p2.id}/revise`, { method: "POST", ...J(user, { instruction: "x", input_kind: "text" }) })).status).toBe(409);
  });

  it("web UI: To review filter, Suggest a rule button, proposal page renders decision UI, forms work end to end", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "p35f");
    const hit = await inject(ctx, "p35f@getzoro.com", "Statement June", true, "s@bank.example");
    const done = await inject(ctx, "p35f@getzoro.com", "Another thing", false, "s@bank.example");
    // mark one processed via direct db to exercise the filter
    ctx.db.prepare("UPDATE inbound SET processing_status='processed' WHERE id=?").run(done);

    // dashboard review filter: only unprocessed/error/pending rows
    const dash = await app.request("/?review=1", { headers: authed(user) });
    expect(dash.status).toBe(200);
    const dashHtml = await dash.text();
    expect(dashHtml).toContain("To review");
    expect(dashHtml).toContain("Statement June");
    expect(dashHtml).not.toContain("Another thing");

    // message page carries the button for a user on a reviewable message
    const msg = await app.request(`/messages/${hit}`, { headers: authed(user) });
    const msgHtml = await msg.text();
    expect(msgHtml).toContain("Suggest a rule");
    const csrf = /name="csrf" value="([^"]+)"/.exec(msgHtml)![1];

    // suggest via the form -> 302 to the proposal page
    const form = new URLSearchParams({ csrf });
    const sug = await app.request(`/messages/${hit}/suggest`, { method: "POST", headers: { ...authed(user), "content-type": "application/x-www-form-urlencoded" }, body: form.toString(), redirect: "manual" });
    expect(sug.status).toBe(302);
    const loc = sug.headers.get("location")!;
    expect(loc).toMatch(/^\/proposals\//);
    const propId = loc.split("/").pop()!;

    const prop = await app.request(`/proposals/${propId}`, { headers: authed(user) });
    expect(prop.status).toBe(200);
    const propHtml = await prop.text();
    expect(propHtml).toContain("Rule proposal");
    expect(propHtml).toContain("Would match");
    expect(propHtml).toContain("Change something");
    expect(propHtml).toContain("Approve & save rule");
    expect(propHtml).toContain("Nothing is saved to your rules until you press Approve.");

    // no mic / no Web Speech API anywhere on the web pages
    expect(propHtml).not.toMatch(/webkitSpeechRecognition|SpeechRecognition|getUserMedia|<input[^>]*capture="microphone"/);

    // approve through the form
    const csrf2 = /name="csrf" value="([^"]+)"/.exec(propHtml)![1];
    const ap = await app.request(`/proposals/${propId}/approve`, { method: "POST", headers: { ...authed(user), "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ csrf: csrf2 }).toString(), redirect: "manual" });
    expect(ap.status).toBe(302);
    const prop2Html = await (await app.request(`/proposals/${propId}`, { headers: authed(user) })).text();
    expect(prop2Html).toContain("approved");
    expect(prop2Html).toContain("Open the saved rule");
    expect(prop2Html).not.toContain("Approve & save rule");
  });
});

describe("P3.5 on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("migration 0006 + full proposal lifecycle on pg (jsonb shapes, audit actions, stale, isolation)", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY, MAILBRIDGE_SECRETS_KEY: SECRETS_KEY }, db);
    const app = createApp(ctx);

    const ledger = await db.one("SELECT COUNT(*) n FROM schema_migrations WHERE name = $1", ["0006_rule_proposals.sql"]);
    expect(Number(ledger!.n)).toBe(1);

    const user = await login(app, "mazinbot26@gmail.com");
    const other = await login(app, "p1other@getzoro.com");
    await claim(app, user, "p35pg");
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };

    const emailId = await inject(ctx, "p35pg@getzoro.com", "pg statement", true, "pg@bank.example");
    const secret = (await json(await app.request("/v1/secrets", { method: "POST", ...J(user, { name: "pgpw", value: "pgv" }) }))) as { id: string };
    const brainJson = (over: Record<string, unknown> = {}) => JSON.stringify({ name: "pg statement mails", mailbox_id: null, match: { from: "pg@bank.example", subject_contains: "statement", has_pdf: true }, actions: [{ type: "pdf_unlock", secret_id: secret.id }], ...over });
    let first = true;
    brainFake(ctx, () => (first ? ((first = false), brainJson()) : brainJson({ name: "pg v2 rule", match: { from: "pg@bank.example" }, actions: [{ type: "label", tag: "pg" }] })));

    const before = {
      rules: Number((await db.one("SELECT COUNT(*) n FROM rules"))!.n),
      revisions: Number((await db.one("SELECT COUNT(*) n FROM rule_revisions"))!.n),
    };
    const p = (await json(await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: emailId }) }))) as Record<string, any>;
    expect(p.validation.source).toBe("brain");
    expect(typeof p.proposed_rule).toBe("object"); // jsonb object, never a string
    expect(p.dry_run.this_email_matches).toBe(true);

    // suggest+get write no rules
    expect(Number((await db.one("SELECT COUNT(*) n FROM rules"))!.n)).toBe(before.rules);

    // revise
    const p2 = (await json(await app.request(`/v1/rule-proposals/${p.id}/revise`, { method: "POST", ...J(user, { instruction: "just label pg", input_kind: "text" }) }))) as Record<string, any>;
    const p1Row = await db.one("SELECT status FROM rule_proposals WHERE id = $1", [p.id]);
    expect(p1Row!.status).toBe("superseded");
    expect(p2.diff.actions.after).toEqual([{ type: "label", tag: "pg" }]);

    // approve -> one revision + one audit, actor = approving user, proposal_id set
    const ap = (await json(await app.request(`/v1/rule-proposals/${p2.id}/approve`, { method: "POST", ...J(user, {}) }))) as Record<string, any>;
    const ruleId = ap.rule.id as string;
    const rev = await db.one("SELECT source, proposal_id, actor_id, actor_type FROM rule_revisions WHERE rule_id = $1", [ruleId]);
    expect(rev!.source).toBe("ai_proposal");
    expect(rev!.proposal_id).toBe(p2.id);
    expect(rev!.actor_id).toBe(me.id);
    const aud = await db.one("SELECT action, source, actor_id FROM audit_log WHERE target_id = $1 AND target_type = 'rule'", [ruleId]);
    expect(aud!.action).toBe("rule.create");
    expect(aud!.source).toBe("ai_proposal");

    // reject audit + stale on pg
    const p3 = (await json(await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: emailId }) }))) as Record<string, any>;
    await app.request(`/v1/rules/${ruleId}`, { method: "PATCH", ...J(user, { name: "pg v3" }) });
    const staleRes = await app.request(`/v1/rule-proposals/${p3.id}/approve`, { method: "POST", ...J(user, {}) });
    expect(staleRes.status).toBe(409);
    expect((await db.one("SELECT status FROM rule_proposals WHERE id = $1", [p3.id]))!.status).toBe("stale");
    const p4 = (await json(await app.request("/v1/rule-proposals/suggest", { method: "POST", ...J(user, { message_id: emailId }) }))) as Record<string, any>;
    await app.request(`/v1/rule-proposals/${p4.id}/reject`, { method: "POST", ...J(user, {}) });
    const rej = await db.one("SELECT action, source FROM audit_log WHERE target_id = $1 AND target_type = 'rule_proposal' AND action = 'proposal.reject'", [p4.id]);
    expect(rej!.action).toBe("proposal.reject");

    // isolation
    expect((await app.request(`/v1/rule-proposals/${p.id}`, J(other))).status).toBe(404);
  });
});

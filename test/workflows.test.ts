import { mkdtempSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { parseConfig } from "../src/config.js";
import type { Ctx } from "../src/context.js";
import { openDb } from "../src/db.js";
import { EventBus, type EventRecord } from "../src/events/bus.js";
import { WorkflowEngine } from "../src/workflows/engine.js";
import { loadWorkflows, parseWorkflow } from "../src/workflows/schema.js";
import { isAllowedRecipient } from "../src/workflows/actions.js";
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { emitEvent } from "../src/events/store.js";
import { insertInbound } from "../src/store/repos/inbound.js";
import { PG_URL, pgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

const KEY = "mb_admin";
const auth = { "content-type": "application/json", authorization: `Bearer ${KEY}` };

const EMAIL_EVENT: Omit<EventRecord, "id"> = {
  type: "email.received",
  ts: new Date().toISOString(),
  email_id: "eml_1",
  source: "inbound",
  subject: "Quarterly statement",
  data: {
    from: "Bank <notify@bank.example>",
    to: ["mazin@getzoro.com"],
    cc: [],
    size: 2048,
    attachments: [{ filename: "statement.pdf", content_type: "application/pdf", size: 1800 }],
  },
};

function makeCtx(env: NodeJS.ProcessEnv = {}, fetchImpl: typeof fetch = fetch, allowlist: string[] = [], dbx?: Db) {
  const envAll = { ADMIN_KEY: KEY, ...env };
  const cfg = parseConfig(
    `
server: { base_url: "http://mb.test" }
send: { provider: log, allowed_from_domains: ["example.com"] }
inbound: { accept: ["*"], store: local }
api_keys:
  - { name: admin, key_env: ADMIN_KEY, scopes: [admin] }
workflows: { command_allowlist: ${JSON.stringify(allowlist)} }
`,
  );
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-wf-")), "http://mb.test", "s"),
    sender: new LogSender(),
    bus: new EventBus(),
    env: envAll,
    fetch: fetchImpl,
    log: () => {},
  };
  return ctx;
}

const wf = (yaml: string) => parseWorkflow(yaml, "test");

describe("workflow matching", () => {
  const engine = (ctx: Ctx, ...yamls: string[]) => new WorkflowEngine(ctx, yamls.map((y) => wf(y)));

  it("no match: event type, when-filters, disabled workflows are skipped", async () => {
    const ctx = makeCtx();
    const eng = engine(
      ctx,
      `
name: pdf-only
on: [email.received]
when: { attachment_mime: [application/pdf] }
actions: [{ type: tag, tag: pdf }]
`,
      `
name: wrong-type
on: [email.sent]
actions: [{ type: tag, tag: x }]
`,
      `
name: disabled
enabled: false
on: [email.received]
actions: [{ type: tag, tag: x }]
`,
    );
    const out = await eng.handle({ ...EMAIL_EVENT, id: "e1" }, true);
    // handle() reports workflows whose `on` matches the type; disabled/other-type ones are absent.
    const by = Object.fromEntries(out.map((o) => [o.workflow, o.matched]));
    expect(by).toEqual({ "pdf-only": true });
    // dry-run tag: recorded as dry-run, no rows in email_tags
    expect(ctx.db.prepare("SELECT COUNT(*) n FROM email_tags").get()).toMatchObject({ n: 0 });
    const runs = ctx.db.prepare("SELECT workflow, status FROM workflow_runs").all() as { workflow: string; status: string }[];
    expect(runs).toEqual([{ workflow: "pdf-only", status: "dry-run" }]);
  });

  it("glob, regex, attachment ext and size bounds filters", async () => {
    const ctx = makeCtx();
    const eng = engine(
      ctx,
      `
name: to-glob
on: [email.received]
when: { to: ["mazin@*"], from: ["*@bank.example"] }
actions: [{ type: tag, tag: a }]
`,
      `
name: subject-regex
on: [email.received]
when: { subject: "quarterly\\\\s+statement" }
actions: [{ type: tag, tag: b }]
`,
      `
name: ext-and-size
on: [email.received]
when: { attachment_ext: [".pdf"], size_min: 1024, size_max: 4096 }
actions: [{ type: tag, tag: c }]
`,
      `
name: too-small
on: [email.received]
when: { size_min: 100000 }
actions: [{ type: tag, tag: d }]
`,
      `
name: no-attachment-please
on: [email.received]
when: { has_attachment: false }
actions: [{ type: tag, tag: e }]
`,
    );
    const matched = (await eng.handle({ ...EMAIL_EVENT, id: "e2" }, true)).filter((o) => o.matched).map((o) => o.workflow);
    expect(matched.sort()).toEqual(["ext-and-size", "subject-regex", "to-glob"]);
  });
});

describe("action execution", () => {
  it("webhook retries then succeeds; every attempt-run recorded", async () => {
    let calls = 0;
    const fetchImpl = (async (_url: unknown, init: RequestInit) => {
      calls++;
      // fail twice with 500, then succeed and echo the auth header
      const ok = calls >= 3;
      return new Response(JSON.stringify({ auth: (init.headers as Record<string, string>).authorization }), { status: ok ? 200 : 500 });
    }) as unknown as typeof fetch;
    const ctx = makeCtx({ ZORO_INGEST_SECRET: "tok123" }, fetchImpl);
    const eng = new WorkflowEngine(
      ctx,
      [
        wf(`
name: ingest
on: [email.received]
actions:
  - type: webhook
    url: https://zoro.test/api/mobile/mailbox/ingest
    secret_env: ZORO_INGEST_SECRET
    retries: 5
    backoff_ms: 1
`),
      ],
    );
    const [outcome] = await eng.handle({ ...EMAIL_EVENT, id: "e3" }, false);
    expect(outcome!.matched).toBe(true);
    expect(outcome!.results[0]).toMatchObject({ action: "webhook", ok: true, attempts: 3 });
    expect(calls).toBe(3);
    const run = ctx.db.prepare("SELECT * FROM workflow_runs").get() as Record<string, unknown>;
    expect(run).toMatchObject({ workflow: "ingest", status: "ok", attempts: 3, error: null, event_id: "e3" });
  });

  it("webhook sends the ingest payload shape with bearer auth by default", async () => {
    let body = "";
    let authHeader = "";
    const fetchImpl = (async (_u: unknown, init: RequestInit) => {
      body = String(init.body);
      authHeader = (init.headers as Record<string, string>).authorization;
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = makeCtx({ ZORO_INGEST_SECRET: "sek" }, fetchImpl);
    const eng = new WorkflowEngine(ctx, [wf(`name: i
on: [email.received]
actions: [{ type: webhook, url: https://z.test/h, secret_env: ZORO_INGEST_SECRET, retries: 0 }]`)]);
    await eng.handle({ ...EMAIL_EVENT, id: "e4" }, false);
    const parsed = JSON.parse(body) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["attachments", "cc", "emailId", "from", "received_for", "subject", "to"]);
    expect(parsed.emailId).toBe("eml_1");
    expect(authHeader).toBe("Bearer sek");
  });

  it("exhausted retries record a failed workflow_run with the error", async () => {
    const fetchImpl = (async () => new Response("nope", { status: 503 })) as unknown as typeof fetch;
    const ctx = makeCtx({}, fetchImpl);
    const eng = new WorkflowEngine(ctx, [wf(`name: flaky
on: [email.received]
actions: [{ type: webhook, url: https://x.test/h, retries: 1, backoff_ms: 1 }]`)]);
    const [outcome] = await eng.handle({ ...EMAIL_EVENT, id: "e5" }, false);
    expect(outcome!.results[0]).toMatchObject({ ok: false, attempts: 2 });
    expect(outcome!.results[0]!.error).toBe("HTTP 503");
    const run = ctx.db.prepare("SELECT status, attempts, error FROM workflow_runs").get() as Record<string, unknown>;
    expect(run).toMatchObject({ status: "failed", attempts: 2, error: "HTTP 503" });
  });

  it("command action pipes JSON on stdin (fake runner) and respects the allow-list", async () => {
    const seen: { script: string; input: string }[] = [];
    const fakeExec = async (script: string, input: string) => {
      seen.push({ script, input });
      return { stdout: "done" };
    };
    const ctx = makeCtx({}, fetch, ["/opt/scripts"]);
    const eng = new WorkflowEngine(
      ctx,
      [
        wf(`name: cmd
on: [email.received]
actions:
  - { type: command, script: /opt/scripts/ingest.sh, timeout_ms: 1000 }
  - { type: command, script: /elsewhere/x.sh, timeout_ms: 1000 }`),
      ],
      fakeExec,
    );
    const [outcome] = await eng.handle({ ...EMAIL_EVENT, id: "e6" }, false);
    expect(seen[0]!.script).toBe("/opt/scripts/ingest.sh");
    const parsedInput = JSON.parse(seen[0]!.input) as { event: { id: string }; workflow: string };
    expect(parsedInput).toMatchObject({ event: { id: "e6" }, workflow: "cmd" });
    expect(outcome!.results[0]).toMatchObject({ ok: true });
    expect(outcome!.results[1]).toMatchObject({ ok: false });
    expect(String(outcome!.results[1]!.error)).toContain("allowlist");
  });

  it("a2a defaults to dry-run and needs its url env", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: unknown) => {
      calls.push(String(url));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const noEnv = makeCtx({}, fetchImpl);
    const engA = new WorkflowEngine(noEnv, [wf(`name: a
on: [email.received]
actions: [{ type: a2a, url_env: HERMES_A2A_URL, message: "m" }]`)]);
    const [rA] = await engA.handle({ ...EMAIL_EVENT, id: "e7" }, false);
    expect(rA!.results[0]!.ok).toBe(false);

    const ctx = makeCtx({ HERMES_A2A_URL: "https://hermes.test/a2a" }, fetchImpl);
    const eng = new WorkflowEngine(ctx, [wf(`name: a2
on: [email.received]
actions: [{ type: a2a, url_env: HERMES_A2A_URL, message: "about {{event.subject}}" }]`)]);
    const [r] = await eng.handle({ ...EMAIL_EVENT, id: "e8" }, false);
    expect(r!.results[0]).toMatchObject({ ok: true, dry: true }); // default dry_run
    expect(calls).toHaveLength(0); // nothing posted
    const run = ctx.db.prepare("SELECT status FROM workflow_runs").get() as { status: string };
    expect(run.status).toBe("dry-run");
  });

  it("send action restricts recipients to getzoro.com / mazin.biviji1@gmail.com", async () => {
    expect(isAllowedRecipient("a@getzoro.com")).toBe(true);
    expect(isAllowedRecipient("a@sub.getzoro.com")).toBe(true);
    expect(isAllowedRecipient("mazin.biviji1@gmail.com")).toBe(true);
    expect(isAllowedRecipient("someone@gmail.com")).toBe(false);
    expect(isAllowedRecipient("a@notzoro.com")).toBe(false);

    const ctx = makeCtx();
    const eng = new WorkflowEngine(ctx, [
      wf(`name: send-ok
on: [email.received]
actions: [{ type: send, to: "team@getzoro.com", subject: "FW {{event.subject}}", text: "see" }]`),
      wf(`name: send-bad
on: [email.received]
actions: [{ type: send, to: "random@gmail.com", subject: "x", text: "y" }]`),
    ]);
    const out = await eng.handle({ ...EMAIL_EVENT, id: "e9" }, false);
    const by = Object.fromEntries(out.map((o) => [o.workflow, o.results[0]!.ok]));
    expect(by).toEqual({ "send-ok": true, "send-bad": false });
    expect((ctx.sender as unknown as { sent: unknown[] }).sent).toHaveLength(1);
    const statuses = ctx.db.prepare("SELECT workflow, status FROM workflow_runs ORDER BY id").all() as { workflow: string; status: string }[];
    expect(statuses).toEqual([
      { workflow: "send-ok", status: "ok" },
      { workflow: "send-bad", status: "failed" },
    ]);
  });

  it("tag action writes email_tags for real runs", async () => {
    const ctx = makeCtx();
    const eng = new WorkflowEngine(ctx, [wf(`name: t\non: [email.received]\nactions: [{ type: tag, tag: pdf }]`)]);
    await eng.handle({ ...EMAIL_EVENT, id: "e10" }, false);
    expect(ctx.db.prepare("SELECT email_id, tag FROM email_tags").get()).toMatchObject({ email_id: "eml_1", tag: "pdf" });
  });
});

describe("loader and API", () => {
  it("loads yaml files from a dir and rejects duplicate names / bad schema", () => {
    const dir = mkdtempSync(join(tmpdir(), "wf-cfg-"));
    writeFileSync(join(dir, "a.yaml"), "name: one\non: [email.received]\nactions: [{ type: tag, tag: t }]\n");
    writeFileSync(join(dir, "b.yml"), "name: two\nenabled: false\non: [email.bounced]\nactions: [{ type: tag, tag: t }]\n");
    expect(loadWorkflows(dir).map((w) => w.name).sort()).toEqual(["one", "two"]);
    writeFileSync(join(dir, "c.yaml"), "name: one\non: [email.received]\nactions: [{ type: tag, tag: t }]\n");
    expect(() => loadWorkflows(dir)).toThrow(/duplicate workflow name/);
    expect(loadWorkflows(join(dir, "missing"))).toEqual([]);
    expect(() => wf("name: bad\non: []\nactions: []")).toThrow();
  });

  it("ships valid example workflows", () => {
    const wfs = loadWorkflows("config/workflows.example");
    expect(wfs.map((w) => w.name).sort()).toEqual(["forward-to-hermes", "pdf-to-zoro-ingest"]);
    const pdf = wfs.find((w) => w.name === "pdf-to-zoro-ingest")!;
    expect(pdf.on).toEqual(["email.received"]);
    expect(pdf.actions[0]).toMatchObject({ type: "webhook", secret_env: "ZORO_INGEST_SECRET" });
    const hermes = wfs.find((w) => w.name === "forward-to-hermes")!;
    expect(hermes.when.to).toEqual(["hermes@*", "agent@*"]);
    expect(hermes.actions[0]).toMatchObject({ type: "a2a", dry_run: true });
  });

  it("API: list, test (dry-run), unknown workflow 404, runs listing, admin auth", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (url: unknown) => {
      calls.push(String(url));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const ctx = makeCtx({ HERMES_A2A_URL: "https://h.test" }, fetchImpl);
    ctx.workflows = new WorkflowEngine(
      ctx,
      [wf(`name: hermes
on: [email.received]
when: { to: ["hermes@*"] }
actions: [{ type: a2a, url_env: HERMES_A2A_URL, message: "m", dry_run: false }]`)],
    );
    ctx.workflows.start();
    const app = createApp(ctx);

    expect((await app.request("/v1/workflows")).status).toBe(401);

    const list = (await (await app.request("/v1/workflows", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { data: { name: string; actions: string[] }[] };
    expect(list.data).toEqual([{ name: "hermes", enabled: true, on: ["email.received"], when: { to: ["hermes@*"] }, actions: ["a2a"] }]);

    const test = (await (await app.request("/v1/workflows/hermes/test", { method: "POST", headers: auth, body: JSON.stringify({ ...EMAIL_EVENT, data: { ...EMAIL_EVENT.data, to: ["hermes@getzoro.com"] } }) })).json()) as { matched: boolean; dry_run: boolean; results: { ok: boolean; dry: boolean }[] };
    expect(test.matched).toBe(true);
    expect(test.dry_run).toBe(true);
    expect(test.results[0]).toMatchObject({ ok: true, dry: true });
    expect(calls).toHaveLength(0); // test endpoint never fires for real

    const noMatch = (await (await app.request("/v1/workflows/hermes/test", { method: "POST", headers: auth, body: JSON.stringify({ type: "email.received", data: { to: ["x@y.z"] } }) })).json()) as { matched: boolean };
    expect(noMatch.matched).toBe(false);

    expect((await app.request("/v1/workflows/nope/test", { method: "POST", headers: auth, body: "{}" })).status).toBe(404);
    expect((await app.request("/v1/workflows/hermes/test", { method: "POST", headers: auth, body: "{}" })).status).toBe(400);

    // a real bus event runs the workflow for real (action dry_run:false, fake fetch 200) -> recorded as ok
    const { emitEvent } = await import("../src/events/store.js");
    await emitEvent(ctx, "email.received", { emailId: "eml_9", source: "inbound", subject: "s", data: { to: ["hermes@getzoro.com"], from: "a@b.c" } });
    await new Promise((r) => setTimeout(r, 10));
    const runs = (await (await app.request("/v1/workflow-runs?workflow=hermes", { headers: { authorization: `Bearer ${KEY}` } })).json()) as { data: { workflow: string; status: string }[] };
    expect(runs.data[0]).toMatchObject({ workflow: "hermes", status: "ok" });
  });
});

describe.skipIf(!PG_URL)("workflow runs on pg (recon P6)", () => {
  it("engine.record persists workflow_runs via the repo and recompute flips inbound.processing_status from pg rows", async () => {
    const pg = (await pgStore())!;
    let code = 200;
    const fetchImpl = (async () => new Response("{}", { status: code })) as unknown as typeof fetch;
    const ctx = makeCtx({}, fetchImpl, [], pg.db);

    const emailId = "eml_pg_wf";
    const now = new Date().toISOString();
    await insertInbound(pg.db, {
      id: emailId,
      s3_key: "raw/p6-wf",
      message_id: null,
      from_addr: "Bank <notify@bank.example>",
      to: ["mazin@getzoro.com"],
      cc: [],
      received_for: ["mazin@getzoro.com"],
      subject: "p6 wf",
      text: "",
      html: "",
      text_truncated: false,
      size: 2048,
      verdicts: { spam: "PASS", virus: "PASS" },
      status: "routed",
      created_at: now,
      received_at: now,
      thread_key: "p6wf",
    });

    const eng = new WorkflowEngine(
      ctx,
      [wf(`name: pg-hook\non: [email.received]\nactions: [{ type: webhook, url: https://z.test/h, retries: 0 }]`)],
    );

    // ok run -> repo row in pg + recompute: processed (ok run, no deliveries)
    const rec = (await emitEvent(ctx, "email.received", { emailId, source: "inbound", subject: "p6 wf", data: { to: ["mazin@getzoro.com"] } }))!;
    const [outcome] = await eng.handle(rec, false);
    expect(outcome!.results[0]).toMatchObject({ action: "webhook", ok: true, attempts: 1 });
    const run = (await pg.db.one("SELECT workflow, event_id, status, attempts, error FROM workflow_runs"))!;
    expect(run).toMatchObject({ workflow: "pg-hook", event_id: rec.id, status: "ok", attempts: 1, error: null });
    const st = (await pg.db.one("SELECT processing_status, processing_error, processed_at FROM inbound WHERE id = $1", [emailId]))!;
    expect(st.processing_status).toBe("processed");
    expect(st.processing_error).toBeNull();
    expect(st.processed_at).not.toBeNull();

    // runs() read is normalized: pg timestamptz -> ISO string, identity id -> number
    const listed = await eng.runs("pg-hook");
    expect(listed).toHaveLength(1);
    expect(typeof listed[0]!.id).toBe("number");
    expect(typeof listed[0]!.ts).toBe("string");
    expect(new Date(listed[0]!.ts).toISOString()).toBe(listed[0]!.ts);

    // failed run on a second event flips the message to error with the run's error...
    code = 500;
    const rec2 = (await emitEvent(ctx, "email.received", { emailId, source: "inbound", subject: "p6 wf 2", data: { to: ["mazin@getzoro.com"] } }))!;
    const [outcome2] = await eng.handle(rec2, false);
    expect(outcome2!.results[0]).toMatchObject({ ok: false, error: "HTTP 500" });
    const failed = (await pg.db.one("SELECT status, error FROM workflow_runs WHERE event_id = $1", [rec2.id]))!;
    expect(failed).toMatchObject({ status: "failed", error: "HTTP 500" });
    const errSt = (await pg.db.one("SELECT processing_status, processing_error FROM inbound WHERE id = $1", [emailId]))!;
    expect(errSt.processing_status).toBe("error");
    expect(errSt.processing_error).toBe("HTTP 500");

    // ...and a dry-run run is recorded but is not activity: the error state stands
    const [outcome3] = await eng.handle(rec2, true);
    expect(outcome3!.results[0]).toMatchObject({ ok: true, dry: true });
    const dry = (await pg.db.one("SELECT status FROM workflow_runs WHERE event_id = $1 AND status = 'dry-run'", [rec2.id]))!;
    expect(dry.status).toBe("dry-run");
    const still = (await pg.db.one("SELECT processing_status FROM inbound WHERE id = $1", [emailId]))!;
    expect(still.processing_status).toBe("error");
  });
});

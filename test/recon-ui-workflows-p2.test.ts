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
import { LocalStore } from "../src/inbound/store.js";
import { LogSender } from "../src/send/log.js";
import { SESSION_COOKIE } from "../src/recon/principal.js";
import { dbx } from "../src/store/repos/dbx.js";
import { insertRuleRun } from "../src/store/repos/rules.js";
import { PG_URL, pgStore, resetMailboxes, type PgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

/**
 * Workflow-builder P2 (recon UI): read-only diagram on /workflows(/:id), one-tap
 * enable/disable toggle (one rule_revisions + one audit_log row via the shared P1
 * service path), per-workflow History view — plus scoping (outsiders 404) and CSRF.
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
  allowed_signups: [mazinbot26@gmail.com, p2other@getzoro.com]
  admins: [mazin.biviji1@gmail.com]
`,
    env,
  );
  const ctx: Ctx = {
    cfg,
    db: openDb(":memory:"),
    dbx,
    store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-p2ui-")), "http://mb.test", "file-secret"),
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
const form = (cookie: string, fields: Record<string, string>) => ({
  method: "POST" as const,
  headers: { "content-type": "application/x-www-form-urlencoded", ...(authed(cookie) as Record<string, string>) },
  body: new URLSearchParams(fields).toString(),
  redirect: "manual" as const,
});

async function claim(app: ReturnType<typeof createApp>, cookie: string, local_part: string): Promise<string> {
  const res = await app.request("/v1/mailboxes", { method: "POST", ...J(cookie, { local_part }) });
  expect(res.status).toBe(201);
  return ((await json(res)) as { id: string }).id;
}

interface RuleView {
  id: string;
  version: number;
  enabled: boolean;
  org_id: string | null;
}

async function createRule(app: ReturnType<typeof createApp>, cookie: string, body: Record<string, unknown>): Promise<RuleView> {
  const res = await app.request("/v1/rules", { method: "POST", ...J(cookie, body) });
  expect(res.status).toBe(201);
  return (await json(res)) as unknown as RuleView;
}

/** SBI-style rule: subject + has_pdf conditions, two ordered actions. */
const SBI_RULE = {
  name: "SBI statements",
  match: { subject_contains: "SBI Mutual Funds", has_pdf: true },
  actions: [{ type: "forward", to: "acct@example.com" }, { type: "label", tag: "bank" }],
};

const csrfFrom = (html: string): string => (html.match(/name="csrf" value="([^"]+)"/) ?? [])[1] ?? "";

describe("P2 UI: read-only diagram (sqlite)", () => {
  it("/workflows/:id renders trigger, conditions and every action; list shows compact thumbnails; run status pill from rule_runs", async () => {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    const box = await claim(app, user, "p2box");
    const rule = await createRule(app, user, SBI_RULE);

    const page = await app.request(`/workflows/${rule.id}`, { headers: authed(user) });
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("dg-node");
    expect(html).toContain("email.received");
    expect(html).toContain("p2box@getzoro.com"); // trigger node names the mailbox
    expect(html).toContain("subject contains"); // conditions node
    expect(html).toContain("SBI Mutual Funds");
    expect(html).toContain("has PDF");
    expect(html).toContain("Forward to address"); // action 1
    expect(html).toContain("acct@example.com");
    expect(html).toContain("Add label"); // action 2
    expect(html).toContain("action 2");
    expect(html).toContain("read-only");

    // last-run status per action, from rule_runs
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };
    await insertRuleRun(dbx(ctx), { rule_id: rule.id, user_id: me.id, email_id: null, action: "label", status: "ok", detail: "labeled", ts: new Date().toISOString() });
    const html2 = await (await app.request(`/workflows/${rule.id}`, { headers: authed(user) })).text();
    expect(html2).toContain('class="pill ok">ok</span>'); // the run pill, distinct from the enabled on-pill

    // list page: compact diagram thumbnail, no run pills needed
    const list = await (await app.request("/workflows", { headers: authed(user) })).text();
    expect(list).toContain("dg-sm");
    expect(list).toContain("SBI Mutual Funds");
    expect(list).toContain("Add label");
    expect(list).toContain("/workflows/" + rule.id + "/history");
    expect(list).toContain("/workflows/" + rule.id + "/toggle");
  });
});

describe("P2 UI: one-tap toggle (sqlite)", () => {
  async function setup() {
    const ctx = makeCtx();
    const app = createApp(ctx);
    const user = await login(app, "mazinbot26@gmail.com");
    await claim(app, user, "p2t"); // the list page renders the csrf inside a rule row
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };
    const rule = await createRule(app, user, { name: "t", actions: [{ type: "label", tag: "a" }] });
    expect(rule.version).toBe(1);
    expect(rule.enabled).toBe(true);
    const count = async (sql: string, id: string): Promise<number> =>
      Number((await dbx(ctx).one(sql, [id]))!.n);
    return { ctx, app, user, me, rule, count };
  }

  it("POST /workflows/:id/toggle flips enabled, writes exactly one revision + one audit row (source toggle, right actor), version +1", async () => {
    const { app, user, me, rule, count } = await setup();
    const revsBefore = await count("SELECT COUNT(*) n FROM rule_revisions WHERE rule_id = $1", rule.id);
    const audBefore = await count("SELECT COUNT(*) n FROM audit_log WHERE target_id = $1", rule.id);
    expect(revsBefore).toBe(1); // create
    expect(audBefore).toBe(1);

    const csrf = csrfFrom(await (await app.request("/workflows", { headers: authed(user) })).text());
    expect(csrf).toBeTruthy();

    const off = await app.request(`/workflows/${rule.id}/toggle`, form(user, { csrf }));
    expect(off.status).toBe(302);
    const after = (await json(await app.request(`/v1/rules/${rule.id}`, J(user)))) as unknown as RuleView;
    expect(after.enabled).toBe(false);
    expect(after.version).toBe(2);

    expect(await count("SELECT COUNT(*) n FROM rule_revisions WHERE rule_id = $1", rule.id)).toBe(revsBefore + 1);
    expect(await count("SELECT COUNT(*) n FROM audit_log WHERE target_id = $1", rule.id)).toBe(audBefore + 1);

    const audit = (await json(await app.request(`/v1/audit?target_id=${rule.id}`, J(user)))) as {
      data: { action: string; actor_type: string; actor_id: string; source: string }[];
    };
    expect(audit.data[0]).toMatchObject({ action: "rule.disable", actor_type: "user", actor_id: me.id, source: "toggle" });

    const revs = (await json(await app.request(`/v1/rules/${rule.id}/revisions`, J(user)))) as {
      data: { version: number; source: string; actor_id: string; diff: Record<string, { before: unknown; after: unknown }> }[];
    };
    expect(revs.data[0]).toMatchObject({ version: 2, source: "toggle", actor_id: me.id });
    expect(revs.data[0]!.diff).toMatchObject({ enabled: { before: true, after: false } });

    // toggle back on
    const on = await app.request(`/workflows/${rule.id}/toggle`, form(user, { csrf }));
    expect(on.status).toBe(302);
    const back = (await json(await app.request(`/v1/rules/${rule.id}`, J(user)))) as unknown as RuleView;
    expect(back.enabled).toBe(true);
    expect(back.version).toBe(3);
    const audit2 = (await json(await app.request(`/v1/audit?target_id=${rule.id}`, J(user)))) as {
      data: { action: string }[];
    };
    expect(audit2.data[0]!.action).toBe("rule.enable");
    expect(await count("SELECT COUNT(*) n FROM rule_revisions WHERE rule_id = $1", rule.id)).toBe(revsBefore + 2);

    // CSRF: missing token -> 403
    const noCsrf = await app.request(`/workflows/${rule.id}/toggle`, form(user, {}));
    expect(noCsrf.status).toBe(403);
  });

  it("History lists revisions newest-first; users outside the org get 404 on the rule page, history and toggle", async () => {
    const { app, user, rule } = await setup();
    const other = await login(app, "p2other@getzoro.com");

    // two more revisions via the UI toggle so ordering is observable
    const csrf = csrfFrom(await (await app.request("/workflows", { headers: authed(user) })).text());
    await app.request(`/workflows/${rule.id}/toggle`, form(user, { csrf }));
    await app.request(`/workflows/${rule.id}/toggle`, form(user, { csrf }));

    const hist = await app.request(`/workflows/${rule.id}/history`, { headers: authed(user) });
    expect(hist.status).toBe(200);
    const html = await hist.text();
    expect(html).toContain("History");
    expect(html).toContain("toggle"); // source column
    const v3 = html.indexOf(">v3<");
    const v2 = html.indexOf(">v2<");
    const v1 = html.indexOf(">v1<");
    expect(v3).toBeGreaterThan(-1);
    expect(v2).toBeGreaterThan(v3); // newest first
    expect(v1).toBeGreaterThan(v2);

    // scoping: a user outside the org (no shared org) is an outsider -> 404, not 403
    expect((await app.request(`/workflows/${rule.id}`, { headers: authed(other) })).status).toBe(404);
    expect((await app.request(`/workflows/${rule.id}/history`, { headers: authed(other) })).status).toBe(404);
    const otherCsrf = csrfFrom(await (await app.request("/workflows/new", { headers: authed(other) })).text());
    expect(otherCsrf).toBeTruthy();
    expect((await app.request(`/workflows/${rule.id}/toggle`, form(other, { csrf: otherCsrf }))).status).toBe(404);
  });
});

describe("P2 UI on postgres (TEST_DATABASE_URL)", () => {
  let pg: PgStore | null = null;
  beforeAll(async () => {
    pg = await pgStore();
  });
  afterAll(async () => {
    await pg?.db.close();
  });

  it.skipIf(!PG_URL)("toggle writes pg revision+audit rows, history renders, outsider 404", async () => {
    const db = pg!.db;
    const ctx = makeCtx({ MAILBRIDGE_KEY_DEV: DEV_KEY, MAILBRIDGE_SECRETS_KEY: SECRETS_KEY }, db);
    const app = createApp(ctx);
    await resetMailboxes(db);

    const user = await login(app, "mazinbot26@gmail.com");
    const other = await login(app, "p2other@getzoro.com");
    await claim(app, user, "p2pgbox");
    const me = (await json(await app.request("/v1/me", J(user)))) as { id: string };
    const rule = await createRule(app, user, SBI_RULE);

    const csrf = csrfFrom(await (await app.request("/workflows", { headers: authed(user) })).text());
    const off = await app.request(`/workflows/${rule.id}/toggle`, form(user, { csrf }));
    expect(off.status).toBe(302);
    const after = (await json(await app.request(`/v1/rules/${rule.id}`, J(user)))) as unknown as RuleView;
    expect(after.enabled).toBe(false);
    expect(after.version).toBe(2);

    const revs = (await json(await app.request(`/v1/rules/${rule.id}/revisions`, J(user)))) as {
      data: { version: number; source: string; actor_id: string; diff: Record<string, { before: unknown; after: unknown }> }[];
    };
    expect(revs.data).toHaveLength(2);
    expect(revs.data[0]).toMatchObject({ version: 2, source: "toggle", actor_id: me.id });
    expect(revs.data[0]!.diff).toMatchObject({ enabled: { before: true, after: false } });

    const audit = (await json(await app.request(`/v1/audit?target_id=${rule.id}`, J(user)))) as {
      data: { action: string; actor_id: string; source: string }[];
    };
    expect(audit.data[0]).toMatchObject({ action: "rule.disable", actor_id: me.id, source: "toggle" });

    // diagram + history render on pg; rule page shows the flipped state
    const page = await (await app.request(`/workflows/${rule.id}`, { headers: authed(user) })).text();
    expect(page).toContain("dg-node");
    expect(page).toContain("Turn on"); // toggle reflects enabled=false
    const hist = await app.request(`/workflows/${rule.id}/history`, { headers: authed(user) });
    expect(hist.status).toBe(200);
    expect(await hist.text()).toContain("toggle");

    expect((await app.request(`/workflows/${rule.id}/history`, { headers: authed(other) })).status).toBe(404);
    expect((await app.request(`/workflows/${rule.id}`, { headers: authed(other) })).status).toBe(404);
  });
});

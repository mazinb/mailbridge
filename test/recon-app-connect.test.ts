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
import { SESSION_COOKIE, sha256hex } from "../src/recon/principal.js";
import { NEXT_COOKIE, allowedAppRedirect, safeNextPath } from "../src/recon/app-connect.js";
import { googleAuthRoutes, type GoogleProfile } from "../src/recon/google.js";
import { Hono } from "hono";
import { PG_URL, pgStore } from "./pgstore.js";
import type { Db } from "../src/store/db/types.js";

function makeCtx(dbx?: Db) {
  const cfg = parseConfig(
    "server: { base_url: 'http://mb.test' }\nsend: { provider: log }\nrecon:\n  public_url: https://recon.getzoro.com\n  domain: getzoro.com\n  allowed_signups: [mazinbot26@gmail.com, mazin.biviji1@gmail.com]\n  admins: [mazin.biviji1@gmail.com]\n",
    {},
  );
  const ctx: Ctx = {
    cfg, db: openDb(":memory:"), dbx, store: new LocalStore(mkdtempSync(join(tmpdir(), "mb-appc-")), "http://mb.test", "file-secret"),
    sender: new LogSender(), bus: new EventBus(), env: { GOOGLE_CLIENT_ID: "cid", GOOGLE_CLIENT_SECRET: "csecret" }, fetch, log: () => {},
  };
  return ctx;
}

const cookieOf = (res: Response): string | undefined => res.headers.get("set-cookie")?.match(new RegExp(SESSION_COOKIE + "=([^;]+)"))?.[1];
const authed = (cookie: string) => ({ cookie: SESSION_COOKIE + "=" + cookie });

async function login(app: ReturnType<typeof createApp>, email: string): Promise<string> {
  const res = await app.request("/auth/magic-link", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email }) });
  const { dev_link } = (await res.json()) as { dev_link?: string };
  if (!dev_link) throw new Error("no dev_link");
  const cb = await app.request(dev_link.replace("https://recon.getzoro.com", ""), { redirect: "manual" });
  const cookie = cookieOf(cb);
  if (!cookie) throw new Error("no session");
  return cookie;
}

const CONNECT = "/app/connect?redirect_uri=" + encodeURIComponent("zoroagent://recon-callback") + "&state=abc123";

async function confirmForm(app: ReturnType<typeof createApp>, cookie: string) {
  const res = await app.request(CONNECT, { headers: authed(cookie) });
  const body = await res.text();
  return { res, body, csrf: body.match(/name="csrf" value="([^"]+)"/)?.[1] };
}

const form = (fields: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(fields).toString(),
});

function suite(name: string, ctxFor: () => Promise<Ctx>) {
  describe(name, () => {
    it("allow-list is exact", () => {
      expect(allowedAppRedirect("zoroagent://recon-callback")).toBe("zoroagent://recon-callback");
      for (const bad of ["zoroagent://recon-callback/", "zoroagent://evil", "https://evil.example/", "zoroagent://recon-callback?x=1", "", undefined]) {
        expect(allowedAppRedirect(bad)).toBeUndefined();
      }
      expect(safeNextPath("/app/connect?redirect_uri=zoroagent%3A%2F%2Frecon-callback&state=s")).toBeTruthy();
      expect(safeNextPath("//evil.example/app/connect?redirect_uri=zoroagent%3A%2F%2Frecon-callback")).toBeUndefined();
      expect(safeNextPath("https://evil.example/")).toBeUndefined();
      expect(safeNextPath("/app/connect?redirect_uri=https%3A%2F%2Fevil.example")).toBeUndefined();
    });

    it("signed out: remembers the connect URL and goes to Google sign-in; Google callback returns there", async () => {
      const ctx = await ctxFor();
      const app = createApp(ctx);
      const r = await app.request(CONNECT);
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe("/auth/google");
      const next = r.headers.get("set-cookie")!.match(new RegExp(NEXT_COOKIE + "=([^;]+)"))![1]!;
      expect(decodeURIComponent(next)).toBe(CONNECT);

      const g = new Hono();
      g.route("/", googleAuthRoutes(ctx, async (): Promise<GoogleProfile> => ({ email: "mazin.biviji1@gmail.com", email_verified: true })));
      const start = await g.request("/auth/google");
      const state = new URL(start.headers.get("location")!).searchParams.get("state")!;
      const oc = start.headers.get("set-cookie")!.match(/recon_oauth=([^;]+)/)![1]!;
      const cb = await g.request("/auth/google/callback?code=c&state=" + state, { headers: { cookie: "recon_oauth=" + oc + "; " + NEXT_COOKIE + "=" + next } });
      expect(cb.status).toBe(302);
      expect(cb.headers.get("location")).toBe(CONNECT);
    });

    it("rejects redirect URIs that are not allow-listed", async () => {
      const app = createApp(await ctxFor());
      expect((await app.request("/app/connect?redirect_uri=" + encodeURIComponent("https://evil.example/cb"))).status).toBe(400);
      expect((await app.request("/app/connect")).status).toBe(400);
    });

    it("signed in: confirm page, connect creates a per-device key and hands it to the app with state", async () => {
      const ctx = await ctxFor();
      const app = createApp(ctx);
      const cookie = await login(app, "mazin.biviji1@gmail.com");
      const { res, body, csrf } = await confirmForm(app, cookie);
      expect(res.status).toBe(200);
      expect(body).toContain("Connect Zoro local agent?");
      expect(body).toContain("mazin.biviji1@gmail.com");
      expect(csrf).toBeTruthy();

      const noCsrf = await app.request("/app/connect", { ...form({ redirect_uri: "zoroagent://recon-callback", state: "abc123", action: "connect" }), headers: { "content-type": "application/x-www-form-urlencoded", ...authed(cookie) } });
      expect(noCsrf.status).toBe(403);

      const post = await app.request("/app/connect", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...authed(cookie) },
        body: new URLSearchParams({ redirect_uri: "zoroagent://recon-callback", state: "abc123", csrf: csrf!, action: "connect" }).toString(),
      });
      expect(post.status).toBe(200);
      const page = await post.text();
      const target = page.match(/location\.replace\("([^"]+)"\)/)![1]!;
      expect(target.startsWith("zoroagent://recon-callback?")).toBe(true);
      const q = new URLSearchParams(target.split("?")[1]);
      const key = q.get("key")!;
      expect(key.startsWith("mbk_")).toBe(true);
      expect(q.get("state")).toBe("abc123");
      expect(q.get("email")).toBe("mazin.biviji1@gmail.com");

      const me = await app.request("/v1/me", { headers: { authorization: "Bearer " + key } });
      expect(me.status).toBe(200);
      expect(await me.json()).toMatchObject({ email: "mazin.biviji1@gmail.com" });

      const keys = await app.request("/settings/keys", { headers: authed(cookie) });
      const keysHtml = await keys.text();
      expect(keys.status).toBe(200);
      expect(keysHtml).toMatch(/iOS app – \d{4}-\d{2}-\d{2}/);
      expect(keysHtml).not.toContain(key);
      const kcsrf = keysHtml.match(/name="csrf" value="([^"]+)"/)![1]!;
      const id = keysHtml.match(/action="\/settings\/keys\/([^/]+)\/revoke"/)![1]!;

      const other = await login(app, "mazinbot26@gmail.com");
      const foreign = await app.request("/settings/keys/" + id + "/revoke", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...authed(other) }, body: new URLSearchParams({ csrf: "x" }).toString() });
      expect(foreign.status).toBe(403);

      const rev = await app.request("/settings/keys/" + id + "/revoke", { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded", ...authed(cookie) }, body: new URLSearchParams({ csrf: kcsrf }).toString() });
      expect(rev.status).toBe(200);
      expect(await rev.text()).toContain("Key revoked.");
      expect((await app.request("/v1/me", { headers: { authorization: "Bearer " + key } })).status).toBe(401);
      void sha256hex;
    });

    it("cancel returns access_denied to the app without creating a key", async () => {
      const app = createApp(await ctxFor());
      const cookie = await login(app, "mazinbot26@gmail.com");
      const { csrf } = await confirmForm(app, cookie);
      const post = await app.request("/app/connect", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", ...authed(cookie) },
        body: new URLSearchParams({ redirect_uri: "zoroagent://recon-callback", state: "abc123", csrf: csrf!, action: "cancel" }).toString(),
      });
      const target = (await post.text()).match(/location\.replace\("([^"]+)"\)/)![1]!;
      expect(target).toBe("zoroagent://recon-callback?error=access_denied&state=abc123");
    });
  });
}

suite("app connect (sqlite)", async () => makeCtx());
describe.skipIf(!PG_URL)("app connect (postgres)", () => {
  suite("pg legs", async () => makeCtx((await pgStore())!.db));
});

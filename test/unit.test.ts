import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { globMatch, resolveTargets } from "../src/match.js";
import { signSvix, verifySvix } from "../src/svix.js";

const SECRET = "whsec_" + Buffer.from("0123456789abcdef0123456789abcdef").toString("base64");

describe("svix", () => {
  it("signs and verifies; rejects tampering and stale timestamps", () => {
    const body = JSON.stringify({ type: "email.received" });
    const ts = Math.floor(Date.now() / 1000);
    const signature = signSvix({ id: "evt1", timestamp: ts, body, secrets: [SECRET] });
    expect(verifySvix({ id: "evt1", timestamp: String(ts), signature, body, secret: SECRET })).toBe(true);
    expect(verifySvix({ id: "evt1", timestamp: String(ts), signature, body: body + " ", secret: SECRET })).toBe(false);
    expect(verifySvix({ id: "evt1", timestamp: String(ts - 3600), signature, body, secret: SECRET })).toBe(false);
  });
  it("accepts either secret during rotation", () => {
    const other = "whsec_" + Buffer.from("fedcba9876543210fedcba9876543210").toString("base64");
    const ts = Math.floor(Date.now() / 1000);
    const signature = signSvix({ id: "x", timestamp: ts, body: "{}", secrets: [other, SECRET] });
    expect(verifySvix({ id: "x", timestamp: String(ts), signature, body: "{}", secret: SECRET })).toBe(true);
  });
});

describe("matching and config", () => {
  const cfg = parseConfig(`
inbound: { accept: ["*@example.com", "*@*.example.com"] }
targets:
  a: { url: "https://a.test/hook" }
  b: { url: "https://b.test/hook" }
routes:
  - name: support
    match: { to: ["support@example.com"] }
    targets: [b]
    stop: true
  - name: everything
    match: { to: ["*@example.com"], not_to: ["noreply@example.com"] }
    targets: [a]
`);
  it("globs case-insensitively", () => {
    expect(globMatch("*@Example.com", "Alice@example.COM")).toBe(true);
    expect(globMatch("a.b@x.com", "aXb@x.com")).toBe(false);
  });
  it("routes by recipient with stop and not_to", () => {
    expect(resolveTargets(cfg, ["support@example.com"], "x@y.z")).toEqual(["b"]);
    expect(resolveTargets(cfg, ["alice@example.com"], "x@y.z")).toEqual(["a"]);
    expect(resolveTargets(cfg, ["noreply@example.com"], "x@y.z")).toEqual([]);
  });
  it("rejects routes pointing at unknown targets", () => {
    expect(() => parseConfig("routes: [{ name: r, targets: [nope] }]")).toThrow(/unknown target/);
  });
  it("interpolates env vars", () => {
    const c = parseConfig('targets: { t: { url: "https://x.test/${PATH_PART}" } }', { PATH_PART: "hook" });
    expect(c.targets.t?.url).toBe("https://x.test/hook");
  });
});

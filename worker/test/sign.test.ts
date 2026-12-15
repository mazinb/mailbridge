import { createHash, createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { sha256Hex, signIngest } from "../src/sign.ts";

/** Independent implementation (node:crypto) to cross-check the WebCrypto path. */
function expectedSig(secret: string, timestamp: string, body: ArrayBuffer): string {
  const sha256 = createHash("sha256").update(new Uint8Array(body)).digest("hex");
  return createHmac("sha256", secret).update(`${timestamp}:${sha256}`).digest("hex");
}

describe("sha256Hex", () => {
  it("matches node:crypto sha256 hex", async () => {
    const body = new TextEncoder().encode("hello mailbridge");
    await expect(sha256Hex(body.buffer)).resolves.toBe(
      createHash("sha256").update(body).digest("hex"),
    );
  });

  it("hashes the empty input to the documented digest", async () => {
    await expect(sha256Hex(new ArrayBuffer(0))).resolves.toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
    );
  });
});

describe("signIngest", () => {
  const body = new TextEncoder().encode("raw mime bytes\r\n\r\nbody").buffer;

  it("equals hex HMAC-SHA256 over `${timestamp}:${sha256hex(body)}` (node:crypto cross-check)", async () => {
    await expect(signIngest("s3cret", "1765728000", body)).resolves.toBe(
      expectedSig("s3cret", "1765728000", body),
    );
  });

  it("is deterministic and keyed", async () => {
    const a = await signIngest("k1", "1765728000", body);
    const b = await signIngest("k1", "1765728000", body);
    const otherKey = await signIngest("k2", "1765728000", body);
    const otherTs = await signIngest("k1", "1765728001", body);
    expect(a).toBe(b);
    expect(a).not.toBe(otherKey);
    expect(a).not.toBe(otherTs);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("signature covers the body bytes (body change changes signature)", async () => {
    const other = new TextEncoder().encode("other bytes").buffer;
    const a = await signIngest("k", "1765728000", body);
    const b = await signIngest("k", "1765728000", other);
    expect(a).not.toBe(b);
  });
});

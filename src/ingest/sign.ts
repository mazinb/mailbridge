import { createHash, createHmac, timingSafeEqual } from "node:crypto";

/**
 * Canonical string signed by raw ingest: `${unixSeconds}:${sha256hex(body)}`.
 * The Cloudflare Worker that forwards mail signs exactly this — timestamp, a single
 * ASCII colon, then the lowercase hex sha256 of the raw bytes, no spaces/newline.
 * Keep the Worker implementation in sync with this file (see docs/ingest.md).
 */
export function canonicalString(timestamp: number, bodySha256Hex: string): string {
  return `${timestamp}:${bodySha256Hex}`;
}

export function sha256Hex(body: Buffer | string): string {
  return createHash("sha256").update(body).digest("hex");
}

export function signIngest(secret: string, timestamp: number, bodySha256Hex: string): string {
  return createHmac("sha256", secret).update(canonicalString(timestamp, bodySha256Hex)).digest("hex");
}

/** Constant-time HMAC comparison; length-mismatched signatures take the same code path. */
export function verifyIngestSignature(secret: string, timestamp: number, bodySha256Hex: string, signature: string): boolean {
  const expected = Buffer.from(signIngest(secret, timestamp, bodySha256Hex));
  const given = Buffer.from(signature);
  return given.length === expected.length && timingSafeEqual(given, expected);
}

/** True when the client timestamp is within ±skewSeconds of `nowSeconds`. */
export function withinClockSkew(timestamp: number, nowSeconds: number, skewSeconds: number): boolean {
  return Number.isFinite(timestamp) && Math.abs(nowSeconds - timestamp) <= skewSeconds;
}

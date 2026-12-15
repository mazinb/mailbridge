/**
 * Ingest signature, shared contract with the mailbridge ingest endpoint
 * (docs/CLOUDFLARE.md). The canonical string is exactly:
 *
 *     `${timestamp}:${sha256hex(body)}`
 *
 * where `timestamp` is Unix seconds (UTC, digits only) and `sha256hex(body)`
 * is the lowercase hex SHA-256 of the exact raw bytes that are POSTed as the
 * request body. The signature is hex(HMAC-SHA256(key = INGEST_SECRET, canonical)).
 */

/** Lowercase hex SHA-256 of `data`. */
export async function sha256Hex(data: ArrayBuffer): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", data);
  return hex(digest);
}

/**
 * Hex HMAC-SHA256 over `${timestamp}:${sha256hex(body)}` keyed with `secret`.
 * `timestamp` is Unix seconds as a decimal string.
 */
export async function signIngest(secret: string, timestamp: string, body: ArrayBuffer): Promise<string> {
  const canonical = `${timestamp}:${await sha256Hex(body)}`;
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(canonical));
  return hex(mac);
}

function hex(buf: ArrayBuffer): string {
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

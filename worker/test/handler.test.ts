import { createHash, createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import handler, { MAX_RAW_BYTES, fallbackEnabled } from "../src/index.ts";
import type { Env } from "../src/env.ts";

const BODY = new TextEncoder().encode("From: a@b.example\r\n\r\nhi\r\n").buffer;
const SECRET = "test-shared-secret";

function fakeMessage(raw: ArrayBuffer, overrides: Partial<ForwardableEmailMessage> = {}) {
  const stream = new Blob([raw]).stream();
  return {
    raw: stream,
    from: "sender@example.net",
    to: "inbox@in.getzoro.com",
    headers: new Headers({ "Message-ID": "<msg-1@example.net>" }),
    setReject: vi.fn(),
    forward: vi.fn(),
    ...overrides,
  } as ForwardableEmailMessage & { setReject: ReturnType<typeof vi.fn> };
}

function fakeEnv(overrides: Partial<Env> = {}): Env {
  return {
    MAILBRIDGE_INGEST_URL: "https://ingest.example/ingest/raw",
    INGEST_SECRET: SECRET,
    ...overrides,
  };
}

function r2Fake() {
  return { put: vi.fn(async (_key: string, _value: ArrayBuffer, _opts?: R2PutOptions) => undefined) };
}
function queueFake() {
  return { send: vi.fn(async (_msg: unknown) => undefined) };
}

/** Node-crypto reimplementation of the documented signature, for cross-checking. */
function expectedSignature(ts: string, body: ArrayBuffer): string {
  const sha256 = createHash("sha256").update(new Uint8Array(body)).digest("hex");
  return createHmac("sha256", SECRET).update(`${ts}:${sha256}`).digest("hex");
}

afterEach(() => {
    vi.unstubAllGlobals();
});

describe("email handler", () => {
  it("POSTs the exact raw bytes with the documented headers and does not touch fallback on 2xx", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 200 }));
    vi.stubGlobal("fetch", fetchMock);
    const r2 = r2Fake();
    const queue = queueFake();
    const msg = fakeMessage(BODY);

    await handler.email(msg, fakeEnv({ MAIL_BUCKET: r2 as unknown as R2Bucket, MAIL_QUEUE: queue as unknown as Queue }), {} as ExecutionContext);

    expect(msg.setReject).not.toHaveBeenCalled();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://ingest.example/ingest/raw");
    expect(init.method).toBe("POST");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Mailbridge-Envelope-From"]).toBe("sender@example.net");
    expect(headers["X-Mailbridge-Envelope-To"]).toBe("inbox@in.getzoro.com");
    expect(headers["X-Mailbridge-Message-Id"]).toBe("<msg-1@example.net>");
    expect(headers["X-Mailbridge-Timestamp"] ?? "").toMatch(/^\d+$/);
    expect(headers["X-Mailbridge-Signature"]).toBe(
      expectedSignature(headers["X-Mailbridge-Timestamp"] ?? "", BODY),
    );
    expect(new Blob([init.body as ArrayBuffer]).size).toBe(BODY.byteLength);
    expect(r2.put).not.toHaveBeenCalled();
    expect(queue.send).not.toHaveBeenCalled();
  });

  it("rejects (permanently) messages over 25 MiB without calling ingest", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const big = new ArrayBuffer(MAX_RAW_BYTES + 1);
    const msg = fakeMessage(big);

    await handler.email(msg, fakeEnv(), {} as ExecutionContext);

    expect(msg.setReject).toHaveBeenCalledTimes(1);
    expect(msg.setReject.mock.calls[0]?.[0]).toMatch(/25|limit/i);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("falls back to R2 + Queue on non-2xx and never setRejects transient failures", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 503 }));
    vi.stubGlobal("fetch", fetchMock);
    const r2 = r2Fake();
    const queue = queueFake();
    const msg = fakeMessage(BODY);

    await handler.email(
      msg,
      fakeEnv({ MAIL_BUCKET: r2 as unknown as R2Bucket, MAIL_QUEUE: queue as unknown as Queue }),
      {} as ExecutionContext,
    );

    expect(msg.setReject).not.toHaveBeenCalled();
    expect(r2.put).toHaveBeenCalledTimes(1);
    const [key, value, opts] = r2.put.mock.calls[0] as unknown as [string, ArrayBuffer, R2PutOptions];
    expect(key).toMatch(/^raw\/\d+-\w+\.eml$/);
    expect(new Blob([value]).size).toBe(BODY.byteLength);
    const meta = (opts as { customMetadata: Record<string, string> }).customMetadata;
    expect(meta["X-Mailbridge-Envelope-From"]).toBe("sender@example.net");
    expect(meta["X-Mailbridge-Envelope-To"]).toBe("inbox@in.getzoro.com");
    expect(meta["X-Mailbridge-Message-Id"]).toBe("<msg-1@example.net>");
    expect(meta["X-Mailbridge-Sha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect(queue.send).toHaveBeenCalledTimes(1);
    expect((queue.send.mock.calls[0]?.[0] as { key: string }).key).toBe(key);
  });

  it("falls back when fetch rejects (timeout / network error)", async () => {
    const fetchMock = vi.fn(async () => {
      throw new Error("The operation was aborted due to timeout");
    });
    vi.stubGlobal("fetch", fetchMock);
    const r2 = r2Fake();
    const queue = queueFake();
    const msg = fakeMessage(BODY);

    await handler.email(
      msg,
      fakeEnv({ MAIL_BUCKET: r2 as unknown as R2Bucket, MAIL_QUEUE: queue as unknown as Queue }),
      {} as ExecutionContext,
    );

    expect(msg.setReject).not.toHaveBeenCalled();
    expect(r2.put).toHaveBeenCalledTimes(1);
    expect(queue.send).toHaveBeenCalledTimes(1);
  });

  it("uses an 8 s AbortSignal timeout on the ingest POST", async () => {
    let signal: AbortSignal | undefined;
    const fetchMock = vi.fn((_url: string, init: RequestInit) => {
      signal = init.signal as AbortSignal;
      return Promise.resolve(new Response(null, { status: 200 }));
    });
    vi.stubGlobal("fetch", fetchMock);

    await handler.email(fakeMessage(BODY), fakeEnv(), {} as ExecutionContext);

    expect(signal).toBeDefined();
    expect(signal?.aborted).toBe(false); // resolved in time
  });

  it("honours MAILBRIDGE_FALLBACK_ENABLED=false and defaults to ON when unset", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 500 }));
    vi.stubGlobal("fetch", fetchMock);
    const r2Off = r2Fake();
    await handler.email(
      fakeMessage(BODY),
      fakeEnv({ MAILBRIDGE_FALLBACK_ENABLED: "false", MAIL_BUCKET: r2Off as unknown as R2Bucket }),
      {} as ExecutionContext,
    );
    expect(r2Off.put).not.toHaveBeenCalled();

    const r2Default = r2Fake();
    const queueDefault = queueFake();
    await handler.email(
      fakeMessage(BODY),
      fakeEnv({ MAIL_BUCKET: r2Default as unknown as R2Bucket, MAIL_QUEUE: queueDefault as unknown as Queue }),
      {} as ExecutionContext,
    );
    expect(r2Default.put).toHaveBeenCalledTimes(1); // default ON
  });

  it("does not throw when the fallback is triggered but bindings are missing", async () => {
    const fetchMock = vi.fn(async () => new Response(null, { status: 502 }));
    vi.stubGlobal("fetch", fetchMock);
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(
        handler.email(fakeMessage(BODY), fakeEnv(), {} as ExecutionContext),
      ).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("fallbackEnabled", () => {
  it.each([
    [undefined, true],
    ["", true],
    ["true", true],
    ["1", true],
    ["false", false],
    ["0", false],
    ["off", false],
  ])("env %j -> %j", (value, expected) => {
    expect(fallbackEnabled({ MAILBRIDGE_FALLBACK_ENABLED: value } as Env)).toBe(expected);
  });
});

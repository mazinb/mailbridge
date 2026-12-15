# mailbridge Cloudflare Worker (`mailbridge-inbound`)

Cloudflare Email Routing hands every inbound message to this Worker. It forwards
the **raw MIME bytes, unchanged**, to the self-hosted mailbridge ingest endpoint
over a signed POST. It never parses MIME: Workers Free allows only 10 ms of CPU
per invocation and parsing a large MIME tree risks Error 1102 (`exceededCpu`);
all parsing happens in the mailbridge service ([../README.md](../README.md)).

## Handler contract

```
POST $MAILBRIDGE_INGEST_URL            (raw MIME bytes as the body)
X-Mailbridge-Timestamp:     Unix seconds, decimal digits
X-Mailbridge-Signature:     hex(HMAC-SHA256(INGEST_SECRET, canonical))
X-Mailbridge-Envelope-From: envelope MAIL FROM  (message.from)
X-Mailbridge-Envelope-To:   envelope RCPT TO    (message.to)
X-Mailbridge-Message-Id:    value of the Message-ID header ("" when absent)
```

**Canonical signature string** (exact, shared with the ingest endpoint):

```
${timestamp}:${sha256hex(body)}
```

- `timestamp` — Unix seconds as a decimal string, identical to the
  `X-Mailbridge-Timestamp` header.
- `sha256hex(body)` — lowercase hex SHA-256 over the exact request-body bytes.
- The signature is the lowercase hex HMAC-SHA256 of that string, keyed with the
  `INGEST_SECRET` secret. The POST times out after 8 s (`AbortSignal.timeout`).

Messages larger than **25 MiB** are rejected up front with `message.setReject`
(the only permanent-reject path). Every other failure — non-2xx response,
timeout, network error — is transient: the Worker never calls `setReject` for
those; it falls back instead.

## Durable fallback (R2 + Queue)

On transient failure, when enabled, the raw message is written to the `MAIL_BUCKET`
R2 bucket at `raw/<unix-ms>-<rand>.eml` with the envelope in `customMetadata`
(`X-Mailbridge-Envelope-From/-To`, `X-Mailbridge-Message-Id`,
`X-Mailbridge-Sha256`), and a small record (`{ key, sha256, from, to, messageId,
receivedAt }`) is enqueued on `MAIL_QUEUE` for a consumer to replay.

Gated by the `MAILBRIDGE_FALLBACK_ENABLED` var: **code default is ON**; the
shipped `wrangler.jsonc` pins it to `"false"` until the R2 bucket and Queue are
approved/created (`"false"`, `"0"`, `"off"`, or unset-with-var-present disables;
absent var = ON).

## Configuration

| Binding / var | Kind | Set how |
|---|---|---|
| `MAILBRIDGE_INGEST_URL` | var | `wrangler.jsonc` (e.g. `https://mailbridge-ingest.getzoro.com/ingest/raw`) |
| `MAILBRIDGE_FALLBACK_ENABLED` | var | `wrangler.jsonc` |
| `INGEST_SECRET` | secret | `wrangler secret put INGEST_SECRET`; shared with the mailbridge raw-ingest endpoint (server side lands in a later HC-15 step); never committed |
| `MAIL_BUCKET` | R2 binding | `wrangler.jsonc` (commented until the bucket exists) |
| `MAIL_QUEUE` Queue producer | binding | `wrangler.jsonc` (commented until the queue exists) |

No secret values live in `wrangler.jsonc` or anywhere in git.

## Develop / test

```bash
npm install        # inside worker/ only
npm run typecheck  # tsc --noEmit
npm test           # vitest: signing vectors + handler behaviour with fakes
```

Tests are plain vitest with fakes (fake `ForwardableEmailMessage` whose `raw` is
a real `ReadableStream`, fake `R2Bucket`/`Queue`, stubbed global `fetch`) — no
miniflare/`@cloudflare/vitest-pool-workers`, which is awkward on arm64. Deploy
steps and DNS cutover live in [../docs/CLOUDFLARE.md](../docs/CLOUDFLARE.md).

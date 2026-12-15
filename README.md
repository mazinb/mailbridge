# mailbridge

Self-hosted, **Resend-compatible** email API for small projects. Send through your own SES account, receive mail into S3, and get **signed webhooks that include attachment download URLs**. Switching an app from Resend is a base-URL + key change.

- **Send:** `POST /emails` (Resend request/response shape) -> SES v2 raw MIME (attachments, custom headers, idempotency key).
- **Receive:** SES receipt rule -> S3 (raw MIME, any size up to SES's 40 MB) -> S3 event -> SQS -> mailbridge parses with [mailparser](https://github.com/nodemailer/mailparser), extracts attachments, stores an index in SQLite.
- **Deliver:** Svix-compatible signed `email.received` webhooks (same shape as Resend, plus `text`, `html`, `sha256` and `download_url` per attachment), exponential-backoff retries (8 tries over ~2 days), replay endpoint.
- **Read API:** `GET /emails/receiving/*` like Resend's, so code that fetches attachments only needs a new base URL.
- **Configurable:** accepted recipient domains/addresses, routes and webhook targets are all in one YAML file. Nothing is hardcoded.
- MIT, TypeScript, Hono, Node >= 22.13 (uses built-in `node:sqlite`), Docker.

## Why S3, not SNS
SES's SNS action caps the *whole message at 150 KB* and bigger mail bounces. mailbridge uses the S3 action and only gets a small "object created" event, so a 5 MB (or 35 MB) PDF just works. Because the Spark/server pulls from SQS, it can be offline for days (queue retention 14 days) without losing mail.

## Quickstart (local, no AWS)
```bash
npm ci
cp config/mailbridge.example.yaml config/mailbridge.yaml     # then edit: send.provider: log, inbound.store: local
cp .env.example .env                                          # fill keys; generate with openssl rand -hex 32
npm test && npm run build
MAILBRIDGE_CONFIG=config/mailbridge.yaml node --env-file=.env dist/index.js
curl -s localhost:8787/health
curl -s localhost:8787/emails -H "Authorization: Bearer $MAILBRIDGE_KEY_ZORO" -H 'content-type: application/json' \
  -d '{"from":"Me <me@example.com>","to":"you@example.net","subject":"hi","text":"hello"}'
```
Docker: `docker compose up -d --build` (see `docker-compose.yml`).

## Production (AWS)
1. Deploy `infra/cloudformation.yaml` in your SES region (default `ap-northeast-1`) and follow [docs/SETUP-AWS.md](docs/SETUP-AWS.md): SES identity + DKIM + MAIL FROM, S3, SQS (+DLQ), SES event pipeline, least-privilege IAM user. It never activates the receipt rule set or touches DNS.
2. Add DNS records ([docs/DNS.md](docs/DNS.md)).
3. Request SES production access, create an access key for the `mailbridge` user, put it in `.env`.
4. Fill `config/mailbridge.yaml` from the stack outputs and run the container.
5. When ready to receive: activate the rule set (`aws ses set-active-receipt-rule-set --rule-set-name mailbridge-inbound`) and point the domain's MX at `inbound-smtp.<region>.amazonaws.com`.

## Configuration (`config/mailbridge.yaml`)
| Key | Meaning |
|---|---|
| `send.provider`, `send.allowed_from_domains` | `ses` or `log`; domains (wildcards ok) the `from` may use |
| `inbound.accept` | recipient patterns this instance accepts (`*@example.com`, `*@*.example.com`); others are stored as `ignored` |
| `inbound.store` | `s3` (production) or `local` (dev; HMAC-signed `/files/*` links) |
| `api_keys[]` | `name`, `key_env`, `scopes`: `send`, `receive-read`, `admin` |
| `targets.<name>` | `type: webhook` (Svix-signed Resend-style) or `ingest` (Bearer, normalized body); `url`, `secret_env`, `inline_max_bytes` |
| `routes[]` | `match.to` / `not_to` / `from` patterns -> `targets[]`; `stop: true` ends evaluation |
| `aws.*` | region, bucket, prefixes, inbound/events queue URLs, SES configuration set |

`${ENV_VAR}` placeholders in the YAML are expanded at load. Restart to reload (hot reload is on the roadmap).

## Inbound webhook
```json
{ "type": "email.received",
  "created_at": "2026-12-15T04:41:07.000Z",
  "data": {
    "email_id": "uuid", "created_at": "...", "from": "Name <a@b.com>", "to": ["alice@example.com"], "cc": [], "bcc": [],
    "received_for": ["alice@example.com"], "message_id": "<...>", "subject": "Statement",
    "text": "...", "html": "...", "text_truncated": false, "verdicts": { "spam": "PASS", "virus": "PASS" },
    "attachments": [ { "id": "att_...", "filename": "stmt.pdf", "content_type": "application/pdf", "content_disposition": "attachment",
                       "content_id": null, "size": 5242880, "sha256": "hex", "download_url": "https://...presigned (24 h)" } ] } }
```
Headers: `svix-id` (= `email_id`, stable across retries), `svix-timestamp`, `svix-signature` (`v1,<base64 HMAC-SHA256 of "id.timestamp.body">`, key = base64 part of `whsec_...`). Existing Svix/Resend verifiers work unchanged. Handlers should dedupe on `svix-id`.

## Resend compatibility
| Resend feature | Status |
|---|---|
| `POST /emails` (from,to,cc,bcc,reply_to,subject,html,text,headers,attachments[content],tags) | yes |
| `Idempotency-Key` header | yes |
| `POST /emails/batch` (<=100) | yes |
| `GET /emails/{id}` | yes (status updated from SES events) |
| Attachments by remote `path` URL | no (blocked on purpose, SSRF); send base64 `content` |
| `scheduled_at`, templates, audiences/contacts, domains API | no |
| `email.received` webhook | yes (+ extra fields) |
| `GET /emails/receiving`, `/{id}`, `/{id}/attachments`, `/{id}/attachments/{aid}` | yes (`download_url` valid 1 h) |
| `email.delivered/bounced/complained` webhooks | not yet (events update status + suppression list) |
| Error shape `{statusCode,name,message}` | yes |
| npm `resend` SDK | works by setting `RESEND_BASE_URL` (verify for your SDK version) |

## Operations
- `GET /health` (queue counts), `GET /admin/deliveries?status=failed`, `POST /admin/replay/{email_id}` (admin scope).
- **Web UI**: `GET /ui` — server-rendered inbox (no build step; htmx vendored at `src/ui/static/htmx.min.js`). Log in at `/ui/login` with an admin-scoped API key (cookie session). Inbox search uses SQLite FTS5; message HTML is sanitized on serve and shown in a sandboxed iframe; failed deliveries have replay buttons; workflow runs render an empty state until that feature lands.
- **Mailbox JSON API**: `GET /v1/messages` (list/search, unread first), `GET /v1/messages/{id}`, `POST /v1/messages/{id}/read`, `DELETE /v1/messages/{id}` (soft) — admin scope; see `docs/openapi.yaml`.
- Schema migrations (`src/db.ts`) are idempotent: FTS5 index + triggers, plus guarded `ALTER TABLE` adding `read_at` / `thread_key` / `deleted_at` to `inbound`.
- State is one SQLite file (`./data`); back it up (`sqlite3 .backup`). Raw mail/attachments live in S3 (30-day lifecycle by default).
- Hard bounces and complaints are suppressed automatically; sends to suppressed addresses return `suppressed` without calling SES.

## Dev inbound injector (feat/dev-injector)

- `npm run dev:inject -- [--config path] file.eml [...]` — store raw messages through the real inbound pipeline with `send.provider: log` (no network). Requires `inbound.store: local` (as in `config/mailbridge.dev.yaml`).
- `POST /dev/inbound` (admin key, raw `.eml` body) — same pipeline over HTTP; requires local store, 409 otherwise.
- `docker-compose.dev.yml` — dev server on **127.0.0.1:8790** (loopback only, `mem_limit: 256m`, `./data` volume, builds the existing Dockerfile, config `config/mailbridge.dev.yaml`). `docker compose -f docker-compose.dev.yml up -d --build`, then e.g. `curl --data-binary @msg.eml -H "Authorization: Bearer $MAILBRIDGE_KEY_DEV" http://127.0.0.1:8790/dev/inbound`.
- Test fixtures in `test/fixtures/` (`plain.eml`, `pdf-5mb.eml` ~5 MiB attachment, `inline-image.eml`); regenerate with `node test/fixtures/gen-fixtures.mjs`.

## Roadmap
- [ ] Hot config reload (SIGHUP); admin CLI to create endpoints/secrets
- [ ] Outbound event webhooks (`email.delivered/bounced/complained`) + bounce-rate alert
- [ ] Per-key rate limiting; `scheduled_at`; SMTP-relay sender adapter; Cloudflare Email Worker -> R2 inbound source
- [ ] LMTP target (deliver to a local Stalwart mailbox for agents)
- [ ] CI (GitHub Actions), published Docker image

## License
MIT

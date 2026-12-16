# mailbridge

Self-hosted, **Resend-compatible** email API for small projects. Send through your own SES account, receive mail into S3, and get **signed webhooks that include attachment download URLs**. Switching an app from Resend is a base-URL + key change.

- **Send:** `POST /emails` (Resend request/response shape) -> SES v2 raw MIME (attachments, custom headers, idempotency key).
- **Receive:** SES receipt rule -> S3 (raw MIME, any size up to SES's 40 MB) -> S3 event -> SQS -> mailbridge parses with [mailparser](https://github.com/nodemailer/mailparser), extracts attachments, stores an index in Postgres (SQLite fallback).
- **Deliver:** Svix-compatible signed `email.received` webhooks (same shape as Resend, plus `text`, `html`, `sha256` and `download_url` per attachment), exponential-backoff retries (8 tries over ~2 days), replay endpoint.
- **Read API:** `GET /emails/receiving/*` like Resend's, so code that fetches attachments only needs a new base URL.
- **Configurable:** accepted recipient domains/addresses, routes and webhook targets are all in one YAML file. Nothing is hardcoded.
- MIT, TypeScript, Hono, Node >= 22.13, Docker. Storage: Postgres via [postgres.js](https://github.com/porsager/postgres) when `DATABASE_URL` is set, else SQLite (built-in `node:sqlite`).

## Cloudflare inbound (in progress)
`worker/` holds a Cloudflare Email Worker (`mailbridge-inbound`) that forwards raw, HMAC-signed mail from CF Email Routing to this service's `/ingest/raw` — plan, limits and cutover steps in [docs/CLOUDFLARE.md](docs/CLOUDFLARE.md). Nothing deployed yet.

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
| `inbound.sources` | inbound sources to start: `http-ingest` (default; `POST /ingest/raw`), `sqs` (SES S3->SQS pollers), `r2-pull` |
| `inbound.r2_pull` | for `r2-pull`: `endpoint`, `bucket`, `prefix`, `access_key_id_env`, `secret_access_key_env`, `interval_seconds`, `delete_after_process` |
| `ingest.*` | `POST /ingest/raw`: `secret_env` (default `INGEST_SECRET`), `timestamp_skew_seconds` (300), `max_body_bytes` (25 MiB), `rate_limit_per_minute` (120) |
| `workflows.dir`, `workflows.command_allowlist` | rules-engine workflow YAML dir (default `config/workflows`) and allowed roots for `command` scripts |

`${ENV_VAR}` placeholders in the YAML are expanded at load. Restart to reload (hot reload is on the roadmap).

## Events (Phase C.1)
Every lifecycle step is recorded in the `events` table and published on an in-process bus:

`email.received | email.ignored | email.quarantined` (inbound), `email.sent` (send API), `email.delivered | email.bounced | email.complained | email.delayed` (SES), `delivery.failed` (webhook retries exhausted).

| Endpoint (admin scope) | Meaning |
|---|---|
| `GET /v1/events?type=&since=&limit=` | filter the log (newest first, `limit` <= 500) |
| `GET /v1/events/{id}` | one event |
| `GET /v1/events/stream[?type=]` | live Server-Sent Events feed |

## Workflow rules engine (Phase C.2)
YAML files in `workflows.dir` react to bus events. See `config/workflows.example/` (`pdf-to-zoro-ingest`, `forward-to-hermes`).

```yaml
name: my-rule            # unique
enabled: true
on: [email.received]     # event types
when:                    # all optional; AND semantics
  to: ["hermes@*"]       # globs on recipients (to+cc)
  from: ["*@bank.example"]
  subject: "invoice|receipt"   # case-insensitive regex
  has_attachment: true
  attachment_mime: [application/pdf]
  attachment_ext: [".pdf"]
  size_min: 0            # bytes; size_max likewise
actions:
  - { type: webhook, url: https://..., secret_env: NAME, retries: 3, backoff_ms: 500 }  # no template = ingest payload shape
  - { type: command, script: /opt/x.sh, timeout_ms: 30000 }    # JSON {event, workflow} on stdin; path must be under command_allowlist
  - { type: a2a, url_env: U, token_file_env: T, message: "...", dry_run: true }
  - { type: send, to: "team@getzoro.com", subject: "...", text: "..." }  # recipients: @getzoro.com / mazin.biviji1@gmail.com only
  - { type: tag, tag: pdf }
```
Actions retry with exponential backoff (`retries`, `backoff_ms`); `{{event.a.b}}` placeholders render from the event. Every action run lands in `workflow_runs` (`ok` / `failed` / `dry-run`, attempts, error).

| Endpoint (admin scope) | Meaning |
|---|---|
| `GET /v1/workflows` | loaded workflows |
| `POST /v1/workflows/{name}/test` | dry-run a sample event `{type, email_id?, subject?, data?}`; never fires actions for real |
| `GET /v1/workflow-runs?workflow=&limit=` | run history |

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

## Raw ingest (`POST /ingest/raw`)
For fronting workers (e.g. Cloudflare Email Worker -> R2/Worker) to push raw MIME directly. Headers:
- `X-Mailbridge-Timestamp`: unix seconds; rejected when more than `ingest.timestamp_skew_seconds` (300) from server time
- `X-Mailbridge-Signature`: hex HMAC-SHA256 of `${timestamp}:${sha256hex(body)}` (canonical string defined in `src/ingest/sign.ts` — the signer must use exactly `timestamp` COLON `sha256hex`, no spaces)

No API key needed — the HMAC authenticates the caller. Bodies over 25 MiB get `413`; per-IP rate limit applies (`429`). Idempotent per `sha256(body)`: replays return the original result with `200` and `"idempotent": true`. Success stores the raw object (`raw/ingest/<sha256>`) and runs the normal parse -> routes -> webhook-deliveries pipeline; response is `{email_id, status, deliveries, idempotent}`.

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
| `email.delivered/bounced/complained` webhooks | delivered to the local event bus/workflows; external webhooks via a `webhook` workflow action |
| Error shape `{statusCode,name,message}` | yes |
| npm `resend` SDK | works by setting `RESEND_BASE_URL` (verify for your SDK version) |

## Operations
- `GET /health` (queue counts), `GET /admin/deliveries?status=failed`, `POST /admin/replay/{email_id}` (admin scope).
- **Web UI**: `GET /ui` — server-rendered inbox (no build step; htmx vendored at `src/ui/static/htmx.min.js`). Log in at `/ui/login` with an admin-scoped API key (cookie session). Inbox search uses FTS (SQLite FTS5, Postgres `tsvector`); message HTML is sanitized on serve and shown in a sandboxed iframe; failed deliveries have replay buttons; workflow runs render an empty state until that feature lands.
- **Mailbox JSON API**: `GET /v1/messages` (list/search, unread first), `GET /v1/messages/{id}`, `POST /v1/messages/{id}/read`, `DELETE /v1/messages/{id}` (soft) — admin scope; see `docs/openapi.yaml`.
- Schema migrations (`src/db.ts`) are idempotent: FTS5 index + triggers, plus guarded `ALTER TABLE` adding `read_at` / `thread_key` / `deleted_at` to `inbound`.
- Hard bounces and complaints are suppressed automatically; sends to suppressed addresses return `suppressed` without calling SES.
- **Per-user webhooks (T13, 2026-12-16)**: recon users manage `POST/GET/PATCH/DELETE /v1/webhooks` + `POST /v1/webhooks/{id}/test` (Svix-signed sample). Subscribes to `email.received` / `message.processed` / `message.error` scoped to the owner's mailboxes (`mailbox_ids` null = all); deliveries ride the existing retry pipeline as `wh:<id>:<event>` targets — one delivery per webhook per event, each with the payload for its own event (`email.received` Resend shape / `message.processed` / `message.error` with the processing error) — signed per endpoint with a `whsec_` secret (AES-256-GCM at rest, needs `MAILBRIDGE_SECRETS_KEY`, else `503 secrets_disabled`). Schema: `src/db.ts` + `migrations/pg/0003_webhooks.sql`.

## Storage: Postgres (default) and SQLite fallback
All store access goes through the dialect-neutral repositories in `src/store/repos/` (`Db` interface in `src/store/db/`); the adapter is picked per process.

- **Postgres**: set `DATABASE_URL` (e.g. `postgres://user:pass@host:5432/db`). Schema lives in `migrations/pg/*.sql`; apply with `npm run migrate:pg` (idempotent — applied files are tracked in `schema_migrations`, re-run applies 0). Search uses a stored `tsvector` column + GIN index (`websearch_to_tsquery`).
- **SQLite fallback**: no `DATABASE_URL` -> `data/mailbridge.db`, schema ensured by `src/db.ts`. Used by the env-less test suite.
- **One-time data move SQLite -> Postgres**: `npm run migrate:data` (`scripts/sqlite-to-pg.ts`) — read-only on the SQLite source, upserts by primary key so re-runs are safe, verifies per-table row counts/digests.
- **Backup/restore (Postgres)**: `docker exec <pg-container> pg_dump -U <role> <db> | gzip > backup.sql.gz`; restore with `gunzip -c backup.sql.gz | docker exec -i <pg-container> psql -U <role> -d <db>`. SQLite: `sqlite3 data/mailbridge.db ".backup 'backup.db'"`. Raw mail/attachments live in S3 (30-day lifecycle by default) or the local `data/` store in dev.
- **Rollback to SQLite**: snapshot Postgres first (`pg_dump`), then remove `DATABASE_URL` from the container env and recreate it — the app serves the last `data/mailbridge.db` snapshot; changes made on Postgres after that snapshot stay in Postgres until re-migrated with `migrate:data` reversed manually.

## Dev inbound injector (feat/dev-injector)

- `npm run dev:inject -- [--config path] file.eml [...]` — store raw messages through the real inbound pipeline with `send.provider: log` (no network). Requires `inbound.store: local` (as in `config/mailbridge.dev.yaml`).
- `POST /dev/inbound` (admin key, raw `.eml` body) — same pipeline over HTTP; requires local store, 409 otherwise.
- `docker-compose.dev.yml` — dev server on **127.0.0.1:8790** (loopback only, `mem_limit: 256m`, `./data` volume, builds the existing Dockerfile, config `config/mailbridge.dev.yaml`). `docker compose -f docker-compose.dev.yml up -d --build`, then e.g. `curl --data-binary @msg.eml -H "Authorization: Bearer $MAILBRIDGE_KEY_DEV" http://127.0.0.1:8790/dev/inbound`.
- Test fixtures in `test/fixtures/` (`plain.eml`, `pdf-5mb.eml` ~5 MiB attachment, `inline-image.eml`); regenerate with `node test/fixtures/gen-fixtures.mjs`.

## Roadmap
- [ ] Hot config reload (SIGHUP); admin CLI to create endpoints/secrets
- [ ] Outbound event webhooks (`email.delivered/bounced/complained`) + bounce-rate alert
- [ ] Per-key rate limiting; `scheduled_at`; SMTP-relay sender adapter (R2/queue inbound sources and the signed raw-ingest endpoint shipped 2026-12: `inbound.sources`)
- [ ] Hot config reload (SIGHUP) for mailbridge.yaml and workflows; admin CLI to create endpoints/secrets
- [ ] Per-key rate limiting; `scheduled_at`; SMTP-relay sender adapter; Cloudflare Email Worker -> R2 inbound source
- [ ] LMTP target (deliver to a local Stalwart mailbox for agents)
- [ ] CI (GitHub Actions), published Docker image

## License
MIT

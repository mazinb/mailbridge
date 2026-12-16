# Recon — multi-user mailbox app on mailbridge

Status: design v1 (2026-12-16). Owner: Mazin. Builder: Hermes, one ticket at a time (see RECON-TICKETS.md).

Recon is the user-facing side of mailbridge, served at **https://recon.getzoro.com**. A person logs in by email, claims
one or more addresses on getzoro.com, sees only the mail sent to those addresses, and (later) builds rules that act on
each message: unlock PDFs with a stored password, parse them, post to a webhook. The dashboard shows how many messages
were **processed**, ended in **error**, or stayed **unprocessed** because no rule matched.

Inspiration: AgentMail (inbox-scoped messages/threads/attachments, per-inbox webhooks, API keys, raw MIME) and Resend
(\`email.received\` events, receiving + attachments API, Svix-signed webhooks, API keys shown once).

## 1. Principals and auth

| Principal | How | Sees |
|---|---|---|
| user | magic-link session cookie \`recon_session\` (UI) or user API key \`Authorization: Bearer mbk_…\` | only messages linked to their own active mailboxes |
| admin user | user whose email is in \`recon.admins\` | everything, plus the unclaimed bucket and global stats |
| system key | existing \`api_keys\` in config (dev-admin, Zoro) | unchanged legacy behavior = admin scope |

One middleware, \`requirePrincipal(ctx)\` (src/recon/principal.ts), resolves cookie → user key → config key and sets
\`c.var.principal = { kind: "user"|"system", userId?, email?, isAdmin }\`. Every /v1 handler scopes queries through
\`scopeSql(principal)\`, never ad hoc.

**Magic link.** \`POST /auth/magic-link {email}\` always answers 202 (no account enumeration). If the email is in
\`recon.allowed_signups\` (default: mazin.biviji1@gmail.com, mazinbot26@gmail.com), a 32-byte token is created,
only its sha256 stored in \`login_tokens\`, TTL 15 min, single use, max 5 per email per hour. The link
\`{recon.public_url}/auth/callback?token=…\` is sent with the configured provider:

- \`log\` (dev, now): link is written to the container log. When \`send.provider=log\` AND the request is loopback
  (no \`cf-connecting-ip\` header), the response also includes \`dev_link\` so curl tests can follow it. Never via the tunnel.
- \`gateway\` (live, ticket 15): POST to the existing agent-mail-gateway on the head (sends from mazinbot26@gmail.com).
  Fine while signups are Mazin's own two addresses.
- Later: Resend API key or Cloudflare Email Sending, once Mazin picks one.

\`GET /auth/callback?token=\` consumes the token, upserts the user, creates a row in \`sessions\` (random id, sha256
stored, 7-day TTL), sets \`recon_session\` (HttpOnly, Secure when https, SameSite=Lax), redirects to \`/\`.
\`POST /auth/logout\` revokes the session row. State-changing UI forms carry a CSRF token tied to the session.

## 2. Data model (Postgres since the P12 cutover; mirrored 1:1 in `migrations/pg/*.sql`, SQLite fallback via idempotent `migrate()`)

\`\`\`
users            id TEXT PK (usr_…), email UNIQUE, is_admin INT, created_at, last_login_at
login_tokens     token_hash PK, email, expires_at, used_at, created_at
sessions         id_hash PK, user_id, expires_at, revoked_at, created_at, user_agent
api_keys_user    id PK (key_…), user_id, name, prefix, key_hash UNIQUE, created_at, last_used_at, revoked_at
mailboxes        id PK (mbx_…), user_id, local_part, domain, address UNIQUE, display_name, created_at, released_at
message_mailboxes email_id, mailbox_id, PK(email_id, mailbox_id)          -- filled at ingest
inbound          + processing_status TEXT ('pending'|'processed'|'error'|'unprocessed'|'skipped'),
                 + processing_error TEXT, + processed_at TEXT
rules            id PK (rul_…), user_id, mailbox_id NULL, name, enabled, priority, match_json, actions_json, created_at, updated_at
rule_runs        id PK, rule_id, email_id, status ('ok'|'error'|'stub'), detail, ts
secrets          id PK (sec_…), user_id, name, kind ('pdf_password'|'generic'), ciphertext, iv, tag, created_at, deleted_at
webhooks_user    id PK (whk_…), user_id, url, events_json, mailbox_ids_json, secret_enc, enabled, created_at
\`\`\`

Nothing is hard-deleted: release / revoke / delete set a timestamp.

**Linking mail to mailboxes.** In \`processRawObject\`, after the inbound row is written, every recipient
(to + cc + envelope) is matched against active mailboxes and a \`message_mailboxes\` row is inserted per match.
Mail that arrived before a claim is **not** back-linked (privacy: a new owner shouldn't read the previous mail to
that address); admins see it in the unclaimed bucket.

**Processing status** (per message, recomputed by \`recomputeProcessing(ctx, emailId)\`):

| status | meaning |
|---|---|
| processed | at least one user rule / YAML workflow / webhook route ran and all of them succeeded (stub actions count as ok) |
| error | at least one rule run, workflow run or route delivery failed for good |
| unprocessed | accepted and stored, but nothing matched (no rule, no workflow, no route) |
| pending | something matched and is still running or retrying |
| skipped | ignored / quarantined at ingest (not counted in the three dashboard tiles) |

Hooks: end of processRawObject, after each workflow_runs insert, after each delivery final state, after each rule_runs insert.

**Address rules.** local_part: 3–32 chars, \`[a-z0-9][a-z0-9._-]*\`, lower-cased. Domain from \`recon.domain\`
(getzoro.com). Reserved (config \`recon.reserved_local_parts\`, defaults): admin, administrator, postmaster, abuse,
hostmaster, webmaster, root, support, security, noreply, no-reply, mailer-daemon, info, billing, x, hermes, recon,
mailbridge. Max active mailboxes per user: \`recon.max_mailboxes_per_user\` (5; admins unlimited).
Caution: the Zoro app also hands out \`username@getzoro.com\` for its mobile mailbox (Supabase). Until Zoro reads from
mailbridge, keep \`recon.reserved_local_parts\` in sync with the claimed Zoro usernames (admin can add them), so two
systems never own the same address.

**Secrets.** AES-256-GCM, key from env \`MAILBRIDGE_SECRETS_KEY\` (32 bytes base64). If unset, /v1/secrets returns
503 \`secrets_disabled\`. Values are write-only: no endpoint ever returns them; only the rule engine decrypts.

## 3. Endpoints

All JSON. Errors use the existing shape \`{statusCode, name, message}\`. Lists use \`?limit=\` (≤100, default 25) and
cursor \`?before=<id>\` with \`{data:[…], has_more, next_before}\` (AgentMail-style cursor, Resend-style \`data\`).

### Auth / identity
| Method | Path | Notes |
|---|---|---|
| POST | /auth/magic-link | {email} → 202 {ok:true} (+ dev_link in loopback dev) |
| GET | /auth/callback?token= | sets cookie, 302 / |
| POST | /auth/logout | revokes session |
| GET | /v1/me | {id, email, is_admin, mailboxes:[…]} |
| GET/POST | /v1/api-keys | list (prefix only) / create {name} → {id, key} key shown once |
| DELETE | /v1/api-keys/:id | revoke |

### Mailboxes (AgentMail "inboxes")
| Method | Path | Notes |
|---|---|---|
| GET | /v1/mailboxes/availability?local_part= | {address, available, reason?} |
| POST | /v1/mailboxes | {local_part, display_name?} → 201; 409 address_taken; 422 invalid/reserved; 403 limit |
| GET | /v1/mailboxes | caller's active mailboxes (admin: ?all=1) with message counts |
| GET | /v1/mailboxes/:id | |
| PATCH | /v1/mailboxes/:id | {display_name} |
| DELETE | /v1/mailboxes/:id | release (released_at); address not re-claimable by another user for 30 days |

### Messages (scoped)
| Method | Path | Notes |
|---|---|---|
| GET | /v1/messages | filters: mailbox_id, processing_status, q (FTS), from, has_attachments, unread, before, limit. Admin: scope=all\|unclaimed |
| GET | /v1/mailboxes/:id/messages | alias with mailbox_id fixed |
| GET | /v1/messages/:id | detail + attachments meta + processing + rule runs; 404 if not in scope |
| GET | /v1/messages/:id/raw | message/rfc822 |
| GET | /v1/messages/:id/attachments | list |
| GET | /v1/messages/:id/attachments/:aid | bytes, Content-Disposition attachment |
| POST | /v1/messages/:id/read · /unread | |
| DELETE | /v1/messages/:id | soft delete (existing deleted_at) |
| POST | /v1/messages/:id/reprocess | re-run the caller's rules (later) |
| GET | /v1/threads?mailbox_id= · /v1/threads/:thread_key | by existing thread_key |

### Stats (dashboard)
\`GET /v1/stats?mailbox_id=&since=\` →
\`{total, processed, error, unprocessed, pending, skipped, last_received_at, by_mailbox:[{mailbox_id,address,total,processed,error,unprocessed}]}\`;
admin also gets \`unclaimed\` and \`scope:"global"\`.

### Rules (stub now; visual builder / Dify later)
| Method | Path | Notes |
|---|---|---|
| GET/POST | /v1/rules | {name, mailbox_id?, enabled, priority, match:{from?, subject_contains?, has_attachment?, filename_glob?}, actions:[…]} |
| GET/PATCH/DELETE | /v1/rules/:id | DELETE = disable + deleted flag. PATCH accepts optional \`base_version\` → optimistic lock, stale → 409 \`version_conflict\`; every mutation bumps \`version\` |
| POST | /v1/rules/:id/test | {message_id} → **true dry run of that ONE rule**: \`{dry_run:true, matched, conditions:{...}, actions:[{type,params,status,detail}]}\`. Pure: no rule_runs, no derived_attachments, no email_tags, no deliveries, no processing_status change, no sends, no qpdf |
| POST | /v1/rules/dry-run | {rule:{...}, message_ids?, limit?} → dry run an UNSAVED rule body (validated, not stored) against explicit messages or the caller's 50 most recent visible ones (limit ≤ 200). Zero side effects; the AI proposal preview (P4) builds on this |
| GET | /v1/rules/:id/revisions | full snapshot + field-level diff per mutation, newest first (soft-deleted rules included) |
| GET | /v1/audit?limit=&target_id= | org-scoped append-only audit log (user/hermes/system actor; admins see all orgs) |
| GET | /v1/rule-runs?email_id=&rule_id= | |

Action types: \`tag {tag}\` (real), \`webhook {webhook_id}\` (real), \`pdf_unlock {secret_id}\` (stub → rule_runs.status='stub', later qpdf),
\`parse {parser}\` (stub), \`dify {workflow_id}\` (future). Rules run on \`email.received\` for messages in the owner's mailboxes,
alongside the existing YAML workflows (which remain admin/system-level).

**P1 hardening (2026-12):** \`rules.version\` starts at 1 and increments on every update/enable/disable/delete; \`rule_revisions\` (snapshot_json + diff_json) and the org-scoped \`audit_log\` (actions rule.create/update/enable/disable/delete, actor_type user|hermes|system, source form|api|toggle|ai_proposal|system) get exactly one row per mutation. Org scaffolding: every user owns a personal org (\`org_\` id, owner role, created at first login; existing users backfilled idempotently by \`migrations/pg/0004_workflow_p1.sql\` / the sqlite migrate), rules carry \`org_id\`, and rule visibility is own-OR-org (with the 1:1 backfill identical to the old per-user view).

### Secrets (PDF passwords)
| Method | Path | Notes |
|---|---|---|
| GET/POST | /v1/secrets | create {name, kind:"pdf_password", value} → {id,name,kind,created_at}; list never returns value |
| DELETE | /v1/secrets/:id | soft delete |

### Webhooks (per user)
| Method | Path | Notes |
|---|---|---|
| GET/POST | /v1/webhooks | {url, events:["email.received","message.processed","message.error"], mailbox_ids?} → secret \`whsec_…\` shown once |
| GET/PATCH/DELETE | /v1/webhooks/:id | |
| POST | /v1/webhooks/:id/test | sends a signed sample |
Signed with the existing Svix scheme (src/svix.ts); delivery via the existing deliveries table with target `wh:<id>:<event>` — one delivery per webhook PER EVENT (UNIQUE(email_id, target) includes the event) and the payload matches the event that queued the delivery: `email.received` (Resend shape), `message.processed`, or `message.error` (carrying the processing error). Rows queued before the per-event fix have bare `wh:<id>` targets and deliver the `email.received` payload.

### Events
\`GET /v1/events\` and \`/v1/events/stream\` keep working; for user principals they are filtered to events whose email_id is in scope.

### UI (server-rendered htmx, same app)
\`/login\`, \`/\` dashboard (3 tiles + recent mail), \`/mailboxes\` (claim + list), \`/mailboxes/:id\` (list),
\`/messages/:id\`, \`/rules\` and \`/secrets\` (separate screens, stub forms), \`/settings/keys\`. Existing admin UI stays at \`/ui\`.

## 4. Hostname and exposure

- \`recon.getzoro.com\` → proxied CNAME to the existing **mailbridge** tunnel (\`<tunnel-id>.cfargotunnel.com\`).
  Only the cloudflared-mailbridge unit is edited/restarted; llm-playground tunnel untouched.
- Ingress for recon: \`^/(ingest|dev|admin|files|emails)(/|$)\` → 404, everything else → 127.0.0.1:8790.
  \`mailbridge-ingest.getzoro.com\` keeps only \`/ingest/raw\`.
- App-level guard too: when Host = recon.getzoro.com, /ingest, /dev, /admin, /emails return 404.
- Before going public, the dev compose defaults (\`dev-admin-changeMe\`, \`dev-session-changeMe\`, \`dev-file-changeMe\`)
  must be overridden by real random values in .env; the server refuses to start with \`recon.public_url\` set if any
  of those defaults are still in use.

## 5. Config (\`recon:\` block)

\`\`\`yaml
recon:
  public_url: https://recon.getzoro.com
  domain: getzoro.com
  allowed_signups: [mazin.biviji1@gmail.com, mazinbot26@gmail.com]
  admins: [mazin.biviji1@gmail.com]
  max_mailboxes_per_user: 5
  reserved_local_parts: []        # added to built-in list
  magic_link: { provider: log }   # log | gateway (url_env, key_env)
\`\`\`

## 6. Later
Visual workflow builder (or Dify as the builder, calling mailbridge via webhook + API key), real pdf_unlock (qpdf),
parsers, outbound send per mailbox (reply/forward, AgentMail-style), drafts, custom domains per user, Zoro reading
its mobile mailbox from mailbridge instead of Resend.


## 7. Sign-in: Google (added 2026-12-16, Mazin 13:32 "same Google login as before")

- Primary login is Google sign-in, reusing the OAuth client of the old Recon MVP (client id 579874786988-...apps.googleusercontent.com).
  Its redirect URI https://recon.getzoro.com/auth/google/callback is already registered (checked: Google accepts it, a bogus URI gives redirect_uri_mismatch).
- GET /auth/google -> Google (openid email profile, state in signed HttpOnly cookie recon_oauth, 10 min).
- GET /auth/google/callback -> checks state, exchanges the code, requires a verified email that is in recon.allowed_signups,
  upserts the user (is_admin from recon.admins, same as magic link), creates a session row and sets recon_session, redirects to /.
- Secrets: GOOGLE_CLIENT_ID / GOOGLE_CLIENT_SECRET (optional GOOGLE_REDIRECT_URI) from ~/projects/mailbridge/.secrets/google.env, passed into the container. Never logged.
- The magic link stays as a dev-only fallback: its form is shown on /login only for loopback requests (no cf-connecting-ip header).
- Cloudflare Email Sending for magic links was dropped (Mazin 13:32); nothing was changed for it.

## 8. App connect and App keys (added 2026-12-16, Mazin t267u "one click and go to website and login with Google")

- GET /app/connect?redirect_uri=zoroagent://recon-callback&state=<random>
  - redirect_uri must match the allow-list exactly (APP_REDIRECT_ALLOWLIST in src/recon/app-connect.ts: zoroagent://recon-callback). Anything else gets a 400 page.
  - Signed out: stores this URL in the HttpOnly cookie recon_next (10 min) and redirects to /auth/google. After Google, the callback returns to the stored URL instead of / (only a validated /app/connect?... path is accepted).
  - Signed in: "Connect Zoro local agent?" page showing the signed-in email, with Connect and Cancel, protected by a CSRF token bound to the session.
- POST /app/connect: Connect creates a per-device key (mbk_, stored as sha256 like other user keys) named "iOS app - <date>" and returns a page that opens redirect_uri?key=...&state=...&email=.... Cancel returns redirect_uri?error=access_denied&state=....
- GET /settings/keys: lists the signed-in user's live API keys (prefix only) with Revoke. POST /settings/keys/{id}/revoke revokes one (CSRF). Linked as "App keys" in the top nav.
- All reads and writes go through src/store/repos/auth.ts, so it works on SQLite and Postgres. Tests: test/recon-app-connect.test.ts (SQLite + pg legs).

## Postgres (P12 cutover 16 Dec 2026 19:55 +07 + operations)
- :8790 now runs on Postgres (recon-pg, database mailbridge). docker-compose.dev.yml loads DATABASE_URL from .secrets/recon-pg-docker.env (git-ignored, chmod 600), which is .secrets/recon-pg.env with the host changed to recon-pg:5432.
- recon-pg was attached to the compose network: docker network connect mailbridge_default recon-pg (it stays on the default bridge too). If recon-pg is recreated, run that again.
- Data was copied from the SQLite snapshot ~/backups/mailbridge-pre-pg-20261216-1954/mailbridge-snapshot.db with scripts/sqlite-to-pg.ts; all 19 tables matched. The SQLite file data/mailbridge.db is kept untouched.
- Writes after the cutover go only to Postgres.
- Schema: `migrations/pg/*.sql` applied by `npm run migrate:pg` (idempotent `schema_migrations` ledger); the app reads/writes it through the shared repos in `src/store/repos/` — SQLite (`src/store/db/sqlite.ts`) remains the fallback and the env-less test path. Search is the stored `search_tsv` tsvector + GIN index.
- Backup/restore: `docker exec recon-pg pg_dump -U mailbridge mailbridge | gzip > ...sql.gz`, restore with `gunzip -c ... | docker exec -i recon-pg psql -U mailbridge -d mailbridge`. Tests use the `mailbridge_test` database in the same instance via `TEST_DATABASE_URL` (the live app database is `mailbridge`; both are owned by the `mailbridge` role from `.secrets/recon-pg.env`).
- Rollback: remove the .secrets/recon-pg-docker.env entry from docker-compose.dev.yml, then docker compose -f docker-compose.dev.yml up -d --no-build --force-recreate mailbridge-dev. The app returns to data/mailbridge.db (snapshot the pg db first — post-cutover pg writes are not in it).

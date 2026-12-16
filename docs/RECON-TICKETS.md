# Recon tickets (build order)

Design: docs/RECON.md. One ticket = one small commit on main (normal push, never force). Hermes builds; gorkbot verifies on
the head before the next ticket is handed over.

## Rules for every ticket
- **One sub-agent at a time.** Head has ~11 GB RAM free (below the 15 GB floor). No parallel builds/tests; run only the
  ticket's targeted test file (\`npx vitest run test/<file>\`) plus \`npx tsc --noEmit\`; full \`npm test\` once at the end of the ticket.
- Rebuild only the dev container: \`cd ~/projects/mailbridge && docker compose -f docker-compose.dev.yml up -d --build mailbridge-dev\`.
- **Don't touch (all tickets):** ports 8002 and 8888, the brain model, the llm-playground tunnel, Resend, the Zoro app/Vercel,
  any DNS record except the recon CNAME (ticket 14), Email Routing rules, ~/.hermes/.env. Delete nothing; no force-push; no history rewrite.
- Never print secrets/keys in logs, commits or HERMES-STATUS.md.
- Email may only go to mazinbot26@gmail.com, mazin.biviji1@gmail.com or @getzoro.com test addresses.
- When done: commit + push, append a short entry to ~/projects/resend-replacement/HERMES-STATUS.md (commit sha, tests green, curl results). No Telegram/A2A needed.

Shared curl setup on the head (values never echoed):
\`\`\`
B=http://127.0.0.1:8790
K=$(docker exec mailbridge-mailbridge-dev-1 printenv MAILBRIDGE_KEY_DEV)        # system/admin key
login() { L=$(curl -s -X POST $B/auth/magic-link -H 'content-type: application/json' -d "{\"email\":\"$1\"}" | jq -r .dev_link); curl -s -c /tmp/cj_$2 -o /dev/null -w '%{http_code}\n' "$L"; }
# login mazinbot26@gmail.com u2   -> 302, cookie jar /tmp/cj_u2 (normal user)
# login mazin.biviji1@gmail.com u1 -> 302, cookie jar /tmp/cj_u1 (admin)
inject() { printf 'From: t@example.net\r\nTo: %s\r\nSubject: %s\r\n\r\nhello\r\n' "$1" "$2" | curl -s --data-binary @- -H "Authorization: Bearer $K" $B/dev/inbound; }
\`\`\`

---

## T01 — email.received for unrouted mail  ✅ done (5e4d4f7)
Verified live 2026-12-16 09:44 +07: probe to x@in.getzoro.com → inbound row unrouted + one email.received event.

## T02 — processing_status per message
**Goal:** every inbound row has processing_status ∈ pending|processed|error|unprocessed|skipped (+ processing_error, processed_at), kept current.
**Files:** src/db.ts (INBOUND_EXTRA_COLUMNS + backfill), new src/recon/processing.ts (\`recomputeProcessing(ctx, emailId)\`), src/inbound/process.ts (call at end), src/workflows/engine.ts (call after workflow_runs insert; workflow_runs.event_id→events.email_id), src/inbound/dispatch.ts (call when a delivery reaches delivered/failed), src/api/messages.ts (return field + \`?processing_status=\` filter), test/processing.test.ts.
**Logic:** ignored/quarantined → skipped. Else gather workflow_runs (via events.email_id) + deliveries for the email: none → unprocessed; any failed (final) → error (first error text); any pending/retrying → pending; else processed.
**Backfill:** migrate() sets status for all existing rows (idempotent).
**Accept:**
- vitest test/processing.test.ts: (a) unrouted mail with no workflow → unprocessed; (b) routed + delivery 200 → processed; (c) delivery fails all attempts → error with processing_error set; (d) ignored → skipped; (e) migrate() twice is a no-op.
- \`curl -s -H "Authorization: Bearer $K" "$B/v1/messages?limit=50" | jq '[.data[].processing_status] | group_by(.) | map({(.[0]):length}) | add'\` → no nulls; the 6 live unrouted probes are "unprocessed".
- \`curl -s -H "Authorization: Bearer $K" "$B/v1/messages?processing_status=unprocessed" | jq '.data|length'\` ≥ 6.
**Don't touch:** ingest signing, routes/targets config, existing test expectations other than adding the field.

## T03 — users, sessions, magic-link login
**Goal:** /auth/magic-link, /auth/callback, /auth/logout, GET /v1/me; tables users, login_tokens, sessions; \`recon:\` config block (RECON.md §5) with zod schema + defaults; dev config gets the block.
**Files:** src/config.ts, src/db.ts, new src/recon/auth.ts, src/recon/principal.ts (requirePrincipal: cookie only in this ticket), src/app.ts, config/mailbridge.dev.yaml, test/recon-auth.test.ts.
**Details:** token 32 random bytes base64url, store sha256, 15 min TTL, single use, 5/email/hour; 202 for any email; dev_link only when send.provider=log and no cf-connecting-ip header; session cookie recon_session (HttpOnly, SameSite=Lax, Secure if public_url is https), 7 days, sha256 of id stored; is_admin from recon.admins on each login.
**Accept:**
- vitest: allowed email → 202 + dev_link; not-allowed → 202, no token row; callback sets cookie + 302 /; reused token → 400; expired token → 400; /v1/me with cookie → 200 email; without → 401; logout then /v1/me → 401; request with cf-connecting-ip → no dev_link.
- \`login mazinbot26@gmail.com u2\` → 302; \`curl -s -b /tmp/cj_u2 $B/v1/me | jq -c '{email,is_admin}'\` → {"email":"mazinbot26@gmail.com","is_admin":false}
- \`login mazin.biviji1@gmail.com u1; curl -s -b /tmp/cj_u1 $B/v1/me | jq .is_admin\` → true
- \`curl -s -o /dev/null -w '%{http_code}' -X POST $B/auth/magic-link -H 'content-type: application/json' -H 'cf-connecting-ip: 1.2.3.4' -d '{"email":"mazinbot26@gmail.com"}'\` → 202 and body has no dev_link.
**Don't touch:** the existing /ui login (admin key) and its cookie mailbridge_ui; legacy api_keys behavior.

## T04 — per-user API keys + unified principal
**Goal:** /v1/api-keys (GET list, POST create → key shown once \`mbk_\` + 32 bytes, DELETE revoke); requirePrincipal resolves cookie → \`Bearer mbk_…\` → legacy config key (= system, admin) ; last_used_at updated.
**Files:** src/recon/principal.ts, new src/recon/apikeys.ts, src/db.ts, src/app.ts, test/recon-apikeys.test.ts.
**Accept:**
- vitest: create returns key once; list shows prefix only (no key/hash); bearer key → /v1/me 200 same user; revoked → 401; legacy dev key → /v1/me returns {kind:"system", is_admin:true}.
- \`UK=$(curl -s -b /tmp/cj_u2 -X POST $B/v1/api-keys -H 'content-type: application/json' -d '{"name":"cli"}' | jq -r .key); curl -s -H "Authorization: Bearer $UK" $B/v1/me | jq -r .email\` → mazinbot26@gmail.com
- \`curl -s -b /tmp/cj_u2 $B/v1/api-keys | jq '.data[0] | has("key")'\` → false
**Don't touch:** src/auth.ts requireScope semantics for /emails and /emails/receiving (Zoro compat).

## T05 — mailboxes / claims API
**Goal:** availability, claim, list, get, patch, release (RECON.md §3 Mailboxes) with validation, reserved list, uniqueness, per-user limit, 30-day release hold.
**Files:** new src/recon/mailboxes.ts, src/db.ts (mailboxes), src/app.ts, test/recon-mailboxes.test.ts.
**Accept:**
- vitest: claim ok 201; same address by other user 409 address_taken; "Admin" → 422 reserved; "a" → 422 invalid; 6th claim by normal user → 403 mailbox_limit; release then other user claims within 30 days → 409; user B GET user A's mailbox → 404.
- \`curl -s -b /tmp/cj_u2 "$B/v1/mailboxes/availability?local_part=bot26test" | jq -c .\` → {"address":"bot26test@getzoro.com","available":true}
- \`curl -s -b /tmp/cj_u2 -X POST $B/v1/mailboxes -H 'content-type: application/json' -d '{"local_part":"bot26test"}' | jq -r .address\` → bot26test@getzoro.com (201)
- same POST with /tmp/cj_u1 → 409; \`-d '{"local_part":"postmaster"}'\` → 422.
**Don't touch:** inbound accept/routes config, Email Routing.

## T06 — link mail to mailboxes + scoped messages API
**Goal:** message_mailboxes filled at ingest (to+cc+envelope vs active mailboxes, no back-linking); /v1/messages, /v1/messages/:id, /v1/mailboxes/:id/messages, read/unread/delete scoped via requirePrincipal + scopeSql. Admin: scope=all|unclaimed. Response gains mailbox_ids[].
**Files:** src/inbound/process.ts, new src/recon/scope.ts, src/api/messages.ts, src/db.ts, test/recon-messages.test.ts.
**Accept:**
- vitest: mail to A's address visible to A, 404 for B; mail before claim → not visible to claimant, visible to admin with scope=unclaimed; legacy dev key still sees all (existing tests unchanged).
- \`inject bot26test@getzoro.com "t06 scoped"; curl -s -b /tmp/cj_u2 "$B/v1/messages" | jq -r '.data[].subject'\` → contains "t06 scoped" and none of the old probes.
- \`ID=$(curl -s -b /tmp/cj_u2 $B/v1/messages | jq -r '.data[0].id'); curl -s -o /dev/null -w '%{http_code}' -b /tmp/cj_u1 "$B/v1/messages/$ID"\` → 200 (admin); create a third session? not needed.
- \`curl -s -b /tmp/cj_u1 "$B/v1/messages?scope=unclaimed" | jq '.data|length'\` ≥ 6.
**Don't touch:** /emails/receiving (Resend-compat, system keys only).

## T07 — stats endpoint
**Goal:** GET /v1/stats (RECON.md §3 Stats), scoped; admin gets global + unclaimed.
**Files:** new src/recon/stats.ts, src/app.ts, test/recon-stats.test.ts.
**Accept:**
- vitest: counts match fixture rows per status; user scope excludes others; ?mailbox_id filters; ?since filters.
- \`curl -s -b /tmp/cj_u2 $B/v1/stats | jq -c '{total,processed,error,unprocessed}'\` → total ≥1 and total = processed+error+unprocessed+pending.
- \`inject bot26test@getzoro.com "t07"\` then unprocessed goes up by 1.
- \`curl -s -b /tmp/cj_u1 $B/v1/stats | jq -c '{scope,unclaimed}'\` → scope "global", unclaimed ≥ 6.

## T08 — attachments, raw, threads (scoped)
**Goal:** /v1/messages/:id/raw, /attachments, /attachments/:aid, /v1/threads, /v1/threads/:thread_key — all through scopeSql.
**Files:** src/api/messages.ts (or new src/recon/messages-extra.ts), test/recon-attachments.test.ts.
**Accept:**
- vitest: owner downloads attachment bytes with matching sha256; other user 404; raw returns message/rfc822 starting with the original headers.
- inject a mail with a small PDF to bot26test@getzoro.com via /dev/inbound; \`curl -s -b /tmp/cj_u2 $B/v1/messages/$ID/attachments/$AID | sha256sum\` = attachments.sha256.

## T09 — UI: login + dashboard
**Goal:** server-rendered pages: GET /login (email form → POST /auth/magic-link, "check your email"), GET / dashboard (tiles Processed / Errors / Unprocessed + recent 10 messages), header with mailbox switcher + logout. Not logged in → 302 /login. Reuse htmx + existing CSS from src/ui.
**Files:** new src/recon/ui/*.ts, src/app.ts, test/recon-ui.test.ts.
**Accept:** vitest: / without cookie → 302 /login; with cookie → 200 containing the three tile labels and the user's numbers from /v1/stats. \`curl -s -b /tmp/cj_u2 $B/ | grep -c -E 'Processed|Errors|Unprocessed'\` ≥ 3.
**Don't touch:** /ui admin pages.

## T10 — UI: claim screen
**Goal:** /mailboxes: list my mailboxes + claim form (live availability via htmx GET /v1/mailboxes/availability), release button with confirm; CSRF token on POST.
**Accept:** vitest: form POST claims; taken name shows error; CSRF missing → 403. Manual: curl GET /mailboxes 200 lists bot26test@getzoro.com.

## T11 — UI: mailbox + message view
**Goal:** /mailboxes/:id list (search box → q, status filter chips), /messages/:id detail (sanitized HTML via existing src/ui/sanitize.ts, attachments, processing status + rule runs).
**Accept:** vitest: B can't open A's /messages/:id (404); HTML is sanitized (script stripped). curl as u2 GET /messages/$ID → 200 containing subject.

## T12 — secrets store + rules CRUD (stub actions)
**Goal:** /v1/secrets (AES-256-GCM, MAILBRIDGE_SECRETS_KEY, never returns value), /v1/rules CRUD + /test dry-run + /v1/rule-runs; rule engine runs user rules on email.received for in-scope mail; actions tag (real), pdf_unlock/parse (stub → rule_runs 'stub'); recomputeProcessing called. Two stub UI screens: /rules and /secrets (list + create forms).
**Files:** new src/recon/secrets.ts, src/recon/rules.ts, src/recon/ui/rules.ts, src/db.ts, test/recon-rules.test.ts. Add MAILBRIDGE_SECRETS_KEY to docker-compose.dev.yml from .env (generate with openssl rand -base64 32 into .env, chmod 600; don't print).
**Accept:**
- vitest: secret create → response has no value; DB ciphertext ≠ plaintext; list no value; rule match tag → message tagged + processing processed; pdf_unlock stub → rule_runs stub, status processed; user B can't use A's secret_id (422).
- \`curl -s -b /tmp/cj_u2 -X POST $B/v1/secrets -H 'content-type: application/json' -d '{"name":"scb","kind":"pdf_password","value":"x-test-123"}' | jq 'has("value")'\` → false
- create rule {match:{subject_contains:"t12"}, actions:[{type:"tag",tag:"t12"}]}, \`inject bot26test@getzoro.com "t12 hello"\` → that message processing_status "processed".

## T13 — per-user webhooks
**Goal:** /v1/webhooks CRUD + /test; events email.received, message.processed, message.error filtered to the owner's mailboxes; Svix signing (src/svix.ts); delivery via deliveries table target \`wh:<id>\`; secret shown once, stored encrypted.
**Accept:** vitest with fake fetch: owner's mail → one signed POST verifying with the secret; other user's mail → none; failing endpoint retries then marks error. Live: point a webhook at a throwaway local listener (\`docker run --rm\` on the compose network, removed after), inject, see the POST.

## T14 — recon.getzoro.com hostname
**Goal:** public UI/API at https://recon.getzoro.com via the existing mailbridge tunnel.
**Steps:** (1) set real random MAILBRIDGE_KEY_DEV / MAILBRIDGE_SESSION_SECRET / MAILBRIDGE_FILE_SECRET in .env if still default (never print) and add a startup check refusing defaults when recon.public_url is https; (2) app guard: Host recon.getzoro.com → 404 for /ingest, /dev, /admin, /files, /emails; (3) add ingress rules to .runtime/cloudflared-mailbridge.yml before the 404 catch-all:
\`\`\`
  - hostname: recon.getzoro.com
    path: ^/(ingest|dev|admin|files|emails)(/|$)
    service: http_status:404
  - hostname: recon.getzoro.com
    service: http://127.0.0.1:8790
\`\`\`
(4) \`cloudflared tunnel route dns <mailbridge tunnel> recon.getzoro.com\` (or API: proxied CNAME → <tunnel-id>.cfargotunnel.com) — this is the ONLY DNS change allowed; (5) \`systemctl --user restart cloudflared-mailbridge\` (only this unit); (6) set recon.public_url in dev config.
**Accept:** \`curl -s -o /dev/null -w '%{http_code}' https://recon.getzoro.com/login\` → 200; \`/\` → 302 /login; \`/ingest/raw\` → 404; \`/dev/inbound\` → 404; \`https://mailbridge-ingest.getzoro.com/ingest/raw\` unsigned → 400 still; POST /auth/magic-link via public host → 202 and **no** dev_link; llm-playground tunnel status unchanged.

## T15 — live magic link + real-email e2e
**Goal:** magic_link.provider gateway (agent-mail-gateway on the head, from mazinbot26@gmail.com; allowed recipients = recon.allowed_signups), then full e2e.
**Accept:** Mazin requests a link at https://recon.getzoro.com/login for mazin.biviji1@gmail.com, receives it, logs in, claims an address; a real email from mazinbot26@gmail.com to that address appears in his /mailboxes/:id within 2 min, and the dashboard Unprocessed tile goes up by one; mazinbot26's session does not see it.


---

# Added Dec 16 12:36 +07 — Mazin: "Remove all the recon dashboard junk. Just focus on our UI when logged in. Safe to delete everything payd related and full repurpose that db for our project."

Old Recon MVP today: recon.getzoro.com is served by the llm-playground tunnel (62a97d2f…) → systemd user unit
recon-mvp.service on 127.0.0.1:8146, code ~/projects/recon-mvp (untracked in the ~ home git repo, 1.1 MB).
DB: container recon-pg (postgres:17, 127.0.0.1:5433), role/db "recon", 8 tables, ~8 MB. Mazin approved deleting it.
Order: T11 → T12 → T13 → **R1 → R2 → R3** → T14 (reworked below) → T15.
R2 and R3 may start only after R1's backups are verified. Do NOT migrate mailbridge from SQLite to Postgres (Mazin deciding).

## R1 — back up the old Recon MVP (no deletion)
**Goal:** reversible backups before any removal.
**Steps:** mkdir -p ~/backups;
\`docker exec recon-pg pg_dumpall -U recon | gzip > ~/backups/recon-pg-$(date +%Y%m%d).sql.gz\` (pg_dumpall keeps roles);
\`tar -C ~/projects -czf ~/backups/recon-mvp-$(date +%Y%m%d).tgz recon-mvp\`;
also copy ~/.config/systemd/user/recon-mvp.service into ~/backups.
**Accept:** \`gzip -t\` ok; \`zcat … | grep -c '^CREATE TABLE'\` ≥ 8; \`tar -tzf\` lists recon-mvp/app/server.js and app/lib/schema.sql; sha256sum of both files logged in HERMES-STATUS. Nothing stopped or removed.

## R2 — retire recon-mvp.service and app code (only after R1 verified)
**Steps:** \`systemctl --user disable --now recon-mvp.service\`; remove ~/.config/systemd/user/recon-mvp.service; \`systemctl --user daemon-reload\`;
check \`git -C ~ ls-files projects/recon-mvp\` is empty (untracked today) and remove ~/projects/recon-mvp (if it ever became tracked: normal commit, no rewrite).
Leave container recon-pg running (handled in R3). Do not touch the llm-playground tunnel config/service; note its stale recon ingress line in HERMES-STATUS for later cleanup.
**Accept:** unit gone/inactive; \`ss -ltn | grep :8146\` empty; ~/projects/recon-mvp absent; backups from R1 still present.

## R3 — repurpose recon-pg: drop Payd, create mailbridge DB + role (only after R1 verified)
**Steps:** in recon-pg, drop database \`recon\` and role \`recon\` (Payd schema + data) — approved by Mazin; create role \`mailbridge\` with a random password (\`openssl rand -hex 24\`) and database \`mailbridge\` owned by it;
write ~/projects/mailbridge/.secrets/recon-pg.env (chmod 600, git-ignored) with PGHOST=127.0.0.1 PGPORT=5433 PGDATABASE=mailbridge PGUSER=mailbridge PGPASSWORD=…; never print the password.
Keep container recon-pg as is otherwise (port, volume). Mailbridge keeps using SQLite.
**Accept:** \`docker exec recon-pg psql -U mailbridge -d mailbridge -Atc 'select current_database()'\` → mailbridge; \`\\l\` shows no \`recon\` db; no \`recon\` role; .secrets/recon-pg.env mode 600 and ignored by git.

## T14 (reworked) — recon.getzoro.com → mailbridge tunnel
**Goal:** public UI/API at https://recon.getzoro.com via the **mailbridge** tunnel 36622475.
**Steps:** (1) rotate dev defaults MAILBRIDGE_KEY_DEV / MAILBRIDGE_SESSION_SECRET / MAILBRIDGE_FILE_SECRET in .env (never print) + startup check refusing defaults when recon.public_url is https;
(2) app guard: Host recon.getzoro.com → 404 for /ingest, /dev, /admin, /files, /emails;
(3) add ingress to ~/projects/mailbridge/.runtime/cloudflared-mailbridge.yml before the final 404:
\`\`\`
  - hostname: recon.getzoro.com
    path: ^/(ingest|dev|admin|files|emails)(/|$)
    service: http_status:404
  - hostname: recon.getzoro.com
    service: http://127.0.0.1:8790
\`\`\`
(4) DNS: change ONLY the recon.getzoro.com CNAME to 36622475-2fdf-4cd9-9055-6c91c8801750.cfargotunnel.com (proxied). No other record.
(5) \`systemctl --user restart cloudflared-mailbridge\` (only this unit). llm-playground tunnel untouched.
(6) recon.public_url = https://recon.getzoro.com in dev config.
(7) Logged-out GET / (and any UI path) → the mailbridge /login page; logged-in → our dashboard. No old Recon/Payd pages.
**Accept:** \`curl -s https://recon.getzoro.com/login | grep -o '<title>[^<]*'\` shows the mailbridge/recon login (not "settlement reconciliation"); \`/\` logged out → login page (200 or 302 /login); with session → dashboard with Processed/Errors/Unprocessed; \`/ingest/raw\`, \`/dev/inbound\` → 404; \`https://mailbridge-ingest.getzoro.com/ingest/raw\` unsigned → 400 still; public POST /auth/magic-link → 202 with no dev_link; \`dig +short\` unchanged pattern (proxied).


---

# Added Dec 16 12:37 +07 — Mazin: switch mailbridge to Postgres NOW, before finishing the rest.

Revised order: **T11 → R1 → R2 → R3 → P1 … P13 → T12 → T13 → T14 (reworked) → T15.**
(Supersedes "Do NOT migrate mailbridge from SQLite to Postgres" above.)

## Postgres decisions
- **Driver:** \`postgres\` (porsager/postgres.js): small, no native deps, tagged-template queries, built-in pooling and transactions.
- **Connection:** \`DATABASE_URL\` from env (file ~/projects/mailbridge/.secrets/recon-pg.env, chmod 600). If unset, the app keeps using SQLite
  (so existing tests and rollback still work) until the cutover ticket, after which Postgres is the default.
- **Abstraction:** new \`src/store/db/\` with interface \`Db\` { query(sql, params) → rows; one(...); exec(...); tx(fn); close() } and two adapters:
  \`sqlite.ts\` (wraps the current node:sqlite, sync wrapped in Promise) and \`postgres.ts\`. Repositories per module (\`src/store/repos/*.ts\`) hold the SQL;
  handlers call repositories, never raw SQL. SQL uses \`$1\` placeholders in repos; the sqlite adapter rewrites to \`?\`.
- **Migrations:** \`migrations/pg/NNNN_name.sql\`, applied by \`scripts/migrate-pg.ts\` (\`npm run migrate:pg\`), tracked in \`schema_migrations\`, run at container start.
- **Search:** \`inbound.search_tsv tsvector GENERATED ALWAYS AS (to_tsvector('simple', coalesce(subject,'')||' '||coalesce(from_addr,'')||' '||coalesce(text,''))) STORED\` + GIN index; query \`websearch_to_tsquery('simple', $q)\`.
- **Tests:** \`TEST_DATABASE_URL\` → database \`mailbridge_test\` in recon-pg (127.0.0.1:5433). Each test file migrates a fresh schema (drop/create schema or truncate).
  No testcontainers (memory). Tests still run on SQLite while both adapters exist; after cutover, the suite runs on Postgres.
- **Types:** keep ids TEXT, timestamps as ISO text or timestamptz (choose timestamptz, serialize to ISO in repos), JSON columns → jsonb, booleans → boolean.
- **Rules:** one ticket per module, full \`npm test\` green at the end of each; one sub-agent at a time; never print DATABASE_URL/passwords.

## P1 — data-layer abstraction + postgres driver
**Goal:** add \`postgres\` dependency; \`src/store/db/{types,sqlite,postgres}.ts\`; ctx gains \`dbx: Db\` (async) next to existing \`db\` (sqlite). No behavior change.
**Accept:** vitest test/db-adapter.test.ts: same query round-trips on sqlite :memory: and on mailbridge_test; tx rolls back on error. Full npm test green. tsc clean.

## P2 — Postgres schema + migration runner
**Goal:** migrations for ALL current tables: sends, idempotency, suppressions, inbound (+read_at, thread_key, deleted_at, processing_status, processing_error, processed_at, search_tsv), attachments, deliveries, events, workflow_runs, email_tags, users, login_tokens, sessions, api_keys_user, mailboxes, message_mailboxes (+ any rules/secrets/webhooks tables if present). Indexes equivalent to SQLite. GIN on search_tsv.
\`scripts/migrate-pg.ts\` idempotent.
**Accept:** \`npm run migrate:pg\` twice → second run applies 0; \`\\dt\` in mailbridge_test lists every table; test/migrate-pg.test.ts checks table list + GIN index exists.

## P3 — port inbound/ingest store
**Goal:** processRawObject, ingest routes, dev injector, object index writes go through repositories on \`dbx\`.
**Accept:** pipeline/ingest/injector tests green on both adapters (parametrized or TEST_DB=pg); signed POST /ingest/raw still works on :8790 (still SQLite until cutover).

## P4 — port messages / threads / attachments (+ search)
**Goal:** /v1/messages*, raw, attachments, threads, read/delete, FTS search → tsvector query on pg.
**Accept:** recon-messages + recon-attachments tests green on pg; search "probe" returns the same ids as SQLite FTS5 for fixture data.

## P5 — port events + SSE
**Accept:** events tests green on pg; /v1/events and /v1/events/stream work.

## P6 — port workflows + deliveries/dispatch + processing status
**Accept:** workflows tests green on pg; processing.test.ts green on pg.

## P7 — port auth / sessions / api keys / principal
**Accept:** recon-auth + recon-apikeys tests green on pg.

## P8 — port mailboxes / claims + message_mailboxes linking + scope
**Accept:** recon-mailboxes + recon-messages scoping tests green on pg.

## P9 — port stats + UI routes (dashboard, claim, mailbox/message views, admin /ui)
**Accept:** recon-stats + recon-ui* tests green on pg.

## P10 — port remaining (sending /emails, receiving, admin, files) + remove direct sqlite calls
**Accept:** \`grep -rn "ctx.db\\." src | wc -l\` → 0 outside sqlite adapter; full npm test green on pg.

## P11 — data migration script SQLite → Postgres
**Goal:** \`scripts/sqlite-to-pg.ts\`: copy every table from data/mailbridge.db into the \`mailbridge\` pg db (idempotent upsert by PK), reset sequences (workflow_runs, deliveries ids), rebuild search_tsv (generated). Read-only on SQLite.
**Accept:** per-table counts printed side by side and equal (inbound, attachments, events, users, sessions, mailboxes, message_mailboxes, …); spot-check one probe row's subject/sha256.

## P12 — cutover :8790 to Postgres
**Goal:** compose passes DATABASE_URL (env_file .secrets/recon-pg.env) and runs migrations at start; container connects to recon-pg via host gateway (add \`extra_hosts: host.docker.internal:host-gateway\` or use host network only if needed; recon-pg listens on 127.0.0.1:5433 — prefer attaching mailbridge-dev to recon-pg's docker network and using the container name). SQLite file kept untouched as backup.
**Accept:** /health 200 with \`"db":"postgres"\`; counts in API equal pre-cutover; login with existing session jars still works; inject a test mail → appears; rollback = remove DATABASE_URL and rebuild.

## P13 — docs ✅ done (2026-12-16)
README + docs/RECON.md: Postgres setup, migrations, backup/restore, rollback.


---

# Revised Dec 16 12:38 +07 — Mazin: reuse the old db structure; UI owned separately

- **R2 is cancelled as a deletion of the DB.** R2 = stop/disable recon-mvp.service and remove its unit + ~/projects/recon-mvp/app code only, after R1 backup verified.
- **R3 revised:** do NOT drop the old \`recon\` database/role. Create database \`mailbridge\` + role \`mailbridge\` and \`mailbridge_test\` in recon-pg;
  credentials in ~/projects/mailbridge/.secrets/recon-pg.env (600). Build on the old structure per **docs/RECON-DB-MAPPING.md**.
- **UI:** Hermes does no UI tickets. T09–T11 are done. A separate UI helper works on branch feat/recon-ui (worktree ~/projects/mailbridge-recon-ui),
  touching only UI files and static assets. Hermes must not edit src/recon/ui/** except where a Postgres port strictly requires it (P9) — prefer keeping UI handlers calling repositories.
- **API contract:** docs/openapi.yaml + docs/RECON.md. Any endpoint shape change updates openapi.yaml in the same commit.

Revised order: T11 (done) → R1 → R2 → R3 → P1 … P13 → T12 (API part only) → T13 → T14 (reworked) → T15.

## Note Dec 16 12:53 +07 — new UI on main (2a6a8d5)
- main was fast-forwarded to feat/recon-ui (2a6a8d5): new logged-in UI under src/recon/ui/** (layout.ts, mailboxes.ts, messages.ts, ui.ts), incl. raw + thread pages.
- Every later ticket starts from the new main (git pull --ff-only before starting).
- P9 (UI routes port): port src/recon/ui/** as they are now; keep look and behaviour unchanged. src/recon/ui/messages.ts lines ~41/59/73 use
  `JOIN (SELECT rowid FROM inbound_fts WHERE inbound_fts MATCH ?) f ON f.rowid = m.rowid` and `ORDER BY ... m.rowid DESC`.
  On Postgres there is no rowid: use the tsvector search (P4) and a stable tiebreaker (e.g. inbound.id or created_at) with the same ordering result.

# Recon DB mapping — old Recon MVP (recon-pg) → mailbridge on Postgres

Written 2026-12-16 ~12:45 +07 as input for the Postgres migration tickets (P1–P13 in RECON-TICKETS.md).
Mazin (12:38): "We can actually use a lot of that db structure, it was all just scratch work."

## What is in recon-pg today
Container recon-pg (postgres:17-alpine, 127.0.0.1:5433), role \`recon\`, database \`recon\`. Source schema:
~/projects/recon-mvp/app/lib/schema.sql. Extensions: plpgsql only.

| table | rows | columns | verdict |
|---|---|---|---|
| app_users | 1 | email PK, name, picture, role ('viewer'), first_seen, last_seen | **reuse/adapt → users** |
| statements | 0 | id, from_email, subject, file_name, path, bytes, received_at, synced_at | **adapt → attachments** (received-file metadata) |
| invoices | 0 | id serial, created_at, to_email, subject, body, zoro_id, status, error | **adapt → rule_runs / outbound audit pattern** (status + error log) |
| companies | 1 | id uuid, name, slug unique, journey, created_at | drop (Payd tenant) — pattern only: slug + created_at |
| parties | 6 | id uuid, company_id FK, name, kind CHECK | drop (Payd) |
| entries | 9 | ledger expectations, amount_cents, status, matched_line_id | drop (Payd) |
| statement_lines | 5 | parsed observations, matched_entry_id | drop (Payd) |
| leads | 0 | landing-page form | drop |

## Mapping to mailbridge tables
Mailbridge keeps its own table names and ids (TEXT prefixed ids like usr_…, mbx_…) so the SQLite data copies over unchanged.
Reuse the old DB's **conventions**: UUID/serial where new tables don't need prefixed ids, \`TIMESTAMPTZ NOT NULL DEFAULT now()\`,
\`TEXT NOT NULL DEFAULT ''\`, CHECK constraints for enums, FK \`ON DELETE CASCADE\` for child rows, named indexes \`<table>_<cols>_idx\`.

| mailbridge (SQLite today) | build from | notes |
|---|---|---|
| users (id, email UNIQUE, is_admin, created_at, last_login_at) | app_users | keep email UNIQUE; map role → is_admin (role in ('admin') ⇒ true) or add is_admin column; first_seen→created_at, last_seen→last_login_at; keep name, picture (nullable) |
| sessions, login_tokens, api_keys_user | new | same conventions; store sha256 hashes only |
| mailboxes (id, user_id, local_part, domain, address UNIQUE, released_at) | new; FK user_id → users ON DELETE CASCADE | |
| inbound (messages) | new; statements gives from/subject/received_at naming | add generated tsvector + GIN (replaces FTS5) |
| attachments | statements | filename/file_name, size/bytes, object_key/path, content_type, sha256, FK email_id → inbound ON DELETE CASCADE |
| workflow_runs, rule_runs | invoices pattern | status + error + created_at audit rows; rule_runs is new (T12) |
| rules, secrets, webhooks_user | new (T12/T13) | secrets: ciphertext/iv/tag bytea |
| events, deliveries, sends, idempotency, suppressions, email_tags, message_mailboxes | new, as in SQLite | |

## Plan for the database itself
- Do **not** drop the old \`recon\` database or role. After the verified backup (R1), create a separate database \`mailbridge\`
  (owner role \`mailbridge\`) in the same recon-pg container, plus \`mailbridge_test\` for tests.
- Seed the new schema by adapting: the migration may start from copies of app_users / statements / invoices definitions
  (e.g. \`CREATE TABLE users (LIKE ...)\` is not cross-database; copy the DDL text and edit it).
- Payd tables (companies, parties, entries, statement_lines, leads) stay in the old \`recon\` db untouched until Mazin confirms
  dropping them; they are already backed up.

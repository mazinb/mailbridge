# Cloudflare Email Service — plan for mailbridge inbound (HC-15 phase B)

Goal: move mailbridge inbound receiving from SES/S3/SQS to Cloudflare Email
Routing + the `worker/` Email Worker, with the self-hosted mailbridge service
as the ingest behind a signed POST. Nothing here is deployed yet.

**Applied so far: NOTHING (no API token on the head as of 2026-12-15).**
Everything below is a plan; every step is reversible by deleting the resource
it created (see [Rollback](#rollback)).

## Platform limits that shape the design

| Limit | Value | Why it matters here | Source |
|---|---|---|---|
| Message size (Email Service, incl. attachments) | 25 MiB | Worker hard-rejects > 25 MiB with `setReject` | <https://developers.cloudflare.com/email-service/platform/limits/> |
| Workers Free CPU time | 10 ms per invocation (Error 1102 `exceededCpu` beyond) | Worker buffers/forwards raw bytes only — **no MIME parsing in the Worker** | <https://developers.cloudflare.com/workers/platform/limits/> |
| Workers Free memory / requests | 128 MB / 100k req per day | Fine for per-message handling at this scale | <https://developers.cloudflare.com/workers/platform/limits/> |
| Email Sending (beta) availability | Free and Paid plans | Outbound path later | <https://developers.cloudflare.com/email-service/> |
| Email Sending recipients on Workers **Free** | Only verified destination addresses, unless a sending domain is onboarded **and** the plan is Paid — arbitrary recipients need Workers Paid | Outbound sending to arbitrary recipients is a Paid feature; deferred | <https://developers.cloudflare.com/email-service/platform/limits/> |

## Phase 1 — test subdomain `in.getzoro.com` (exact planned changes)

1. **Email Routing on the zone** (`getzoro.com`): enable Email Routing for the
   subdomain `in.getzoro.com` only.
2. **DNS via the Cloudflare wizard**: accept the wizard's records for
   `in.getzoro.com` — MX → Cloudflare Email Routing, plus the SPF TXT record it
   generates. Change nothing on the apex.
3. **Catch-all rule → Worker**: create a catch-all rule for `*@in.getzoro.com`
   with the action "Send to a Worker" → Worker `mailbridge-inbound`
   (`worker/` in this repo; see [worker/README.md](../worker/README.md)).
4. **Worker secrets / vars** (after `wrangler deploy` from `worker/`):
   - `wrangler secret put INGEST_SECRET` (same value the mailbridge ingest
     endpoint validates; never committed);
   - vars already in `worker/wrangler.jsonc`: `MAILBRIDGE_INGEST_URL`,
     `MAILBRIDGE_FALLBACK_ENABLED=false`.
5. **Ingress exposure**: the mailbridge service must be reachable at
   `mailbridge-ingest.getzoro.com` → `http://127.0.0.1:<mailbridge-port>/ingest/raw`
   (tunnel/proxy per existing setup). The raw-ingest endpoint + HMAC check on
   the mailbridge side is a separate code change (later step in this phase).
6. **Deferred, not in phase 1**: R2 bucket (`MAIL_BUCKET`) and Queue
   (`MAIL_QUEUE`) creation — the durable-fallback path stays disabled via
   `MAILBRIDGE_FALLBACK_ENABLED="false"` until both exist and are approved.
   Uncomment the bindings in `worker/wrangler.jsonc` and flip the var when
   approved.
7. **Deferred, not in phase 1**: Email Sending onboarding (domain verification,
   DKIM) — outbound remains SES until then; note the Free-plan verified-
   destinations-only restriction above before planning any cutover of sending.

## Phase 2 — apex cutover (separate, later step)

Only after phase 1 has soaked on `in.getzoro.com`:

- Move the apex MX records to Cloudflare Email Routing and add a catch-all
  (or per-address) rules for `getzoro.com` → the same Worker.
- This changes where the domain's mail is delivered; it is deliberately NOT
  part of phase 1 so a mistake can't take down the primary address.

## Rollback

| Step | Rollback action | Status |
|---|---|---|
| Email Routing on zone | Disable Email Routing / delete the `in.getzoro.com` rules; MX records revert to the previous provider | not applied |
| Wizard DNS (MX + SPF TXT for `in.getzoro.com`) | Delete the created MX/TXT records for the subdomain | not applied |
| Catch-all → Worker rule | Set catch-all action back to the previous destination (or drop) | not applied |
| Worker `mailbridge-inbound` | `wrangler delete` (or delete in dashboard); secrets go with it | not applied |
| Worker secrets | `wrangler secret delete <NAME>` | not applied |
| R2 bucket / Queue (deferred) | `wrangler r2 bucket delete` / `wrangler queues delete` | not created |
| Apex MX cutover (phase 2) | Restore previous apex MX records | not applied |

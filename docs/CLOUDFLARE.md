# Cloudflare path (default)

Status: PLAN. Hermes builds the Worker, ingest endpoint and senders. Mazin approved (2026-12-15 20:00) Hermes applying ONLY: Email Routing on the test subdomain, the Email Worker deploy, and a NEW ingest hostname via a separate tunnel. The apex MX/SPF/DMARC, other records, Resend and the cutover need a separate okay.

## Architecture
~~~mermaid
flowchart LR
  S[Internet sender] -- MX on test subdomain --> ER[Cloudflare Email Routing]
  ER -- catch-all --> W[Email Worker mailbridge-inbound]
  W -- "HMAC-signed raw .eml" --> T[cloudflared tunnel] --> MB["mailbridge /ingest/raw (server)"]
  W -. "server down / non-2xx" .-> R2[(R2 raw/*.eml)] --> Q[Queue]
  MB -- pulls --> R2
  MB --> DB[(SQLite + events)] --> WF[workflows / webhooks / Hermes]
  APP[apps] -- "POST /emails" --> MB --> SND{{sender}}
  SND --> CFS[Cloudflare Email Sending]
  SND --> SMTP[SMTP relay]
  SND -.optional.-> SES[Amazon SES]
~~~

## Limits that shape the design (Cloudflare docs, checked 2026-12-15)
- Email Routing inbound: **25 MiB** per message (larger rejected). Attachments are inside the raw MIME, so one POST carries them.
- Workers Free can hit CPU limits (`EXCEEDED_CPU`): the Worker does **not parse MIME**; it buffers `message.raw` once (single-use stream), signs and forwards. Parsing happens in mailbridge.
- Email Sending is **beta**; on Workers Free it only sends to verified destination addresses; any recipient needs **Workers Paid**. Message cap 25 MiB, 50 recipients, daily quota grows with reputation.
- A domain/subdomain can only receive mail for one provider at a time: **never move the apex MX until the subdomain test passes** (apex MX is Resend's today).

## Worker contract
Headers: `X-Mailbridge-Timestamp` (unix s), `X-Mailbridge-Signature` = hex HMAC-SHA256(INGEST_SECRET, timestamp + "." + sha256hex(body)), `X-Mailbridge-Envelope-From/To`, `X-Mailbridge-Message-Id`. Body = raw .eml. mailbridge accepts within a 5 minute window, constant-time compare, idempotent per Message-Id / body hash. On failure (timeout 8 s or non-2xx) the Worker writes `raw/<ts>-<rand>.eml` to R2 with the envelope in custom metadata and enqueues it; mailbridge pulls and processes later. Never `setReject` for transient errors.

## Test on a subdomain (Mazin approves each; none applied yet)
1. Choose `in.getzoro.com` (or `mail.getzoro.com`).
2. Cloudflare dashboard -> Email Routing -> add the subdomain; accept the MX + SPF records the wizard shows (only on that subdomain).
3. Routing rule: catch-all -> Worker `mailbridge-inbound`.
4. Create R2 bucket `mailbridge-mail` and Queue `mailbridge-mail`; Worker secrets `INGEST_SECRET`, `MAILBRIDGE_INGEST_URL`.
5. cloudflared ingress hostname `mailbridge-ingest.getzoro.com` -> `http://127.0.0.1:<port>/ingest/raw` only (path-restricted; WAF/Access rule).
6. Email Sending: onboard the sending domain (`wrangler email sending enable <domain>` or dashboard), confirm availability on the account.
7. Test plan: send a 5 MB PDF from Gmail to `x@in.getzoro.com` -> event `email.received`, attachment sha256 equal; stop mailbridge, send again -> lands in R2/Queue, restart -> processed once; bad signature -> 401; replay -> no duplicate.
8. Later, separately approved: apex MX -> Cloudflare Email Routing (cutover) with rollback to Resend's MX record.

## Access
Hermes uses the Cloudflare access already on its server (never printed). It verifies scopes first (Zone DNS read/edit, Email Routing, Workers Scripts) and reports any missing permission. Note: the cloudflared cert only covers tunnels and DNS CNAME routing, not Email Routing or Workers; those need an API token or wrangler login. Still needed from Mazin: the Workers Paid yes/no, whether Email Sending is available, and a later okay for the apex cutover.

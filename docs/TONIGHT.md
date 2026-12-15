# Tonight checklist (Mazin only; about 5 minutes)

No AWS. Default stack is Cloudflare + your Spark. Hermes already has Cloudflare access on the server and does the Cloudflare work itself, only on a test subdomain (e.g. in.getzoro.com) and a new ingest hostname. It will not touch the apex MX/SPF/DMARC, existing DNS records, Resend, or the existing tunnel.

1. **Screenshot Resend (3 min).** Resend dashboard -> **Webhooks** (endpoint URLs) and **Domains** (region, status). Send both here. This finds the real inbound hook.
2. **Only if Hermes reports a missing Cloudflare permission** (it will name it, e.g. Zone > Email Routing Rules > Edit, Account > Workers Scripts > Edit): create or extend a scoped API token and save it in the Grok Bot vault. Do not paste it in chat.
3. **Check Email Sending (2 min).** In the Cloudflare dashboard look for **Email Sending (beta)** and tell me if it is available and whether you are on **Workers Paid** ($5/mo, needed to send to arbitrary recipients).
4. **Later, separate okay:** moving the apex getzoro.com MX from Resend to Cloudflare Email Routing (the cutover). Not needed tonight.
5. **Optional (1 min).** Open the Vercel approval link when I send it (10 min expiry) if you want me to read your Vercel project names.

Dropped: all AWS steps (docs/SETUP-AWS.md stays as an optional alternative) and "connect Cloudflare".

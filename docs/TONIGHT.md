# Tonight checklist (Mazin only; about 15 minutes)

No AWS. Default stack is Cloudflare + your Spark. Nothing here changes live email; every Cloudflare change is applied only after you say OK.

1. **Screenshot Resend (3 min).** Resend dashboard -> **Webhooks** (endpoint URLs) and **Domains** (region, status). Send both here. This finds the real inbound hook.
2. **Give access to Cloudflare (5 min).** Easiest: connect the **Cloudflare connector** in Grok Bot. Otherwise create a scoped API token (Cloudflare dashboard -> My Profile -> API Tokens -> Create custom token; zone getzoro.com: DNS Edit, Email Routing Rules Edit; account: Workers Scripts Edit, R2 Edit, Queues Edit, Email Routing Addresses Edit, plus Email Sending if listed) and save it in the **Grok Bot vault**. Do not paste it in chat.
3. **Check your Cloudflare plan (2 min).** Workers & Pages -> Plans: are you on **Workers Paid** ($5/mo)? Paid is needed to send mail to anyone and gives the Worker CPU headroom. Tell me yes/no.
4. **Check Email Sending (2 min).** In the dashboard look for **Email Sending (beta)** / Email Service. Tell me whether it is available on your account (screenshot is fine).
5. **Pick the test subdomain (1 min).** Default **in.getzoro.com**. Say "OK" or give another name. This keeps the apex MX (Resend's) untouched.
6. **Say "OK apply test setup" when ready.** Only then does Hermes enable Email Routing on that subdomain, create the Worker/R2/Queue and the tunnel hostname. Until then it only prepares code, wrangler config and the change list.
7. **Optional (1 min).** Open the Vercel approval link when I send it (10 min expiry) if you want me to read your Vercel project names.

Dropped: all AWS steps. AWS (SES) remains an optional sender/receiver later (docs/SETUP-AWS.md).

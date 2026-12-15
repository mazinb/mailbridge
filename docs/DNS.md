# DNS changes for getzoro.com (Cloudflare) - PREPARED, NOT APPLIED

> **Default path is Cloudflare (docs/CLOUDFLARE.md): test on a subdomain with Cloudflare Email Routing, apex untouched.** The records below are for the OPTIONAL AWS/SES path only.

Nothing here has been applied. Mazin approves; records are **DNS only (grey cloud)**. Replace `<...>` with values from the CloudFormation stack **Outputs** tab. Everything in section A is additive and keeps Resend working.

## Current state (checked 2026-12-15 via public DNS)
| Name | Value | Owner |
|---|---|---|
| `getzoro.com` MX | `10 inbound-smtp.ap-northeast-1.amazonaws.com` | Resend receiving (SES Tokyo) |
| `send.getzoro.com` MX / TXT | `10 feedback-smtp.ap-northeast-1.amazonses.com` / `v=spf1 include:amazonses.com ~all` | Resend return path |
| `resend._domainkey.getzoro.com` TXT | Resend DKIM key | Resend |
| `getzoro.com` TXT (SPF) | **none** | |
| `_dmarc.getzoro.com` | **none** | |

**Do not touch** `send.`, `resend._domainkey` or the apex MX in this phase. Do not create a `send.` record for mailbridge (the custom MAIL FROM uses `bounce.`).

## A. Add now (safe, additive)
| # | Type | Name | Value | TTL |
|---|---|---|---|---|
| 1 | CNAME | `<DkimName1>` (like `abc123._domainkey.getzoro.com`) | `<DkimValue1>` (`abc123.dkim.amazonses.com`) | Auto |
| 2 | CNAME | `<DkimName2>` | `<DkimValue2>` | Auto |
| 3 | CNAME | `<DkimName3>` | `<DkimValue3>` | Auto |
| 4 | MX | `bounce` | `feedback-smtp.ap-northeast-1.amazonses.com` priority `10` | Auto |
| 5 | TXT | `bounce` | `v=spf1 include:amazonses.com ~all` | Auto |
| 6 | TXT | `@` (apex) | `v=spf1 include:amazonses.com ~all` | Auto |
| 7 | TXT | `_dmarc` | `v=DMARC1; p=none; rua=mailto:<REPORT_EMAIL>; fo=1` | Auto |

Notes
- Row 6: there is no apex SPF today, so this does not replace anything. Resend's mail uses `send.getzoro.com` as return path and passes DMARC through DKIM, so adding an apex SPF cannot break it. Never have two SPF TXT records on the same name.
- Row 7: start at `p=none`. Use an **external** report mailbox (e.g. Mazin's Gmail) for `<REPORT_EMAIL>` until inbound is cut over; mail to `@getzoro.com` has no home yet. After >= 2 clean weeks move to `p=quarantine; pct=25`, then 100. Not `reject` before 4 weeks.
- Rows 1-3 and 4-5 make SES show the identity as *Verified* and *MAIL FROM: Success* (minutes, up to 72 h). Cloudflare: turn the proxy **off** for all of them.
- Rollback: delete rows 1-7. They affect nothing that exists today.

## B. Inbound cutover (LATER, separate approval; do not do tonight)
The apex MX **already** points at `inbound-smtp.ap-northeast-1.amazonaws.com`, the same hostname our SES uses, so there is no DNS edit if we stay in Tokyo. What changes is *which AWS account owns receiving for getzoro.com*:
1. Prove the pipeline on a test subdomain first: SES identity `t.getzoro.com`, MX `t` -> `10 inbound-smtp.ap-northeast-1.amazonaws.com`, activate the `mailbridge-inbound` rule set, send a mail with a 5 MB attachment, confirm it lands in S3/SQS/webhook.
2. At a quiet time: disable **receiving** for getzoro.com in Resend (keep the domain/sending), activate our rule set (`aws ses set-active-receipt-rule-set --rule-set-name mailbridge-inbound`), send a test mail, verify end to end.
3. Rollback: deactivate our rule set (`--rule-set-name ""`), re-enable receiving in Resend. Keep the gap to minutes: SES answers unknown domains with a permanent (5xx) rejection.
Only one active receipt rule set exists per region and account: activating ours **replaces** any other already active there.

## C. Later cleanup (>= 14 days after cutover)
Remove `send.getzoro.com` MX/TXT and `resend._domainkey` once nothing sends through Resend.

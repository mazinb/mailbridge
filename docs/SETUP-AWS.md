# AWS setup (console steps) - OPTIONAL

> Mazin dropped AWS on 2026-12-15. The default path is Cloudflare (see [CLOUDFLARE.md](CLOUDFLARE.md)). Keep this only if you later want SES as sender/receiver.

Region used everywhere: **Asia Pacific (Tokyo) `ap-northeast-1`**. Nothing here sends or receives mail until you add DNS (docs/DNS.md) and, for inbound, activate the rule set (cutover). Cost at low volume: well under US$1/month.

## 1. Log in and look first (3 min)
1. Sign in at https://console.aws.amazon.com, switch region (top right) to **Asia Pacific (Tokyo)**.
2. *Billing*: make sure the account is active and has a valid payment method (old accounts sometimes are suspended).
3. *Amazon SES -> Identities*: is `getzoro.com` listed? (note Verified / not). *SES -> Account dashboard*: sandbox or production? *SES -> Email receiving*: is any rule set **Active**? (activating ours later would replace it.)
4. Write the three answers down (or screenshot). If `getzoro.com` already exists as an identity, deploy the stack with **CreateIdentity = false** (step 2).

## 2. Deploy the stack (5 min)
1. *CloudFormation -> Create stack -> With new resources -> Upload a template file* -> choose `infra/cloudformation.yaml` (download from the repo) -> Next.
2. Stack name `mailbridge`. Parameters: keep defaults (`DomainName=getzoro.com`, `MailFromSubdomain=bounce`, retention 30 days; `CreateIdentity=false` only if step 1.3 found an existing identity).
3. On the last page tick **"I acknowledge that AWS CloudFormation might create IAM resources with custom names"** -> Submit. Wait ~3 minutes for `CREATE_COMPLETE`.
4. Open the **Outputs** tab. The DKIM*, MailFrom* and Inbound* values are what DNS needs (docs/DNS.md) and what `config/mailbridge.yaml` needs (bucket, queue URLs). They contain no secrets and can be pasted in chat.
5. The receipt rule set `mailbridge-inbound` is created but **inactive**. Leave it inactive.

## 3. Request SES production access (3 min, approval ~24 h)
*SES -> Account dashboard -> Request production access.* Mail type **Transactional**. Website URL `https://www.getzoro.com`. Paste:

> We operate getzoro.com (Zoro), a personal-finance and agent-tooling app. We send transactional email only: sign-in magic links, mailbox-verification emails, reminders that users asked for, and replies to people who emailed us first. Every recipient has signed up or contacted us; we never use purchased or third-party lists. Expected volume is under 5,000 messages per month with peaks under 100 per hour. We handle bounces and complaints automatically: SES configuration-set events go to SNS and SQS, hard bounces and complaints are added to a suppression list within seconds and are never mailed again, and we monitor the bounce and complaint rates. All mail is sent from a verified domain with DKIM, SPF (custom MAIL FROM) and a DMARC policy. We are moving from another email provider with the same use case and the same recipients, so our volume is established and our complaint rate has been very low. Contact: the account owner.

Until approved, SES is in the **sandbox**: it can only send to verified addresses. To test meanwhile: *SES -> Identities -> Create identity -> Email address* for your own Gmail and click the link in the mail.

## 4. Create the access key (2 min)
1. *IAM -> Users -> `mailbridge` -> Security credentials -> Create access key -> "Application running outside AWS"* -> Create.
2. **Do not paste the secret in chat or email.** Save both values in the Grok Bot vault (new entry, e.g. "mailbridge AWS access key"), then tell your assistant it is saved. It is copied to the server's `~/.mailbridge/aws.env` (chmod 600) and `.env` for the container.
3. Close the AWS page. The secret is shown only once; if lost, create a new key and delete the old one.
4. The user can only: send from the `getzoro.com` identity, read `raw/*` and read/write `att/*` in the bucket, and receive/delete on the two queues.

## 5. Later (not tonight)
- DNS (docs/DNS.md section A), then wait for the identity to show *Verified*.
- Inbound cutover (docs/DNS.md section B): activate `mailbridge-inbound`.
- To remove everything: delete the stack (the S3 bucket is **retained**; empty and delete it by hand).

# Tonight checklist (Mazin only; about 20 minutes)

Do in this order. Nothing here sends mail or changes your live email yet.

1. **Log into AWS, look around (3 min).** Console -> region **Tokyo (ap-northeast-1)** -> *SES -> Identities*: is `getzoro.com` there? *SES -> Account dashboard*: sandbox or production? *SES -> Email receiving*: any rule set marked Active? Tell me the three answers (screenshot is fine).
2. **Screenshot Resend (3 min).** Resend dashboard -> **Webhooks** (the endpoint URLs) and **Domains** (region, status). Send both here. This finds the standalone hook.
3. **Deploy the stack (5 min).** *CloudFormation -> Create stack -> Upload a template file* -> `infra/cloudformation.yaml` from https://github.com/mazinb/mailbridge -> name `mailbridge`, defaults (set **CreateIdentity=false** only if step 1 showed getzoro.com already exists) -> tick the IAM acknowledgement -> Submit. When `CREATE_COMPLETE`, send me a screenshot of the **Outputs** tab (no secrets in it). Details: docs/SETUP-AWS.md.
4. **Request SES production access (3 min).** *SES -> Account dashboard -> Request production access*; paste the text from docs/SETUP-AWS.md section 3. Approval takes about a day.
5. **Create the access key (3 min).** *IAM -> Users -> mailbridge -> Security credentials -> Create access key -> Application running outside AWS*. Save both values in the **Grok Bot vault** (do not paste in chat), then tell me "key saved".
6. **DNS (5 min, can wait until after 3).** Say "DNS ok" and I will give you the exact record list from the stack outputs (docs/DNS.md section A, additive only; Resend keeps working). Pick a Gmail address for DMARC reports.
7. **Optional (1 min).** If you want me to read your Vercel projects/env names, open the Vercel approval link when I send it (expires in 10 minutes, so only do it when you are at the computer).

Not tonight: switching incoming mail to your own AWS (the cutover); that is a separate step with its own approval.

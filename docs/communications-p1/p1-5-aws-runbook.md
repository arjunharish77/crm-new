# P1 — Section 5: AWS account-level runbook (spec §7, Mumbai, who does what)

> Plan only (13 December 2026). **Engineering creates no AWS resource, DNS record or credential and runs no AWS command.** Every step below is performed by the owner (or a person the owner names, decision **Q1**) in their own browser/terminal. Engineering supplies this checklist, reviews the pasted **read-only** outputs (never secrets) and records the evidence. Spec §7 is the authority; this adapts it to Mumbai (ap-south-1), the owner's choice of one AWS account for S3 and SES (P0-35), and the approved Group 2 design.

> **Amended after owner review (2026-12-13). These blocks override the text below them where they differ.**
>
> **Existing infrastructure (owner-reported; verify read-only before any change, never recreate blindly).** Account 433464105528, ap-south-1, CLI profile `unnatify-production` (browser-based temporary admin credentials; the laptop `default` profile is a different account, never use it). Reported done: root MFA and admin authentication; an AWS budget (verify and adjust, don't duplicate); SES in Mumbai on pay-as-you-go; dedicated IPs, VDM and Auto Validation off; identity `notify.unnatify.com` with MAIL FROM `bounce.notify.unnatify.com` (verify status); native SES tenant `unnatify-platform` (verify existence and associations); standard SNS topic `unnatify-ses-events` (policy allows SES configuration-set publishing from this account: inspect and tighten); standard SQS processing DLQ `unnatify-ses-events-dlq` (SSE-SQS). Not done: the main queue, the subscription, the SNS-failure DLQ, `auth.unnatify.com`, the configuration sets, the IAM users, alarms, production access.
>
> **Names actually used (replace the `unnatify-prod-ses-*` names below):** SNS topic `unnatify-ses-events`; main queue `unnatify-ses-events-queue` (new); processing DLQ `unnatify-ses-events-dlq` (existing; its redrive-allow policy limited to the main queue); SNS-subscription failure DLQ `unnatify-prod-ses-sns-dlq` (new); configuration sets `unnatify-prod-platform-auth`, `-system`, `-test`; native tenant `unnatify-platform` (not `unnatify-prod-platform`). Queue settings unchanged: standard, SSE-SQS, main 7 days / 20 s long polling / 120 s visibility / 5 receives, DLQs 14 days, raw delivery off. The application reads topic ARN, queue URL, configuration-set and tenant names from configuration, never hardcoded.
>
> **Credentials:** two separate protected files, `/opt/unnatify-secrets/comm/aws_ses_sender` and `/opt/unnatify-secrets/comm/aws_sqs_events` (instead of one `comm_aws_credentials` file), mounted read-only, owned by the service's runtime uid with mode 0400; each AWS client gets an explicit credential provider for its own file. The sender's IAM policy restricts identities, `ses:FromAddress` and configuration-set/tenant resources where IAM supports it, plus `ses:GetAccount` for dynamic quotas; anything IAM can't enforce is enforced in code. A separate provisioner identity is reserved for P2 (not created). The 90-day rotation proves the running service uses the new key (CloudTrail last-used on the old key = none since the swap) before the old key is deleted.
>
> **Q2 (owner): tests run in this production account,** not a separate dev account. Step 9 is replaced: tests use only the SES simulator or a staff allowlist under `unnatify-prod-platform-test`; alarm and DLQ drills use controlled simulator bounces/complaints and a test message placed on a DLQ, never by consuming the production queue while the worker runs.
>
> **Monitoring:** separate alarms for SNS delivery failures (`unnatify-prod-ses-sns-dlq` depth, SNS `NumberOfNotificationsFailed`) and processing failures (`unnatify-ses-events-dlq` depth, oldest-message age); alarm notifications go to an SNS alarm topic with a confirmed, monitored email subscription (input I3) and a named owner; a written DLQ inspection and replay procedure. Open/click tracking off for platform mail, configurable for later business mail.
>
> **Update after the Step 0 inventory (2026-12-13):** SES production access is **already granted** (50,000/24 h, 14/s) and account-level suppression is on, so Step 3 is done. The application keeps sending restricted to the simulator and staff allowlist until P1 acceptance. Step 4 is executed with the scripts in `deploy/aws/p1/` (01–05 plus `verify-event-pipeline.sh`), not by hand. Auth reserve at current quotas: 3/s and 5,000/24 h (recomputed dynamically). `admin@unnatividya.com` stays as a staff test identity. Future customer configuration sets are named `unnatify-prod-tenant-*`.
>
> **Accuracy rule:** separate domains, configuration sets and SES tenants do not fully protect against account-level SES restrictions; never claim they do.
>
> **Amended 2026-12-13 (release runbook):** the P1 production release (dark deploy, readiness, SignatureVersion 2 switch, negative IAM tests, simulator/staff/canary, kill switches) is now [RELEASE_RUNBOOK.md](RELEASE_RUNBOOK.md); it supersedes Step 7 and the release parts of Step 8 where they differ. The CRM signing key is a **key file** (WP-3), not a `.env` value: `/opt/unnatify-secrets/crm/comm_signing_keys` (uid 1001, 0400, web only, switched on by `CRM_COMM_SIGNING_KEYS_HOST_FILE`); Step 7 item 1 (line ~157) and the Step 8 signing-key rotation (line ~169) follow that, with the procedure in RELEASE_RUNBOOK Phase C. Host file names under `/opt/unnatify-secrets/comm/` are those in `deploy/vps/.env.example` (`aws_ses_sender`, `aws_sqs_events`, `database_url`, `redis_url`, `signing_keys`, `redis_password`); the `comm_` prefix in Step 7 is the Compose secret name. The Step 7 paste-back service `communications` is now `communications-sender` / `communications-events`.

## Roles

| Role | Who | Does | Never |
|---|---|---|---|
| **AWS administrator** | Owner, or the person named in Q1 | Console/CLI steps 1–6, 8, 9; pastes read-only outputs | Uses root for daily work; creates root access keys; pastes secrets into chat, docs or tickets |
| **DNS editor** | Whoever controls the CRM domain's DNS (input I1) | Adds the exact DKIM, MAIL FROM and DMARC records from Step 2 | Replaces existing MX or SPF records; proxies DKIM CNAMEs |
| **VPS operator** | Owner or delegate with server access | Step 7: secret files, `comm_service` login, `.env.communications`, deploy commands | Copies the production `.env` wholesale; prints secrets in shell history |
| **Engineering** | The implementing agent | Prepares checklists and policy texts with placeholders; reviews outputs; records evidence in [LEDGER](LEDGER.md) | Holds AWS credentials; runs AWS/DNS commands; claims a step done without the pasted evidence |

Placeholders: `ACCOUNT` = 12-digit account id (input I6), `<crm-domain>` = apex domain (input I1, presumably `unnatify.com`), subdomains per Q4 (recommended `auth.` and `notify.`). Resource prefix `unnatify-prod-` (production) and, per Q2, `unnatify-dev-` in the separate dev/test account or region.

## When each step happens

| Step | When | Depends on |
|---|---|---|
| 1 Account and billing | As soon as the owner is ready; shared with P0 group 5 (S3 needs the same account) | Q1 |
| 2 Platform sending domains | Before P1-3.6 | Q4, I1 |
| 3 Production access | **Only after** the dark deploy has passed the simulator acceptance (P1-3.6) and the controls it describes exist (spec: "do not claim controls implemented until they actually are") | Q1, I5, Steps 1–2, 4–6 |
| 4 SNS/SQS event pipeline | Before P1-3.6 | Step 1 |
| 5 IAM and credentials | Before P1-3.6 | Q3 |
| 6 Configuration sets and simulator test | Before P1-3.6 | Steps 2, 4, 5 |
| 7 VPS secrets and database login | During the P1 release (P1_PLAN §7 step 3) | Step 5; group 4 numbers; group 5 credential contract |
| 8 Rotation | Every 90 days (Q3(a)) and on suspected compromise | Step 7 |
| 9 Dev/test isolation | Before any real-AWS smoke from a laptop | Q2 |

---

## Step 1 — Secure account and billing (spec §7 Step 1)

1. Sign in with an administrative IAM identity with MFA (Identity Center user or IAM user), not root. Enable root MFA, set billing and security contacts and account recovery. **Do not create root access keys.**
2. Billing and Cost Management → Budgets: monthly cost budget, suggested initial USD 15 (adjust to volume), actual alerts at 50%, 80%, 100% and a forecast alert at 100%, to the address(es) from input I3. Budgets are alerts, not a cap; application quotas and pauses enforce limits.
3. Open SES **in ap-south-1**. Review the pricing plan; select à la carte if offered and cost-effective; record the actual plan. Shared IPs; no dedicated IP or Virtual Deliverability Manager.
4. Verify the region supports what P1 needs: from an admin terminal with a named profile (no secrets in history):
   ```bash
   aws sts get-caller-identity --profile crm-admin
   aws sesv2 get-account --region ap-south-1 --profile crm-admin
   aws sesv2 list-tenants --region ap-south-1 --profile crm-admin
   ```
   `list-tenants` returning a (possibly empty) list shows native SES tenants are available (engineering choice E16 then uses a platform SES tenant). An error saying the operation is unknown or unsupported means P1 sends without `TenantName`; record the exact message. If SES itself or event publishing to SNS is unavailable in ap-south-1, stop: the region assumption becomes an owner decision.
5. Record in the infrastructure inventory (a private owner document, not the repo): account id, region, pricing plan, sandbox/production status, sending quota, support plan, resource prefix. Tag resources `Project=Unnatify`, `Environment=prod`, `ManagedBy=communications` where supported. **Never record credentials.**

**Paste back:** the three command outputs with the account id shortened to its last 4 digits.

## Step 2 — Platform sending domains (spec §7 Step 2; Q4, I1)

1. Reserve `auth.<crm-domain>` (authentication mail) and `notify.<crm-domain>` (system notices) exclusively for platform mail. Business mail never uses them (enforced in code, P1-3.1).
2. SES (ap-south-1) → Configuration → Verified identities → Create identity → Domain → `auth.<crm-domain>`, Easy DKIM with 2048-bit keys where offered. If the DNS is not Route 53, turn off automatic Route 53 publishing and copy the **exact** records SES shows. Repeat for `notify.<crm-domain>`.
3. DNS editor adds every DKIM CNAME exactly as shown (watch for the DNS host appending the domain twice; DNS-only, not proxied). Wait until the identity shows Verified and DKIM Successful. Check: `dig CNAME <selector>._domainkey.auth.<crm-domain>`.
4. Custom MAIL FROM per identity: `bounce.auth.<crm-domain>` and `bounce.notify.<crm-domain>`. Add the MX `10 feedback-smtp.ap-south-1.amazonses.com.` and the SPF TXT `v=spf1 include:amazonses.com ~all` **on those bounce subdomains only**, using the values the console shows. Choose "Reject message" on MX failure for strict alignment (recommended for platform mail) or record the fallback policy. **Do not touch the apex domain's MX or SPF; never publish a second SPF record on a name.**
5. DMARC: check the existing policy on `<crm-domain>` (subdomains inherit it unless they have their own). If none exists and a reporting mailbox exists and is authorized, publish `v=DMARC1; p=none; rua=mailto:<reporting-address>` at `_dmarc.<crm-domain>` (domain owner's approval), monitor, then tighten toward quarantine/reject later. Never weaken an existing policy.
6. Received-header verification happens in P1-4.9 step 2 (a real message to the operator's inbox after production access).

**Paste back:** `aws sesv2 get-email-identity --email-identity auth.<crm-domain> --region ap-south-1 --profile crm-admin` and the same for `notify.` (shows verification, DKIM and MAIL FROM status; no secrets).

## Step 3 — Request production access (spec §7 Step 3; Q1, I5)

**Timing:** only after the P1 dark deploy has passed the simulator acceptance (P1-3.6) and these controls are real and recorded: bounce/complaint handling through SNS/SQS with platform suppression, the send-mode guard, the auth/system separation, the ability to stop all sending (`COMM_DISPATCH_WORKLOADS` empty / route back to SMTP), and CloudWatch alarms.

1. SES (ap-south-1) → Account dashboard → Request production access.
2. Mail type: **Transactional**. Describe only what exists at that moment, truthfully. Suggested text for P1 (adapt; do not claim P2/P3 controls such as tenant consent or campaigns as implemented):
   > Unnatify is a multi-tenant CRM. In this first stage we send only platform account email from our own verified subdomains: password reset links, account security notices [and user invitations, if Q6 adds them]. Volume is expected at about [I5 forecast] per day. Bounces and complaints are published through SNS to SQS, processed durably and suppressed automatically; we can stop all sending immediately. Authentication email has no open or click tracking. Customer business email will be added later only from customer-verified domains, with consent, one-click unsubscribe and suppression; we will request any quota change separately when that is implemented. Website and policies: [I5 URLs].
3. Enter working contact email(s), the real website and the actual forecast. Submit; approval is not guaranteed. Keep the sandbox test plan until approved.
4. After approval: `aws sesv2 get-account --region ap-south-1 --profile crm-admin` shows `ProductionAccessEnabled: true`, `SendingEnabled: true` and the `SendQuota`.

**Paste back:** the `get-account` output (account id shortened) and the approval date. Engineering records it as P1 exit evidence 3 and only then may `COMM_SES_SEND_MODE` move past `simulator`.

## Step 4 — SNS and SQS event pipeline (spec §7 Step 4)

1. SNS → Topics → Create **standard** topic `unnatify-prod-ses-events` (not FIFO). Record its ARN. Add to the topic policy (in addition to the owner statements):
   ```json
   {
     "Sid": "AllowSesEvents",
     "Effect": "Allow",
     "Principal": {"Service": "ses.amazonaws.com"},
     "Action": "sns:Publish",
     "Resource": "arn:aws:sns:ap-south-1:ACCOUNT:unnatify-prod-ses-events",
     "Condition": {
       "StringEquals": {"AWS:SourceAccount": "ACCOUNT"},
       "ArnLike": {"AWS:SourceArn": "arn:aws:ses:ap-south-1:ACCOUNT:configuration-set/unnatify-prod-*"}
     }
   }
   ```
2. SQS → create **standard** queues:
   - `unnatify-prod-ses-events-dlq` (worker poison messages), retention 14 days;
   - `unnatify-prod-ses-sns-dlq` (SNS delivery failures), retention 14 days;
   - `unnatify-prod-ses-events` (main): retention 7 days, receive wait 20 s, visibility timeout 120 s, redrive to `unnatify-prod-ses-events-dlq` after **5** receives. SSE-SQS encryption on all three. No public access.
3. Main queue access policy (added to, not replacing, the owner statements), and the analogous statement on the SNS DLQ:
   ```json
   {
     "Sid": "AllowOnlyEventTopic",
     "Effect": "Allow",
     "Principal": {"Service": "sns.amazonaws.com"},
     "Action": "sqs:SendMessage",
     "Resource": "arn:aws:sqs:ap-south-1:ACCOUNT:unnatify-prod-ses-events",
     "Condition": {"ArnEquals": {"aws:SourceArn": "arn:aws:sns:ap-south-1:ACCOUNT:unnatify-prod-ses-events"}}
   }
   ```
4. SNS topic → Create subscription → Amazon SQS → the main queue's exact ARN. **Raw message delivery off** (the service needs the SNS envelope's `MessageId`, `TopicArn` and signature). Set the subscription's redrive policy to `unnatify-prod-ses-sns-dlq`. Confirm the subscription is active. Do not use a public HTTP endpoint for SES events.
5. CloudWatch alarms to the I3 recipients and the named incident owner: main queue `ApproximateAgeOfOldestMessage` warning 120 s / critical 300 s; each DLQ `ApproximateNumberOfMessagesVisible` > 0; sustained main-queue backlog; SES `Reputation.BounceRate` and `Reputation.ComplaintRate`; SES sending quota usage; an alarm on the service's heartbeat if exported (otherwise the VPS health check covers it). Test each alarm once with a controlled event **in the dev/test account** (Q2), never by consuming the production queue while the worker runs.

**Paste back:** `aws sqs get-queue-attributes --queue-url <main queue URL> --attribute-names All --region ap-south-1 --profile crm-admin` (no secrets) and the subscription ARN with raw delivery shown as false.

## Step 5 — IAM and credentials (spec §7 Step 5; Q3)

Recommended Q3(a): separate restricted IAM **users**, one per role, each with one access key stored only in a Docker secret file on the VPS. No IAM user has console access; none has IAM, `ses:*`, `sqs:*` or administrator rights. The S3 app-files and backup users from P0 groups 5/6 are separate users again.

| IAM user | Policy (scope to account, region and named resources; validate with IAM Access Analyzer and the policy simulator, then negative tests) |
|---|---|
| `unnatify-prod-comm-send` | `ses:SendEmail` on `arn:aws:ses:ap-south-1:ACCOUNT:identity/auth.<crm-domain>`, `…:identity/notify.<crm-domain>` and `…:configuration-set/unnatify-prod-platform-*` (plus the platform SES tenant ARN if E16 applies); `ses:GetAccount` on `*`; condition `aws:RequestedRegion = ap-south-1` |
| `unnatify-prod-comm-events` | `sqs:ReceiveMessage`, `sqs:DeleteMessage`, `sqs:ChangeMessageVisibility`, `sqs:GetQueueAttributes` on `arn:aws:sqs:ap-south-1:ACCOUNT:unnatify-prod-ses-events` only |
| (P2) `unnatify-prod-comm-provision` | Not created in P1 |

The platform send identity is restricted to the two platform identities, so even a compromised service key cannot send as a customer domain (D03). Negative tests (owner's terminal, using each user's profile in the **dev/test** account first): send from an unlisted identity → AccessDenied; receive from another queue → AccessDenied; any IAM call → AccessDenied.

Credentials file for the service (`AWS_SHARED_CREDENTIALS_FILE`), two profiles, e.g. `[comm-send]` and `[comm-events]`; profile names fixed in `.env.communications`. Never commit, never paste, never put in the CRM's `.env`.

If the owner chooses Q3(b) (IAM Roles Anywhere), engineering adds a short design note for the trust anchor, profile and certificate renewal before this step.

## Step 6 — Platform configuration sets and simulator test (spec §7 Step 6)

1. Create configuration sets `unnatify-prod-platform-auth` and `unnatify-prod-platform-system`. **No open or click tracking** on either; no custom tracking domain.
2. On each: event destination `crm-events`, enabled, SNS destination = the topic ARN from Step 4, matching event types `SEND, DELIVERY, BOUNCE, COMPLAINT, REJECT, DELIVERY_DELAY, RENDERING_FAILURE` (add `SUBSCRIPTION` only if a subscription-management feature is ever enabled; not in P1). **Not** `OPEN` or `CLICK`.
3. Account-level suppression list: enable for `BOUNCE` and `COMPLAINT`. The CRM keeps its own platform suppression regardless.
4. If native tenants are available (Step 1.4): create the platform SES tenant `unnatify-prod-platform`, associate both platform identities and both configuration sets with it, and list the associations to verify. Record its name for `SES_TENANT_NAME_PLATFORM`.
5. Console smoke (optional, before the service exists): SES → Test email from `auth.<crm-domain>` to `success@simulator.amazonses.com` with configuration set `unnatify-prod-platform-auth`; confirm a message arrives in the main SQS queue **only while the service is not yet consuming it**, then purge that test message from the console.
6. The real acceptance test is P1-3.6, run through the service.

**Paste back:** `aws sesv2 get-configuration-set-event-destinations --configuration-set-name unnatify-prod-platform-auth --region ap-south-1 --profile crm-admin` and the same for `-system`.

## Step 7 — VPS secrets and the `comm_service` database login (operator; P1_PLAN §7 step 3)

Done during the release, after the CRM deploy has applied M-A/M-B.

1. Create a protected directory (for example `/opt/unnatify-secrets/comm`, owner root, mode 0700) and four files, mode 0400, readable by the container user only:
   - `comm_database_url`: `postgresql://comm_service:<password>@postgres:5432/<db>`;
   - `comm_redis_url`: `redis://:<password>@comm-redis:6379/0` (password also set as `COMM_REDIS_PASSWORD` for the `comm-redis` service);
   - `comm_signing_keys`: `{"current":{"id":"k1","secret":"<64+ random chars>"}}`. The CRM gets **the same JSON as a key file**, not a `.env` line (WP-3, amended 2026-12-13): `/opt/unnatify-secrets/crm/comm_signing_keys` (folder root 0700, file uid 1001, mode 0400), switched on with `CRM_COMM_SIGNING_KEYS_HOST_FILE=/opt/unnatify-secrets/crm/comm_signing_keys` in `deploy/vps/.env`, then recreate **web** (`deploy.sh`). Compose mounts it into web only (`COMM_SIGNING_KEYS_FILE=/run/secrets/crm_comm_signing_keys`); the worker never gets it. Unset, `/api/internal/communications/*` answers 404;
   - the AWS keys, one file per role (two-container runtime, WP-1): `comm_aws_ses_sender` (profile `[comm-send]`, sender only) and `comm_aws_sqs_events` (profile `[comm-events]`, events only), each with only `aws_access_key_id`/`aws_secret_access_key`, uid 10010, mode 0400; plus `comm_redis_password` for `comm-redis`. See the `secrets:` block in `deploy/vps/docker-compose.yml`.
   Generate secrets with `openssl rand -base64 48` piped straight into the file (`umask 077`), never echoed.
2. Database login, as the migration administrator, in `psql` with the password prompted (`\password comm_service` after `ALTER ROLE comm_service LOGIN CONNECTION LIMIT <group 4 value, placeholder 5>;`), so the password never appears in shell history or migration files.
3. Fill `deploy/vps/.env.communications` from `deploy/vps/communications.env.example` (non-secret values only: region, the `COMM_SES_*` identity settings, topic ARN, queue URL, `COMM_SES_SEND_MODE=off` (the default), `COMM_SERVICE_ENABLED=false`, `COMM_EVENTS_ENABLED=false`, empty `COMM_DISPATCH_WORKLOADS`). The template carries the production values.
4. Continue with P1_PLAN §7 steps 3–4.

**Paste back:** `ls -l /opt/unnatify-secrets/comm` (names and modes only) and `docker compose … exec communications node -e "fetch('http://127.0.0.1:8080/readyz').then(r=>r.text()).then(console.log)"`.

## Step 8 — Rotation (Q3(a); spec §19)

- **AWS keys (every 90 days or on suspicion):** create a second access key for the IAM user → write it to the secret file → `deploy-communications.sh` (restart of the service only) → confirm readiness and a simulator send → deactivate, then delete, the old key. Audit with CloudTrail that the old key is unused before deleting.
- **Signing key:** write `{"current": <new>, "previous": <old>}` to BOTH key files, the service's `/opt/unnatify-secrets/comm/comm_signing_keys` and the CRM's `/opt/unnatify-secrets/crm/comm_signing_keys` (each as a new file moved over the old path, uid 10010 resp. 1001, mode 0400) → recreate CRM **web** first (the worker has no copy), then the sender (`deploy-communications.sh`) → after the grace window (at least 10 minutes, longer than the nonce TTL) remove `previous` from both files and recreate again. No signing key is ever in `deploy/vps/.env`.
- **`comm_service` password:** `\password comm_service` → update the secret file → restart the service.
- **Compromise:** stop dispatch (`COMM_DISPATCH_WORKLOADS=` empty), deactivate the AWS key in IAM, rotate everything above, review CloudTrail and SES sending statistics, then resume.

## Step 9 — Dev/test isolation (Q2)

Recommended Q2(a): a separate small AWS account (`unnatify-dev`) kept in the SES **sandbox** permanently, with its own verified test identity (for example `auth.dev.<crm-domain>` or a verified test mailbox), its own `unnatify-dev-ses-events` topic/queues/DLQs, its own two IAM users and a $5 budget. Local smokes and alarm/DLQ drills run there. Production keys never leave the VPS. If Q2(b) or (c) is chosen, replace this step with the region- or prefix-scoped equivalent and record the weaker isolation.

## Evidence checklist for engineering to record (redacted)

- [ ] Step 1: account id (last 4), region, pricing plan, sandbox status, quota, native-tenant availability result.
- [ ] Step 2: both identities verified; DKIM successful; MAIL FROM set with the ap-south-1 feedback MX; DMARC policy observed.
- [ ] Step 4: topic and queues with the stated attributes; subscription raw delivery off; both DLQs; alarms tested in dev/test.
- [ ] Step 5: users and policies; Access Analyzer findings; negative tests.
- [ ] Step 6: configuration sets without tracking; event destinations with the listed types; account suppression on; platform SES tenant (if available).
- [ ] Step 7: secret file names and modes; readiness output.
- [ ] Step 3: production access approval date and `get-account` output, recorded **before** any non-simulator send.

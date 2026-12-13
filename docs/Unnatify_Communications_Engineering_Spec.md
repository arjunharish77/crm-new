# Unnatify CRM — Communications platform
## Engineering specification and AWS implementation runbook
**Version:** 1.0 • 9 December 2026 • Approved product decisions 1–23

**Audience:** Product owner, developer, AI coding agent, infrastructure administrator. This is a build specification, not evidence of implemented or deployed functionality. All example identifiers and domains are placeholders. Do not execute production changes without release approval.

## 1. Executive instructions and baseline

Build a unified Communications module inside Unnatify CRM, with an independent TypeScript communication service/worker container on the existing VPS. Amazon SES is the only email delivery provider. WhatsApp supports Meta Cloud API, Engati and a configurable generic connector for official providers. Email is outbound only; WhatsApp modes are tenant/connector configurable. Reuse CRM systems instead of building another CRM. Implement email first, then WhatsApp in stages; the full scope remains required.

**Baseline evidence:** `CRM_COMPREHENSIVE_AUDIT.md` (7–8 September 2026, pinned commit `6d611160c607fc54bf6c03009034aa92d2307350`) and `CRM_MASTER_REQUIREMENTS_AND_STATUS.md` (8 September 2026). Repository `arjunharish77/crm-new`. The audit describes Next.js 16.1.6 App Router, React 19.2.3, TypeScript, Tailwind 4, Radix/shadcn primitives, PostgreSQL 16 via `pg` parameterized SQL, BullMQ/Redis 7, Caddy and Docker Compose. `apps/unnatividya` is an independent website: do not alter its deployments incidentally. Do not introduce NestJS/Prisma/Nginx based on earlier provisional assumptions. Current branch and production environment have not been verified. Audit indicated local private file storage and unconfigured S3 mode; verify current state and complete object-storage support if missing.

### Mandatory agent preflight
1. Read current repository instructions, package manifests, Compose files, migration history, auth, tenancy, entitlements, communications, workflows, activities, approvals, reports, notifications, billing, storage, API-key and inbound-webhook implementations. Inspect `src/app/api/**`, `src/lib/server/auth.ts`, `entitlements.ts`, `module-entitlements.ts`, `api-keys.ts`, `inbound-webhooks.ts`. Names are historical references, not guaranteed current paths.
2. Map existing functionality to requirements below: existing and tested / partial / absent / conflicting. Reuse existing migrations and services; never create duplicate tables or parallel permission systems. Record exact code paths and tests in a traceability matrix.
3. Recheck September audit P0 issues (pending MFA/password-change tokens authenticating as full sessions; unauthorized role mutations), lockfile/build failure, RLS coverage, notification connection exhaustion, report consistency, entitlement defaults. Fix/retest relevant blockers before enabling Communications. A historical finding is not proof it persists today.
4. Inventory VPS CPU/RAM/disk and current peak traffic; test restore from backup and confirm migration rollback strategy. No assumption that the host has spare capacity.
5. Produce implementation PRs by phase, migration plans, tests and release evidence. Do not claim completion from UI alone. Do not hardcode a tenant, pricing, AWS account, domain or provider token.

## 2. Approved decision register

| ID | Approved decision |
|---|---|
| D01 | Existing VPS; independent Docker communication service. |
| D02 | Central SES account by default, optional customer-owned SES; central first. |
| D03 | Verified tenant domains mandatory for business email; platform domain only authentication/system. |
| D04 | Shared and registered-user email addresses with RBAC. |
| D05 | Outbound email only; replies to real configured mailboxes; no mailbox sync. |
| D06 | Prepaid, postpaid, subscription quota, configurable pricing and limits. |
| D07 | Rich text, HTML, drag/drop, system/tenant reusable templates. |
| D08 | Individual, bulk, workflow and campaign email, schedules, recurring, A/B and engagement triggers. |
| D09 | Consent, preferences, suppression, reputation, Super Admin controls. |
| D10 | Operational, financial, reputation, engagement and conversion analytics in CRM dashboards. |
| D11 | Reuse CRM storage; PostgreSQL metadata, S3-compatible files/archive, per-tenant retention/limits. |
| D12 | Configurable approvals by category, role, recipients, template and campaign. |
| D13 | One activity per message, nested history, configurable separate events, latest-event sort and summary, actual sent-content modal. |
| D14 | Real-time updates and configurable notifications via existing CRM framework. |
| D15 | Manual account-level AWS setup; automated tenant-level provisioning/reconciliation. |
| D16 | Communications parent module; Email and WhatsApp; future channels without premature implementation. |
| D17 | WhatsApp outbound / inbound tracking / two-way inbox configurable by tenant and connector. |
| D18 | Customer-owned WhatsApp initially; future managed billing architecture. |
| D19 | Multiple connectors/senders, RBAC, defaults and rule-based routing. |
| D20 | WhatsApp template lifecycle, synchronization and manual mapping as supported. |
| D21 | Unified campaigns with channel conditions/fallback; complex journeys in existing workflow engine. |
| D22 | CRM entities and external recipients; permissions, matching, dedupe, optional lead creation. |
| D23 | Feature-level licensing and configurable commercial packages through existing entitlements. |

## 3. Architecture and ownership

```mermaid
flowchart TD
  UI[CRM UI / Next.js API] --> CORE[Existing auth, RBAC, workflows, approvals, billing]
  CORE --> DB[(PostgreSQL + durable outbox)]
  DB --> COMM[Communication service / independent Docker]
  COMM <--> Q[BullMQ / Redis priority queues]
  COMM --> SES[Amazon SES v2]
  COMM --> META[Meta Cloud API]
  COMM --> ENG[Engati]
  COMM --> GEN[Generic official-provider connector]
  SES --> SNS[SNS standard topic]
  SNS --> SQS[SQS standard queue + DLQs]
  SQS --> COMM
  META --> WH[Authenticated HTTPS webhook ingress]
  ENG --> WH
  GEN --> WH
  WH --> COMM
  COMM --> DB
  DB --> RT[Existing activity, notification, reporting, realtime]
  RT --> UI
  COMM --> OBJ[Existing storage service / S3-compatible]
```

CRM owns users, tenant identities, leads/opportunities/custom entities, business fields, authorization, consent, approvals, billing, activities and workflows. Communication service owns provider adapters, dispatch, delivery events, message snapshots, campaign execution and reconciliation. Use a small shared contracts package (proposed `packages/communication-contracts`) and an independently built service (proposed `apps/communications`); adapt to actual monorepo layout. Keep UI/API in CRM; do not fork existing domain services. Private network service endpoints only; authenticated service identity with tenant-scoped job context; no direct browser access. Public webhook routes are narrow Caddy HTTPS routes. Existing PostgreSQL is authoritative; Redis is acceleration and job execution, not source of truth. Use a dedicated BullMQ Redis instance or verified no-eviction queue environment; separate cache eviction policies. Reuse storage service API, not unscoped object access. No cross-tenant reporting except explicit authorized Super Admin paths.

### Core execution lifecycle
- CRM authorizes actor + tenant + feature + record/field permissions, resolves request and commits message intent/outbox with credit reservation in a transaction. Service validates again with current policy and a trusted execution principal.
- Outbox dispatcher enqueues idempotently; durable pending intents recover if Redis loses jobs. Separate authentication, interactive, transactional, campaign, webhook/event and provisioning queues. Reserve throughput for authentication and apply weighted per-tenant fairness, account rate limits and per-sender throttles. Monitor rolling 24-hour SES quotas, not only calendar days.
- Worker leases intent, rechecks consent/suppression/entitlements/approval/sender/credits and expiry, renders exact approved version, snapshots sanitized content, sends, persists acceptance and provider ID, settles ledger, emits domain events. Network call is outside SQL transaction. Handle timeout after transmission as UNKNOWN_ACCEPTANCE; reconcile events or manually resolve, not blind resend/fallback. SES does not provide a general send idempotency token; do not promise exactly-once external delivery.
- Provider events normalized, persisted and deduplicated before SQS ack / webhook follow-up. Update message projection, activity, metrics, workflows and notifications through transactional outbox. Out-of-order events never regress timestamps or erase delivered status; maintain delivery and engagement separately.
- Retry only known transient failures with bounded exponential backoff/jitter, provider retry-after and message TTL. Permanent invalid recipient, template or permission failures are not retryable. Expired OTP or paused campaigns never dispatch. Cancellation affects pending sends only. Dead-letter/replay actions require permission and audit.

## 4. Tenant security, permissions and licensing

Decision chain: platform safety → tenant active/subscription/feature entitlement → tenant config → provider capabilities → user/action permission → record/field scope → consent/approval/quotas. Fail closed for new paid or sensitive entitlements; migrate legacy default-enabled behavior carefully. Check in API, background workers, exports, real-time subscriptions and attachments, not only navigation. Existing feature registry and module entitlements are canonical. Define actions such as `communication.send`, `bulk_send`, `campaign.manage`, `campaign.approve`, `template.publish`, `sender.manage`, `connector.manage`, `consent.manage`, `inbox.reply`, `report.export`, `billing.adjust`, `platform.pause`. Map to existing permission naming. Tenant Admin configures within Super Admin limits; cannot bypass platform safeguards.

Feature flags: email, BYO SES, drag/drop, email campaigns, Meta, Engati, generic, WhatsApp inbound tracking, inbox, multi-channel campaigns, AB tests, external recipients, advanced analytics, attribution, approvals, retention override. Resource limits: domains, senders, connections, inbox agents, storage, daily/monthly traffic, included credits. Trial expiry/disable blocks new business sends and cancels/holds queued jobs by policy; retain audit, billing and legally necessary consent data; always allow permitted platform authentication independent of tenant business entitlement. Super Admin changes audited with before/after, reason, actor and time. Never expose provider credentials in UI responses, logs or exports.

## 5. Proposed logical schema (adapt to existing SQL migrations)

All tenant-owned rows use non-null `tenant_id`, UUID or existing ID type, UTC `timestamptz`, appropriate RLS and tenant-scoped composite foreign keys. Platform entities use explicit platform scope, not nullable tenant as authorization shortcut. Enforce tenant context transaction-locally using existing RLS helper; separate non-owner application and service database roles; no BYPASSRLS for runtime. Cross-tenant administrative queries through explicit guarded routes. Store secrets by reference only.

| Logical table | Essential fields / constraints |
|---|---|
| comm_connections | tenant, channel, adapter, ownership, region/account/external IDs, credential_ref, capability_version, status, health_at; unique connection key per tenant |
| comm_domains | connection, domain, SES identity ARN, DKIM status/records, MAIL FROM, verification status, checked_at; unique account+region+domain ownership registry, explicit shared-platform exception |
| comm_senders | connection, domain or phone ID, address, display name, reply_to, categories, status, user/team restrictions |
| comm_routing_rules | channel, priority, condition AST, sender, fallback policy, version, enabled |
| comm_templates / versions | scope, channel, category, folder, editor type, draft/published, immutable subject/body/plaintext/components, variables, approval, external status, version |
| comm_template_bindings | version, connection/sender or WABA, external template ID/name, language, category, approval and quality status |
| comm_recipients | tenant, normalized channel address, optional canonical entity reference, match status, provenance; unique tenant/channel/address |
| comm_recipient_links | recipient, entity type/id, primary/ambiguous status, verified link provenance |
| comm_consent_events / preferences | purpose, channel, recipient, status, source, evidence, timestamp, effective projection; append-only consent history |
| comm_suppressions | scope, recipient, channel, reason, source, expiry, created/revoked actor; unique active scope/address/reason |
| comm_segments | static members or saved CRM filter reference/AST, version, permissions |
| comm_campaigns / runs / audience | schedule/timezone, strategy, approval hash, budget, template versions, snapshot/dynamic policy, run ID, recipient dedupe, eligibility reasons |
| comm_messages | tenant, channel, connection, sender, recipient, related entity, campaign/run/workflow/user, classification, immutable template version, provider_message_id, status, accepted/sent/delivered times, latest_event_at/type, counters, content_ref, idempotency_key, expiration |
| comm_attempts | message, attempt number, provider account/region, request correlation, status, error code, retry time, acceptance uncertainty |
| comm_events | tenant, message, provider event key/hash, provider timestamp, received_at, normalized type, redacted payload/ref, provenance; unique dedupe key |
| comm_conversations / assignments | WhatsApp sender identity+customer address, mode, last inbound, window expiry, assigned agent/team, state, version, unread state per user |
| comm_usage / credit_ledger | tenant, message/recipient, provider ownership, billable flag, quantity, price version, decimal/minor-unit cost, reserve/capture/release/adjustment, expiry, immutable transaction ref |
| comm_rollups | tenant/date/channel/dimensions, metric version, counts, attributed conversions, estimated/actual costs, freshness |
| comm_outbox / webhook_inbox | event ID, version, tenant, payload ref, trace ID, lease/retry status, dedupe constraint |

Reuse CRM approval/audit/activity/entitlement/notification/billing/file tables rather than new equivalents. Index message `(tenant_id, created_at DESC)`, `(tenant_id, recipient_id, latest_event_at DESC)`, provider ID scoped by account+region+connection, event `(tenant_id,message_id, occurred_at DESC)`, activity `(tenant_id, entity_type, entity_id, activity_sort_at DESC, id DESC)`, pending intents and schedule dates with partial indexes. Partition events by time only after measured need; plan uniqueness across partitions. Use keyset pagination and bounded filters. Store UTC and display user/tenant timezone; keep schedule timezone and DST policy explicitly. Do not overwrite event creation/sending times. Backfill `activity_sort_at` from existing activity timestamp, nullable compatibility migration first, then index concurrently where supported.

## 6. API and provider contracts

Proposed routes; align existing API conventions and Zod validation. Tenant derived from authenticated context, never trusted request body. All writes support idempotency or expected-version concurrency, actor auditing and stable errors (`FORBIDDEN`, `FEATURE_DISABLED`, `DOMAIN_UNVERIFIED`, `CONSENT_REQUIRED`, `SUPPRESSED`, `QUOTA_EXCEEDED`, `INSUFFICIENT_CREDITS`, `APPROVAL_REQUIRED`, `CONNECTOR_UNHEALTHY`, `PROVIDER_UNSUPPORTED`).

| Endpoint under `/api/communications` | Purpose |
|---|---|
| POST /messages | Individual or workflow/API send intent; 202 with message ID |
| GET /messages/:id | Authorized message summary/preview and events |
| GET /messages/:id/events | Cursor-paged normalized events |
| POST /domains; GET /domains/:id | Provision identity and expose DNS/status |
| POST /domains/:id/check | Rate-limited verification refresh |
| CRUD /connections, /senders, /routing-rules | Scoped config and connection test |
| CRUD /templates, /templates/:id/versions | Draft, preview, publish, clone, approve, sync |
| POST /templates/:id/test | Test send, subject to all sending controls |
| CRUD /segments, /campaigns | Audience validation, estimates, run controls |
| POST /campaigns/:id/{approve,schedule,pause,resume,cancel} | Guarded state transitions |
| GET /reports, /usage, /credits | Existing reporting/billing integration |
| CRUD /preferences, /suppressions | Authorized consent/admin operations |
| GET /conversations; POST /conversations/:id/reply | WhatsApp inbox and guarded reply |
| POST /webhooks/:connector/:opaqueId | Raw-body signature/authentication, durable ingest |
| POST /admin/reconcile | Super Admin tenant infrastructure reconcile |

Public preference page uses opaque signed, scoped, expiring/renewable tokens with no PII in URL. One-click unsubscribe POST handles RFC 8058 semantics without requiring login; GET confirmation must not unsubscribe on scanner visits. Ensure token validity for meaningful lifetime; allow idempotent opt-out.

```ts
// Illustrative contract, not existing source
interface SendIntent {
  idempotencyKey: string;
  channel: 'email' | 'whatsapp';
  category: string;
  recipientRefs: string[];
  senderId?: string;
  templateVersionId?: string;
  content?: unknown;
  entityRef?: { type: string; id: string };
  scheduleAt?: string;
  expiresAt?: string;
}
interface ProviderAdapter {
  capabilities(connectionId: string): Promise<CapabilitySet>;
  validateConnection(connectionId: string): Promise<HealthResult>;
  send(message: ResolvedMessage): Promise<AcceptanceResult>;
  normalizeEvent(raw: VerifiedProviderEvent): NormalizedEvent[];
  // Optional capability-specific interfaces: template management, media,
  // domain provisioning, inbox handover, health and usage reconciliation.
}
```

Do not allow arbitrary channel content on public API bypassing policy. Use scoped API keys from existing API-key registry, quotas and auditing. Workflow service principals have explicitly assigned permissions; render only authorized fields. Add causation/correlation IDs, loop protection, max workflow depth, event dedupe and per-action idempotency. Normalized event envelope includes tenant, message, provider/connection, event ID, type, occurred_at, received_at, provenance, external message ID, event data, trace ID and schema version. Unsupported provider data = unavailable, never fake zero or delivered.

## 7. Amazon SES account-level setup — manual runbook

**Owner:** Super Admin / AWS administrator. Start with a dedicated production AWS account for CRM communications if feasible; use separate staging account or strictly isolated staging identities/queues and send allowlist. The existing S3 backup account may be reused only after verifying cost/security isolation. Region recommendation: Asia Pacific (Mumbai), `ap-south-1`; verify that required SES tenant-management APIs, quotas and event features are available in the chosen account/region before provisioning. All example ARNs below use AWS commercial partition. SES identity, production access, reputation and quota are regional. Do not choose multi-region failover initially.

### Step 1 — Secure account and billing
1. Sign into AWS console using administrative identity with MFA, not root for everyday administration. Enable root MFA, billing contacts, security alerts and account recovery controls. Do not create root access keys.
2. In Billing and Cost Management → Budgets, create monthly cost budget (suggested initial USD 15; adjust to volume). Set actual alerts at 50%, 80%, 100% and forecast alert at 100%. Verify recipients. Budget alerts are not a hard spending cap; application quotas and emergency pause enforce limits.
3. Open SES in selected region. Review Pricing/plans; select à la carte if account offers that choice and it is cost effective. Verify the account's actual billing plan; do not assume new-account free usage or credits. Shared IPs initially; no dedicated IP or Virtual Deliverability Manager unless justified.
4. Record account ID, region, pricing plan, sending quotas, support contact and resource prefix, never credentials, in infrastructure inventory. Tag resources `Project=Unnatify`, `Environment=prod`, `ManagedBy=communications` where supported. Keep dev/staging separate.

### Step 2 — Platform sending domains
1. Choose real owned subdomains `auth.<crm-domain>` and `notify.<crm-domain>`. Reserve them exclusively for platform authentication/system events. Tenant branded authentication can use explicitly verified tenant domain when enabled; never silently route business email to the platform domain.
2. SES → Configuration → Verified identities → Create identity → Domain. Enter auth subdomain, enable Easy DKIM (2048-bit where supported). Repeat for notification domain. If DNS is not Route 53, disable automatic Route 53 publishing and copy the exact generated records to the actual DNS provider.
3. Add all DKIM CNAMEs, using SES-returned target/hosted-zone values rather than assuming a common suffix. DNS host formatting varies; avoid doubling domain suffix. DNS-only rather than proxying DKIM records. Wait until identity verified and DKIM successful; check with `dig CNAME <selector>._domainkey.<domain>`.
4. Configure custom MAIL FROM per identity, e.g. `bounce.auth.<crm-domain>`. Add MX `10 feedback-smtp.ap-south-1.amazonses.com.` and SPF TXT `v=spf1 include:amazonses.com ~all` using actual console values. Choose Reject message on MX failure when strict branded alignment is required; otherwise document SES fallback policy. Do NOT replace client's primary MX or publish duplicate SPF records. DKIM alignment is sufficient for DMARC when valid; custom MAIL FROM adds SPF alignment.
5. Publish/review DMARC at the actual sending domain or inherited organizational policy. Example `v=DMARC1; p=none; rua=mailto:dmarc-reports@<owned-domain>` only if reporting mailbox exists and is authorized. Monitor then strengthen toward quarantine/reject with domain owner approval. Never weaken an existing customer policy automatically. Verify test received headers show SPF/DKIM/DMARC pass and alignment. Configure real Reply-to where replies desired; no inbound SES setup for email.

### Step 3 — Request production access
SES → Account dashboard → Request production access / Get set up. Sandbox ordinarily restricts sends to verified recipients or simulator and has low quotas. Submit truthful request for actual use. Select predominant mail type and describe both transactional and permission-based marketing, multi-tenant controls, consent, suppression, monitoring and unsubscribe. Do not claim controls implemented until they actually are. Suggested application text after controls are implemented:

> Unnatify is a multi-tenant CRM. We send account authentication, password reset, user invitations, tenant transactional messages and consent-based customer communications/campaigns. Business email requires verified customer domains. We prohibit purchased/scraped lists and unsolicited marketing. We enforce recipient consent, one-click unsubscribe, bounce and complaint suppression, tenant-specific rate limits and reputation review. SES events are published through SNS/SQS and processed durably. We can pause individual tenants and all sending. We will start at our documented forecast volume and gradually increase. Our website and privacy/acceptable-use information are available at [actual URLs].

Enter working contact email(s), real website, accurate expected usage and actual use cases. Submit; approval is not guaranteed. Keep sandbox test plan until approved. SES Account dashboard → check ProductionAccessEnabled, SendingEnabled and send quota. Use Service Quotas/support to request justified increases; never allocate tenants more aggregate burst capacity than available. Reserve authentication capacity.

### Step 4 — SNS and SQS event pipeline
1. SNS → Topics → Create standard topic `unnatify-prod-ses-events`. Record ARN. Do not use FIFO for SES event destination. Restrict topic publishing to SES and your exact account/configuration-set resource scope. Keep owner administrative statements. Example additional topic policy statement (replace placeholders, validate service documentation and simulator publish):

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

2. SQS → Create standard queue `unnatify-prod-ses-events-dlq` (worker poison messages) and `unnatify-prod-ses-sns-dlq` (SNS delivery failure). Use 14-day retention. Create standard main queue `unnatify-prod-ses-events`, retention 7 days, long polling 20 seconds, visibility timeout initially 120 seconds (extend for slow processing), redrive policy to worker DLQ after 5 receives. Use SSE-SQS for SQS where compatible; SNS encryption optional using customer-managed KMS only after key policy permits SES/SNS as needed. Test encrypted route. DLQ policies must permit correct source and redrive; no public access.
3. Add SQS access policy statement on main queue, and analogous statement on SNS delivery DLQ if used. This is an addition to existing administrative access policy, not replacement:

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

4. SNS topic → Create subscription → protocol Amazon SQS → exact main queue ARN. Leave raw message delivery **disabled** to preserve SNS envelope MessageId/TopicArn for transport dedupe; parser reads `JSON.parse(sqs.Body).Message`, then parses SES payload. Attach SNS subscription DLQ using redrive policy; check subscription active. Verify queue policy and subscription with a staging SNS test and actual simulator event. Do not rely on public HTTP endpoint for SES.
5. CloudWatch alarms: main queue oldest message age (initial 120 sec warning, 300 sec critical), DLQ visible >0, sustained queue backlog, SES bounce/complaint and sending quota, application worker health. Route alerts through existing monitoring/operations channel. Test alarms with controlled events. Queue depth metrics are approximate. Define incident owner.

### Step 5 — IAM and credentials
Use AWS SDK v3 for SESv2, SQS, STS; install supported versions that include TenantName and tenant APIs. VPS is external to AWS, so an EC2 instance role cannot simply be attached. Prefer temporary credentials through a supported workload federation/IAM Roles Anywhere if operations can maintain it; otherwise create restricted IAM service user access keys, stored in Docker secret files/external secret store, rotated and never committed. Separate send, event-consumer and provisioning roles/credentials; separate staging/prod. Prefer one limited bootstrap identity that assumes explicitly named roles; no IAM administrative rights to runtime. Separate platform-auth send identity from tenant-business send worker credentials when feasible. Use AWS IAM Access Analyzer and policy simulator to validate actual action/resource support, then negative tests. Below are baseline example statements, not a certified complete production policy. Scope to account, region and named resources; some SES list/create actions require wildcard resource or specific ARN support. Use current Service Authorization Reference, resource tags and `aws:RequestedRegion` where applicable. Do not grant `ses:*`, `iam:*`, `sqs:*` or broad `AdministratorAccess`.

Example send role policy (identity/configuration-set scope; verify exact authorization for tenant ARN requirements in selected SDK/account):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow", "Action": "ses:SendEmail",
      "Resource": [
        "arn:aws:ses:ap-south-1:ACCOUNT:identity/*",
        "arn:aws:ses:ap-south-1:ACCOUNT:configuration-set/unnatify-prod-*"
      ],
      "Condition": {"StringEquals": {"aws:RequestedRegion": "ap-south-1"}}
    },
    {"Effect": "Allow", "Action": "ses:GetAccount", "Resource": "*"}
  ]
}
```

Scope platform send role to exact platform identities; restrict tenant-business role to provisioned business identities using supported resource tags/permissions boundaries or generated allowlist. Application remains responsible for enforcing per-tenant identity ownership. Test deny cross-domain/tenant resource association and unauthorized From. Event worker policy:

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Effect": "Allow",
    "Action": ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility", "sqs:GetQueueAttributes"],
    "Resource": "arn:aws:sqs:ap-south-1:ACCOUNT:unnatify-prod-ses-events"
  }]
}
```

Provisioning action inventory (review each action name/resource against current AWS reference and actual API): CreateTenant, GetTenant, ListTenants, UpdateTenantSendingStatus, DeleteTenant, CreateTenantResourceAssociation, DeleteTenantResourceAssociation, ListTenantResources; CreateEmailIdentity, GetEmailIdentity, DeleteEmailIdentity, PutEmailIdentityMailFromAttributes, ListEmailIdentities; CreateConfigurationSet, GetConfigurationSet, ListConfigurationSets, DeleteConfigurationSet, CreateConfigurationSetEventDestination, UpdateConfigurationSetEventDestination, GetConfigurationSetEventDestinations, DeleteConfigurationSetEventDestination, PutConfigurationSetTrackingOptions and required suppression/reputation actions; TagResource/ListTagsForResource if supported. Scope deletes tightly and require approved deprovision request. Separate read-only reconciliation from mutation role where practical. No SNS/SQS creation or IAM modification by tenant runtime. Use actual AWS permission namespace `ses:` even with SESv2 client. Confirm IAM coverage in staging with explicit AccessDenied tests before production.

### Step 6 — Platform configuration sets and test
Create initial `unnatify-prod-platform-auth` and `unnatify-prod-platform-system` SES configuration sets (or bootstrap via provisioning job); no open/click tracking for authentication, no tracking pixels or redirect links in password resets. Add event destination `crm-events`, SNS topic ARN; event types SEND, DELIVERY, BOUNCE, COMPLAINT, REJECT, DELIVERY_DELAY, RENDERING_FAILURE, plus SUBSCRIPTION if applicable. Open/click only in sets requiring tracking. Use `CreateConfigurationSetEventDestination` with EventDestination `{Enabled:true,MatchingEventTypes:[...],SnsDestination:{TopicArn:...}}`. Configure account suppression for BOUNCE/COMPLAINT; verify tenant-level suppression semantics and use separate tenant list where appropriate. Maintain mandatory CRM suppressions irrespective of provider option. Assign platform identity/config set to dedicated platform SES tenant if using native tenancy for platform traffic. Configure appropriate tenant reputation policy; native tenant isolation is not complete account-level isolation.

Test in SES console or SDK with mailbox simulator addresses `success@simulator.amazonses.com`, `bounce@simulator.amazonses.com`, `complaint@simulator.amazonses.com`, `suppressionlist@simulator.amazonses.com` where supported; test genuine inbox delivery/open/click only with controlled verified inboxes and test content. Confirm SNS, SQS receipt, worker commit, activity summary and metrics. Simulator bounce/complaint should not poison real recipient suppression lists or production tenant health. Exclude simulator traffic from business reporting. Verify AWS account/region and configured event destination on every send.

Example CLI checks (admin terminal with named profile; use no secrets in command history):

```bash
aws sts get-caller-identity --profile crm-admin
aws sesv2 get-account --region ap-south-1 --profile crm-admin
aws sesv2 get-email-identity --email-identity auth.example.com --region ap-south-1 --profile crm-admin
aws sesv2 get-configuration-set-event-destinations --configuration-set-name unnatify-prod-platform-auth --region ap-south-1 --profile crm-admin
aws sqs get-queue-attributes --queue-url "$SES_QUEUE_URL" --attribute-names All --region ap-south-1 --profile crm-admin
```

Do not consume production queue manually while worker is active. Test DLQ/replay in staging. Verify actual quota and AWS price before customer launch.

## 8. Automated tenant SES provisioning

Tenant Admin opens Settings → Communications → Email domains → Add domain. Super Admin entitlement and tenant feature required. Provision asynchronously with step-level status, retry and audit; UI never shows AWS credentials. Steps:
1. Create or fetch stable `unnatify-prod-t-<opaque-id>` SES tenant via CreateTenant/GetTenant, with tenant-specific suppression/reputation policy as supported. Store account, region, tenant ARN/name; verify ownership of existing resource by registry and tags before reuse. Do not accept arbitrary ARNs from tenant UI.
2. Normalize domain, reject public suffixes and conflicting tenant ownership. CreateEmailIdentity for exact authorized domain; GetEmailIdentity yields DKIM tokens/target zone/status. Persist exact records. Domain re-add is idempotent; manual AWS resources cannot be adopted without explicit review.
3. Configure custom MAIL FROM via PutEmailIdentityMailFromAttributes, generate MX/SPF and DMARC guidance, display pending/verified/failed details, copy values, manual recheck and capped polling with backoff. Require DKIM success, verified identity, required alignment policy and healthy connection before activation. Track drift; pause business sender if verification fails. Avoid DNS changes to customer primary mailbox infrastructure.
4. Create configuration sets per tenant and tracking profile, e.g. `unnatify-prod-t-<id>-tx`, `-marketing`, `-notrack`; use explicit profile separation for open-only/click-only if needed. Reuse bounded sets rather than unbounded per-message resources. Attach SNS event destination and optionally verified HTTPS tracking domain per profile. Track DNS/certificate requirements using current SES custom tracking docs; use SES defaults initially if custom tracking not configured. Never rewrite secure links. Authentication uses no engagement tracking.
5. Associate tenant with identity and configuration-set ARNs using CreateTenantResourceAssociation; associate any SES-native templates only if used (CRM stores templates and renders locally). Get/list associations to verify. `SendEmail` references `TenantName`, `ConfigurationSetName`, correct From and tags. All referenced resources must be associated with that tenant. For multi-domain/connection support, resource names deterministic and account/region-scoped. Do not share business identity across unrelated tenants.
6. Configure sender addresses: verified shared aliases and registered user email under verified domain; enforce user ownership and allowed domain; From name sanitized against header injection. Reply-to verified/authorized according to tenant policy; actual mailbox necessary for replies. Test controlled recipient and verify events. Enable business sends after all prerequisites and billing/consent controls pass.
7. Reconcile scheduled and Super Admin action: compare registry vs AWS tenant, association, identity, DKIM, config set, destination, suppression/sending state. Read-only drift report first; safe repairs idempotent and audited; deletion requires explicit admin action, no automatic destructive cleanup of unknown resources.
8. Deactivate: block new sends, hold/cancel pending, revoke connector tokens, preserve billing/history, detach/delete only owned SES resources after retention/approval; ensure no shared resource still in use. Record failures for retry. A CRM tenant's suspension should not block essential platform authentication where allowed.

### Customer-owned SES (phase after central account)
Customer follows account setup steps in own AWS account/region, with their own production access, quotas, SNS/SQS and domain. Provide onboarding checklist and role trust policy with CRM AWS role as principal and unique external ID per connection. Use STS AssumeRole, session expiration/rotation, scoped resource permissions, never ask for root credentials. Prefer event polling of their dedicated SQS queue via assumed role; alternative cross-account SNS to central queue requires explicit policies and ownership mapping. Keep event credentials separate from sending/provisioning where possible. Verify STS identity, provider ownership, capabilities, event route, test send. Central charges zero provider credits; track usage/platform fees, actual AWS costs unavailable unless authorized billing import. Connection can opt out without deleting customer infrastructure. Customer remains payer and responsible for AWS account approval; CRM still enforces safety and consent.

### SES send implementation (illustrative TypeScript)

```ts
import { SESv2Client, SendEmailCommand } from '@aws-sdk/client-sesv2';
const ses = new SESv2Client({ region, credentials });
// resolved values must originate from tenant-validated records, not request body.
const result = await ses.send(new SendEmailCommand({
  FromEmailAddress: resolved.from,
  Destination: { ToAddresses: [resolved.to] },
  ReplyToAddresses: resolved.replyTo ? [resolved.replyTo] : undefined,
  ConfigurationSetName: resolved.configurationSet,
  TenantName: resolved.sesTenantName,
  EmailTags: [
    { Name: 'crm_message_id', Value: resolved.messageId },
    { Name: 'crm_tenant_id', Value: resolved.opaqueTenantId }
  ],
  Content: { Simple: {
    Subject: { Data: resolved.subject, Charset: 'UTF-8' },
    Body: { Html: { Data: resolved.html, Charset: 'UTF-8' },
            Text: { Data: resolved.text, Charset: 'UTF-8' } }
  }}
}));
// Persist result.MessageId and settle reservation transactionally.
```

Use SES v2 Simple attachment/header support if available in pinned SDK; otherwise build RFC-compliant Raw MIME with a maintained library, no string-concatenated headers, and send via SESv2. Validate effective MIME size including base64 overhead. Prefer one recipient per campaign message to protect privacy and maintain accurate correlation; individual authorized To/CC/BCC groups supported only with clear recipient-level tracking limits and charges, never expose bulk recipient list. SES acceptance means not delivery. Store safe correlation IDs in tags, no sensitive PII or tokens.

## 9. Email templates, messages and authentication

- System templates controlled by Super Admin; tenant branding and verified tenant From allowed for eligible system/auth flows. Separate platform and lead welcome. Business templates controlled by tenant permissions. Versioned editor JSON, rendered HTML, plaintext, subject, attachments and variable schema; immutable published snapshots. Rich text and HTML first, drag/drop using evaluated open-source editor such as GrapesJS/MJML later; confirm license, accessibility and safe rendering. No scripts, arbitrary expressions or remote executable content. Sanitize HTML, CSS and URL schemes; use sandboxed preview, block external tracking pixels and link navigation; show historical rendered personalized content, not rerendered live template. Missing variables fail closed or explicit configured fallback. Variable picker uses actual CRM field definitions and record/field permission; use stable field IDs and safe escaping by context. Preview sample lead only with permission; test sends billable for business and restricted to authorized recipients.
- OTP, forgot/reset, invitations and welcome: preserve existing auth service token generation, hashing, expiry, rate limits and abuse controls. Communication service receives short-lived protected payload or retrieves via narrow internal API; encrypt sensitive transient queue payload, remove on completion/expiry, never log raw tokens or full auth message content. No tracking for authentication. No lead activity. Prevent account enumeration in API responses. Prioritize authentication separately from campaigns. Expired messages are discarded. Preserve existing login semantics; no unrelated auth redesign. Use platform default sender until tenant verified.
- Migration from Zoho: inventory all existing OTP/auth triggers, templates and environment variables. Build SES path behind provider migration flag, simulator + controlled production verification, canary staff/tenants; never dual-send OTP or password reset. Rollback prior provider temporarily only during controlled migration if needed for authentication continuity and user approval; final production delivery SES only, remove Zoho credentials/config once verified. Do not change tokens/OTP logic. Test reset flows, expiry, delays, billing and no-secret logs. Cutover with queue drain and acceptance monitoring; no silent provider fallback after final migration.
- Categories: AUTHENTICATION, SYSTEM, TRANSACTIONAL, BUSINESS_COMMUNICATION, MARKETING. Purpose determines consent, not trigger or bulk size. Promotional nurturing classified marketing even if automated individually. Use strict validation of classifications and approved template purpose. Direct sends from lead/opportunity, bulk list selections, workflow and API all share same pipeline. No email inbox or inbound parsing. Replies delivered to configured existing mailbox.

## 10. Event handling, activities and real-time UI

SES event types: send, delivery, bounce, complaint, reject, delivery delay, rendering failure, open, click, subscription where configured. Internal queued/blocked/cancelled/failed/unknown states separate. Delivery = recipient server accepted, not inbox. Open pixel and click redirect may be generated by scanners or privacy proxies; label as observed signals, not verified human engagement. Disable tracking for authentication and sensitive URLs; SES link exclusions and config sets as applicable. Never treat no open as confirmed non-read/failure.

SQS worker long-polls up to 10 messages; validates topic ARN/account, payload schema and mapping; normalizes eventType and per-recipient details. Correlate provider ID scoped to account/region/connection; message tag helps events arriving before acceptance DB commit. Unknown events quarantine and retry reconciliation, never map to default tenant. Use SNS envelope MessageId for transport retries plus canonical provider-event fingerprint (type, provider ID, recipient, event timestamp and link/event-specific fields) for duplicate publishes. Do not dedupe legitimate repeated opens/clicks by message ID alone. Persist durable raw redacted event + normalized event before ack; update projection/rollups/workflow outbox transactionally. SQS visibility timeout extend as needed, delete only after commit. Monitor worker DLQ and SNS delivery DLQ separately. Replays must not repeat credit settlement, notifications or business actions.

### Activity behavior — explicit user requirement
- Exactly one primary activity per email or outbound WhatsApp message per associated lead (unless configured significant event creates additional activity). No new activity for each open/click/read by default. User may configure significant events as separate activities; all normalized supported events available to workflow regardless of timeline visibility.
- Primary summary always shows original subject/WhatsApp preview, sender, original sent date, delivery status, counts (email opens/clicks, WhatsApp reads where supported), and **Latest activity: Click at 12:30 AM** (with date when not today, optional link label). Do not replace delivered with clicked. Use actual provider occurrence timestamp, not ingestion time. Preserve original activity and send timestamp. UTC persisted, user timezone displayed.
- `activity_sort_at = max(original_activity_at, latest_eligible_event_at)`; newest event can move yesterday's email above today's call. Update only if incoming occurrence is newer; stable tie-break by event ID/type policy and activity ID. Do not reorder backwards on old event or retry. New activity should rise even when user has profile open. Use existing real-time transport with tenant/record-scoped subscription; send invalidation not sensitive full payload. Coalesce high-volume updates; avoid one DB connection per browser. On reconnect refetch with cursor; deterministic ordering and no duplicated cards. Pause reordering while user is editing an activity if existing UX supports, then refresh safely.
- Example: email sent 8 Dec 10:30, call 8 Dec 18:45, email clicked 9 Dec 00:30. Email card becomes top; original send time unchanged; latest activity text shows Click at 12:30 AM. Late delivery from 8 Dec cannot move it backwards. Clicking card opens modal overlay; expand/collapse event history independently without opening modal.
- Modal tabs: (1) actual historical rendered message/subject/From/To/CC if authorized/Reply-to/sent time, attachments, safe HTML or WhatsApp media/buttons; (2) timestamped event history incl link label/failure reason; (3) restricted technical details (provider, correlation ID, template version, trigger, campaign, credits, latency). Enforce field masking and record scope on all data. Sandbox email HTML in isolated frame with no scripts/forms/popups/top navigation; block remote resources by default or use controlled proxy with safe policy, no tracking pixels or SES tracked URLs. Render non-interactive CTA in preview. Expired content shows explicit unavailable state. Auth content never previewed.
- Real-time notifications reuse CRM framework. Defaults: routine send/delivery/open/click off; configurable significant clicks/first open/first click, failures, bounce, campaign completed/failed, low credits, domain/reputation/tenant pause on for appropriate sender/owner/admin. Dedup per message/event/rule, cooldown, aggregate bulk failures. Respect preferences and record permissions; link notification to lead/modal, campaign or admin settings. Do not notify on scanner click as confirmed human action.

## 11. Consent, preferences and sender governance

CRM-level channel/purpose preference registry with append-only consent proof, source, date, actor, imported evidence and policy version. Separate email marketing and WhatsApp opt-in; consent to one is not consent to another. Tenant-branded preference center with granular categories, optional double opt-in, import/export, audit history. All sends checked before queue and again at dispatch. External list upload requires permission, source/evidence and anti-abuse checks; purchased/scraped lists prohibited. Marketing email has visible unsubscribe and RFC 8058 List-Unsubscribe HTTPS + List-Unsubscribe-Post headers when applicable, compliant DKIM signing. Do not make login necessary. Respect opt-out promptly; no workflow can bypass it. Transactional/auth allowed only for actual legitimate purpose, and hard bounce/complaint suppression still applied according to safety policy. Separate opt-out from deliverability suppression; re-consent does not silently clear hard bounce. Provider suppression reconciled without exposing cross-tenant addresses. Global suppression scope limited to appropriate safety reason; no sharing tenant marketing preferences across tenants.

Reputation defaults (proposed, configurable): bounce warning 2%, restrict 3%, pause 5%; complaint warning .03%, restrict .05%, pause .1%, using documented rolling windows and minimum denominator, plus burst safety checks. Provider-enforced policies override local thresholds. These are internal targets, not guaranteed AWS limits. Account-level shared IP risk remains despite native tenants. Add gradual warm-up, per-tenant/channel/sender daily and rolling caps, shared account headroom, abuse review, emergency pause and manual remediation. Pause cannot be bypassed via alternative sender, connector, or channel fallback. Keep opt-out and safety features unlicensed. Review applicable local privacy/marketing law and provider policy before production; this document is not a legal determination.

Approval policies reuse existing approval engine: category, role/team, template, recipient count, campaign budget; optional multi-level and approved-template exemptions. Default disabled except platform controls. Approved immutable version includes audience definition/snapshot policy, template versions, sender/routing, schedule, budget; material change invalidates approval. Revalidate dynamic audience against approved cap at execution. Approval doesn't bypass provider template approval, consent or entitlements. Audit actor, timestamps, reasons, revisions and cancellation.

## 12. WhatsApp — connector platform and Meta Direct runbook

WhatsApp initially customer-owned. Central CRM-managed accounts/credits future only, dependent on Meta/provider commercial eligibility. All connectors implement explicit capabilities (`sendTemplate`, `sendFreeform`, `receiveInbound`, `deliveryStatus`, `readStatus`, `listTemplates`, `submitTemplate`, `templateStatus`, `media`, `flowTrigger`, `handover`, `usage`, `reconcile`). Disabled capability hidden/blocked, unsupported status displayed as unavailable. Do not promise read, inbound or template management where provider doesn't expose it. Provider ownership and sender phone ID immutable for historical messages. Normalize phone to E.164 using validated country context; preserve original input. Keep conversation keyed by tenant + sender number + remote contact; don't change sender during active conversation.

### Meta Direct setup (customer account; validate current Graph version and permissions)
1. Customer creates/uses Meta Business Portfolio, WABA and registered WhatsApp Business number. Complete business verification, display name, phone registration, payment setup and applicable provider migration/coexistence steps as required. Never remove an existing WhatsApp number from another provider until approved migration plan; coexistence eligibility is not universal.
2. Create Meta developer Business app with WhatsApp product; configure test number and test recipients. For platform onboarding multiple independent businesses, use Meta-supported Embedded Signup / Tech Provider path with required business verification, app review, advanced access and customer consent. Do not rely on copying personal temporary tokens for production. Customer-owned manual onboarding may use appropriately scoped system-user tokens/roles if supported. Verify ownership and scopes `whatsapp_business_messaging`, `whatsapp_business_management`, `business_management` only as required. Record WABA ID, phone number ID, business ID, app ID, supported Graph version, encrypted credential ref, capability/health status. Use official customer authorization flow; never collect customer passwords.
3. Configure public HTTPS callback through Caddy, e.g. `/api/communications/webhooks/meta/<opaque-connection-or-app-id>`. GET challenge verifies configured random verify token and returns hub.challenge only when valid. POST verify `X-Hub-Signature-256` HMAC-SHA256 of raw request body using app secret and timing-safe comparison before parsing. Validate WABA/phone ID against known connection; reject unknown scope. Subscribe appropriate `messages`, template status/quality, account/phone updates as available; subscribe app to customer WABA via authorized API. Do not assume one app per tenant; route by signed payload IDs and registry.
4. Persist verified webhook into durable inbox before 2xx; enforce body/rate limits and replay dedupe. Process `messages` inbound and `statuses` sent/delivered/read/failed where available; correlate `wamid` scoped by connector. Capture pricing/category data only when returned; use versioned estimated price table otherwise. Store errors normalized and original provider code. Inbound updates last customer message and service window (normally 24 hours from latest inbound); outside window require approved eligible template, within window freeform permitted subject to provider policy and mode. Inbound capture can be required for window even outbound-only without exposing content; if no reliable window information, require template-only sends. Never infer open window from outbound delivery/read.
5. Sync templates from WABA via `GET /<WABA_ID>/message_templates` with pagination; submit supported templates via `POST /<WABA_ID>/message_templates`; preserve category, language, components, sample parameters, external ID, external status/quality/rejection, internal approval and version. Provider may recategorize; update pricing/policy. No send until current approved binding valid. Template edits may require resubmission. Support media headers, CTA, quick replies and authentication constraints per current provider capability. Sync periodically and on webhooks; stale or unavailable status requires refresh before dispatch under policy.
6. Send using `POST https://graph.facebook.com/<PINNED_VERSION>/<PHONE_NUMBER_ID>/messages` with Bearer credential, `messaging_product: whatsapp`, recipient and template/freeform payload. Use approved template name/language and ordered component parameters. Example:

```json
{
  "messaging_product": "whatsapp",
  "to": "<normalized-number-in-provider-format>",
  "type": "template",
  "template": {
    "name": "application_reminder",
    "language": {"code": "en"},
    "components": [{"type": "body", "parameters": [{"type": "text", "text": "Arjun"}]}]
  }
}
```

Capture returned message ID and optional business opaque callback correlation if supported by pinned version. Upload media via official endpoint or provider-supported secure link; download incoming media via authenticated provider request, validate type/size, scan malware, store via CRM object storage. Signed URLs with adequate retrieval TTL; no public PII. Do not store auth secrets or access tokens in media URLs/logs. Track rate limits, quality, template pause, phone/account restrictions and token expiry; block sends when unauthorized. Test inbound, outbound, status, window boundary, templates, media and reconnect using customer test assets before enabling.

### Engati connector runbook
1. Tenant supplies existing Engati account entitlement, customer ID, bot key, API credential, sender mapping and approved templates. Confirm API access with Engati; API trigger may require enterprise entitlement. Obtain current API documentation and actual sample request/response from customer portal (Generate API for WhatsApp Templates). Never use sample credentials in documentation. Encrypt real credential and verify scope.
2. Implement separate actions: send template via documented `POST https://api.engati.ai/whatsapp-api/v1.0/customer/<CID>/bot/<BOT_KEY>/template`; trigger flow via documented `POST https://api.engati.ai/bot-api/v2.0/customer/<CID>/bot/<BOT_KEY>/flow/<FLOW_KEY>`. Basic authorization uses exact Engati-provided format, do not assume standard base64 username/password. Template payload maps phone, template name, namespace if required, language, header/body/button parameters. For flow, map `user.channel=whatsapp`, `user.phone_no` and allowed attributes. Test from portal-generated sample and record provider message or job ID.
3. Prefer CRM-managed per-recipient sending for accurate audit and credits; provider broadcast APIs only if recipient-level status/correlation and eligibility are proven. A flow acceptance is not proof that a WhatsApp message was sent. Maintain `FLOW_TRIGGER_ACCEPTED` separate from message delivery. Engati templates/manual mapping and conversations API where customer plan supports. Validate API response contracts, template list/create/status support, per-recipient delivery/read/inbound webhook availability, authenticity, rate limits, media handling, chatbot ownership/handover and reconciliation with actual customer account. No unverified webhook event claims. Where no delivery event API, show accepted/unknown, not delivered/read. Where history polling is supported, treat as delayed data with timestamp/source and dedupe; not real-time webhook.
4. For inbound tracking or full inbox require proven inbound message access and freeform send/agent ownership controls. If Engati chatbot or external inbox remains primary, default to outbound/inbound tracking modes; do not allow CRM agent reply until provider supports safe handover and duplicate reply prevention. Escalate missing capabilities to Engati support and log release blocker. Customer pays Engati/Meta directly.

### Generic WhatsApp connector
Super Admin creates versioned, reusable connector definitions for official WhatsApp providers; Tenant Admin instantiates with encrypted credentials. No arbitrary code or browser automation. Define allowed endpoint base host, HTTPS methods, auth type (Bearer, API key, Basic, OAuth2 if supported), static headers, query mapping, JSON body template, allowlisted CRM variable bindings, response ID/status/error extraction, success rule, retry classification, rate limit, webhook authentication and field/event maps. Safe declarative JSONPath subset only (no eval, scripts or executable expressions). Separate optional endpoints for template sync/submit/status, media, usage/reconciliation and freeform messages. Test using designated test recipient, mocked sample responses and signed webhook fixtures; verify actual capability before enabling. Version config immutably and audit edits.

Protect against SSRF and credential exfiltration: allowlist public HTTPS hostnames vetted by Super Admin; resolve DNS and reject private, loopback, link-local, reserved and metadata addresses (IPv4/IPv6), enforce egress proxy/firewall and connect to validated resolved endpoint while preserving TLS hostname verification. Block redirects or revalidate each hop, no user-configured Host/header injection, no arbitrary URL variables, enforce timeouts, response/body size and concurrency limits. Never forward secrets to different host or expose raw headers in UI. Webhook endpoint must have signature/shared-secret/mTLS validation supported by provider; unauthenticated events not trusted. Generic provider must be an official authorized WhatsApp API, not unofficial QR session scraping. If status correlation unavailable, disable unsupported UI/automation.

## 13. WhatsApp conversations and template UX

Three modes per connection, limited by tenant entitlements and actual connector capabilities: outbound only (no CRM conversation content; track available delivery statuses); inbound tracking (record replies in timeline and trigger workflows, external app handles response); two-way inbox (shared inbox, agent reply, assignment and handover if supported). For unknown inbound sender, apply tenant policy (unmatched recipient record, optional lead creation with configured defaults, never indiscriminate lead creation). Multiple matching leads require resolution or explicit owner policy; don't leak/attach to wrong record. Conversation includes assigned agent/team, state open/pending/resolved, assignment history, unread counts, internal notes, message history, media, reply context and service-window expiry. Search/filter by sender, owner, team, stage/status. Use optimistic locking and agent assignment checks to avoid simultaneous conflicting replies; chatbot handover must be explicit provider-backed state, no promise of coordination without support. Enforce service-window rules server-side for every send. Read receipts depend on provider/user settings. Buttons/replies normalized; URL clicks not generally available as native WhatsApp events, only tracked through compliant own landing links or provider signals. No misleading cross-channel comparison.

Common template catalogue with distinct WhatsApp builder: name, language, marketing/utility/authentication, header/body/footer, placeholders, sample values, buttons, media, variable mapping and phone preview. Separate internal vs external approval. Store immutable sent component snapshot, not current provider template. Provider changes update bindings/status; paused/rejected versions block sends. Manual mappings require admin confirmation, test send and periodic status verification; do not treat arbitrary text as approved template. Version and clone. Render only authorized CRM fields; never send confidential fields via unauthorized external provider.

## 14. Campaigns, audiences and routing

Shared campaign engine handles one-time/recurring single-channel or multi-channel execution. Existing workflow engine handles multi-step journeys, wait/branch/stop conditions and conversion-based nurturing; no duplicate journey builder. Audience sources: existing lead/opportunity/custom entity selection, saved static/dynamic segments and existing CRM filter AST, manual recipients, CSV and authorized APIs. No new Contacts/Companies business modules. External recipient lightweight registry with tenant-scoped matching and dedupe; external sending and auto lead creation disabled by default. Import validates schema, formats, source/consent, matches, ambiguous duplicates and permissions; display counts/reasons, downloadable safe report (CSV formula injection protection). Never use inaccessible fields to segment or personalize. Normalize emails conservatively (domain case-insensitive; do not strip plus/dots or assume local case rules universally); normalize WhatsApp numbers to E.164. Deduplicate per run/channel/recipient, allow explicit variant/channel strategy. Link external history when later verified lead match; no automatic cross-tenant or ambiguous merge.

Campaign state: DRAFT → VALIDATING → PENDING_APPROVAL (if required) → APPROVED → SCHEDULED → RUNNING → COMPLETED/PARTIAL/FAILED; PAUSED/CANCELLED/REJECTED transitions explicit. One run per scheduled occurrence with unique idempotency key. Snapshot or dynamic audience policy chosen at approval; recurring re-evaluates filters and consent each run. Timezone-aware scheduling, missed-run/catchup policy (default do not send stale campaigns), budget cap and recipient cap, dry run and estimated cost, preview variable samples. Freeze immutable template/version/routing and approved content; at execution exclude newly suppressed/ineligible/unauthorized recipients and record reason. Expand large audiences in bounded chunks with backpressure and fair tenant scheduling; do not load all recipients into memory or open unbounded jobs. Pause/cancel stops pending dispatch and reservation, not accepted messages. Monitor provider quota and alert on stalled jobs. A/B tests assign stable randomized recipient buckets, same eligibility, predeclared metric/window, no false claim of statistical significance; sender variants still permitted. Resend to eligible apparent non-openers/non-clickers only with explicit frequency checks and caveat about tracking uncertainty.

Routing: explicitly selected authorized sender wins; otherwise ordered tenant routing rules (business unit, lead attributes, owner, category, workflow/campaign, channel), then permitted configured default. No rule = block with actionable error. Shared/individual verified email sender, multiple Meta/Engati/generic connections and phone numbers. Conditional selection supports email only, WhatsApp only, all eligible, preferred channel, rules and estimated-cost optimization. Compare only known comparable costs and supported capabilities; unknown prices must not be treated as free. Fallback only on confirmed failure with explicit allowed fallback route, independent consent, budget, frequency, sender permissions and safe provider status. Never fallback after uncertain acceptance, no read/open, or platform abuse suspension. WhatsApp conversation sender continuity mandatory. Prevent same phone configured through conflicting providers without explicit documented coexistence. Store chosen rule/version, reason, sender/connection, cost estimate, attempted alternatives and execution result. Reuse CRM condition builder and existing approvals.

## 15. Billing, usage and cost control

Super Admin selects prepaid, postpaid or subscription-included quota + optional overage; customer-owned provider usage counted without provider-credit deduction. Platform authentication/system messages nonbillable to tenant but metered as actual platform cost. Price config effective-dated, currency explicit, decimal/minor units (not JS float); tax/invoice through existing billing module. Manual credit add/deduct with reason and actor; immutable ledger, configurable expiry, quota reset timezone and carryover rules; low balance warnings, hard caps. Suggested consumption order: included quota first, then prepaid buckets oldest expiry first, then postpaid if explicitly authorized; no unauthorized negative balance. Reserve atomically at enqueue or run chunk, check limits at dispatch, capture exactly once at accepted recipient, release on known pre-acceptance rejection/cancellation, hold on ambiguous acceptance pending reconciliation. Bounces after SES acceptance billable under proposed commercial rule; internal retries/opens/clicks not additional units. Each To/CC/BCC recipient one credit; provider invoice may differ due to attachments and events. Reconcile usage/ledger/provider acceptance daily, immutable adjustment entries for corrections, don't rewrite history. Included quota refresh doesn't erase reserved liabilities. Failed delivery refund policy configurable with explicit platform approval; default none after acceptance. Postpaid customer cap/credit hold and monthly reconciliation; manual settlement initially, no payment gateway requirement unless existing billing integration supports it.

### Suggested price assumptions — not approved tariffs

AWS SES à la carte base $0.10/1,000 outgoing email recipients; native tenant management $0.005/1,000 + $0.005/tenant/month under published à la carte terms; check account's actual pricing plan and inclusions. Data charges, SNS/SQS, storage/egress, monitoring, taxes, exchange rates and VPS resources additional. Use planning FX ₹90/USD, not live rate. Base with tenant usage ~₹9.45/1,000, before fixed tenant fee. Planning variable allowance ₹11/1,000 for light email events, excluding attachments and taxes; validate against actual AWS bills. No dedicated IP or VDM initially. New plan options and included allowances may differ; review AWS pricing page before launch.

| Monthly volume | Base + tenant usage at ₹90/USD | Illustrative variable budget |
|---:|---:|---:|
| 10,000 | ₹94.50 | ₹110 |
| 100,000 | ₹945 | ₹1,100 |
| 500,000 | ₹4,725 | ₹5,500 |
| 1,000,000 | ₹9,450 | ₹11,000 |

At 100,000 emails + 10 tenants, base + tenant usage + tenant fixed fees ≈ ₹949.50 before other services, assuming published à la carte rate. Five events/email means 500,000 events; SNS publish, SQS receive/delete/visibility requests, retries, payload-size units and free allowances determine actual cost. Estimate from real metering, not fixed per-event promise. A 5 MB attachment to 100,000 recipients ≈ 500 GB before encoding; budget attachment data at applicable AWS rate and use secure links when appropriate. Additional VPS cost initially zero only if existing host has measured capacity; include incremental CPU/memory/disk, backups, maintenance and engineering in margin. AWS Budgets alerts not hard cap.

| Proposed prepaid pack | Price | Unit price | Estimated variable cost |
|---:|---:|---:|---:|
| 5,000 | ₹250 | ₹0.05 | ₹55 |
| 10,000 | ₹500 | ₹0.05 | ₹110 |
| 25,000 | ₹1,125 | ₹0.045 | ₹275 |
| 50,000 | ₹2,000 | ₹0.04 | ₹550 |
| 100,000 | ₹3,500 | ₹0.035 | ₹1,100 |
| 500,000 | ₹15,000 | ₹0.03 | ₹5,500 |
| 1,000,000 | ₹25,000 | ₹0.025 | ₹11,000 |

These are proposal defaults only; no hardcoded tariff or mandatory expiry. Suggested setup fee ₹499–999, module fee ₹299–499/month if commercially desired, configurable 12-month validity. BYO SES and WhatsApp: platform/module/connector/inbox/agent fees if configured; provider pays directly by customer. WhatsApp cost varies by country, category, provider and current Meta rules, including free eligible traffic; store versioned rate card, original currency, actual category, effective date and estimated/actual confidence. Do not debit managed WhatsApp credits now. Future managed account support requires commercial and compliance review. Provider invoice imports reconciled at account level; allocate shared costs transparently and label estimates. Margin = revenue less variable and allocated costs; do not claim gross margin as net profit.

## 16. Reports, dashboards and analytics contracts

Reuse existing reporting dataset registry, filter permissions, dashboards, scheduled reports, exports and alerts. Separate raw events, current message projection, daily/hourly rollups. Incremental aggregates with idempotent event processing and reconciliation/backfill jobs. Make metric freshness, time zone, attribution method and denominator visible. Raw events restricted; don't expose secrets, tracking tokens, recipient addresses or cross-tenant data in reports without permission. Use dimensions tenant, business unit/team, sender/lead owner/initiator, channel/category, template/version, campaign/run/variant, workflow/action, lead source/stage/custom fields, opportunity pipeline/product, connection/provider/account/region/domain/number/config set, time and billing model. Snapshot historical attribution dimensions where appropriate to avoid changing past counts when lead owner changes; allow current dimension separately. Report empty data as no data, unsupported metrics as N/A.

| Metric | Definition |
|---|---|
| Queued / blocked | Distinct intents in respective state; reason breakdown |
| Sent/accepted | Distinct recipient deliveries accepted by provider, not attempted requests |
| Delivered | Distinct recipients with provider-confirmed delivery |
| Delivery rate | Delivered / accepted in defined send cohort, pending separately |
| Bounce / complaint rate | Distinct relevant failures / accepted cohort; provider reputation metric separately labeled |
| Unique opens/clicks | Distinct delivered email recipient-message pairs with event; total raw deduped events separately |
| Open/click rate | Unique / delivered eligible tracked email cohort; show unknown/scanner caveat |
| WhatsApp read rate | Distinct read / delivered in supported cohort; unavailable not zero |
| Inbound reply rate | Distinct eligible recipient conversations with reply in attribution window / contacted recipients; no inbound email metric |
| Link analytics | Link label/sanitized URL, unique/total events; exclude token values |
| Conversion attribution | Configurable last eligible touch or other documented model + lookback, dedupe conversion ID, only authorized outcomes; not causal lift |
| Financial | Credits reserved/captured/released/expired, billable recipients, actual/estimated costs, revenue, contribution, unallocated cost |
| Latency / operations | Queue wait, acceptance time, delivery latency, event lag, error reason, retry/DLQ counts |
| Inbox | First agent response, resolution time, unread, handover, assignment, per-agent/team metrics with working-hours definition |

Default attribution proposal: last eligible communication click/reply within 7 days before recorded lead/opportunity conversion; configurable window/model, delivery alone or open only if explicit policy and caveat. Track distinct business conversion IDs and attributable value (currency). Preserve unmatched/unknown outcome; no causal claims. Dashboard Super Admin: account/tenant reputation, spend, revenue, quotas, pauses, provider health, event lag; Tenant Admin: credits, domains/numbers, campaign funnel, template/user/workflow reports; CRM user: permitted own/team lead engagement. Show delivery, open/click, read as separate denominators rather than misleading nested funnel.

## 17. Storage, privacy and lifecycle

Use existing CRM file abstraction; implement S3-compatible adapter if absent. Private tenant namespaces, encryption at rest/in transit, object keys not guessable authorization mechanism, short-lived signed access with tenant/record permission, malware scanning and quarantine, MIME validation and filename sanitization, checksum-based dedupe only within same tenant/security scope. Reuse existing CRM file IDs; maintain references and retention legal hold checks before deletion. Campaign public assets use deliberately public non-sensitive immutable CDN objects or safe provider-accessible URLs with appropriate TTL; private attachments never public by default. Restrict object credentials to needed buckets/prefixes, no broad S3 account access. Preview strips active content and tracking; inbound WhatsApp media stored with consent/retention policy. Do not store raw OTP, reset tokens, provider secrets, raw sensitive URLs in logs or archives. Redact event payloads before storage. Data exports/deletion honor tenant isolation, existing legal retention and account offboarding; keep financial/compliance evidence only as required and minimized.

Proposed defaults configurable within platform bounds: active raw events 90 days; archive raw events 1 year; rendered email content/attachments 1 year; summary/rollups until tenant deletion or retention limit; template versions while referenced; billing and consent according to applicable requirements; sensitive auth payload never retained in communication logs. Max individual file 5 MB, combined 10 MB initially; enforce provider MIME limits including encoding overhead. Per-tenant storage quota and cost metering; large brochure link rather than attachment. Retention job marks expired, archives securely then deletes after verification, tests restore and audit. Never delete referenced shared assets inadvertently. If history expired, modal shows unavailable reason, not reconstructed content. Object storage migration is release dependency for archive/media scale; do not silently store unbounded files on VPS.

## 18. Navigation and UI requirements

Communications parent: Overview, Email history, WhatsApp history, unified campaigns, Templates (channel filter), Audience segments, Suppression lists, WhatsApp Inbox when enabled. Settings → Communications: connections, verified domains, senders, routing, tracking, consent categories, approvals, notification rules, sending limits, retention. Billing/Usage, Reports, Workflows and Audit remain existing modules with communication integrations. Super Admin: account config, tenant entitlement/limits, system templates, pricing/credits, connector definitions, reputation/pause, infrastructure health/reconcile, cost/profitability. Hide unavailable feature navigation but enforce server guards. Do not show nonfunctional future-channel placeholders unless consistent with existing product UX. Preserve Material Design 3-inspired compact UI and actual existing component primitives; consistent dialogs, table filters, empty/error/loading states, accessibility and keyboard focus. Responsive desktop/mobile layout; modal accessible role, focus trap, Esc, restore focus. Reuse existing sidebar module registry. Show connector capabilities, status and test actions; no raw credentials. Tenant Admin DNS wizard displays exact records, copy, verification progress, error/remediation; onboarding test must prove event route. Template preview and send test permissions. Campaign summary includes audience validation counts, channel allocation, cost assumptions, approvals, schedule and pause/cancel. Inbox mode capability-based, real-time unread and assignment. Use current UI components, not a new design system.

## 19. Docker deployment and operations runbook

Proposed separate communication service container, optional separately scaled worker containers from same image. No new VPS now. Inspect actual Compose project/service names and networking before editing. Add resource limits, health/readiness, restart policy, graceful shutdown and independent release target. Existing CRM uses Caddy; keep website routing unchanged. No publicly exposed DB, Redis, internal service or debug ports. Caddy routes only necessary public webhook paths; existing CRM API proxies other authorized requests. TLS, body limit, timeout, request-rate controls and raw-body signature preservation. SQS needs outbound HTTPS only. Use Docker secrets or protected host files; Docker Compose local secrets are mounted files, not a complete managed secret vault; ensure permissions/encryption/rotation. Secrets never in image layers or committed env files. Example fragment, adapt networks and existing volume names:

```yaml
services:
  communications:
    build:
      context: .
      dockerfile: apps/communications/Dockerfile
    restart: unless-stopped
    init: true
    env_file: .env.communications # non-secret configuration only
    secrets:
      - comm_runtime_credentials
    networks: [crm_internal]
    expose: ['8080']
    mem_limit: 512m # initial test value, adjust by load test
    cpus: 0.75
    stop_grace_period: 60s
    healthcheck:
      test: ['CMD', 'node', '/app/healthcheck.js']
      interval: 30s
      timeout: 5s
      retries: 3
secrets:
  comm_runtime_credentials:
    file: /secure/unnatify/comm-runtime-credentials
# crm_internal must refer to actual existing private network.
```

Example non-secret environment: `NODE_ENV`, `COMM_ENV`, `PORT`, `AWS_REGION`, `SES_EVENTS_TOPIC_ARN`, `SES_EVENTS_QUEUE_URL`, `SES_RESOURCE_PREFIX`, `COMM_QUEUE_PREFIX`, `COMM_WORKER_CONCURRENCY`, `COMM_AUTH_RESERVED_RATE`, `COMM_MAX_ATTACHMENT_BYTES`, `CRM_INTERNAL_BASE_URL`, `PUBLIC_WEBHOOK_BASE_URL`, `OBJECT_STORAGE_MODE`, `LOG_LEVEL`. Secret references for DB role/password, Redis auth, internal service identity/signing key, AWS credentials/role config, encryption master key and per-tenant Meta/Engati/generic credentials. Validate env on boot, don't print secrets. Store encrypted per-tenant credentials envelope encryption with versioned key, rotation and access audit; separate secret key from DB backup. Prefer short-lived signed service tokens with audience, expiry, scope and replay guard or mTLS. Prevent browser spoofing tenant context. Dedicated DB connection pool bounded relative to PostgreSQL capacity; reserve core CRM connection headroom. Worker heartbeat, liveness checks independent of temporary provider outage, readiness requires dependencies. Structured logs with opaque tenant/message/trace IDs, redacted payload, error classification. Monitor CPU/RAM/disk, DB query latency/locks/connections, Redis memory/evictions, queue age, event lag, sending rate, provider throttles, unknown acceptance, DLQs, suppression, budgets and tenant pauses. Run backup/restore incl object storage, config and encryption keys; Redis recovery from durable outbox. Proposed RPO 24h for backups and RTO 4h initially, improve per SLA; actual performance untested. Single VPS remains shared failure domain, not high availability. Scale worker independently or move to new VPS when measured resource saturation, not arbitrary mail count.

Release sequence: clean install and typecheck/lint/test → build immutable tagged image → staging migration dry run and restore test → additive production migration with backup → start communications container dark/disabled → health check and controlled event test → enable internal canary → monitor → enable tenant features gradually. Keep prior image and compatible schema for rollback; do not destructively down-migrate accepted messages/ledger. Pause worker dispatch, drain/retain SQS, rollback container and flags, reconcile accepted/unknown sends; never resend accepted messages automatically. Use actual Compose commands after inspection; targeted `docker compose up -d --no-deps communications` only if exact service verified. Do not restart unrelated CRM/website or change existing production DNS inadvertently. Incident playbooks: account suspension (pause tenant business, contact AWS, preserve platform authentication if possible within same SES, no bypass); compromised token (revoke, rotate, audit, pause sender); DLQ (inspect redacted payload, fix parser, replay idempotent); queue backlog (pause campaigns, protect auth quota); storage full (pause bulk, archive safely); provider unknown acceptance (hold, reconcile, manual decision).

## 20. Implementation phases and release gates

| Phase | Scope | Exit evidence |
|---|---|---|
| P0 | Repository preflight, auth/RLS/entitlement audit fixes, reproducible build, storage dependency, capacity baseline | Current commit map, passing security/build tests, staging backup restore |
| P1 | Independent service, durable intent/outbox, SES central setup, authentication/system templates, send/event pipeline, migration | Controlled OTP/reset/invite and simulator tests; SES production access before external send |
| P2 | Automated SES tenants/domains/config sets, sender RBAC, individual/bulk/workflow, historical modal, real-time timeline, consent, billing ledger, basic reports | Two-tenant isolation, DNS and events end-to-end, prepaid/postpaid/quota correctness |
| P3 | Full email campaign management, scheduling/A-B, drag/drop, approvals, reputation, analytics/attribution, external recipients, BYO SES | Campaign load, provider policies, cross-account role and billing tests |
| P4 | Common WhatsApp adapters; Meta Direct + Engati outbound, generic connector, template lifecycle, routing and metering | Actual test accounts, provider capabilities verified; unavailable features blocked |
| P5 | WhatsApp inbound tracking/two-way inbox, handover where supported, multi-channel campaigns/fallback, unified analytics | Inbound signature/dedupe/window/inbox tests, cross-channel consent and fallback tests |
| P6 | Harden operations, full acceptance, performance/recovery, production rollout | Evidence matrix and signoff; no outstanding P0/P1 release blockers |

Phases are ordering proposals, not user-approved delivery dates. Full requirements not waived by phased release. No managed WhatsApp provider billing or email inbound in current scope. No SMS/voice build. Provider-specific unavailable capabilities remain explicitly disabled until verified.

## 21. Acceptance tests / definition of done

Each requirement D01–D23 maps to implementation paths, migration, automated test IDs, staging evidence, owner and status. Test actual integrations with controlled test accounts, not mocks alone. Test database isolation on real PostgreSQL under concurrent requests and workers. Minimum acceptance matrix:

| ID | Scenario | Pass criterion |
|---|---|---|
| T01 | Cross-tenant access via API, worker, event, export, signed file and realtime | No record/field leakage; tenant context enforced, forged IDs denied |
| T02 | Entitlement disabled after enqueue / expired trial | Pending business sends held/cancelled, platform auth unaffected where allowed |
| T03 | Auth OTP/reset/invite expiry, priority, rate limit | Correct one-time flow; no secrets in logs, no tracking, campaign cannot starve reserved auth capacity |
| T04 | SES tenant provisioning repeated or interrupted | No duplicate resources; correct identity/association ownership and safe reconciliation |
| T05 | DNS pending, DKIM failure, wrong domain, verified sender | Block until verified; authorized sender only; SPF/DKIM/DMARC alignment tested |
| T06 | SES event destination, simulator success/bounce/complaint | SQS receipt → durable normalized event → correct status, suppression (test-safe), metrics |
| T07 | Duplicate SQS deliveries, repeated opens and out-of-order timestamps | True repeats counted, transport duplicates not; latest-event sort monotonic; no duplicate billing |
| T08 | Acceptance timeout after send and crash before DB commit | UNKNOWN_ACCEPTANCE holds reservation, reconciles via tags/events, no blind duplicate/fallback |
| T09 | Yesterday's email clicked after newer call | Email moves to top in live lead view; summary latest event/date; original send unchanged |
| T10 | Click activity card / expand event history | Modal shows actual sent personalized version safely; nested history independent; preview generates no tracking |
| T11 | Multiple users/roles/shared sender/individual From | Only authorized From and record data; unauthorized impersonation denied |
| T12 | Consent opt-out while scheduled / RFC8058 / hard bounce | Eligibility rechecked before dispatch; opt-out idempotent; scanner GET no accidental unsubscribe; complaint suppression enforced |
| T13 | Prepaid concurrent send, quota expiry, postpaid cap, BYO | Atomic reservation/capture/release; no overdraft or double charge; BYO no provider credits |
| T14 | Campaign pause/cancel/reapproval/recurring | Only pending sends stopped; changed content invalidates approval; occurrence dedupe; missed run policy respected |
| T15 | Audience CSV duplicates/invalid/ambiguous, external→lead | Correct dedupe and consent, no unwanted lead or wrong history linkage; report counts reconcile |
| T16 | Meta template sync/create/status and approved send | External/internal statuses separate; actual approved binding and correct language/component mapping |
| T17 | Meta webhook valid/invalid signature, replay, wrong WABA | Durable authenticated events only, correct tenant mapping and dedupe |
| T18 | WhatsApp inbound modes and 24-hour window | Correct capture permissions; freeform blocked outside valid window; template eligible; sender continuity |
| T19 | Engati plan and flow trigger / template send | Verified API contract, acceptance vs delivery distinct; unsupported events not fabricated |
| T20 | Generic connector SSRF, redirects, DNS rebinding, auth | Private endpoints blocked; no credential leaks or arbitrary execution; valid signed webhook maps correctly |
| T21 | Routing/fallback after confirmed vs uncertain failure | Only permitted confirmed failure fallback; independent channel consent/budget/frequency; no bypass |
| T22 | Inbox agent assignment/handover/media | Permissions, concurrent reply control, correct unread, scanned media; unsupported handover disabled |
| T23 | Reporting reconciliation and attribution | Counts reconcile to events/ledger, estimates labeled, no causal claims, tenant access enforced |
| T24 | Storage quotas, expiration, signed URLs, malware | Safe files only; expired content explicit; no cross-tenant access or orphan deletion |
| T25 | Worker restart/Redis loss/DB outage/SQS DLQ and replay | Durable recovery, no lost acknowledged events or duplicate side effects |
| T26 | Tenant suspend and emergency account pause | Pending sends stop; no routing bypass; audit and appropriate alerts |
| T27 | Real-time reconnect and notification dedupe | Correct scoped updates, stable ordering, no connection exhaustion or spam notifications |
| T28 | Load and fairness | Core CRM latency/error rates remain within agreed baseline tolerances while large campaign runs; auth queue protected; no unbounded memory/DB connections |
| T29 | Rollback and restore | Prior compatible image restored, pending/accepted state preserved, no accidental website restart |
| T30 | Super Admin licensing and pricing changes | Backend guards and limits effective; historical price unchanged; all safety controls mandatory |

Performance targets proposed for staging (adjust after capacity baseline): p95 individual send-intent API <500ms excluding provider send; normal-load p95 event-to-UI <10s after event ingested, not provider occurrence; p95 auth queue wait <2s under agreed quota; no more than 10% regression in representative CRM p95 latency under agreed campaign load. Test at actual traffic forecast plus burst; no promised throughput without quota and VPS measurement. Security tests include access token lifecycle, credential rotation, CSRF where applicable, XSS in template preview, field masking, webhook replay, SSRF, malicious CSV/files and secrets scanning. Accessibility keyboard/modal/focus/mobile. Document all failures and unresolved provider dependencies; release only after risk signoff. No production deployment authorized by this spec.

## 22. Remaining verification and decisions not explicitly fixed

- Current repository/deployed version, exact existing schema and service paths, actual object storage implementation, VPS capacity, current AWS account/region/plan/quota, real CRM and tenant domains: unknown until inspected. Proposed Mumbai region and resource names are recommendations, not final production values.
- Engati account/API plan, per-message webhook correlation, inbound access, template lifecycle and human handover must be tested with actual tenant credentials; no assumption of parity with Meta. Meta multi-business app approval and Embedded Signup eligibility need validation. Provider features and prices change; pin supported API versions and recheck at release.
- Pricing tiers, credit expiry, notification thresholds, frequency limits, attribution window, retention periods, performance targets, default approvals and resource limits are configurable suggestions, not new hardcoded product decisions. Actual privacy, consent and retention obligations depend on markets/customers. No actual AWS resources created, source code edited or provider access tested for this document.
- Prior discussion allowed optional customer-owned SES; implemented after central account as planned. Prior choice of SES only means final email architecture has no Zoho fallback; migration rollback is temporary release safety only. All WhatsApp accounts customer-owned now, managed billing future design only.

## 23. Official implementation references

Checked documentation sources on 9 December 2026; use current versions at implementation and verify exact regional feature/permission support.

- AWS SES pricing: https://aws.amazon.com/ses/pricing/
- AWS SES onboarding: https://docs.aws.amazon.com/ses/latest/dg/getting-started-sending.html
- Production access: https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html
- Regional endpoints and quotas: https://docs.aws.amazon.com/general/latest/gr/ses.html
- SES quotas: https://docs.aws.amazon.com/ses/latest/dg/quotas.html
- Native tenants: https://docs.aws.amazon.com/ses/latest/dg/tenants.html
- CreateTenant: https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_CreateTenant.html
- Resource associations: https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_CreateTenantResourceAssociation.html
- SESv2 SendEmail: https://docs.aws.amazon.com/ses/latest/APIReference-V2/API_SendEmail.html
- SES IAM action/resource reference: https://docs.aws.amazon.com/service-authorization/latest/reference/list_sesv2.html
- SNS event destination: https://docs.aws.amazon.com/ses/latest/dg/event-publishing-add-event-destination-sns.html
- SNS to SQS: https://docs.aws.amazon.com/sns/latest/dg/subscribe-sqs-queue-to-sns-topic.html
- SNS subscription DLQ: https://docs.aws.amazon.com/sns/latest/dg/sns-configure-dead-letter-queue.html
- SES simulator: https://docs.aws.amazon.com/ses/latest/dg/send-an-email-from-console.html
- Meta WhatsApp platform: https://developers.facebook.com/documentation/business-messaging/whatsapp/overview/
- Meta webhooks: https://developers.facebook.com/docs/graph-api/webhooks/getting-started/
- Meta templates: https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/message_templates
- Engati APIs: https://help.engati.ai/engati-apis
- Engati template API generation: https://help.engati.ai/generate-api-for-whatsapp-templates
- Engati flow API: https://help.engati.ai/api-trigger
- Internal baseline: CRM_COMPREHENSIVE_AUDIT.md and CRM_MASTER_REQUIREMENTS_AND_STATUS.md, September 2026.

**End of specification.** Coding agent: begin with preflight and traceability, then implement P1 only after prerequisites; do not interpret this document as authorization to modify production or disregard existing architecture.

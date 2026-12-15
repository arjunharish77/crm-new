# P2 — Section 1: Client domain onboarding (native SES tenants, domains, configuration sets, DNS wizard)

> Plan only (13 December 2026). **Nothing here is built.** Engineering creates no AWS resource, IAM identity, policy change or DNS record and runs no AWS command. Every AWS change below needs the owner's explicit approval first (P2_PLAN §13.1). Start only after the [P2 entry criteria](P2_PLAN.md#3-entry-criteria), or earlier for the reduced slice in [P2_PLAN §6](P2_PLAN.md#6-pulling-domain-setup-forward) if the owner approves Q1. Every developer-day figure is an **estimate**.

## Section summary

- **Model:** one native SES tenant per CRM tenant. Each verified customer domain is an SES domain identity (Easy DKIM 2048-bit, custom MAIL FROM) associated with that SES tenant. Two configuration sets per tenant (`-tx`, `-mkt`) publish events to the existing topic `unnatify-ses-events` and are associated with the same SES tenant.
- **Registry:** CRM tables hold desired and observed state, the exact DNS records and an account-region-domain ownership registry with a platform exception for `unnatify.com`.
- **Provisioning:** a durable job table in the CRM. A provisioner role in the communications service claims jobs over signed routes, makes idempotent SES calls with its own IAM identity, and writes append-only observations to schema `comm`. The CRM projects them.
- **Verification:** durable polling scheduled in SQL, manual "Check now", read-only drift reports, safe audited repairs, no automatic deletion.
- **Wizard:** Settings → Communications → Email domains. Exact records with copy buttons, live advisory DNS checks, SES status, remediation hints. Customers' existing MX, SPF and DMARC are read, never changed.

Requirements: D02, D03, D15, D16 (shell); T04, T05 (tenant part), T06 (tenant configuration sets), T01 (registry and routes).

**What existing users will notice:** nothing until a Super Admin enables "Email domains" for their tenant. Then a new settings page.

**Migrations used:** M2-1 (this section), M2-2 (feature key and action seeds, WP-A).

**Order:** 1.1 → 1.2 → 1.3 → 1.4 → 1.6 → 1.7 → 1.8 → 1.9; 1.5 after 1.4 and approvals A1/A3; 1.10 (owner steps) before any real-AWS run; 1.11 last.

**Pull-forward slice** (P2_PLAN §6): 1.1, 1.2, 1.3, 1.4 without configuration sets, 1.6, 1.7, 1.8 (Tenant Admin wizard and read-only Super Admin list), 1.9, 1.10 (provisioner only).

**Task list**
- P2-1.1 Domain normalization and ownership rules (pure functions)
- P2-1.2 Migration M2-1: registry, jobs, ownership, observations
- P2-1.3 Provisioning jobs and signed claim/report operations
- P2-1.4 Provisioner role and SES steps (tenant, identity, MAIL FROM, association)
- P2-1.5 Tenant configuration sets and event destinations (needs A1, A3)
- P2-1.6 Verification polling, drift report, safe repair, deactivation
- P2-1.7 Domain API and gates
- P2-1.8 DNS wizard and Super Admin infrastructure view
- P2-1.9 Preserving customers' existing DNS policies
- P2-1.10 Owner steps: provisioner IAM identity, secret file, container role
- P2-1.11 Acceptance: repeat/interrupt, real domain round trip

---

## 1. Resource model

| Level | AWS resource (ap-south-1, account 433464105528) | Name | CRM record |
|---|---|---|---|
| Platform (exists) | SES tenant | `unnatify-platform` | Platform exception; never touched by the provisioner |
| Per CRM tenant | SES tenant | `unnatify-prod-tenant-<opaque>` (E2) | `CommunicationSesTenant` |
| Per domain | SES domain identity, Easy DKIM 2048-bit, custom MAIL FROM `bounce.<domain>` | the domain itself | `CommunicationDomain` + `CommunicationDomainOwnership` |
| Per CRM tenant | Configuration sets with event destination `crm-events` → topic `unnatify-ses-events` | `unnatify-prod-tenant-<opaque>-tx`, `unnatify-prod-tenant-<opaque>-mkt` (E3) | `CommunicationConfigurationSet` |
| Per resource | Tenant resource association | identity ↔ SES tenant; configuration set ↔ SES tenant | Observed and verified by listing |

- `<opaque>` is a random 12-character lowercase ID stored in the registry. It is never the CRM tenant ID or slug.
- Names are well under SES's 64-character configuration-set limit (verify the limit for tenant names in the current API reference).
- Every created resource is tagged `Project=Unnatify`, `Environment=prod`, `ManagedBy=communications`, `CrmTenant=<opaque>` where SES supports tags. Tags are checked before any reuse (E4).
- SES-native templates are not used (the CRM renders locally), so no template associations.
- `SendEmail` for a tenant references `TenantName`, the tenant's configuration set and a From on an identity associated with that tenant (WP-J). All referenced resources must be associated with that tenant.

## 2. Accuracy statements (never claim more)

- **SES tenants do not isolate account-level limits.** They give per-tenant sending status, pausing and reputation findings. They do **not** separate the account's sending quota (50,000 per 24 h, 14 per second today), the account's overall reputation, its shared IPs or its enforcement status. If AWS puts the account under review or pauses it, every tenant and platform mail is affected. The CRM's own per-tenant caps, fairness and emergency stop are still required.
- Domain verification proves DNS control of the domain. It does not prove the tenant may send to anyone, so consent, suppression and the ledger (WP-G to WP-I) still gate sending.
- SES verification checks run for a limited period after an identity is created (documented as 72 hours at the time of writing; verify). After that the status becomes failed and verification must be restarted.
- Account quotas for SES tenants and identities exist. Check the current values in Service Quotas before onboarding many customers. They are not assumed here.
- API names, field names and ARN formats below follow the spec §7 inventory and the SES v2 reference as understood today. **Each must be checked against the pinned SDK model and the current Service Authorization Reference before use.**

## 3. Data model (migration M2-1)

All tenant tables: non-null `tenantId`, FORCE RLS with the existing tenant policy, tenant-composite foreign keys, `timestamptz`. The ownership registry is a platform table with explicit scope (no nullable-tenant shortcut).

| Table | Key fields | Constraints |
|---|---|---|
| `CommunicationSesTenant` | `id`, `tenantId`, `awsAccountId`, `region`, `opaqueId`, `sesTenantName`, `sesTenantArn`, `desiredState` (`ACTIVE`/`DEACTIVATED`), `observedState`, `sendingStatus`, `lastReconciledAt` | Unique (`tenantId`, `awsAccountId`, `region`); unique (`awsAccountId`, `region`, `sesTenantName`) |
| `CommunicationDomain` | `id`, `tenantId`, `sesTenantId`, `domain` (A-label, lowercase), `displayDomain` (Unicode), `identityArn`, `dkimStatus`, `dkimRecords` (exact JSON from SES), `mailFromDomain`, `mailFromStatus`, `mailFromBehavior`, `verifiedForSending`, `state` (§7.1), `driftCodes`, `dnsAdvisory` (last advisory lookup), `dmarcObserved`, `nextCheckAt`, `checkAttempts`, `verificationStartedAt`, `verifiedAt`, `createdBy`, `removalRequestedAt` | Unique (`tenantId`, `domain`) while not removed |
| `CommunicationDomainOwnership` (platform) | `awsAccountId`, `region`, `domain`, `scope` (`TENANT`/`PLATFORM`), `tenantId` (required when `TENANT`, null when `PLATFORM`), `domainId`, `exceptionReason`, `createdBy` | Primary key (`awsAccountId`, `region`, `domain`); check that scope and tenant agree. Seeded `PLATFORM` rows: `unnatify.com`, `auth.unnatify.com`, `notify.unnatify.com`, `bounce.auth.unnatify.com`, `bounce.notify.unnatify.com` |
| `CommunicationConfigurationSet` | `id`, `tenantId`, `sesTenantId`, `name`, `profile` (`TX`/`MKT`), `trackingEnabled`, `eventDestinationState`, `associatedAt`, `observedState` | Unique (`awsAccountId`, `region`, `name`) |
| `CommunicationProvisioningJob` | `id`, `tenantId`, `kind`, `targetType`, `targetId`, `step`, `state`, `attempt`, `nextRunAt`, `claimId`, `claimGeneration`, `leaseExpiresAt`, `idempotencyKey`, `lastErrorCode`, `createdBy`, timestamps | Unique (`tenantId`, `idempotencyKey`); partial index on due, unclaimed jobs |
| `comm.provisioning_observation` | `id`, `jobId`, `claimId`, `claimGeneration`, `step`, `operation`, `awsRequestId`, `outcome`, `observed` (redacted JSON: statuses, tokens, ARNs; never credentials), `observedAt` | Append-only (the 0172 triggers and FORCE RLS pattern); `comm_service` INSERT/SELECT only; CRM SELECT |

Ownership registry rules (enforced in SQL by the primary key and in code by P2-1.1):
- One owner per account + region + domain.
- A parent/child overlap with another tenant is refused (if tenant A owns `acme.com`, tenant B cannot claim `mail.acme.com`, and the reverse), unless a Super Admin records an exception with a reason (audited in `PlatformAuditLog`).
- The same tenant may hold a parent and its child.
- Any domain at or under a `PLATFORM` row is refused for tenants.
- Error messages never say which tenant owns a domain.

## 4. Provisioner IAM identity (reserved, not created)

The P1 runbook review reserved a separate provisioner identity for P2. **It does not exist.** Creating it is approval **A2** and depends on decision **Q3**. Recommended Q3(a): one IAM user `unnatify-prod-comm-provision`, no console access, one access key in `/opt/unnatify-secrets/comm/aws_ses_provisioner` (root directory 0700, file 0400, owned by the service uid 10010), read only by the `communications-provisioner` container (Q2), rotated every 90 days like the other keys (P1 Q3).

**Draft policy (placeholders; not validated).** `ACCOUNT` = `433464105528`, `REGION` = `ap-south-1`. Statement `TenantConfigSets` is needed only from P2-1.5 (not in the pull-forward slice). Before creation: validate with IAM Access Analyzer policy validation and the policy simulator, confirm each action name, resource type and condition key in the Service Authorization Reference for `ses:` (SES v2 uses the `ses:` namespace), and confirm whether tag condition keys are supported for these actions. Remove any condition that is not supported rather than relying on it.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "TenantsReadWrite",
      "Effect": "Allow",
      "Action": [
        "ses:CreateTenant",
        "ses:GetTenant",
        "ses:CreateTenantResourceAssociation",
        "ses:ListTenantResources",
        "ses:TagResource",
        "ses:ListTagsForResource"
      ],
      "Resource": "arn:aws:ses:REGION:ACCOUNT:tenant/unnatify-prod-tenant-*",
      "Condition": {"StringEquals": {"aws:RequestedRegion": "REGION"}}
    },
    {
      "Sid": "IdentitiesReadWrite",
      "Effect": "Allow",
      "Action": [
        "ses:CreateEmailIdentity",
        "ses:GetEmailIdentity",
        "ses:PutEmailIdentityMailFromAttributes",
        "ses:PutEmailIdentityDkimAttributes",
        "ses:CreateTenantResourceAssociation",
        "ses:TagResource",
        "ses:ListTagsForResource"
      ],
      "Resource": "arn:aws:ses:REGION:ACCOUNT:identity/*",
      "Condition": {"StringEquals": {"aws:RequestedRegion": "REGION"}}
    },
    {
      "Sid": "TenantConfigSets",
      "Effect": "Allow",
      "Action": [
        "ses:CreateConfigurationSet",
        "ses:GetConfigurationSet",
        "ses:CreateConfigurationSetEventDestination",
        "ses:GetConfigurationSetEventDestinations",
        "ses:UpdateConfigurationSetEventDestination",
        "ses:PutConfigurationSetTrackingOptions",
        "ses:CreateTenantResourceAssociation",
        "ses:TagResource",
        "ses:ListTagsForResource"
      ],
      "Resource": "arn:aws:ses:REGION:ACCOUNT:configuration-set/unnatify-prod-tenant-*",
      "Condition": {"StringEquals": {"aws:RequestedRegion": "REGION"}}
    },
    {
      "Sid": "ListsNeedWildcard",
      "Effect": "Allow",
      "Action": ["ses:ListTenants", "ses:ListEmailIdentities", "ses:ListConfigurationSets", "ses:ListResourceTenants"],
      "Resource": "*",
      "Condition": {"StringEquals": {"aws:RequestedRegion": "REGION"}}
    },
    {
      "Sid": "DenyPlatformResources",
      "Effect": "Deny",
      "Action": "ses:*",
      "Resource": [
        "arn:aws:ses:REGION:ACCOUNT:identity/auth.unnatify.com",
        "arn:aws:ses:REGION:ACCOUNT:identity/notify.unnatify.com",
        "arn:aws:ses:REGION:ACCOUNT:identity/unnatify.com",
        "arn:aws:ses:REGION:ACCOUNT:configuration-set/unnatify-prod-platform-*",
        "arn:aws:ses:REGION:ACCOUNT:tenant/unnatify-platform*"
      ]
    },
    {
      "Sid": "DenySendingAndDeletes",
      "Effect": "Deny",
      "Action": ["ses:SendEmail", "ses:SendRawEmail", "ses:SendBulkEmail", "ses:Delete*"],
      "Resource": "*"
    },
    {
      "Sid": "DenyOtherRegions",
      "Effect": "Deny",
      "Action": "ses:*",
      "Resource": "*",
      "Condition": {"StringNotEquals": {"aws:RequestedRegion": "REGION"}}
    }
  ]
}
```

Notes on the draft:
- The tenant ARN format may include a generated ID after the name. The `unnatify-prod-tenant-*` wildcard still matches; verify.
- `ListResourceTenants` and the exact list actions must be confirmed; drop any that do not exist.
- Identity ARNs cannot be limited by name because customer domains are arbitrary. The application enforces identity ownership through the registry (§3). If SES supports `aws:RequestTag`/`aws:ResourceTag` for these actions, add `ManagedBy=communications` conditions as defence in depth.
- No IAM, SNS, SQS or S3 action is granted. Creating an SNS event destination needs no SNS permission on the provisioner, because the topic policy (§5) authorizes SES itself.
- Deletes are denied (Q3(a)). Deprovisioning is a manual owner step from a CRM-generated checklist (P2-1.6).
- Pausing an SES tenant's sending at AWS level is not granted. The CRM's own pause covers P2 (T26). Add it later only with a reviewed action name.
- **14 Dec 2026, owner approved (G-W6):** `ses:PutEmailIdentityDkimAttributes` stays in `IdentitiesReadWrite`, on `arn:aws:ses:ap-south-1:433464105528:identity/*`, for the DKIM verification restart after a timeout (§7.3). It is the only non-create, non-read action. The provisioner calls it only with `SigningEnabled=true`, only on its own tagged identity, only when DKIM is FAILED or TEMPORARY_FAILURE, and at most once per 6 hours per domain. `DenyPlatformResources` still denies `ses:*` on the platform identities, so the restart can never touch them. The policy that is actually applied is the runbook's F2 text (`RELEASE_RUNBOOK_P2_P3.md`), which now includes this action. Build: `reports/DKIM-RESTART-REPORT.md`.

**Negative tests before first use** (owner's isolated shell, hidden-input credentials, no CLI profile, same method as the P1 negative tests; the only acceptable evidence is an IAM `AccessDenied`):
1. `CreateEmailIdentity` for `auth.unnatify.com` → AccessDenied.
2. `CreateConfigurationSet` named `unnatify-prod-platform-x` and one named `other-x` → AccessDenied.
3. `SendEmail` from any identity → AccessDenied.
4. `DeleteEmailIdentity` on a test identity → AccessDenied.
5. Any call with region `us-east-1` → AccessDenied.
6. Any IAM, SNS or SQS call → AccessDenied.
7. (14 Dec 2026) `PutEmailIdentityDkimAttributes` on `auth.unnatify.com` → AccessDenied (platform deny).

## 5. SNS topic policy change (approval A1; needed only from P2-1.5)

The live topic policy has `OwnerManage` and `AllowSesPlatformConfigSets` (P1 ledger, 2026-12-13). Tenant configuration sets cannot publish events until a statement is **added** (not replacing anything):

```json
{
  "Sid": "AllowSesTenantConfigSets",
  "Effect": "Allow",
  "Principal": {"Service": "ses.amazonaws.com"},
  "Action": "sns:Publish",
  "Resource": "arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events",
  "Condition": {
    "StringEquals": {"AWS:SourceAccount": "433464105528"},
    "ArnLike": {"AWS:SourceArn": "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-tenant-*"}
  }
}
```

- The owner applies it with an administrative identity, then runs `deploy/aws/p1/verify-event-pipeline.sh` (read-only). Its `CONFIG_SET_PATTERNS` already lists `unnatify-prod-tenant-*` (`deploy/aws/p1/lib.sh`), so it should pass unchanged; record the output.
- Alternative: extend the `ArnLike` value of the existing statement to a list of both patterns. The separate statement is recommended because it can be removed on its own.
- The events IAM user and the queue policy do not change (same topic, same queue).

## 6. Related: tenant-business send identity (approval A3; WP-F/WP-J, not part of onboarding)

The P1 sender `unnatify-prod-comm-send` is restricted to the two platform identities, the platform configuration sets, `ses:TenantName = unnatify-platform` and two From addresses. Tenant mail needs a separate identity (E9). **Draft, placeholders, not validated:**

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SendAsTenants",
      "Effect": "Allow",
      "Action": "ses:SendEmail",
      "Resource": [
        "arn:aws:ses:REGION:ACCOUNT:identity/*",
        "arn:aws:ses:REGION:ACCOUNT:configuration-set/unnatify-prod-tenant-*",
        "arn:aws:ses:REGION:ACCOUNT:tenant/unnatify-prod-tenant-*"
      ],
      "Condition": {
        "StringEquals": {"aws:RequestedRegion": "REGION"},
        "StringLike": {"ses:TenantName": "unnatify-prod-tenant-*"}
      }
    },
    {
      "Sid": "DenyPlatformMail",
      "Effect": "Deny",
      "Action": "ses:SendEmail",
      "Resource": [
        "arn:aws:ses:REGION:ACCOUNT:identity/auth.unnatify.com",
        "arn:aws:ses:REGION:ACCOUNT:identity/notify.unnatify.com",
        "arn:aws:ses:REGION:ACCOUNT:configuration-set/unnatify-prod-platform-*"
      ]
    },
    {
      "Sid": "DenyPlatformFrom",
      "Effect": "Deny",
      "Action": "ses:SendEmail",
      "Resource": "*",
      "Condition": {"StringLike": {"ses:FromAddress": ["*@unnatify.com", "*@*.unnatify.com"]}}
    }
  ]
}
```

IAM cannot tie each tenant to its own identities when domains are arbitrary. The service enforces that the From identity, configuration set and `TenantName` all belong to the claimed tenant (from the CRM claim, never from the request). Negative tests: platform From → AccessDenied; platform configuration set → AccessDenied; `TenantName = unnatify-platform` → AccessDenied; another region → AccessDenied.

## 7. Behaviour

### 7.1 Domain states

`REQUESTED` → `PROVISIONING` → `AWAITING_DNS` → `VERIFIED` (DKIM SUCCESS, MAIL FROM SUCCESS, verified for sending) → `ACTIVE` (WP-G/WP-J: senders allowed; not reachable in the slice).

Side states: `VERIFICATION_TIMED_OUT` (offer restart), `FAILED` (permanent error code), `REVIEW_REQUIRED` (an existing AWS resource without our tags, or a tag mismatch; Super Admin only), `DRIFTED` (a verified domain lost DKIM, MAIL FROM, association or identity; business senders on it pause), `REMOVAL_REQUESTED` → `REMOVED` (tombstone kept for history; ownership released only after the manual AWS removal is confirmed).

### 7.2 Provisioning steps (each an idempotent "ensure")

| Step | Calls | Idempotency rule |
|---|---|---|
| 1 Ensure SES tenant | `GetTenant`; if absent `CreateTenant` with tags | Reuse only if the name matches the registry and tags match; otherwise `REVIEW_REQUIRED` |
| 2 Ensure identity | `GetEmailIdentity`; if absent `CreateEmailIdentity` (Easy DKIM, `RSA_2048_BIT`, tags) | An identity that exists but is not in the registry with our tags is never adopted (`REVIEW_REQUIRED`) |
| 3 Ensure MAIL FROM | `PutEmailIdentityMailFromAttributes` (`bounce.<domain>` or the chosen prefix, `USE_DEFAULT_VALUE` per E6) | Same value re-put is harmless |
| 4 Ensure association | `CreateTenantResourceAssociation` (identity → tenant); `ListTenantResources` to confirm | "Already associated" counts as success after the list confirms it |
| 5 Record DNS | From `GetEmailIdentity`: DKIM tokens and the returned signing values, MAIL FROM MX value | Stored exactly; never derived from an assumed suffix |
| 6 Poll | `GetEmailIdentity` on the schedule in §7.3; advisory DNS lookups | — |
| (P2-1.5) Ensure configuration sets | `GetConfigurationSet`/`CreateConfigurationSet` (`-tx` no tracking; `-mkt` tracking per tenant setting), `CreateConfigurationSetEventDestination` (`crm-events`, SNS topic, the seven P1 event types; OPEN/CLICK only on `-mkt` when tracking is on), association, list to confirm | Same as steps 1–4 |

A timeout on a create call is safe: the next attempt reads first. Management calls therefore never need an "unknown acceptance" state, unlike sends.

Error handling: throttling and 5xx → retry with exponential backoff and jitter (bounded attempts); `AccessDenied`, validation errors, "already exists" with foreign tags → `FAILED` or `REVIEW_REQUIRED` with a stable code. A Super Admin alert for these needs a new A03 source kind, which is a contract change (P1 E15); until then they show on the platform health screen.

Rate and fairness: the provisioner keeps a global management-call budget (proposed 1 call per second; verify SES management API quotas) and takes jobs round-robin by tenant.

### 7.3 Verification polling schedule (proposed)

- After records are shown: check at 2, 5, 10, 15 and 30 minutes, then hourly until the SES verification window ends (§2), then `VERIFICATION_TIMED_OUT`.
- "Check now": at most 1 per minute per domain and 20 per hour per tenant; it moves `nextCheckAt` forward, never runs a parallel check.
- "Restart verification": re-triggers DKIM checks (`PutEmailIdentityDkimAttributes` or the documented equivalent; verify) and restarts the schedule. *(Built 14 Dec 2026: "Check again" on a timed-out domain, or a scheduled check every 6 h for 7 days that finds the DKIM CNAMEs in DNS; at most once per 6 h per domain; see `reports/DKIM-RESTART-REPORT.md`.)*
- Verified domains: drift check every 24 hours, and immediately after a send fails with a domain or MAIL FROM error (WP-J).

## 8. Tasks

### Task P2-1.1: Domain normalization and ownership rules (pure functions)

**Why:** Wrong normalization lets two tenants claim the same domain or lets a tenant claim a public suffix or a platform domain.

**Files (proposed):** `src/lib/server/communication-domains/normalize.ts`, `ownership.ts`; tests `tests/communication-domain-normalize.test.ts`, `tests/communication-domain-ownership.test.ts`.

**Interfaces:** `normalizeSendingDomain(input) → { domain, displayDomain } | error` and `checkDomainClaim({ domain, tenantId, registryRows }) → OK | DOMAIN_INVALID | DOMAIN_PUBLIC_SUFFIX | DOMAIN_PLATFORM_RESERVED | DOMAIN_OWNED_ELSEWHERE | DOMAIN_OVERLAP_ELSEWHERE`.

- [ ] **Failing tests:** trims, lowercases, drops a trailing dot; IDN to A-label (`node:url` `domainToASCII`) with the Unicode form kept for display; rejects IP literals, single labels, labels over 63 or names over 253 characters, wildcards, ports, `@`, schemes; rejects public suffixes (`co.in`, `com`); rejects `unnatify.com` and every subdomain; exact and parent/child conflicts against another tenant; same-tenant parent/child allowed; Super Admin exception honoured.
- [ ] Implement (public-suffix data per E8).
- [ ] **Verify:** `npm test` for the two files; `npm run lint:crm`.

### Task P2-1.2: Migration M2-1 (registry, jobs, ownership, observations)

**Files (proposed):** `migrations/<next>_communication_tenant_domains.sql`; harness checks in `scripts/lib/comm-domain-registry-check.ts` called from `scripts/communications-p0-isolation-check.ts` (P1 E12).

- [ ] **Failing harness checks:** tables and constraints from §3 exist; tenant RLS on tenant tables (a second tenant sees nothing); ownership primary key refuses a duplicate across tenants; platform seed rows present; `comm.provisioning_observation` refuses UPDATE/DELETE/TRUNCATE and is INSERT/SELECT-only for `comm_service`; `comm_service` still has no access to `public`.
- [ ] Write the migration (additive, `lock_timeout`/`statement_timeout`).
- [ ] **Verify:** focused PG16 harness and migrated smoke DB per P1_PLAN §9; record the generated DB/role count `0:0` after cleanup.

### Task P2-1.3: Provisioning jobs and signed claim/report operations

**Why:** The service must never read or write CRM registry tables directly (G2). It claims a job, acts, records observations and reports.

**Files (proposed):** `src/lib/server/communication-domains/jobs.ts`; routes `src/app/api/internal/communications/provisioning/claim/route.ts`, `.../provisioning/report/route.ts` (P1 WP-3 wrapper); contract types in `packages/communication-contracts/src/provisioning.ts`; tests `tests/comm-provisioning-jobs.test.ts`, `tests/comm-provisioning-routes.test.ts`.

**Interfaces:** `claim({ workload: "provisioning", max })` → jobs with `claimId`, `claimGeneration`, `leaseExpiresAt` and only the fields the step needs (tenant opaque ID, SES tenant name, domain, MAIL FROM prefix). `report({ jobId, claimId, claimGeneration, observationIds, outcome })` → CRM validates the fence, reads the observation rows, projects them into the registry, schedules the next step.

- [ ] **Failing tests:** stale generation refused; another tenant's job refused; a job whose tenant lost the feature is cancelled at claim; projection is monotonic (an older observation never overwrites a newer state); repeated report is a no-op; every state change writes an audit row.
- [ ] Implement.
- [ ] **Verify:** unit tests; PG16 harness for the claim under concurrency (two claimers, one winner).

### Task P2-1.4: Provisioner role and SES steps

**Files (proposed):** `apps/communications/src/provisioner/run.ts`, `steps.ts`, `dns-advisory.ts`; `apps/communications/src/adapters/ses-provisioning.ts` (reuses the P1 WP-7 client factory, account/region check and error taxonomy); `COMM_ROLE=provisioner` in `apps/communications/src/role.ts`; smoke `scripts/comm-ses-provisioning-smoke.ts` (loopback stand-in, P1 E11 pattern); tests `tests/communications-service/provisioning-steps.test.ts`.

- [ ] **Failing tests (injected client):** each step in §7.2 creates once and reuses on repeat; a crash between create and report leads to read-then-reuse, not a duplicate; a pre-existing identity without our tags → `REVIEW_REQUIRED`, nothing changed; a platform domain or platform configuration-set name is refused before any call; tags never contain a CRM tenant ID, email address or slug; throttling → backoff; `AccessDenied` → permanent; account/region mismatch → refuse everything.
- [ ] **Smoke:** SigV4 scope `ap-south-1/ses`; request bodies for `CreateTenant`, `CreateEmailIdentity` (DKIM key length), `PutEmailIdentityMailFromAttributes`, `CreateTenantResourceAssociation`; endpoint override refused with `COMM_ENV=production`.
- [ ] Implement.
- [ ] **Verify:** `npm run typecheck:comm` (P1), unit tests, smoke, `npm run lint:crm`.

### Task P2-1.5: Tenant configuration sets and event destinations (needs A1, A3; not in the slice)

- [ ] **Failing tests:** `-tx` has no OPEN/CLICK; `-mkt` adds them only when the tenant's tracking setting is on; destination uses the configured topic ARN and the seven P1 event types; both sets are associated with the tenant and listed; the P1 projection maps an event's configuration set back to the registry tenant and quarantines a mismatch with the message's tenant.
- [ ] Implement as a step after P2-1.4.
- [ ] **Real AWS (after A1):** a simulator send from the test domain (WP-J) under `-tx` reaches `comm.provider_event_inbox` and the CRM projection.

### Task P2-1.6: Verification polling, drift, safe repair, deactivation

**Files (proposed):** `src/lib/server/communication-domains/schedule.ts`, `drift.ts`, `deprovision-checklist.ts`; tests alongside.

- [ ] **Failing tests:** schedule in §7.3 including the timeout; "Check now" limits; restart; drift codes (identity missing, DKIM not SUCCESS, MAIL FROM failed, association missing, tags changed, SES tenant paused); safe repairs limited to re-association and MAIL FROM re-put, each audited; a drifted domain pauses its senders (once WP-G exists); deactivation of a CRM tenant blocks new sends, cancels pending provisioning, and produces a manual removal checklist (exact resources, in order, with "confirm no pending sends"); no code path calls a delete API.
- [ ] Implement as CRM jobs that enqueue provisioner checks.
- [ ] **Verify:** unit tests; PG16 harness for schedule durability across a simulated restart.

### Task P2-1.7: Domain API and gates

**Files (proposed):** `src/app/api/communications/domains/route.ts` (`GET`, `POST`), `[id]/route.ts` (`GET`), `[id]/check/route.ts`, `[id]/restart-verification/route.ts`, `[id]/removal-request/route.ts`; platform `src/app/api/platform/communications/domains/route.ts` (read-only list) and `POST /api/communications/admin/reconcile` (read-only drift report first, spec §6); tests per route.

- [ ] **Failing tests:** feature off → `FEATURE_DISABLED`; missing `communication.domain.manage` → `FORBIDDEN` (Q4 decides who has it); domain limit reached → `QUOTA_EXCEEDED`; tenant always from the session, never the body; responses never include AWS credentials or other tenants' data; ownership conflicts return the codes from P2-1.1 without naming the owner; every write is audited; foreign domain ID → 404.
- [ ] Implement.
- [ ] **Verify:** unit tests; two-tenant PG16 checks for the routes.

### Task P2-1.8: DNS wizard and Super Admin infrastructure view

**Files (proposed):** `src/app/dashboard/settings/communications/domains/page.tsx`, `[id]/page.tsx`, components under `src/components/communications/domains/`; platform view under the existing platform admin area. Existing component primitives only (spec §18).

**Wizard content:**
1. Enter the domain (Q5 guidance shown).
2. Records table: type, host (relative form and full name, with a toggle), value, a copy button per cell, and a status chip per record: "Not found in DNS", "Found in DNS", "Confirmed by SES".
3. Progress: provisioning steps, next automatic check time, "Check now", "Restart verification" when timed out.
4. Remediation hints from advisory lookups: doubled suffix (`…_domainkey.acme.com.acme.com`), CNAME proxied or flattened (seen as A records), a second SPF record on the MAIL FROM name, an existing MX on `bounce.<domain>` (offer another prefix), DMARC alignment notes (P2-1.9).
5. After verification: "Verified. Sending from this domain is not available yet." until WP-G/WP-J and the tenant's activation.

- [ ] **Failing tests:** component tests for each status and hint; keyboard copy actions; focus management; mobile layout without horizontal overflow; long domains wrap.
- [ ] Implement.
- [ ] **Manual check:** walk through with a test domain against the dev server (no real AWS: the stand-in or recorded observations).

### Task P2-1.9: Preserving customers' existing DNS policies

Rules (enforced by the wizard text and by tests on the generated instructions):
- Only these records are ever proposed: the DKIM CNAMEs at `<token>._domainkey.<domain>`, and on the MAIL FROM name one MX (the value SES returns, today `10 feedback-smtp.ap-south-1.amazonses.com`) and one SPF TXT (`v=spf1 include:amazonses.com ~all`).
- The apex MX, apex SPF and any DMARC record are read for display only. The wizard never asks the client to change them and never adds `include:amazonses.com` to the apex SPF (it is not needed, because SPF alignment comes from the MAIL FROM subdomain, and it could break the 10-lookup limit).
- If the MAIL FROM name already has an MX or SPF record, the wizard proposes another prefix instead of replacing anything.
- DMARC: shows the current policy and explains alignment. DKIM signs as the verified domain, so DMARC passes in relaxed and strict DKIM alignment when the identity is the From domain. SPF aligns only in relaxed mode (subdomain MAIL FROM). If no DMARC exists, the wizard may suggest one with the client's own reporting address. It never publishes or weakens a policy.
- DKIM CNAMEs must be DNS-only (not proxied).
- Records for other services (website, MX for the client's mailboxes, CAA) are never mentioned as changes.
- Note for the owner's own tenant: the account already holds the verified **email address** identity `admin@unnatividya.com` (staff test, P1 ledger). A domain identity for `unnatividya.com` would be a separate resource; the email identity stays restricted to `unnatify-prod-platform-test` by the P1 rules. The independent website's own DNS records are never part of these instructions.

- [ ] **Failing tests:** instruction generator never outputs apex MX/SPF/DMARC changes; conflict on the MAIL FROM name switches prefix; DMARC text for `p=reject; aspf=s` explains that DKIM still aligns.
- [ ] Implement.

### Task P2-1.10: Owner steps (provisioner IAM identity, secret file, container role)

Performed by the owner, never by engineering. Engineering reviews the pasted read-only outputs.

1. After Q2 and Q3, and approval A2: create `unnatify-prod-comm-provision` with the §4 policy (after Access Analyzer validation and the simulator), no console access, one access key.
2. Run the §4 negative tests; paste only the error names.
3. Write the key into `/opt/unnatify-secrets/comm/aws_ses_provisioner` with `umask 077`, mode 0400, owner uid 10010; never echo it.
4. Start `communications-provisioner` with `COMM_TENANT_PROVISIONING_ENABLED=false`; check readiness; then enable.
5. Paste: `aws iam list-attached-user-policies` and `get-user-policy` output for the user (no keys), `ls -l /opt/unnatify-secrets/comm` (names and modes only), readiness output.
6. Rotation every 90 days per the P1 runbook Step 8 procedure.

### Task P2-1.11: Acceptance

- [ ] **T04:** repeat every step twice; kill the provisioner after each create and before its report; restart; assert one tenant, one identity, one association per domain and the correct state.
- [ ] **T05 (setup part):** a domain with no DNS stays `AWAITING_DNS`; a wrong DKIM value keeps DKIM pending and the wizard shows "Not found"; a domain owned by another tenant is refused; a verified domain reaches `VERIFIED`.
- [ ] **T01:** tenant B cannot list, read, check, restart or request removal of tenant A's domain, by API or by guessing IDs; the provisioner's claim never returns another tenant's job.
- [ ] **Real domain round trip** (input I8, after A2; configuration sets and send after A1/A3 and WP-J): records added by the DNS editor, SES statuses recorded, then the send/event part in P2 exit item 2.

## 9. Effort (estimates)

| Tasks | P2 work package | Developer-days (estimate) |
|---|---|---|
| 1.1 + 1.2 | WP-B | 2 |
| 1.3 + 1.4 (without configuration sets), 1.10 runbook support, 1.11 acceptance | WP-C | 5 |
| 1.6 | WP-D | 2.5 |
| 1.7 + 1.8 + 1.9 | WP-E | 3.5 |
| 1.5 configuration sets and event mapping | WP-F (1 of its 2; the rest is the tenant send client) | 1 |
| **Total for this section** | | **about 14** |

The pull-forward slice (P2_PLAN §6) is about 13.5: it drops configuration sets and the Super Admin actions, and adds the WP-A gate subset and the slice's own runbook and tests.

## 10. Evidence checklist (redacted)

- [ ] Q1–Q6 answers recorded (those this section needs).
- [ ] A2: user, policy text, Access Analyzer result, six negative tests (error names only).
- [ ] A1 (when P2-1.5 starts): new topic policy statement and `verify-event-pipeline.sh` output.
- [ ] A3 (when WP-F starts): tenant send user, policy, negative tests.
- [ ] M2-1 applied: fixture first, then normal dev, then production (each recorded separately).
- [ ] Test domain: SES statuses (DKIM SUCCESS, MAIL FROM SUCCESS, verified for sending), association list, timestamps.
- [ ] T04/T05/T01 results with commit, image and migration IDs.

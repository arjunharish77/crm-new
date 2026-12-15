# P2 domain-setup slice (pulled forward, local only): report

**Date:** 13 December 2026. **Scope:** the P2_PLAN §6 slice:
- WP-B in full.
- WP-C reduced: SES tenant, domain identity, MAIL FROM and tenant association. No configuration sets, so approval A1 is not needed.
- WP-D in full: polling, drift and repair.
- WP-E reduced: the Tenant Admin wizard and a read-only Super Admin list.
- The WP-A feature key and the domain-management action.

The owner decisions Q1–Q6 and input I2 (default domain limit 3) are applied.

**State:**
- **Implemented, and tested locally.** That covers unit tests, a loopback SES stand-in through the real AWS SDK, and a disposable PostgreSQL 16.14 cluster. The cluster was torn down afterwards.
- **Not** normal-dev-applied, deployed or production-activated.
- No AWS call was made and no IAM identity was created. No git write, no npm install, no VPS change, and `apps/unnatividya` was not touched.
- **Nothing can send from a client domain.** There is no ACTIVE domain state in the schema. No `SenderIdentity` row is read or written. The provisioner API has no send or delete operation.

## 1. Files

### New
- **Migration:** `migrations/0173_communication_tenant_domains.sql`. Migration 0174 is reserved and unused.
- **Contract:** `packages/communication-contracts/src/provisioning.ts`. It is imported by path; `index.ts` is unchanged.
- **CRM pure modules** in `src/lib/communication-domains/`:
  - `constants.ts`: feature key, action, account and region, default limit 3, audit names.
  - `normalize.ts`
  - `ownership.ts`
  - `records.ts`: browser-safe.
  - `schedule.ts`
  - `projection.ts`
- **CRM server:**
  - `src/lib/server/comm-domains.ts`: the domain service.
  - `comm-domain-dns.ts`: advisory DNS checks.
  - `comm-domain-provisioning.ts`: claim/report operations and the route adapter.
  - `comm-domain-http.ts`
- **API routes:**
  - `src/app/api/communications/domains/route.ts`: GET list, POST add.
  - `domains/settings/route.ts`: GET visibility probe.
  - `domains/[id]/route.ts`: GET detail and records.
  - `domains/[id]/check/route.ts`: POST Check now.
  - `domains/[id]/removal-request/route.ts`: POST.
  - `src/app/api/platform-admin/communications/domains/route.ts`: GET only.
  - `.../domains/settings/route.ts`: PUT switch and limit.
  - `src/app/api/internal/communications/provisioning/claim/route.ts` and `.../report/route.ts`. These are new files under WP-3's folder, using WP-3's `commInternalRoute`. No WP-3 file was edited.
- **UI:**
  - `src/app/dashboard/settings/messaging/email-domains/page.tsx`
  - `src/app/platform-admin/communications/email-domains/page.tsx`
  - In `src/components/communications/domains/`: `types.ts`, `domain-status-badge.tsx`, `copy-value-button.tsx`, `dns-records-list.tsx`, `domain-detail.tsx`, `add-domain-form.tsx`, `platform-domain-list.tsx`.
  - `src/hooks/use-communications-email-domains.ts`
- **Provisioner** in `apps/communications/src/provisioning/`:
  - `settings.ts`
  - `credentials.ts`
  - `errors.ts`
  - `ses-client.ts`
  - `adapter.ts`
  - `workload.ts`
  - `crm-adapter.ts`: over WP-3's `crm-client`.
  - `loop.ts`
  - `runtime.ts`
- **Tests:**
  - `tests/comm-domain-rules.test.ts`
  - `tests/comm-domain-dns.test.ts`
  - `tests/comm-domain-routes.test.ts`
  - `tests/comm-domain-ui.test.ts`
  - `tests/comm-domain-internal-routes.test.ts`
  - `tests/communications-service/provisioning-adapter.test.ts`
  - `tests/communications-service/provisioning-workload.test.ts`
  - `tests/communications-service/provisioning-settings.test.ts`
  - `tests/communications-service/ses-standin.ts`: the loopback SES stand-in.
- **PG16 smoke:** `scripts/comm-domain-registry-smoke.ts`.
- **This report.**

### Pre-existing files modified (minimal; the first three already carry uncommitted P0 or other changes)

| File | Change |
|---|---|
| `src/lib/server/platform-audit.ts` | One registry entry: `COMMUNICATION_EMAIL_DOMAINS_CHANGED: tenantAdmin(["enabled", "domainLimit"])` |
| `src/lib/settings-pages.ts` | One "Email domains" entry (Messaging group) gated by `feature: "communicationsEmailDomains"`, plus the `Globe` icon import |
| `src/hooks/use-settings-pages.ts` | One import and one feature key (`communicationsEmailDomains: useCommunicationsEmailDomainsEnabled()`) |
| `src/app/platform-admin/layout.tsx` | One nav item "Email domains" and the `Globe` import |
| `deploy/vps/communications.env.example` (P1 file, untracked) | Appended a commented "provisioner only" block for the seven settings it reads |

## 2. Schema (migration 0173)

The migration is additive. It sets `lock_timeout` 5 s and `statement_timeout` 60 s. It contains no role, password or LOGIN. The trigger functions are `SECURITY INVOKER` with a fixed `search_path`, and EXECUTE is revoked from PUBLIC.

| Table | Scope | Key rules |
|---|---|---|
| `CommunicationDomainSettings` | tenant | WP-A feature key `COMMUNICATIONS_EMAIL_DOMAINS`. **Missing row means off.** `enabled` defaults to false; `domainLimit` defaults to **3** (I2) and must be 0–50 |
| `CommunicationSesTenant` | tenant | `sesTenantName = 'unnatify-prod-tenant-' \|\| opaqueId` (check); opaque id is 12 lowercase alphanumerics (random, never the CRM id); region pinned to ap-south-1; unique (tenant, account, region), unique (account, region, name), unique opaque id |
| `CommunicationDomain` | tenant | See the list below |
| `CommunicationDomainOwnership` | **platform** | See the list below |
| `CommunicationProvisioningJob` | tenant | Kinds PROVISION, CHECK and REPAIR. Lease + `claimGeneration` fence. `repairs ⊆ {REASSOCIATE, REPUT_MAIL_FROM}`. **One open job per domain** (partial unique), so Check now never runs a parallel check. Unique (tenant, idempotency key) |
| `CommunicationDomainCheck` | tenant | Append-only history: every provisioner report and manual re-check, with from/to state. UPDATE and TRUNCATE are refused (ENABLE ALWAYS triggers). DELETE is refused unless it cascades from deleting the workspace or domain (`pg_trigger_depth() > 1`) |

`CommunicationDomain`:
- The domain is stored as an A-label (checked format) together with a display form.
- MAIL FROM must be a subdomain of the domain (check).
- States: REQUESTED, PROVISIONING, AWAITING_DNS, VERIFIED, VERIFICATION_TIMED_OUT, FAILED, REVIEW_REQUIRED, DRIFTED, REMOVAL_REQUESTED and REMOVED. **There is no ACTIVE state.**
- VERIFIED requires `verifiedAt` and `verifiedForSending`.
- One live row per (tenant, domain).
- The tenant-composite foreign key to its own SES tenant stops a domain from using another workspace's SES tenant.

`CommunicationDomainOwnership`:
- Primary key: (account, region, domain).
- The scope/tenant check: TENANT rows need a tenant and a domain; PLATFORM rows have neither.
- The trigger `comm_domain_ownership_guard` takes a global advisory lock and refuses:
  - an exact name another workspace owns (`DOMAIN_OWNED_ELSEWHERE`);
  - a parent or child of another workspace's name (`DOMAIN_OVERLAP_ELSEWHERE`), unless `exceptionReason` is set;
  - anything at or under a PLATFORM row, even with an exception (`DOMAIN_PLATFORM_RESERVED`).
- The same workspace may hold a parent and its child.
- Rows are immutable once written.
- Seeded PLATFORM rows: `unnatify.com`, `auth.`, `notify.`, `bounce.auth.` and `bounce.notify.unnatify.com`.

**Row security:**
- The tenant tables have the CRM's `tenant_scope` policy (the 0143 shape). It is **enabled, not forced**, like the other CRM tenant tables, so the owner-path claim and the Super Admin list keep working.
- The ownership registry has row security on and **no policy**, so only the owner path can use it, like 0171's platform tables.

**Deviations from p2-1 §3 (for review):**
1. Observations live in the public append-only `CommunicationDomainCheck`, not in `comm.provisioning_observation`. This keeps the provisioner off the database: it needs no `comm_database_url`. It also avoids changing WP-2's grant function.
2. There is no `CommunicationConfigurationSet` table, because configuration sets are outside the slice.
3. RLS is enabled, not FORCE, for the reason above.

## 3. CRM side

- **Feature key and action.** `COMMUNICATIONS_EMAIL_DOMAINS` defaults off through its own table, not the module catalog, whose rule is "missing means enabled" (audit F13). The action `communication.domain.manage` maps to the existing Tenant Admin permission (Q4). The codebase has no per-action registry; module levels are the only permission names.
- **Service (`comm-domains.ts`).** The tenant always comes from the session.
  - **Add:** normalize → per-workspace advisory lock → feature on → limit (default 3) → ownership check (owner path; the code never names the owner) → ensure the SES tenant row → insert the domain, the ownership row, the PROVISION job and the history row → `AuditLog` row `COMMUNICATION_DOMAIN_ADDED`, all in one transaction.
  - **Re-check:** advisory DNS lookups first (outside the transaction). Then, under the row lock: move the open CHECK job forward or create one, store the advisory, append a MANUAL_RECHECK history row and write `COMMUNICATION_DOMAIN_RECHECKED`. The limits are once a minute per domain and 20 an hour per workspace.
  - **Removal request:** sets REMOVAL_REQUESTED, cancels open jobs, keeps ownership until the manual AWS removal (Q3), and writes `COMMUNICATION_DOMAIN_REMOVAL_REQUESTED`.
  - **Super Admin switch and limit:** `withPlatformAdminTransaction`, a `PlatformAuditLog` row `COMMUNICATION_EMAIL_DOMAINS_CHANGED`, and the workspace's own `AuditLog` copy. The limit is optional and keeps 3 when omitted.
  - **Super Admin list:** read only (GET only).
- **Advisory DNS (`comm-domain-dns.ts`).** The lookups are CNAME, MX, TXT and A only.
  - Every name must end with the registered, normalized domain, so IPs and foreign names are refused before any query.
  - Each lookup has a 2.5 s timeout, and the whole check has an 8 s deadline. A DNS error never throws.
  - It produces these hints:
    - doubled suffix;
    - proxied or flattened DKIM;
    - second SPF;
    - existing MX on the bounce name;
    - SPF without amazonses.
  - The DMARC record is read only.
  - The resolver is injectable.
  - Deviation from E7: the lookups run in the CRM, not the provisioner, so Check now can answer at once. They are DNS only, and the provisioner remains the only AWS caller.
- **Records (Q5, p2-1 §1.9).** Only three DKIM CNAMEs `<token>._domainkey.<domain>` → `<token>.<SigningHostedZone from SES>`, plus MX `10 feedback-smtp.ap-south-1.amazonses.com` and TXT `v=spf1 include:amazonses.com ~all` on `bounce.<domain>` (or a chosen prefix) are ever proposed. The apex MX, apex SPF and DMARC are never proposed; tests check this.
- **Provisioning operations (`comm-domain-provisioning.ts`)** run on the owner path, cross-workspace.
  - **Claim:** round-robin by workspace with `FOR UPDATE SKIP LOCKED` and a 5-minute lease. Each claim increments `claimGeneration` and `attempt`. A job is cancelled if the feature is off or removal was requested. It fails with ATTEMPTS_EXHAUSTED after 8 attempts.
  - **Report:**
    - checks the fence (`checkCommClaimFence`);
    - treats a repeat of the same claim as NOOP;
    - projects monotonically (an older observation changes nothing) and records ARN and sending status on the SES tenant row;
    - appends a history row;
    - schedules the next step.
  - **Retries:** a TRANSIENT report retries with jittered backoff, 30 s to 30 min, honouring the hint.
  - **Schedule:** checks at 2, 5, 10, 15 and 30 min, then hourly until 72 h → VERIFICATION_TIMED_OUT. A VERIFIED domain gets a drift check every 24 h; a DRIFTED one hourly.
  - **Repair:** on the transition into DRIFTED, one REPAIR job with only the safe repairs (REASSOCIATE, REPUT_MAIL_FROM). It is never repeated in a loop.
- **Signed routes.** The claim and report routes are `commInternalRoute(request, Schema, handler)`. They are dark unless `COMM_INTERNAL_API_ENABLED=true`. After the signature is proven, refusals use WP-5's `{ "error": <code> }` shape.

### CRM contract (`packages/communication-contracts/src/provisioning.ts`)

```
POST /api/internal/communications/provisioning/claim
  { contractVersion: 1, workload: "provisioning", max: 1..10 }
  -> { contractVersion, jobs: [{ jobId, claimId, claimGeneration, leaseExpiresAt, kind: PROVISION|CHECK|REPAIR,
        target: { awsAccountId, region: "ap-south-1", sesTenantName, tenantOpaqueId, domain, mailFromDomain, identityArn|null },
        expectVerified, repairs[] }] }
POST /api/internal/communications/provisioning/report
  { contractVersion, jobId, claimId, claimGeneration, outcome: SUCCEEDED|TRANSIENT|FAILED|REVIEW_REQUIRED,
    errorCode?, retryAfterSeconds?, observedAt,
    observation: { sesTenant, identity{exists, arn, verifiedForSending, dkimStatus, dkimTokens, signingHostedZone, signingKeyLength,
                   mailFromDomain, mailFromStatus, behaviorOnMxFailure, tagsOk}, association{present}, steps[], driftCodes[] } }
  -> { contractVersion, accepted, result: APPLIED|NOOP, domainState }
  refusals: 409 { error: CLAIM_NOT_FOUND|CLAIM_SUPERSEDED|CLAIM_EXPIRED|JOB_NOT_CLAIMED }; 400 INVALID_REQUEST (strict schemas: no tenantId)
```

The contract also holds the shared pure rules: `sesTenantNameFor`, `isPlatformSesName`, `isPlatformDomain`, `detectDrift` and `safeRepairsFor`.

## 4. UI screens

- **Settings › Messaging & AI › Email domains** (`/dashboard/settings/messaging/email-domains`). It is hidden unless the switch is on: the menu hook asks `GET /api/communications/domains/settings` once per page load, for workspace admins only. The screen is a guided manual wizard:
  1. **Add domain.** Q5 guidance and an optional different bounce prefix. The limit is shown, for example "1 of 3 domains used".
  2. **Domains list** with a status pill each.
  3. **Set up DNS:**
     - progress steps, the next automatic check and the last check;
     - **Check now** and **Request removal** (with confirmation);
     - a card per record with type, host (short or full name, toggled), value and priority, each with a labelled **Copy** button, a purpose line and a status pill: "Confirmed by SES", "Found in DNS", "Different value found", "Not found in DNS" or "Not checked yet";
     - remediation hints and the DMARC explanation.
     - A VERIFIED domain shows **"Verified. Sending from this domain is not available yet."**
- **Platform admin › Email domains** (`/platform-admin/communications/email-domains`):
  - a workspace table with the switch, the limit input and Save (audited);
  - a **read-only** domain table with state, DKIM, MAIL FROM, SES tenant, last check and problem codes;
  - no repair, restart, removal or AWS action.
- Everything uses the existing primitives (PageHeader, Section, StatusBadge/Badge tones, Table, Switch, Input, Button, EmptyState, ErrorState, useConfirm). Long names use `break-all`, and the records are stacked cards, so there is no horizontal scroll on a phone.

## 5. Provisioner design and the wiring the coordinator must add

**Design.**
- `createProvisionerRuntime()` returns null when `COMM_TENANT_PROVISIONING_ENABLED=false` (health only, no AWS client).
- Otherwise it builds:
  - an explicit `fromIni` credential provider for `/run/secrets/comm_aws_provisioner [comm-provision]`. The config file is `/dev/null`, ambient AWS variables are refused, and the file must hold one static key pair (`checkAwsCredentialsText`);
  - the SES v2 client (region ap-south-1, `maxAttempts: 1`; a loopback endpoint is allowed only outside production);
  - the adapter;
  - WP-3's signed `createCrmClient`;
  - a non-overlapping loop.
- `SesProvisioningApi` exposes **only** GetTenant, CreateTenant, GetEmailIdentity, CreateEmailIdentity (Easy DKIM `RSA_2048_BIT`, tags), PutEmailIdentityMailFromAttributes (`USE_DEFAULT_VALUE`), CreateTenantResourceAssociation and ListTenantResources. There is no delete, send, untag or configuration-set operation.
- **Idempotent ensure steps.** Each reads first, creates only if absent, and reuses only resources tagged `Project=Unnatify, Environment=prod, ManagedBy=communications, CrmTenant=<opaque>` for **this** workspace. Anything else is REVIEW_REQUIRED with nothing changed (it is never adopted). "Already associated" counts only after the list confirms it.
- **Refused before any call:**
  - another region;
  - an account mismatch (claim, or any returned ARN);
  - names outside `unnatify-prod-tenant-<12>`;
  - any platform SES name;
  - anything at or under unnatify.com;
  - a MAIL FROM name outside the domain.
- **Errors.** Throttling, 5xx and network errors are retried up to 3 times with jittered backoff, then reported TRANSIENT with a retry hint. AccessDenied, validation, quota and credential errors are FAILED. NotFound and AlreadyExists are handled inside the steps. Provider text is never used.
- **Call budget:** default 1 call per second.
- **CHECK jobs only read. REPAIR jobs never create a tenant or identity.**

**Wiring (I did not edit these files).**

1. **`apps/communications/src/role.ts`:**
   - `COMM_ROLES = ["sender", "events", "provisioner"]`.
   - `CommSecretName` adds `"comm_aws_provisioner"`.
   - Spec:
     - `heartbeatName: "comm-provisioner"`;
     - `awsSecret: "comm_aws_provisioner"`;
     - `awsProfile: "comm-provision"`;
     - `secrets: ["comm_aws_provisioner", "comm_signing_keys"]`;
     - `defaultDrainTimeoutMs: 30_000`.
   - Widen the `heartbeatName`, `awsSecret` and `awsProfile` unions.
   - Recommendation: **no `comm_database_url` and no `comm_redis_url`.** The provisioner never touches a database. The readiness DB and Redis checks become per-role.
2. **`aws-credentials.ts`:** nothing beyond the role spec. `createAwsCredentials("provisioner")` then equals `provisioning/credentials.ts`, which can be deleted.
3. **`config.ts`:**
   - add `provisioner: ProvisionerSettings | null = role === "provisioner" ? loadProvisionerSettings(env, base) : null`;
   - add `describeProvisionerSettings` to `describeConfig`.
4. **`service.ts`**, for `role === "provisioner"` with `serviceEnabled`:
   ```ts
   const loop = createProvisionerRuntime({ settings: config.provisioner!, secretsDir: config.secretsDir, signingKeys: parseSigningKeys(file), log, track: work => shutdown.track(work) });
   loop?.start();
   // on shutdown:
   await loop?.stop();
   ```
   Readiness covers its two files plus WP-3's `crm_ping`.
5. **`deploy/vps/docker-compose.yml`:** service **`communications-provisioner`**:
   - `profiles: ["comm"]`, the same image, `user: "10010:10010"`, `read_only`, tmpfs `/tmp`, `cap_drop: [ALL]`, `no-new-privileges`, no ports, the `/livez` healthcheck and `env_file: .env.communications` (required false);
   - `environment`: `COMM_ROLE=provisioner`, `CRM_INTERNAL_BASE_URL=http://web:3000`;
   - `secrets: [comm_aws_provisioner, comm_signing_keys]`;
   - networks `comm-net` (to reach web) plus the same HTTPS egress path to `email.ap-south-1.amazonaws.com` that the sender uses;
   - no `depends_on` on the sender or events.
   - New top-level secret `comm_aws_provisioner: file: ${COMM_AWS_PROVISIONER_HOST_FILE:-/dev/null}`.
6. **`deploy/vps/.env.example`:** `# COMM_AWS_PROVISIONER_HOST_FILE=/opt/unnatify-secrets/comm/aws_ses_provisioner`. On the host: owner 10010, mode 0400, folder 0700.
7. **`deploy/vps/scripts/deploy-communications.sh`:** include `communications-provisioner`, and recreate it on its own for key rotation.
8. Update `tests/communications-service/compose-config.test.ts` and the role/config tests for the third role.

## 6. IAM policy draft for approval A2 (create + read only; placeholders; NOT validated)

`ACCOUNT=433464105528`, `REGION=ap-south-1`.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "ClientTenants", "Effect": "Allow",
      "Action": ["ses:GetTenant", "ses:CreateTenant", "ses:ListTenantResources", "ses:CreateTenantResourceAssociation", "ses:TagResource"],
      "Resource": "arn:aws:ses:REGION:ACCOUNT:tenant/unnatify-prod-tenant-*",
      "Condition": { "StringEquals": { "aws:RequestedRegion": "REGION" } } },
    { "Sid": "ClientIdentities", "Effect": "Allow",
      "Action": ["ses:GetEmailIdentity", "ses:CreateEmailIdentity", "ses:PutEmailIdentityMailFromAttributes", "ses:CreateTenantResourceAssociation", "ses:TagResource"],
      "Resource": "arn:aws:ses:REGION:ACCOUNT:identity/*",
      "Condition": { "StringEquals": { "aws:RequestedRegion": "REGION" } } },
    { "Sid": "DenyPlatformResources", "Effect": "Deny", "Action": "ses:*",
      "Resource": [
        "arn:aws:ses:REGION:ACCOUNT:identity/unnatify.com",
        "arn:aws:ses:REGION:ACCOUNT:identity/auth.unnatify.com",
        "arn:aws:ses:REGION:ACCOUNT:identity/notify.unnatify.com",
        "arn:aws:ses:REGION:ACCOUNT:identity/admin@unnatividya.com",
        "arn:aws:ses:REGION:ACCOUNT:configuration-set/*",
        "arn:aws:ses:REGION:ACCOUNT:tenant/unnatify-platform*" ] },
    { "Sid": "DenySendingDeletesUntag", "Effect": "Deny",
      "Action": ["ses:SendEmail", "ses:SendRawEmail", "ses:SendBulkEmail", "ses:Delete*", "ses:UntagResource", "ses:PutAccount*", "ses:PutConfigurationSet*", "ses:CreateConfigurationSet*"],
      "Resource": "*" },
    { "Sid": "DenyOtherRegions", "Effect": "Deny", "Action": "ses:*", "Resource": "*",
      "Condition": { "StringNotEquals": { "aws:RequestedRegion": "REGION" } } }
  ]
}
```

Before approval A2:
- Confirm every action name, resource type and condition key in the Service Authorization Reference.
- Check whether tag-on-create needs `ses:TagResource`, and whether `CreateTenantResourceAssociation` is authorized against the tenant ARN, the identity ARN or both.
- Check whether the tenant ARN carries an id suffix (the `*` still matches).
- Run IAM Access Analyzer validation and the policy simulator.
- Run the p2-1 §4 negative tests, adding `CreateConfigurationSet` (any name), `UntagResource` and `PutEmailIdentityDkimAttributes`. This slice does not call `PutEmailIdentityDkimAttributes`, so it is left out.

No configuration-set permission is included (that is P2-1.5 and approval A1).

## 7. Test results (Node 24.24.0, final runs)

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 |
| `npm run typecheck:comm` | exit 0 |
| `npm run test:comm` | 37 files passed, 4 skipped; 426 tests passed, 30 skipped |
| The slice's own 8 test files plus `platform-audit` and `settings-pages-keywords` | 10 files, 152 tests passed |
| eslint on every new or changed file | 0 problems |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | **exit 1**: `COMM_UNMATCHED_QUARANTINE_AFTER (scripts/worker.ts)`. This is not from this slice; it is another agent's in-progress setting (WP-9) |
| `npx vitest run` (full, once at the end) | 450 files passed, 5 skipped; 5617 tests passed, 43 skipped |
| `scripts/comm-domain-registry-smoke.ts` on disposable PG16.14 (port 55439, loopback, SCRAM) | **PASS**, generated DB/role count after cleanup **0:0**, no secret in the log |

**env:check, service half.** The script exits at the first missing CRM setting. A copy run past that point showed that **all seven provisioner settings are documented**. The settings it reported as undocumented are WP-3 (`config.ts`: `COMM_SES_EVENTS_*`, `COMM_SQS_ENDPOINT`) and WP-7 (`ses/settings.ts`).

**What the smoke proves:**
- **Migration:**
  - 0173 is applied by the non-superuser, non-CREATEROLE, non-BYPASSRLS migration owner after `harden-db-roles.sql`;
  - the database is still HARDENED;
  - a rerun skips 0173;
  - the owner owns the new tables.
- **Schema rules:**
  - all ownership trigger codes, the exception path and immutability;
  - no ACTIVE state;
  - the VERIFIED, MAIL FROM, cross-workspace SES tenant foreign key and one-open-job rules;
  - the append-only refusals, with cascade allowed;
  - a workspace that owns domains can't be deleted silently.
- **RLS**, with a generated restricted login:
  - a workspace sees only its own rows;
  - no context sees nothing;
  - the registry is invisible and unwritable to that login;
  - it can't write another workspace's switch.
- **Service:**
  - the switch is written to both audit logs;
  - add is audited; limit 3 gives QUOTA_EXCEEDED;
  - B is refused A's name (exact and child) without the owner being named;
  - a parallel contested add has exactly one owner;
  - parallel adds never pass the limit;
  - a foreign id is 404 for read, check and removal.
- **Claims:** two concurrent claimers never claim the same job twice, and claims carry no CRM tenant id.
- **Full loop** with the real provisioner code and the SES stand-in:
  - provision → AWAITING_DNS → CHECK → VERIFIED → drift (association removed, MAIL FROM changed) → automatic safe REPAIR → re-check → VERIFIED;
  - the exact history sequence;
  - one SES tenant;
  - no DELETE request;
  - stale generation 409 `CLAIM_SUPERSEDED`, repeat NOOP, tenant override 400.
- **Wrap-up:**
  - Check now stores the advisory and is audited; a second click within the minute gets CHECK_TOO_SOON;
  - no `SenderIdentity` change;
  - the removal request keeps ownership and cancels jobs;
  - switching the feature off cancels claims, and the Tenant Admin routes then answer FEATURE_DISABLED;
  - the Super Admin list contains no credentials.

## 8. Not validated

- **Real AWS.** The stand-in's behaviour (error type headers, GetTenant shape, tags on GetEmailIdentity, `SigningHostedZone`, the tenant ARN format, ListTenantResources) follows my reading of the SDK 3.1179.0 model, not the live service. The SES 72-hour window and its quotas are unverified.
- **The provisioner as a running process.** It is not wired (section 5), so readiness, drain and the container are untested.
- **The UI in a browser.** Only static render tests ran: no dev server, no clipboard, no focus or keyboard run-through, no real phone viewport.
- **Advisory DNS against real resolvers.** Only the fake resolver was tested.
- **Restricted pool for tenant reads.** The service's tenant reads under `ENFORCE_TENANT_RLS=true` (the restricted pool) were not run end to end; RLS itself was proven with raw SQL. The restricted-login release (B2-6) must grant the runtime login SELECT/INSERT/UPDATE/DELETE on the five tenant tables, and nothing on `CommunicationDomainOwnership`.
- **Restart DKIM verification** after VERIFICATION_TIMED_OUT is not built. It needs `PutEmailIdentityDkimAttributes` (or the documented equivalent) to be reviewed and added to A2. The wizard text says to ask the Super Admin.
- **Public suffixes.** The check uses a built-in partial list (E8). A pinned public-suffix package needs the owner's install.
- **Records.** HANDOFF/LEDGER in this folder and the P0 PROGRESS/TRACEABILITY were not updated, following the WP-report convention that the coordinator owns them.

## 9. Risks

- **Spec order and moving foundations.** WP-3, WP-5, WP-7 and WP-9 were changing while this was built. The routes use WP-3's current wrapper and client as found on 13 December 2026.
- **Automatic repair.** It runs on entering DRIFTED. It is limited to re-association and re-putting the registered MAIL FROM, recorded in the history table rather than `AuditLog`, and runs once per drift episode. Re-putting MAIL FROM makes SES re-check it, so the domain stays DRIFTED until the next check.
- **Deleting a workspace.** It is blocked while it still owns domains (restrict foreign key on ownership). This is intended: AWS resources must be removed by hand first. It needs a runbook line.
- **Domain limit.** The count includes REMOVAL_REQUESTED domains until they are REMOVED. Setting REMOVED (and releasing ownership) is a manual admin step with no UI in this slice.
- **Menu probe.** The probe is one GET per page load for workspace admins, cached per module load. Any error hides the page.
- **MAIL FROM prefix.** The prefix can be chosen only when adding the domain; changing it later means removing and re-adding. `mail` and `www` are refused as prefixes.
- **Scratchpad logs.** I wrote a few generically named logs in the shared scratchpad (`tsc.log`, `lint.log`, `vitest.log`, `env.log`, `eslint.log`, `tc.log`, `tcomm.log`, `vitest2.log`). Same-named files from other agents may have been overwritten. The PG cluster, its password file and the smoke logs were deleted, including a scratch database and objects left by an earlier crashed smoke run (the cluster was removed).

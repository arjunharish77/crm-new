# P2 WP-F: tenant configuration sets, event destinations, tenant-business send identity — report

**Date:** 13–14 December 2026. **Scope:** P2_PLAN §5 WP-F and §7.1; p2-1 task 1.5 and §5/§6 (approvals A1, A3).

**State:**
- **Implemented, and tested locally.** That means unit tests, the loopback SES stand-in through the real AWS SDK, and a disposable PostgreSQL 16.14 cluster (port 55591, no Unix socket, removed afterwards).
- **Not** reviewed, normal-dev-applied, deployed or production-activated.
- No AWS call, no IAM change, no git write, no npm install, no VPS or Docker use. `apps/unnatividya` was not touched.
- **Nothing sends.** Tenant sends are dark (`COMM_TENANT_SEND_ENABLED=false`, and nothing builds the tenant adapter before WP-J). Configuration sets are dark (`COMM_TENANT_CONFIGURATION_SETS_ENABLED=false`).

## 1. What was built

### 1.1 Configuration sets (provisioner)
**Naming.** Two sets per workspace SES tenant, following p2-1 §1/E3 and the topic-policy pattern:
- `unnatify-prod-tenant-<opaque>-tx` for transactional and business mail;
- `unnatify-prod-tenant-<opaque>-mkt` for marketing (P3).

The brief said "its configuration set (`unnatify-prod-tenant-<stable id>`)". I used the plan's two sets. Both match `unnatify-prod-tenant-*`, so A1 and A3 cover them.

**What each set gets:**
- reputation metrics on;
- sending enabled;
- our four tags (`Project`, `Environment`, `ManagedBy`, `CrmTenant=<opaque>`);
- no tracking options;
- one enabled event destination `crm-email-events` to `COMM_SES_EVENTS_TOPIC_ARN`, with exactly the 7 P1 types: SEND, REJECT, BOUNCE, COMPLAINT, DELIVERY, DELIVERY_DELAY, RENDERING_FAILURE.
- The destination name is the P1 platform sets' name. p2-1 §1 had written `crm-events`; I aligned it with the live sets.
- The set is associated with the workspace's SES tenant (`CreateTenantResourceAssociation`), confirmed by `ListTenantResources`.

**New SES calls:** `GetConfigurationSet`, `CreateConfigurationSet`, `GetConfigurationSetEventDestinations` and `CreateConfigurationSetEventDestination`. Create and read only (Q3):
- no update, put-options or delete call exists in the interface;
- an existing destination or set that differs is reported, never changed.

**Ensure rules (E4):**
- Read first, and create only what is missing, only when the CRM asks (claim `ensureConfigurationSets: true`).
- The CRM asks only while a set has never been READY (state PENDING or FAILED). So a set is **never re-created after it was READY**.
- A set without our tags is never adopted (REVIEW_REQUIRED, nothing created on it).
- Creating needs the SES tenant to be ours.
- Throttling, 5xx and network errors are retried under the existing budget. Provider text never leaves.

**Isolation.** Configuration-set problems are reported per set and **never change the domain job's outcome**. For example, AccessDenied before the IAM statement exists gives that set FAILED while the domain still provisions.

**Every job** (PROVISION, CHECK, REPAIR) reads both sets when the provisioner has them enabled. CHECK and REPAIR create only on the CRM's first-creation request.

**Drift detection** (`detectConfigurationSetDrift`, shared contract):
- set missing;
- tags changed;
- sending explicitly disabled;
- reputation metrics not on;
- destination missing, disabled, topic changed or types changed;
- an extra destination (could copy events elsewhere);
- association missing.

### 1.2 CRM side
**Migration 0184** `0184_communication_configuration_sets.sql` adds `CommunicationConfigurationSet`, one row per SES tenant and profile:
- **Name binding:** a check ties the name to opaque id + profile. A composite FK to `CommunicationSesTenant("tenantId","id","opaqueId")` uses a new unique index on 0173's table.
- **Other constraints:** tracking is pinned off; READY and DRIFTED need `readyAt`.
- **RLS:** `tenant_scope`, enabled not forced (as 0173). No grants.
- **Idempotent:** `if not exists`, `drop policy if exists`.
- **States:**
  - PENDING (never confirmed);
  - READY;
  - DRIFTED (was READY; detection only);
  - REVIEW_REQUIRED (foreign tags or settings we may not change);
  - FAILED (a create failed permanently; retried at the domain's next check).

**`comm-domain-provisioning.ts`:**
- The **claim** inserts both rows (`on conflict do nothing`) and adds `ensureConfigurationSets: true` only when needed. It is omitted when false, so an older strict provisioner is unaffected.
- The **report** projects `observation.configurationSets` monotonically under the row lock (pure `src/lib/communication-domains/configuration-sets.ts`).
- The observation stays in the append-only `CommunicationDomainCheck` history (observed JSON). That is the "check history" record.

### 1.3 Tenant send identity (service side, dark)
**Credential (A3):** `ses/tenant-credentials.ts` reads `/run/secrets/comm_aws_sender_tenant`, profile `[comm-send-tenant]`, and is only checked when used:
- an explicit `fromIni` provider, config `/dev/null`;
- ambient AWS env refused;
- one static key pair only.

`CommSecretName` gains the name. It is **not** in any role's `secrets` list, so readiness never requires it and the running sender never opens it today.

**Compose:** the sender mounts the secret `comm_aws_sender_tenant`, defined at top level as `file: ${COMM_AWS_SENDER_TENANT_HOST_FILE:-/dev/null}`.

**Setting:** `ses/tenant-settings.ts` reads `COMM_TENANT_SEND_ENABLED` (default false) into `ServiceConfig.sender.tenantSend`.

**Adapter:** `ses/tenant-adapter.ts` is a separate adapter, so the platform adapter is unchanged and still refuses TENANT scope (tested). Its rules, all checked before any network call:
1. Flag off: TRANSIENT `TENANT_SEND_DISABLED`.
2. Send mode off: `SES_SEND_MODE_OFF`.
3. TENANT scope only.
4. **Tenant credential only.** The API must come from `createTenantSesApi`, which reads the tenant file and registers the API in a module-private WeakSet. The platform API is refused when the adapter is built (`TENANT_CREDENTIAL_REQUIRED`).
5. The claim binding's SES tenant name must equal `unnatify-prod-tenant-<opaque>`, never a platform name.
6. **Own set only.** It must be exactly `<opaque>-tx` for interactive/transactional or `<opaque>-mkt` for campaign (`TENANT_CONFIGURATION_SET_NOT_OWN`).
7. **From** must be on one of the binding's verified domains, exact domain match (`DOMAIN_UNVERIFIED`). Never under unnatify.com (`TENANT_FROM_PLATFORM_DOMAIN`). CR/LF and display names are checked.
8. Reply-To must not be on a platform domain.
9. The P1 send-mode guard applies unchanged.
10. STS account and region are checked on the tenant credential.

Tags are `crm_scope=T`, intent, attempt, workload and env. No address and no CRM id.

### 1.4 Event intake
`events/normalize.ts` classifies `ses:configuration-set`:
- `unnatify-prod-platform-*` becomes PLATFORM.
- `unnatify-prod-tenant-<12>-tx|-mkt` becomes TENANT. The payload gains `scope`, `sesTenantRef` (the opaque id) and `configurationProfile`.
- Any other named set gives `SES_EVENT_CONFIGURATION_SET_UNKNOWN`. The message is kept, so it is retried and then goes to the DLQ.
- An event without the tag keeps P1 behaviour (scope null; ends UNMATCHED).
- The scope comes from the set, not the `crm_scope` tag. A disagreeing tag is kept, and `comm-projection.ts` already quarantines it as TAG_MISMATCH.

`eventSetOwnership()` in `configuration-sets.ts` is for the CRM projection. It returns one of: OWN_TENANT, OTHER_TENANT, SCOPE_MISMATCH, UNKNOWN_SET, NO_SET or PLATFORM. `comm-projection.ts` is off-limits and still quarantines all tenant scope (`TENANT_SCOPE_DEFERRED`). WP-J/WP-L should call this helper and map `sesTenantRef` to the workspace through `CommunicationSesTenant.opaqueId`.

## 2. Files

### New
- `packages/communication-contracts/src/configuration-sets.ts`
- `apps/communications/src/ses/tenant-credentials.ts`
- `apps/communications/src/ses/tenant-settings.ts`
- `apps/communications/src/ses/tenant-adapter.ts`
- `src/lib/communication-domains/configuration-sets.ts`
- `migrations/0184_communication_configuration_sets.sql`
- `scripts/comm-config-sets-smoke.ts` (PG16)
- Tests:
  - `tests/communications-service/provisioning-configuration-sets.test.ts`
  - `tests/communications-service/ses/tenant-adapter.test.ts`
  - `tests/communications-service/events/normalize-scope.test.ts`
  - `tests/comm-configuration-sets.test.ts`
- This report.

### Changed
| File | Change |
|---|---|
| `packages/communication-contracts/src/provisioning.ts` | Optional `ensureConfigurationSets` (claim) and `configurationSets` (observation). 4 step names. Max steps 12 → 20. `detectConfigurationSetDrift` with its codes. Old claims and reports still parse |
| `apps/communications/src/provisioning/ses-client.ts` | 4 create/read calls; header comment |
| `apps/communications/src/provisioning/adapter.ts` | `configurationSets` option. Topic check. `observeConfigurationSets` (per-set, never throws). Set-name and ARN helpers |
| `apps/communications/src/provisioning/workload.ts` | Config-set phase after the domain steps; observation field |
| `apps/communications/src/provisioning/settings.ts` | `COMM_TENANT_CONFIGURATION_SETS_ENABLED`, and `COMM_SES_EVENTS_TOPIC_ARN` (read only when on; ap-south-1 and the expected account). Describe flag |
| `apps/communications/src/provisioning/runtime.ts` | Passes the topic to the adapter when on |
| `apps/communications/src/events/normalize.ts` | Set scope, unknown-set refusal, payload fields |
| `apps/communications/src/role.ts` | `CommSecretName` adds `comm_aws_sender_tenant` (type only) |
| `apps/communications/src/config.ts` | `sender.tenantSend` and its describe entry (additive) |
| **`apps/communications/src/service.ts`** | **No change** |
| `src/lib/server/comm-domain-provisioning.ts` | Claim: rows plus the ensure flag. Report: config-set projection |
| `deploy/vps/docker-compose.yml` | Sender mounts `comm_aws_sender_tenant`; top-level secret; comments ("seven files") |
| `deploy/vps/communications.env.example` | `COMM_TENANT_SEND_ENABLED=false`, `COMM_TENANT_CONFIGURATION_SETS_ENABLED=false`, topic note (provisioner reads it; unknown sets refused) |
| `tests/communications-service/ses-standin.ts` | The 4 configuration-set operations; other paths still 400 |
| `tests/communications-service/provisioning-adapter.test.ts` | Fake API gains the 4 methods. **This is the `tsc` error WP-K reported at line 20; fixed, `tsc` is clean for this file** |
| `tests/communications-service/compose-config.test.ts` | Sender secret list; only the sender mounts the tenant key; host-file variable |
| `tests/communications-service/config.test.ts` | Provisioner describe gains `configurationSetsEnabled: false` |

**`deploy/vps/.env.example` (off-limits): line to add.**
```
# COMM_AWS_SENDER_TENANT_HOST_FILE=/opt/unnatify-secrets/comm/aws_ses_sender_tenant   # P2 WP-F / A3: tenant-business SES key for communications-sender, uid 10010, mode 0400; unset = /dev/null (tenant sends impossible)
```

## 3. Evidence (Node 24, `PATH` as instructed; logs `wpf-*.log` in the session scratchpad)

| Command | Result |
|---|---|
| `npm run typecheck:comm` | exit 0 |
| `npx tsc --noEmit -p .` | exit 2. **Only** `src/lib/communication-templates/{block-document,content,variables}.ts` fail: another agent's files, created at 09:56 on 14 Dec, mid-edit. Zero errors in any WP-F file or test (the earlier `comm-preferences.ts` error also came from another agent and is gone) |
| eslint on the 24 changed or new files | exit 0 |
| `npm run lint:crm` | exit 1. Only the same 3 `communication-templates` parse errors |
| `npm run env:check` | exit 0. 64 CRM settings and 30 service settings documented |
| `npm run test:comm` | 41 files passed, 1 failed, 6 skipped. 507 tests passed, 44 skipped. The failure is `events/sns-envelope.test.ts`, "refetches after the TTL": a P1 test that depends on the date (see §5), not touched by WP-F |
| WP-F tests | provisioning-configuration-sets 13, normalize-scope 7, tenant-adapter 13, comm-configuration-sets 9: all pass |
| CRM domain tests (`comm-domain-rules`, `-internal-routes`, `-routes`, `deploy-communications-script`, `comm-configuration-sets`) | 82 passed |
| `scripts/comm-config-sets-smoke.ts`, PG16.14 on 127.0.0.1:55591 | **PASS**. DB/role count after cleanup 0:0. No secret in the log. Cluster stopped and its folder and password file deleted |

**The smoke proves:**
- **Migration:**
  - 0184 is applied by the non-superuser, non-CREATEROLE, non-BYPASSRLS owner after hardening, and a rerun skips it;
  - the file body re-runs idempotently as the owner;
  - the owner owns the table;
  - the app login gets full DML and no TRUNCATE on it.
- **Constraints:**
  - name and profile must agree;
  - a platform name is refused;
  - another opaque id or another workspace's SES tenant is refused by the FK;
  - one row per set; tracking pinned off; READY needs `readyAt`;
  - rows cascade from the SES tenant.
- **RLS:** with a restricted login, a workspace sees and changes only its own rows, and sees nothing without a context.
- **Loop**, with the real CRM operations, the provisioner and the stand-in:
  - the claim creates 2 PENDING rows and asks for creation, without a CRM tenant id in the claim;
  - the report makes both READY; a repeated report is NOOP; history keeps the observation;
  - the next CHECK has no ensure flag and makes no create;
  - outside drift (TX destination disabled, MKT deleted) gives DRIFTED with codes, and nothing is re-created;
  - a provisioner with sets off changes nothing;
  - for workspace B: provisioned dark → PENDING → AccessDenied → FAILED → asked again → READY;
  - never a DELETE or PUT.

**Hardening note.** After any `--upgrade` run, `check-db-roles.sql` check 14 fails for `CommunicationConsentEvent` and `CommunicationPurposeBasisChange` (WP-H, migration 0181). `scripts/db-migrate-local.js` treats them as append-only, but `check-db-roles.sql` (line 79) and `harden-db-roles.sql` (line 292) don't list them yet. That is not 0184. The smoke accepts exactly that gap and fails on anything else. **For the WP-H owner:** add both tables to those two lists.

## 4. Approval texts for the owner (engineering runs no AWS command)

### A1 — topic policy statement (from p2-1 §5; unchanged)
**Add** to `unnatify-ses-events`. Do not replace `OwnerManage` or `AllowSesPlatformConfigSets`.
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
After applying it, the owner runs the read-only `deploy/aws/p1/verify-event-pipeline.sh`; its `CONFIG_SET_PATTERNS` already lists the tenant pattern. Paste the output. The queue policy and the events IAM user do not change.

### A3 — tenant-business send IAM user (p2-1 §6 draft, updated; placeholders not needed; NOT validated)
User `unnatify-prod-comm-send-tenant`: no console, one access key. Key in `/opt/unnatify-secrets/comm/aws_ses_sender_tenant` (uid 10010, 0400, folder 0700) as profile `[comm-send-tenant]`. `COMM_AWS_SENDER_TENANT_HOST_FILE` points at it.
```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "SendAsClientTenants",
      "Effect": "Allow",
      "Action": "ses:SendEmail",
      "Resource": [
        "arn:aws:ses:ap-south-1:433464105528:identity/*",
        "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-tenant-*",
        "arn:aws:ses:ap-south-1:433464105528:tenant/unnatify-prod-tenant-*"
      ],
      "Condition": {
        "StringEquals": {"aws:RequestedRegion": "ap-south-1"},
        "StringLike": {"ses:TenantName": "unnatify-prod-tenant-*"}
      }
    },
    {
      "Sid": "AccountRead",
      "Effect": "Allow",
      "Action": "ses:GetAccount",
      "Resource": "*",
      "Condition": {"StringEquals": {"aws:RequestedRegion": "ap-south-1"}}
    },
    {
      "Sid": "DenyPlatformMail",
      "Effect": "Deny",
      "Action": "ses:SendEmail",
      "Resource": [
        "arn:aws:ses:ap-south-1:433464105528:identity/unnatify.com",
        "arn:aws:ses:ap-south-1:433464105528:identity/auth.unnatify.com",
        "arn:aws:ses:ap-south-1:433464105528:identity/notify.unnatify.com",
        "arn:aws:ses:ap-south-1:433464105528:identity/admin@unnatividya.com",
        "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-platform-*",
        "arn:aws:ses:ap-south-1:433464105528:tenant/unnatify-platform*"
      ]
    },
    {
      "Sid": "DenyPlatformTenantName",
      "Effect": "Deny",
      "Action": "ses:SendEmail",
      "Resource": "*",
      "Condition": {"StringLike": {"ses:TenantName": "unnatify-platform*"}}
    },
    {
      "Sid": "DenyPlatformFrom",
      "Effect": "Deny",
      "Action": "ses:SendEmail",
      "Resource": "*",
      "Condition": {"StringLike": {"ses:FromAddress": ["*@unnatify.com", "*@*.unnatify.com"]}}
    },
    {
      "Sid": "DenyEverythingElse",
      "Effect": "Deny",
      "NotAction": ["ses:SendEmail", "ses:GetAccount"],
      "Resource": "*"
    },
    {
      "Sid": "DenyOtherRegions",
      "Effect": "Deny",
      "Action": "ses:*",
      "Resource": "*",
      "Condition": {"StringNotEquals": {"aws:RequestedRegion": "ap-south-1"}}
    }
  ]
}
```
**Changes from the p2-1 draft:**
- `GetAccount` is added. The adapter's live mode needs a fresh account snapshot; STS `GetCallerIdentity` needs no permission.
- An explicit deny on the platform tenant name, the platform identities including `admin@unnatividya.com`, and the platform sets.
- A `NotAction` deny so the key can do nothing but send. `SendRawEmail` and `SendBulkEmail` are not granted.

**Before creating it:**
- Validate with Access Analyzer and the simulator.
- Confirm in the Service Authorization Reference that `ses:TenantName` and `ses:FromAddress` apply to `SendEmail`, and which resources `SendEmail` with `TenantName` is authorized against.
- Remove any unsupported condition rather than rely on it.

**Negative tests** (error names only): platform From; platform configuration set; `TenantName=unnatify-platform`; another region; `SendRawEmail`; any non-SES call.

### A2 amendment needed for configuration sets (the provisioner user)
The A2 draft in DOMAIN-SETUP-REPORT §6 **denies** `configuration-set/*` and `ses:CreateConfigurationSet*`. Before `COMM_TENANT_CONFIGURATION_SETS_ENABLED=true`, the owner must:
1. Narrow `DenyPlatformResources` from `configuration-set/*` to `arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-platform-*`.
2. Remove `ses:CreateConfigurationSet*` from `DenySendingDeletesUntag`, keeping `ses:PutConfigurationSet*`, `ses:Delete*` and `ses:UntagResource`. Also add `ses:UpdateConfigurationSetEventDestination` there.
3. Add:
```json
{ "Sid": "ClientConfigSets", "Effect": "Allow",
  "Action": ["ses:GetConfigurationSet", "ses:CreateConfigurationSet", "ses:GetConfigurationSetEventDestinations",
             "ses:CreateConfigurationSetEventDestination", "ses:CreateTenantResourceAssociation", "ses:TagResource"],
  "Resource": "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-tenant-*",
  "Condition": { "StringEquals": { "aws:RequestedRegion": "ap-south-1" } } }
```
No SNS permission is needed (A1 authorizes SES itself to publish).

**Negative tests:**
- `CreateConfigurationSet` named `unnatify-prod-platform-x` and `other-x`;
- `UpdateConfigurationSetEventDestination`;
- `DeleteConfigurationSet`;
- `PutConfigurationSetTrackingOptions`.

Each must return AccessDenied.

## 5. Not validated / risks / follow-ups
- **Real AWS.** The stand-in follows my reading of SDK 3.1179.0, not the live service. Unverified points:
  - whether `GetConfigurationSet` always returns `SendingOptions` and `ReputationOptions` (absent sending is treated as enabled, absent reputation as off, which would put a set we created into REVIEW_REQUIRED);
  - the error names;
  - that the association call accepts a configuration-set ARN.
- **Order:** apply A1 and the A2 amendment before turning configuration sets on. Otherwise sets end FAILED (AccessDenied), or events are dropped by the topic policy.
- **Retry timing:** a set whose creation failed is retried at the domain's next scheduled check. That is minutes while awaiting DNS, up to 24 h once verified; "Check now" brings it forward.
- **No automatic repair** for drifted or REVIEW_REQUIRED sets, by design (Q3, no re-create after READY). A Super Admin action or a manual checklist is a later item. No UI shows set state yet (the Super Admin list is unchanged).
- **Deploy order:** the CRM claim now writes `CommunicationConfigurationSet`, so the CRM image needs 0184 applied first (the normal migrations-before-image order). `scripts/comm-domain-registry-smoke.ts`, the 0173-only world, will therefore fail at its first claim unless its upgrade tree includes 0184. Not changed; it belongs to the domain-setup slice.
- **For WP-J:**
  - wire `createTenantSesApi` and `createTenantSesAdapter` in the sender only when `COMM_TENANT_SEND_ENABLED=true`;
  - push a readiness check `checkTenantSenderCredentialsFile` (a `service.ts` change, deliberately not made here);
  - add `TENANT_SEND_DISABLED` to the CRM's `COMM_HOLD_ERROR_CODES`;
  - send only when the workspace's set row is READY and the From domain is in its verified list;
  - use `eventSetOwnership` in the projection.
- **Date-dependent P1 test:** `tests/communications-service/events/sns-envelope.test.ts`, "refetches after the TTL", pins its clock to 2026-12-13 00:00Z. The generated test certificate is valid from "now − 1 day", so from 14 Dec it fails. The fix is for the test owner: a fixed `notBefore`, or a clock derived from now.
- **Records:** LEDGER, HANDOFF, PROGRESS and TRACEABILITY were not updated (off-limits; the coordinator owns them).

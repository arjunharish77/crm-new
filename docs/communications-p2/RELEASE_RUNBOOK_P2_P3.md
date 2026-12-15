# Combined release runbook: Communications P2 + P3, with the tenant-branding slice

**Written 14 December 2026 (P2 WP-O, with the P3 release items). Nothing in this runbook has been run.** It is the procedure for the single combined release the owner chose: P0–P3 and the tenant-branding / custom-domain slice are committed together and go out as one deploy. It continues the [P1 dark-deploy runbook](../communications-p1/RELEASE_RUNBOOK.md), whose 2026-12-14 amendment (before its Phase B) makes that runbook's Phase B apply **every** pending migration, 0171–0205. This runbook covers what that deploy brings for P2, P3 and branding: the migration notes and read-backs, the Caddy change, the B2-6 grants, the new secret files, the AWS approvals, the dark state, the jobs, pilot onboarding, the real DNS/event round trip, isolation, tracking, reputation, the first campaign, and the kill switches.

Every step is an owner or operator action. **Engineering runs no AWS, VPS, DNS or database command.** It reviews the outputs you paste and records them in the P2/P3 ledgers.

**Authority:** [P2_PLAN.md](P2_PLAN.md) (§4 exit, §9 flags and canary, §13.1 approvals A1–A3, §14 inputs), [LEDGER.md](LEDGER.md), [P3_PLAN.md](../communications-p3/P3_PLAN.md) (§4 exit, §8 flags, §12.1 P3-AWS1–4), [the P3 ledger](../communications-p3/LEDGER.md), every report in [reports/](reports/) and [../communications-p3/reports/](../communications-p3/reports/), the [P1 runbook](../communications-p1/RELEASE_RUNBOOK.md), [TENANT_BRANDING_HANDOFF.md](../TENANT_BRANDING_HANDOFF.md) and [TENANT_BRANDING_AND_CUSTOM_DOMAINS.md](../TENANT_BRANDING_AND_CUSTOM_DOMAINS.md). The ledgers win where documents differ. Where reports disagree, see [Gaps found](#gaps-found).

**What this release does not include:** BYO SES (deferred, Q12 (c)); external recipients (P3-Q16 (c)); image uploads in email (group 5 scanner open); WhatsApp/SMS work (P4–P5); custom tracking domains; custom-domain **activation** for tenant CRM subdomains (separate later phase, Phase R here).

---

## Fixed facts (do not change them; never recreate these resources)

Everything in the P1 runbook's "Fixed facts" still holds (account **433464105528**, region **ap-south-1**, profile **`unnatify-production`**, never `default`; topic `unnatify-ses-events`; queue `unnatify-ses-events-queue`; platform tenant `unnatify-platform`; platform sets `unnatify-prod-platform-*`). Added by this release:

| Item | Value |
|---|---|
| Client SES tenants | `unnatify-prod-tenant-<12 lowercase alphanumerics>`, one per workspace, created only by the provisioner |
| Client configuration sets | `unnatify-prod-tenant-<opaque>-tx` and `-mkt`, event destination `crm-email-events` → `unnatify-ses-events`, no SES open/click tracking (tracking is the CRM's own `/t/c`, `/t/o`, WP-3L) |
| New IAM users (pending approval) | `unnatify-prod-comm-provision` (A2, create + read only), `unnatify-prod-comm-send-tenant` (A3, tenant send only) |
| New secret files | `/opt/unnatify-secrets/comm/aws_ses_provisioner` (profile `[comm-provision]`) and `/opt/unnatify-secrets/comm/aws_ses_sender_tenant` (profile `[comm-send-tenant]`); uid **10010**, mode **0400**, each with a `.created` date file |
| New container | `communications-provisioner` (Compose profile `comm`, same image, `COMM_ROLE=provisioner`; secrets `comm_aws_provisioner` + `comm_signing_keys` only; no database, no Redis) |
| Migrations | **0171–0205** (33 files; **0174 and 0192 are unused numbers**; 0204 index and 0205 outbox columns added after this runbook was first written), all applied by the P1 Phase B deploy |
| Roll-forward only | After this deploy, **never** return to the previous CRM image (see Phase B box) |
| Domain limit | 3 per workspace by default (I2), Super Admin may change it |
| Retention | snapshots, recipient addresses, per-message history: 2 years; raw SES / tracking events: 90 days (I7) |
| `sharp` | **0.35.5**, now a direct dependency (`package.json`), used by the branding logo pipeline |

**Flags stay dark** and change only in the step that says so:

| Flag | File (read by) | Dark value | Turned on in |
|---|---|---|---|
| `COMM_TENANT_DISPATCH_ENABLED` | `deploy/vps/.env` (web) | unset / `false` | M5 |
| `COMM_PROVISIONING_API_ENABLED` | `deploy/vps/.env` (web) | unset / `false` | M1 |
| `COMM_CLICK_TRACKING` | `deploy/vps/.env` (web, worker) | unset / `off` | Phase P only |
| `COMM_REPUTATION_ENFORCE` | `deploy/vps/.env` (web, worker) | unset / `observe` | Phase Q only |
| `TENANT_CUSTOM_DOMAINS_ENABLED` | `deploy/vps/.env` (web) | `false` | Phase R (separate, later) |
| `COMM_TENANT_PROVISIONING_ENABLED` | `.env.communications` (provisioner) | `false` | M1 |
| `COMM_TENANT_CONFIGURATION_SETS_ENABLED` | `.env.communications` (provisioner) | `false` | M3 |
| `COMM_TENANT_SEND_ENABLED` | `.env.communications` (sender) | `false` | M5 |
| Feature keys `COMMUNICATIONS_EMAIL`, `_BULK`, `_WORKFLOW`, `_API`, `_CAMPAIGNS`, `COMMUNICATIONS_EMAIL_DOMAINS` | database, per workspace (missing row = off) | off everywhere | per pilot workspace in M1/M4/Phase S |
| `TenantEmailRouting.state` | database, per workspace (missing row = `LEGACY`) | `LEGACY` | M6 |
| `CommunicationEmergencyStop.active` | database (singleton) | `false` | kill switch only |

`COMM_SES_SEND_MODE` (P1) applies to tenant sends too. There is no separate tenant send mode (see G-W4).

## Who does what, and rules for every step

Same roles and rules as the P1 runbook ("Who does what", "Rules for every step", "Session setup"): secrets only at hidden prompts, paste back only what a step asks, one step at a time, laptop blocks in zsh without `#` comments and with `--profile unnatify-production --region ap-south-1 --no-cli-pager` on every AWS command, VPS blocks in bash inside tmux from `/opt/unnatify-crm`, nothing between **02:30 and 04:00 IST**. Reuse the P1 session setup (`DC`, `DCC`, `V`, `readyz`) and its read-only SQL shape:

```bash
sudo $DC exec -T postgres psql -X -U crm_admin -d crm -v ON_ERROR_STOP=1 <<'SQL'
set default_transaction_read_only = on;
select current_user, current_database();
SQL
```

Every "SQL" block below is pasted between `set default_transaction_read_only = on;` and `SQL` in that shape. Only steps marked **write** change anything, and none of them is a hand-written SQL write: every data change goes through an audited screen.

---

## Phase A: preconditions (all ticked before anything below)

| # | Who | Check | How / read-back | Stop if |
|---|---|---|---|---|
| A1 | Owner + Engineering | **P0 exit recorded** (P0 PROGRESS) including the restricted-login release B2-6 | `sudo deploy/vps/scripts/harden-db-roles.sh --check; echo "exit $?"` | not `HARDENED` / exit 0 |
| A2 | Owner + Engineering | **P1 runbook done through Phase J**, recorded in the P1 ledger: its amended Phase B applied 0171–0205 with this runbook's Phase B notes read first; D–J passed; staff canary window closed without a stop condition | P1 ledger entries; the P1 J3 queries clean | any P1 phase not recorded, or a P1 stop condition open |
| A3 | Owner | **Green CI on the one release commit** (typecheck, typecheck:comm, lint, unit, PG16 harness, communications image build, lockfile check) and the full vitest gate on that snapshot | `cd /Users/arjunh/Documents/crm && gh run list --workflow ci.yml --limit 5` | not `completed success`. The branding handoff records full-suite failures on 14 Dec (Reports module gate, `provider-secrets-at-rest`) that must be green or explicitly accepted before this release |
| A4 | Owner | **Written approval for this runbook's scope**, naming the commit/`V`, Phases B–L now, and M–T each approved separately when reached | LEDGER entry (date, scope) | no recorded approval |
| A5 | Owner | **Two-tenant isolation check passed on the release commit** (Phase K1, disposable PG16, never production) | the script's `SUMMARY` line and exit code, recorded | exit non-zero, or a FAIL line not explained in Phase K |
| A6 | Owner | **Inputs available for the phase you are about to run** (see "Owner inputs still needed") | LEDGER | the phase's input is missing |

> **Update 2026-12-15 (coordinator):** answered on 14 Dec (P2 ledger): **I1** pilot = Unnati Vidya; **I8** round-trip test on **`unnatividya.com`** itself (owner knowingly chose the website's domain; only new DKIM/bounce records are added, the website's records and the website itself are untouched); **I9** staff allowlist = `admin@unnatividya.com`; **canary minimum = none** (WP-N health checks only); **reputation enforcement = owner-switched** (stays observe until the owner turns it on); **DKIM restart = yes** (in A2). Still open: **I3 prices** (owner sets in Platform admin › Email credits), I6 per workspace + postal address (each workspace), AWS approvals A1/A2/A3/P3-AWS3 at their steps.

---

## Phase B: migrations 0171–0205 (applied once, by P1 Phase B2)

There is **one** migration moment: P1 runbook step B2 (`deploy.sh "$V"`), which runs the `migrate` service and only then starts the new image. That ordering is what satisfies every "apply before the image" note below. **Never** start the new image without its migrations (no partial deploy, no `--skip-migrate`-style shortcut), and never run migrations by hand.

> **ROLL FORWARD ONLY.** Once 0186 has applied, the previous CRM image can no longer launch legacy campaigns (its `ON CONFLICT` doesn't name the new partial unique index on `MarketingCampaignRecipient`; WP-3A report §6). 0195 and 0197 are read on every email enqueue by the new code, and an older image would route a workspace that moved to SES back through B10 (WP-N §2). `rollback.sh` / P1 K9 are therefore **not** safe fallbacks after this deploy. Fix forward; stop harm with the kill switches in Phase T (emergency stop, routing rollback, flags, feature keys).

**B0. Pre-flight (read before P1 B2; nothing to run).**

| Migration | Work package | Before-image / release note |
|---|---|---|
| 0171 `communication_lifecycle_platform_intents` | P1 WP-4 | P1 runbook |
| 0172 `comm_service_schema` | P1 WP-2 | P1 B4/B5 (`comm-service-role.sh`) |
| 0173 `communication_tenant_domains` | P2 domain slice | Domain registry. Seeds PLATFORM ownership rows for `unnatify.com`, `auth.`, `notify.`, `bounce.auth.`, `bounce.notify.` |
| 0175 `invitations_forced_password_change` | P1 WP-10 | P1 B2 release note (forced password change for admin-created users) |
| 0176 `platform_intent_tenant_invite_policies` | P1 WP-12A | — |
| 0177 `comm_query_indexes`, 0178 `comm_projection_discovery_indexes` | P1 | indexes only |
| 0179 `communication_gates` | P2 WP-A | Feature keys default off by code rule (no entitlement rows written); emergency stop singleton |
| 0180 `communication_senders` | P2 WP-G | `SenderIdentity` columns + four tables. Legacy senders (`kind` null) unchanged |
| 0181 `communication_recipient_consent` | P2 WP-H | **Data migration**: legacy email suppressions, consent opt-outs and `MarketingPreference` opt-outs are copied (legacy tables only read). Non-ASCII rows are listed as issues and finished by the `communications.processSuppressionExpiry` job. The legacy B10 queue starts refusing what the new tables block |
| 0182 `communication_credit_ledger` | P2 WP-I | No price is seeded (I3 = decide later): every billable client send fails closed `PRICE_NOT_CONFIGURED` until a price version exists |
| 0183 `comm_attempt_claim_fence` | P1 M-3 | P1 B4 `--check` check 19 |
| 0184 `communication_configuration_sets` | P2 WP-F | **Before the image** (the claim writes it) |
| 0185 `communication_sent_snapshots` | P2 WP-K | Snapshots sealed with the G5 keyring (`G5_V2`) |
| 0186 `communication_campaign_foundation` | P3 WP-3A | **Roll forward only** (box above) |
| 0187 `communication_template_catalogue` | P3 WP-3B | Hashes every existing `CommunicationTemplate` row by an in-place no-op update; immutability trigger from then on |
| 0188 `communication_send_intent_links` | P2 WP-J | Outbox link columns, per-tenant discovery indexes |
| 0189 `communication_campaign_audiences` | P3 WP-3D | — |
| 0190 `communication_campaign_scheduling` | P3 WP-3E | — |
| 0191 `communication_reputation` | P3 WP-3K | Settings singleton (thresholds, account quota default 50,000) |
| 0193 `communication_campaign_approvals` | P3 WP-3H | **Before the image** |
| 0194 `communication_timeline` | P2 WP-L | **Before the image.** Adds three `Activity` columns and two feed indexes (statement timeout 120 s). The WP-L report's "create the indexes concurrently beforehand" can't be done before the columns exist, so let 0194 build them, in a quiet window (not 02:30–04:00 IST). Engineering can't size `Activity` from here: record `select count(*) from "Activity";` (read-only) before B2 |
| 0195 `communication_email_routing` | P2 WP-N | **Before the image** (a missing table fails closed and stops email enqueue) |
| 0196 `communication_campaign_execution` | P3 WP-3F | — |
| 0197 `lead_do_not_contact_flags` | DNC (owner decision 14 Dec) | **Before the image. Data migration and behaviour change for every workspace at deploy:** each legacy email opt-out becomes `Lead.doNotEmail = true` (a marketing-only opt-out becomes Do not Email for **all** email), with one MIGRATION history row each. Do not Email then blocks all email to that lead on every path |
| 0198 `tenant_branding_domains` | Tenant branding | `TenantBranding`; a unique index on the existing `FileObject (tenantId, id)` (built inside the migration, not concurrently) |
| 0199 `communication_analytics` | P3 WP-3L | statement timeout 120 s |
| 0200 `communication_campaign_ab_resend` | P3 WP-3I | **Before the image** (reads `abTest`) |
| 0201 `communication_routing_rules` | P3 WP-3J | **Before the image** (writes outbox routing columns) |
| 0202 `automation_engagement` | P3 WP-3N | **Before the image** |
| 0203 `import_job_row_report` | P3 WP-3M | **Before the image** |

Also visible to every workspace from the moment the image starts (release notes, not flags): legacy campaigns skip approval unless a review is requested (P3-05); new-model templates are refused on the legacy path (`TEMPLATE_REQUIRES_COMMUNICATIONS_PATH`, 409); WP-3N template steps fail on LEGACY routing (`TEMPLATE_STEP_REQUIRES_COMMUNICATIONS`); Do not Call is checked by click-to-call, call campaigns and the voice bot; workspace logos appear in the menu, sign-in pages and public forms once a Tenant Admin saves one; imports run in their workspace's context (P3M-F1).

**B1. Read back after P1 B2** (operator, SQL):

```sql
select count(*) as files, count(*) filter (where status = 'APPLIED') as applied, min(id), max(id)
  from "SchemaMigration" where id ~ '^0(17[1-9]|18[0-9]|19[0-9]|20[0-3])_';
select id, status from "SchemaMigration" where id ~ '^0(17|18|19|20)' and status <> 'APPLIED';
select code, status, count(*) from "CommunicationPreferenceMigrationIssue" group by 1, 2 order by 1, 2;
select source, count(*) from "LeadContactFlagChange" group by 1 order by 1;
select count(*) as leads_do_not_email from "Lead" where "doNotEmail";
select count(*) as price_versions from "CommunicationPriceVersion";
select active from "CommunicationEmergencyStop";
```

- **Expect:** `31 | 31 | 0171_… | 0203_…`; the second query returns no rows; issue counts recorded (UNNORMALIZED/COLLISION rows are expected if legacy data had them); only `MIGRATION` history rows (their count equals the number of migrated opt-out leads); `price_versions = 0`; `active = f` (or no row).
- **Stop if:** fewer than 31 rows, any row not `APPLIED`, or a history source other than `MIGRATION` before anyone used the new screens.
- **Rollback:** none (roll forward only).

**B2. Hardening and comm reader after the migrations** (operator):

```bash
sudo deploy/vps/scripts/harden-db-roles.sh --check | tail -3
sudo deploy/vps/scripts/comm-service-role.sh
sudo deploy/vps/scripts/comm-service-role.sh --check; echo "exit $?"
```

- **Expect:** `HARDENED` (check 14 lists the append-only tables, check 20 the owner rights); `comm-service-role.sh --check` ends `READY`, exit 0. The second command re-applies `comm_admin_grant_crm_reader('crm_app')`, which WP-I (attempt reconciliation), WP-L (timeline backfill) and WP-M (Email health) need.
- **Stop if:** `NOT HARDENED`. Paste the FAIL lines: the append-only list drift found during P2 (`CommunicationConsentEvent`, `CommunicationPurposeBasisChange`, `MarketingCampaignVersion`, `MarketingCampaignVariant`) was reported fixed by WP-H/WP-3A, but no report shows `check-db-roles.sql` run against the final 0203 chain.
- **Rollback:** none needed (read-only checks and an idempotent grant).

**Evidence for Phase B:** the `deploy.sh` pending list (from P1 B2), the B1 output, the B2 lines, the `Activity` row count recorded before B2.

---

## Phase C: Caddy and branding, dark (operator, right after P1 B2)

The new Caddyfile ships in the release (shared CRM policy snippet, private `/api/internal/tenant-domains/allow` ask endpoint, on-demand TLS catch-all; the Unnati Vidya site blocks are unchanged). It is validated and reloaded **once**, separately from the image.

**C1. Custom domains stay off:**

```bash
sudo grep -E '^(TENANT_CUSTOM_DOMAINS_ENABLED|APP_URL|APP_DOMAIN)=' deploy/vps/.env
```

- **Expect:** `TENANT_CUSTOM_DOMAINS_ENABLED=false` (or the line absent, which also means off), `APP_URL=https://<canonical CRM host>`, `APP_DOMAIN=<canonical host>`.
- **Stop if:** `TENANT_CUSTOM_DOMAINS_ENABLED=true`, or `APP_URL` isn't the canonical public HTTPS address. **Rollback:** set it to `false` and recreate web (`sudo $DC up -d --no-deps --force-recreate --wait web`).

**C2. Validate, then reload Caddy** (two separate commands):

```bash
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T caddy caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
```

```bash
sudo docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile
```

- **Expect:** `Valid configuration`, then no error from the reload.
- **Stop if:** validation fails. Don't reload; the running Caddy keeps its previous configuration. Paste the error.
- **Rollback:** restore the previous `deploy/vps/caddy/Caddyfile` from the previous release checkout, validate, reload.

**C3. Re-check the canonical CRM and the independent website** (laptop or VPS):

```bash
curl -sS -o /dev/null -w '%{http_code}\n' https://<APP_DOMAIN>/api/health
curl -sS -o /dev/null -w '%{http_code}\n' https://<APP_DOMAIN>/login
curl -sS -o /dev/null -w '%{http_code}\n' 'https://<APP_DOMAIN>/api/internal/tenant-domains/allow?domain=x'
curl -sS -o /dev/null -w '%{http_code}\n' https://<WEBSITE_DOMAIN>/
head -c 31457280 /dev/zero | curl -s -o /dev/null -w '%{http_code}\n' -X POST -H 'Content-Type: application/octet-stream' --data-binary @- https://<APP_DOMAIN>/api/auth/login
```

- **Expect:** `200`, `200`, **`404`**, the website's normal code (`200`), `413`.
- **Stop if:** the allow endpoint answers anything but 404, the website or CRM changed behaviour, or the body limit answers 503. **Rollback:** as C2.

**C4. `sharp` works inside the web image** (the logo pipeline decodes and re-encodes with it):

```bash
sudo $DC exec -T web node -e "const s=require('sharp');s({create:{width:2,height:2,channels:3,background:'#ffffff'}}).png().toBuffer().then(b=>console.log('sharp-ok',b.length)).catch(e=>{console.error('sharp-failed',e.message);process.exit(1)})"
```

- **Expect:** `sharp-ok <bytes>`.
- **Stop if:** `sharp-failed` or a module-not-found error: logo upload would fail. The rest of the release isn't affected; report it before any Tenant Admin uploads a logo.

**C5. Branding smoke (owner, browser, internal workspace):** Settings → Workspace → Branding & domain: upload a PNG logo, save, see it in the workspace menu; copy the generated `https://<APP_DOMAIN>/login?workspace=<key>` link and open it in a private window: the logo shows, sign-in works as before. Don't add a custom subdomain yet (Phase R).

**Evidence for Phase C:** the C1 grep, `Valid configuration`, the five status codes, `sharp-ok`, the C5 result (date, workspace).

---

## Phase D: restricted-login (B2-6) grants

**What production has today.** After P0's hardening, the CRM login `crm_app` keeps BYPASSRLS (owner decision D5 = A) and receives SELECT/INSERT/UPDATE/DELETE on every table the migration owner `crm_owner` creates through default privileges; the append-only tables lose UPDATE/DELETE/TRUNCATE through the migrations and the hardening lists. **No separate tenant runtime login exists in production yet** (`ENFORCE_TENANT_RLS=false`, `TENANT_DATABASE_URL` empty). The consolidated list below is what that **restricted tenant runtime login** needs when phase F creates it, and what the local/CI grant step (`scripts/db-setup-tenant-role-local.js`) must cover. Locally that script grants blanket DML on schema `public` and revokes UPDATE/DELETE/TRUNCATE on three append-only tables; row security and triggers do the rest.

**D1. Consolidated grant list for the restricted tenant runtime login** (from every report; S = SELECT, I = INSERT, U = UPDATE, D = DELETE; row security narrows every one of them):

| Table(s) | Migration / report | Runtime needs |
|---|---|---|
| `CommunicationDomainSettings`, `CommunicationSesTenant`, `CommunicationDomain`, `CommunicationProvisioningJob`, `CommunicationDomainCheck` | 0173, domain slice | S I U D |
| `CommunicationDomainOwnership` | 0173 | **nothing** (platform registry, owner path only) |
| `CommunicationEmergencyStop` | 0179, WP-A | S only |
| `CommunicationSenderPermission`, `CommunicationSenderDefault`, `CommunicationSenderSettings`, `CommunicationReplyToAddress` (+ existing `SenderIdentity`) | 0180, WP-G | S I U D |
| `CommunicationConsentPurpose`, `CommunicationRecipient`, `CommunicationRecipientLink`, `CommunicationConsentState`, `CommunicationSuppressionEntry`, `CommunicationPreferenceSettings`, `CommunicationPreferenceMigrationIssue` | 0181, WP-H | S I U D |
| `CommunicationConsentEvent`, `CommunicationPurposeBasisChange` | 0181, WP-H (append-only) | S I |
| `CommunicationCreditAccount`, `CommunicationCreditBucket`, `CommunicationCreditReservation`, `CommunicationCreditAllocation` | 0182, WP-I | S I U (policies: account read-only; buckets only INCLUDED/POSTPAID inserts and running totals) |
| `CommunicationCreditEntry` | 0182, WP-I (append-only) | S I (send-path entry types only); also read by WP-3N's HOLD check |
| `CommunicationPriceVersion` | 0182 | S only |
| `CommunicationCreditReconciliationRun`, `CommunicationCreditMismatch`, `CommunicationPlatformUsageDaily` | 0182 | **nothing** (owner path) |
| `CommunicationConfigurationSet` | 0184, WP-F / WP-J | S (WP-F lists "no grants"; WP-J reads it at intent and claim) |
| `CommunicationSentSnapshot` | 0185, WP-K | S I U D (D limited by trigger to DELETED rows) |
| `CommunicationOutbox` (existing; new columns 0186/0188/0201) | WP-J | S I U (writes intents) |
| `MarketingCampaignVersion`, `MarketingCampaignVariant` | 0186, WP-3A (append-only) | S I |
| `MarketingCampaignRun` (+ existing `MarketingCampaign`, `MarketingCampaignRecipient`) | 0186 | S I U D |
| `CommunicationTemplateFolder` (+ existing `CommunicationTemplate`) | 0187, WP-3B | S I U D |
| `PlatformCommunicationTemplate` | 0187 | S (policy: PUBLISHED rows only) |
| `MarketingCampaignAudienceDefinition`, `MarketingCampaignAudienceSnapshotMember`, `MarketingCampaignAudienceExclusion` | 0189, WP-3D (append-only) | S I |
| `MarketingCampaignAudienceSnapshot` | 0189 | S I U D |
| `CommunicationSendingState`, `CommunicationSendingStateEvent`, `CommunicationReputationMessage`, `CommunicationReputationWindow`, `CommunicationReputationSettings` | 0191, WP-3K / WP-N | S only (SELECT-only policies; state changes on the owner path) |
| `CommunicationReputationCursor` | 0191 | **nothing** |
| `CommunicationApprovalPolicy`, `CommunicationApprovalRequest` | 0193, WP-3H | S I U D |
| `CommunicationMessageEvent` | 0194, WP-L | S |
| `CommunicationNotificationSetting` | 0194, WP-L | S I U |
| `TenantEmailRouting` | 0195, WP-N | S only (SELECT-only policy) |
| `MarketingCampaignDispatchChunk` | 0196, WP-3F | S I U |
| `MarketingCampaignRunEvent` | 0196 (append-only) | S I |
| `LeadContactFlagChange` (+ the four `Lead` columns) | 0197, DNC | S I |
| **`TenantBranding`** (+ existing `FileObject` for its file references) | 0198, branding | S I U D for the **CRM tenant runtime only**. **Never** grant it, `FileObject` or any general CRM table to `comm_service` |
| `CommunicationMessageDimension`, `CommunicationTrackingEvent`, `CommunicationRollupHourly`, `CommunicationRollupDaily`, `CommunicationRollupDirty`, `CommunicationRollupReconciliation` | 0199, WP-3L | S I U D (owner path computes rollups) |
| `CommunicationLinkCatalogue` | 0199 (append-only) | S I |
| `CommunicationAnalyticsState` | 0199 | **nothing** |
| `CommunicationRoutingRule` | 0201, WP-3J | S I U |
| `CommunicationRoutingRuleVersion` | 0201 (append-only) | S I |
| `AutomationMessageLink`, `AutomationEngagementCursor`, `AutomationEngagementDelivery` | 0202, WP-3N | S I U, **no D** |
| `ImportJob."report"` | 0203, WP-3M | nothing new (table grant covers the column) |
| `PlatformMessageIntent`, `PlatformEmailSuppression`, `PlatformCommunicationSettings`, `CommunicationEventProjection`, `CommServiceNonce` | 0171/0172 (P1) | as the P1 reports: insert-only invite policy on intents; the rest owner path |
| schema `comm` (`attempt`, `attempt_result`, `provider_event_inbox`, `service_heartbeat`) | 0172 | **Do not grant to the tenant runtime** (see G-W1). `crm_app` only, through `comm_admin_grant_crm_reader('crm_app')` (B2) |

And for the other logins: **`comm_service`** gets nothing new in schema `public` (every report: "comm_service none"); **`crm_app`** needs nothing beyond default privileges plus the comm reader re-grant in B2.

**D2. Read back the production grants** (operator, SQL):

```sql
with t as (
  select c.oid, c.relname from pg_class c join pg_namespace n on n.oid = c.relnamespace
   where n.nspname = 'public' and c.relkind = 'r'
     and c.relname ~ '^(Communication|MarketingCampaign(Version|Variant|Run|Audience|Dispatch)|TenantEmailRouting|TenantBranding|LeadContactFlagChange|Automation(MessageLink|Engagement)|PlatformCommunicationTemplate)')
select 'crm_app missing SELECT' as problem, relname from t where not has_table_privilege('crm_app', oid, 'SELECT')
union all select 'comm_service can read', relname from t where has_table_privilege('comm_service', oid, 'SELECT')
union all select 'crm_app can UPDATE append-only', relname from t
 where relname in ('CommunicationCreditEntry','CommunicationConsentEvent','CommunicationPurposeBasisChange','MarketingCampaignVersion','MarketingCampaignVariant','MarketingCampaignAudienceDefinition','MarketingCampaignAudienceSnapshotMember','MarketingCampaignAudienceExclusion','CommunicationSendingStateEvent','MarketingCampaignRunEvent','LeadContactFlagChange','CommunicationLinkCatalogue','CommunicationRoutingRuleVersion')
   and has_table_privilege('crm_app', oid, 'UPDATE')
order by 1, 2;
select has_table_privilege('comm_service', '"TenantBranding"', 'SELECT') as svc_branding, has_table_privilege('comm_service', '"FileObject"', 'SELECT') as svc_files;
```

- **Expect:** the first query returns **no rows**; the second `f | f`.
- **Stop if:** any row. **Rollback:** none (read-only). A missing grant is repaired by re-running `harden-db-roles.sh` (it repairs ownership and grants), never by a hand-written GRANT.

**Evidence for Phase D:** the D2 output.

---

## Phase E: new secret files (operator, VPS) — only after the matching AWS approval (Phase F)

Same pattern as P1 Phase C6: hidden prompts, `umask 077`, `.new` then `mv`, nothing echoed, `clear` afterwards.

**E1. Provisioner key** (after A2, step F2):

```bash
sudo bash -c 'set -eu; umask 077; f=/opt/unnatify-secrets/comm/aws_ses_provisioner; read -rsp "unnatify-prod-comm-provision access key id: " K; echo; read -rsp "unnatify-prod-comm-provision secret access key: " S; echo; printf "[comm-provision]\naws_access_key_id = %s\naws_secret_access_key = %s\n" "$K" "$S" > "$f.new"; unset K S; chown 10010:root "$f.new"; chmod 400 "$f.new"; mv "$f.new" "$f"'
clear
```

**E2. Tenant sender key** (after A3, step F3):

```bash
sudo bash -c 'set -eu; umask 077; f=/opt/unnatify-secrets/comm/aws_ses_sender_tenant; read -rsp "unnatify-prod-comm-send-tenant access key id: " K; echo; read -rsp "unnatify-prod-comm-send-tenant secret access key: " S; echo; printf "[comm-send-tenant]\naws_access_key_id = %s\naws_secret_access_key = %s\n" "$K" "$S" > "$f.new"; unset K S; chown 10010:root "$f.new"; chmod 400 "$f.new"; mv "$f.new" "$f"'
clear
```

**E3. `.created` date files** (the IAM key's creation date, UTC, `YYYY-MM-DD`; IAM shows it in F2/F3):

```bash
printf '%s\n' 'YYYY-MM-DD' | sudo tee /opt/unnatify-secrets/comm/aws_ses_provisioner.created > /dev/null
printf '%s\n' 'YYYY-MM-DD' | sudo tee /opt/unnatify-secrets/comm/aws_ses_sender_tenant.created > /dev/null
```

**E4. Point Compose at them** (`sudoedit deploy/vps/.env`; paths only; keep a root-only copy first: `sudo cp -p deploy/vps/.env deploy/vps/.env.before-p2 && sudo chmod 600 deploy/vps/.env.before-p2`):

```
COMM_AWS_PROVISIONER_HOST_FILE=/opt/unnatify-secrets/comm/aws_ses_provisioner
COMM_AWS_SENDER_TENANT_HOST_FILE=/opt/unnatify-secrets/comm/aws_ses_sender_tenant
```

Leave the second line out until A3 is approved and E2 is done (unset = `/dev/null`, tenant sends impossible).

**E5. Read back:**

```bash
sudo sh -c "stat -c '%a %u:%g %n' /opt/unnatify-secrets/comm/aws_ses_provisioner* /opt/unnatify-secrets/comm/aws_ses_sender_tenant*" 2>&1   # the glob must expand as root: the folder is 0700
sudo python3 deploy/vps/scripts/check-upgrade-env.py 2>&1 | grep -iE 'provisioner|tenant sender|rotation' || echo no-warnings
sudo $DCC config --quiet && echo config-ok
```

- **Expect:** `400 10010:0` for both key files (the `.created` files are root-owned and readable by root; their mode isn't checked), no `.new` files, `no-warnings` (or only a rotation warning you understand), `config-ok`.
- **Stop if:** a different owner or mode, a `.new` file, or `check-upgrade-env.py` warns that a `.created` date is missing or malformed.
- **Rollback:** `sudo rm` the file(s), restore `.env.before-p2`. Rotation: every 90 days (P1 Q3); `check-upgrade-env.py` warns from day 80. Set calendar reminders from the `.created` dates.

**Evidence for Phase E:** the E5 output (names, owners, modes only).

---

## Phase F: AWS approvals (owner, laptop, zsh) — each asked and approved separately, when its phase is next

Engineering performs none of these. Each step: the approval text, the commands, the read-back, negative tests (the only acceptable result is `AccessDenied…`), and a rollback. Start each laptop session with the P1 session setup (`get-caller-identity` must print `433464105528`). Write policy files into a private scratch folder:

```zsh
D=$(mktemp -d); chmod 700 $D; echo $D
```

### F1. A1 — topic policy statement for `unnatify-prod-tenant-*` (needed before M3)

**Approval text:** "Add statement `AllowSesTenantConfigSets` to the `unnatify-ses-events` topic policy, allowing `ses.amazonaws.com` to `sns:Publish` from `arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-tenant-*` with `AWS:SourceAccount = 433464105528`. `OwnerManage` and `AllowSesPlatformConfigSets` stay unchanged." (WP-F report §4; p2-1 §5.)

```zsh
aws sns get-topic-attributes --topic-arn arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events --profile unnatify-production --region ap-south-1 --no-cli-pager --query Attributes.Policy --output text > $D/topic-policy-before.json
python3 -c 'import json,sys; p=json.load(open(sys.argv[1])); assert "AllowSesTenantConfigSets" not in [s.get("Sid") for s in p["Statement"]]; p["Statement"].append({"Sid":"AllowSesTenantConfigSets","Effect":"Allow","Principal":{"Service":"ses.amazonaws.com"},"Action":"sns:Publish","Resource":"arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events","Condition":{"StringEquals":{"AWS:SourceAccount":"433464105528"},"ArnLike":{"AWS:SourceArn":"arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-tenant-*"}}}); json.dump(p,open(sys.argv[2],"w"),indent=1); print([s.get("Sid") for s in p["Statement"]])' $D/topic-policy-before.json $D/topic-policy-after.json
aws sns set-topic-attributes --topic-arn arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events --attribute-name Policy --attribute-value file://$D/topic-policy-after.json --profile unnatify-production --region ap-south-1 --no-cli-pager
bash deploy/aws/p1/verify-event-pipeline.sh
```

- **Expect:** the Python line prints the existing Sids plus `AllowSesTenantConfigSets` (and refuses if it is already there); `set-topic-attributes` prints nothing; the verify script prints `verified: topic policy (…)` with both patterns and `ok: event pipeline verified`.
- **Stop if:** any `STOP:` line, or the Sid list is missing `OwnerManage` / `AllowSesPlatformConfigSets`.
- **Rollback:** `aws sns set-topic-attributes … --attribute-value file://$D/topic-policy-before.json …`, then the verify script again. Keep `$D/topic-policy-before.json` until M3 has passed.

### F2. A2 — provisioner IAM user, with the WP-F amendment (needed before M1; the amendment before M3)

**Approval text:** "Create IAM user `unnatify-prod-comm-provision` (no console), inline policy `unnatify-prod-comm-provision` as below, one access key stored only in `/opt/unnatify-secrets/comm/aws_ses_provisioner`. Create and read only, plus restarting DKIM verification on client identities, `ap-south-1` only, no delete, no send, explicit denies on platform identities, platform configuration sets and the platform tenant." The policy is the DOMAIN-SETUP report §6 draft **with the WP-F §4 amendment already applied** (narrowed platform deny, `ses:CreateConfigurationSet*` no longer denied, `ses:UpdateConfigurationSetEventDestination` denied, `ClientConfigSets` added) **and, from 14 Dec 2026 (owner approval, G-W6), `ses:PutEmailIdentityDkimAttributes` in `ClientIdentities`** (identity/* only; the platform-identity deny still applies):

```zsh
cat > $D/provision-policy.json <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "ClientTenants", "Effect": "Allow",
      "Action": ["ses:GetTenant", "ses:CreateTenant", "ses:ListTenantResources", "ses:CreateTenantResourceAssociation", "ses:TagResource"],
      "Resource": "arn:aws:ses:ap-south-1:433464105528:tenant/unnatify-prod-tenant-*",
      "Condition": { "StringEquals": { "aws:RequestedRegion": "ap-south-1" } } },
    { "Sid": "ClientIdentities", "Effect": "Allow",
      "Action": ["ses:GetEmailIdentity", "ses:CreateEmailIdentity", "ses:PutEmailIdentityMailFromAttributes", "ses:PutEmailIdentityDkimAttributes", "ses:CreateTenantResourceAssociation", "ses:TagResource"],
      "Resource": "arn:aws:ses:ap-south-1:433464105528:identity/*",
      "Condition": { "StringEquals": { "aws:RequestedRegion": "ap-south-1" } } },
    { "Sid": "ClientConfigSets", "Effect": "Allow",
      "Action": ["ses:GetConfigurationSet", "ses:CreateConfigurationSet", "ses:GetConfigurationSetEventDestinations", "ses:CreateConfigurationSetEventDestination", "ses:CreateTenantResourceAssociation", "ses:TagResource"],
      "Resource": "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-tenant-*",
      "Condition": { "StringEquals": { "aws:RequestedRegion": "ap-south-1" } } },
    { "Sid": "DenyPlatformResources", "Effect": "Deny", "Action": "ses:*",
      "Resource": [
        "arn:aws:ses:ap-south-1:433464105528:identity/unnatify.com",
        "arn:aws:ses:ap-south-1:433464105528:identity/auth.unnatify.com",
        "arn:aws:ses:ap-south-1:433464105528:identity/notify.unnatify.com",
        "arn:aws:ses:ap-south-1:433464105528:identity/admin@unnatividya.com",
        "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-platform-*",
        "arn:aws:ses:ap-south-1:433464105528:tenant/unnatify-platform*" ] },
    { "Sid": "DenySendingDeletesUntag", "Effect": "Deny",
      "Action": ["ses:SendEmail", "ses:SendRawEmail", "ses:SendBulkEmail", "ses:Delete*", "ses:UntagResource", "ses:PutAccount*", "ses:PutConfigurationSet*", "ses:UpdateConfigurationSetEventDestination"],
      "Resource": "*" },
    { "Sid": "DenyOtherRegions", "Effect": "Deny", "Action": "ses:*", "Resource": "*",
      "Condition": { "StringNotEquals": { "aws:RequestedRegion": "ap-south-1" } } }
  ]
}
JSON
aws accessanalyzer validate-policy --policy-type IDENTITY_POLICY --policy-document file://$D/provision-policy.json --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'findings[].[findingType,issueCode]' --output text
```

**Before creating the user** (both drafts are marked "NOT validated"): confirm every action name, resource type and condition key in the Service Authorization Reference; whether tag-on-create needs `ses:TagResource`; which ARN `CreateTenantResourceAssociation` is authorised against; whether the tenant ARN carries an id suffix. Paste the `validate-policy` findings. **Stop if** any `ERROR` or `SECURITY_WARNING` finding. Then:

```zsh
aws iam create-user --user-name unnatify-prod-comm-provision --tags Key=Project,Value=Unnatify Key=Environment,Value=prod Key=ManagedBy,Value=communications --profile unnatify-production --region ap-south-1 --no-cli-pager --query User.Arn --output text
aws iam put-user-policy --user-name unnatify-prod-comm-provision --policy-name unnatify-prod-comm-provision --policy-document file://$D/provision-policy.json --profile unnatify-production --region ap-south-1 --no-cli-pager
aws iam create-access-key --user-name unnatify-prod-comm-provision --profile unnatify-production --region ap-south-1 --no-cli-pager --output json
```

Copy `AccessKeyId` and `SecretAccessKey` from the last output straight into a new password-manager entry, then run `clear`. Never paste them anywhere else. Note the `CreateDate` (for E3).

- **Expect:** `arn:aws:iam::433464105528:user/unnatify-prod-comm-provision`; no output from `put-user-policy`.
- **Negative tests** (run on the VPS host in the isolated hidden-input shell of P1 G1, with this user's key; each must end `AccessDenied…`): `sesv2 send-email` from any identity; `sesv2 delete-email-identity --email-identity example.test`; `sesv2 create-configuration-set --configuration-set-name unnatify-prod-platform-x`; `… --configuration-set-name other-x`; `sesv2 put-configuration-set-tracking-options --configuration-set-name unnatify-prod-tenant-x-mkt`; `sesv2 delete-configuration-set --configuration-set-name unnatify-prod-tenant-x-tx`; `sesv2 get-email-identity --email-identity auth.unnatify.com`; (14 Dec 2026) `sesv2 put-email-identity-dkim-attributes --email-identity auth.unnatify.com --signing-enabled`; any call with `--region us-east-1`. A NotFound or validation error **does not count** (it means the call was allowed).
- **Rollback:** `aws iam list-access-keys --user-name unnatify-prod-comm-provision …`, `aws iam update-access-key … --status Inactive …`; removing the user entirely (delete key, delete user policy, delete user) is a separate owner decision.
- **DKIM restart (14 Dec 2026, owner approved, G-W6):** `ses:PutEmailIdentityDkimAttributes` is now in `ClientIdentities` above. The provisioner uses it only to restart DKIM verification after VERIFICATION_TIMED_OUT (`SigningEnabled=true`, own tagged identity, DKIM FAILED/TEMPORARY_FAILURE, at most once per 6 h per domain; `reports/DKIM-RESTART-REPORT.md`). If A2 was already applied without it, add the action with `put-user-policy` (same file) before M2; until then a restart ends FAILED `SES_ACCESS_DENIED` and the domain stays timed out.

**A2 amendment 2 (15 Dec 2026, found in production; owner approval required):** the first real domain setup failed `SES_ACCESS_DENIED`. CloudTrail: `GetTenant … on resource: * because no identity-based policy allows the ses:GetTenant action`. For a tenant that doesn't exist yet, SES authorises `GetTenant` (and, by the same logic, `CreateTenant` and its tag-on-create `TagResource`) against `*`, not the tenant ARN, so `ClientTenants` (scoped to `tenant/unnatify-prod-tenant-*`) can't match. The amendment adds `TenantLookupBeforeCreate` (read-only `GetTenant` on `*`, Mumbai only) and `TenantCreateTagged` (`CreateTenant` + `TagResource` on `*`, only with the provisioner's exact tag set `Project=Unnatify`, `Environment=prod`, `ManagedBy=communications`, plus `CrmTenant`). Residual risk: `CreateTenant` has no tenant-name condition key, so the `tenant/unnatify-platform*` deny can't apply at create time; a stolen provisioner key could create an extra, empty, tagged tenant (no sending, no identity). The explicit platform denies still apply to every existing platform resource. **Delivered as a separate customer managed policy** (an inline user policy is limited to 2,048 characters and the amended inline policy was refused with `LimitExceeded`): `unnatify-prod-comm-provision-tenant-create`, attached to the user; the inline policy above stays as it was (its explicit denies still apply across both). Document:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "TenantLookupBeforeCreate", "Effect": "Allow", "Action": "ses:GetTenant", "Resource": "*",
      "Condition": { "StringEquals": { "aws:RequestedRegion": "ap-south-1" } } },
    { "Sid": "TenantCreateTagged", "Effect": "Allow", "Action": ["ses:CreateTenant", "ses:TagResource"], "Resource": "*",
      "Condition": { "StringEquals": { "aws:RequestedRegion": "ap-south-1", "aws:RequestTag/ManagedBy": "communications", "aws:RequestTag/Project": "Unnatify", "aws:RequestTag/Environment": "prod" },
                     "ForAllValues:StringEquals": { "aws:TagKeys": ["Project", "Environment", "ManagedBy", "CrmTenant"] } } }
  ]
}
```

Then the "Retry setup" action on the failed domain (CRM, 15 Dec 2026).

### F3. A3 — tenant-business send user (needed before M5)

**Approval text:** "Create IAM user `unnatify-prod-comm-send-tenant` (no console), inline policy as below (WP-F report §4, updated from p2-1 §6), one access key stored only in `/opt/unnatify-secrets/comm/aws_ses_sender_tenant` as `[comm-send-tenant]`. It may only `ses:SendEmail` through client tenants and their configuration sets, plus `ses:GetAccount`; platform identities, sets, tenant name and From addresses are denied."

```zsh
cat > $D/send-tenant-policy.json <<'JSON'
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "SendAsClientTenants", "Effect": "Allow", "Action": "ses:SendEmail",
      "Resource": [
        "arn:aws:ses:ap-south-1:433464105528:identity/*",
        "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-tenant-*",
        "arn:aws:ses:ap-south-1:433464105528:tenant/unnatify-prod-tenant-*" ],
      "Condition": { "StringEquals": { "aws:RequestedRegion": "ap-south-1" }, "StringLike": { "ses:TenantName": "unnatify-prod-tenant-*" } } },
    { "Sid": "AccountRead", "Effect": "Allow", "Action": "ses:GetAccount", "Resource": "*",
      "Condition": { "StringEquals": { "aws:RequestedRegion": "ap-south-1" } } },
    { "Sid": "DenyPlatformMail", "Effect": "Deny", "Action": "ses:SendEmail",
      "Resource": [
        "arn:aws:ses:ap-south-1:433464105528:identity/unnatify.com",
        "arn:aws:ses:ap-south-1:433464105528:identity/auth.unnatify.com",
        "arn:aws:ses:ap-south-1:433464105528:identity/notify.unnatify.com",
        "arn:aws:ses:ap-south-1:433464105528:identity/admin@unnatividya.com",
        "arn:aws:ses:ap-south-1:433464105528:configuration-set/unnatify-prod-platform-*",
        "arn:aws:ses:ap-south-1:433464105528:tenant/unnatify-platform*" ] },
    { "Sid": "DenyPlatformTenantName", "Effect": "Deny", "Action": "ses:SendEmail", "Resource": "*",
      "Condition": { "StringLike": { "ses:TenantName": "unnatify-platform*" } } },
    { "Sid": "DenyPlatformFrom", "Effect": "Deny", "Action": "ses:SendEmail", "Resource": "*",
      "Condition": { "StringLike": { "ses:FromAddress": ["*@unnatify.com", "*@*.unnatify.com"] } } },
    { "Sid": "DenyEverythingElse", "Effect": "Deny", "NotAction": ["ses:SendEmail", "ses:GetAccount"], "Resource": "*" },
    { "Sid": "DenyOtherRegions", "Effect": "Deny", "Action": "ses:*", "Resource": "*",
      "Condition": { "StringNotEquals": { "aws:RequestedRegion": "ap-south-1" } } }
  ]
}
JSON
aws accessanalyzer validate-policy --policy-type IDENTITY_POLICY --policy-document file://$D/send-tenant-policy.json --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'findings[].[findingType,issueCode]' --output text
```

Before creating it: confirm in the Service Authorization Reference that `ses:TenantName` and `ses:FromAddress` apply to `SendEmail` and which resources `SendEmail` with a tenant name is authorised against; remove any unsupported condition rather than rely on it. Then create the user, put the policy and create one key exactly as in F2 (names `unnatify-prod-comm-send-tenant`), copying the key into the password manager and running `clear`.

- **Negative tests** (VPS isolated shell, this user's key, recipient `success@simulator.amazonses.com` only; each `AccessDenied…`): From `no-reply@auth.unnatify.com`; configuration set `unnatify-prod-platform-test`; `--tenant-name unnatify-platform`; `--region us-east-1`; `ses:SendRawEmail` (`aws ses send-raw-email …`); any non-SES call (`aws sqs list-queues`). The positive test is M5's simulator send through the service, not a CLI send.
- **Rollback:** deactivate the key (as F2); `COMM_TENANT_SEND_ENABLED=false` (T4).

### F4. P3-AWS3 — SES sending-quota increase (before customer campaigns, Phase S)

Today: **50,000 recipients per rolling 24 h, 14/s**, shared by every workspace and platform auth mail; the P1 auth reserve keeps 3/s and 5,000/24 h. WP-3K caps any workspace at 30 % of the configured account quota. **Input P3-I1 (campaign forecast) is needed to size the request; don't submit without it.**

**Request text (owner submits through the SES console, Account dashboard → "Request a sending quota increase", or AWS Support; approval is not guaranteed):**

> Account 433464105528, region ap-south-1 (Asia Pacific Mumbai). We operate Unnatify, a CRM that sends transactional and opted-in marketing email for client organisations from their own verified domains, each isolated in its own SES tenant and configuration sets. Current quota: 50,000 messages per 24 hours, 14 per second. Requested: **<N> messages per 24 hours and <R> per second**, based on <number> client workspaces, a typical campaign of <size> and a largest of <size>, peak bursts of <size> around <send times>. Safeguards: account-level suppression for bounces and complaints; per-workspace hard-bounce/complaint/unsubscribe suppression and Do-not-Email flags; RFC 8058 one-click unsubscribe on every marketing message; automatic restriction at 3 % bounce / 0.05 % complaint and pause at 5 % / 0.1 %; per-workspace warm-up starting at 500 per day; bounce and complaint alarms on the account.

- **Read-back after approval:** `aws sesv2 get-account --profile unnatify-production --region ap-south-1 --no-cli-pager --query SendQuota` shows the new numbers. Then (owner, write, audited screen) Platform admin › Reputation → settings: set the **account daily quota** to the new `Max24HourSend` (WP-3K's 30 % cap reads this setting, not SES; G-W8). The P1 auth reserve follows `GetAccount` by itself.

### F5. P3-AWS1 — optional, not requested

Read-only SES reputation-entity actions (named `GetReputationEntity` / `ListReputationEntities` in the current API reference; verify against SDK 3.1179.0) for the provisioner identity, to mirror SES tenant reputation status. **Nothing in the code calls them today** (WP-3K §6); the app's own thresholds work without it. If the owner wants it later, it is one more `Allow` statement in F2's policy on `arn:aws:ses:ap-south-1:433464105528:tenant/unnatify-prod-tenant-*`, plus code that doesn't exist yet. P3-AWS2 is **not needed** (tracking uses the CRM's own endpoints, WP-3L). P3-AWS4 is not needed (Q6: no public image bucket).

---

## Phase G: the dark deploy — confirm every new switch is off (operator)

**G1. CRM flags:**

```bash
sudo grep -E '^(COMM_TENANT_DISPATCH_ENABLED|COMM_PROVISIONING_API_ENABLED|COMM_CLICK_TRACKING|COMM_REPUTATION_ENFORCE|TENANT_CUSTOM_DOMAINS_ENABLED|COMM_INTERNAL_API_ENABLED|ENFORCE_TENANT_RLS)=' deploy/vps/.env
sudo grep -E '^(COMM_TENANT_SEND_ENABLED|COMM_TENANT_PROVISIONING_ENABLED|COMM_TENANT_CONFIGURATION_SETS_ENABLED|COMM_SES_SEND_MODE|COMM_SES_EXPECTED_ACCOUNT_ID|COMM_SES_EVENTS_TOPIC_ARN)=' deploy/vps/.env.communications
```

- **Expect:** in `.env`: `COMM_TENANT_DISPATCH_ENABLED` absent or `false`, `COMM_PROVISIONING_API_ENABLED` absent or `false`, `COMM_CLICK_TRACKING` absent or `off`, `COMM_REPUTATION_ENFORCE` absent or `observe`, `TENANT_CUSTOM_DOMAINS_ENABLED=false`, `COMM_INTERNAL_API_ENABLED=true` (from P1 E1), `ENFORCE_TENANT_RLS` absent or `false`. In `.env.communications`: the three tenant switches `false`, `COMM_SES_SEND_MODE` as P1 left it, the production account and topic ARN.
- **Stop if:** any tenant switch is on. **Rollback:** set it off and recreate the container that reads it (web/worker or the comm container).

**G2. Database switches** (SQL):

```sql
select "moduleKey", status, count(*) from "TenantModuleEntitlement" where "moduleKey" like 'COMMUNICATIONS_%' group by 1, 2 order by 1, 2;
select count(*) filter (where enabled) as domain_feature_on from "CommunicationDomainSettings";
select state, count(*) from "TenantEmailRouting" group by 1;
select active from "CommunicationEmergencyStop";
select count(*) as tenant_comm_rows from "CommunicationOutbox" where dispatcher <> 'LEGACY';
select count(*) as engine_campaigns from "MarketingCampaign" where engine = 'COMM_V1';
select count(*) as domains, count(*) filter (where "domainState" <> 'NONE') as custom_domains from "TenantBranding";
```

- **Expect:** no `COMMUNICATIONS_%` row with status `ENABLED`/`TRIAL` (rows may be `DISABLED`); `domain_feature_on = 0`; no routing rows (or only `LEGACY`); `f`; `0`; `0`; `custom_domains = 0`.
- **Stop if:** any differs.

**G3. Provisioner container, dark** (operator). It needs the E1 file only when provisioning is switched on; without A2 it starts with `/dev/null` and reports the missing file. Deploy it only once A2/E1 are done:

```bash
sudo deploy/vps/scripts/deploy-communications.sh "$V" --build --with-provisioner
readyz communications-provisioner
sudo $DCC exec -T communications-provisioner ls /run/secrets
sudo $DCC exec -T communications-provisioner node_modules/.bin/tsx --tsconfig apps/communications/tsconfig.json apps/communications/src/ops/credential-check.ts
```

- **Expect:** last line `==> Deployed communications <V> (ready…)`; readiness with its two files true and `serviceEnabled` / provisioning off; secrets exactly `comm_aws_provisioner comm_signing_keys`; STS caller `arn:aws:iam::433464105528:user/unnatify-prod-comm-provision`.
- **Stop if:** the provisioner holds any other secret, the ARN is wrong, or the deploy reverts. **Rollback:** `sudo $DCC stop communications-provisioner` (P1 sender/events unaffected; the default deploy path never touches it).

**Evidence for Phase G:** the G1 lines (no values beyond those listed), the G2 output, the G3 outputs.

---

## Phase H: the new jobs (registered already; watch them)

All jobs below are in `src/lib/server/job-registry.ts` and the worker registers them as BullMQ repeatable jobs when it starts, so **they run from P1 B2 onward**. With every feature off and no tenant on SES they find nothing to do, except the three marked "real data". Nothing to switch on.

| Job | Every | What it does | Watch for |
|---|---|---|---|
| `communications.syncMessageTimelines` (realtime) | 5 s | Tenant message status → timeline activity, nested history, sender notifications | `job.failed` lines |
| `communications.processSuppressionExpiry` | default tick | Expires legacy and tenant suppressions; **finishes 0181's non-ASCII legacy addresses (real data)** | `CommunicationPreferenceMigrationIssue` OPEN count falling |
| `communications.lowCreditAlerts` | 15 min | Low-credit alerts to workspace admins | — |
| `communications.messageHistoryRetention` | hourly | Deletes tenant history older than 2 years | — |
| `communications.emailRoutingRollbackExpiry` | daily | SES → BLOCKED after the 14-day window, audited, admins notified | `COMMUNICATION_EMAIL_ROUTING_BLOCKED` audit rows |
| `communications.executeCampaignRuns` | 30 s | Starts, dispatches (≤ 100 per chunk), pauses/cancels and completes campaign runs; stalled-run alert at 15 min | stalled alerts, HELD runs |
| `communications.buildAudienceSnapshots`, `communications.expandCampaignAudiences` | default tick | Audience snapshots and per-address expansion; never send | HELD `AUDIENCE_CAP_EXCEEDED` runs |
| `communications.materializeCampaignOccurrences` | 60 s | One run per due scheduled occurrence; skips > 30 min late unless late send | SKIPPED runs + author notices |
| `communications.analyticsRollups` / `analyticsReconcile` / `analyticsRetention` | 60 s / daily / hourly | Cohort rollups, nightly reconciliation (last 3 days), raw tracking events 90 days | `CommunicationRollupReconciliation` rows |
| `communications.evaluateReputation` | 5 min | Rates, thresholds (observe/enforce), warm-up | Super Admin reputation page, `COMMUNICATION_REPUTATION` alerts |
| `communications.reconcileCredits` | hourly tick, once a day | Prepaid expiry, ledger vs captures vs accepted attempts, platform mail metering | `CommunicationCreditMismatch` rows |
| `communications.snapshotRetention` | hourly | Deletes expired snapshot objects (2 years) | rows stuck `DELETING` with `STORAGE_DELETE_FAILED` |
| `automation.processEngagement` / `processEngagementFallbacks` / `purgeEngagementHistory` | 15 s / 60 s / daily | Engagement events to automation triggers and wait steps exactly once; confirmed-failure fallbacks; history purge | `job.failed` lines |
| (P1) `communications.projectProviderEvents`, `expirePlatformIntents`, `reconcileAttempts`, `purgeServiceNonces`, `processDue` | as P1 | P1 runbook | P1 J3 |

**H1. Watch (operator), daily during M–S:**

```bash
sudo $DC logs --since 24h worker | grep -c '"msg":"job.failed"'
sudo $DC logs --since 24h worker | grep '"msg":"job.failed"' | grep -oE '"job":"[^"]+"' | sort | uniq -c
sudo $DC logs --since 10m worker | grep -E 'communications\.|automation\.processEngagement' | grep -c completed
```

```sql
select "jobName", count(*), max("failedAt") from "JobDeadLetter" where "failedAt" > now() - interval '24 hours' group by 1 order by 2 desc;
select code, status, count(*) from "CommunicationPreferenceMigrationIssue" group by 1, 2;
select kind, count(*) from "CommunicationCreditMismatch" where "detectedAt" > now() - interval '7 days' group by 1;
```

- **Expect:** no `job.failed` and no dead letters for the jobs above; completions counting up; issue OPEN counts not growing; no credit mismatches while nothing sends.
- **Stop if:** a job fails repeatedly. **Rollback:** none per job (no per-job switch exists); report it. The kill switches in Phase T stop sending, not the jobs.

---

## Phase M: pilot tenant onboarding (owner approval per step; input I1)

Use the internal test workspace first (Phase J), then the pilot workspace named in I1. Every enable/disable below is a Super Admin action on an audited screen (typed confirmation, reason, `PlatformAuditLog`).

**M1. Provisioning on** (after A2 + E1 + G3). `sudoedit deploy/vps/.env.communications`: `COMM_TENANT_PROVISIONING_ENABLED=true` (and `COMM_SES_EXPECTED_ACCOUNT_ID=433464105528`). `sudoedit deploy/vps/.env`: `COMM_PROVISIONING_API_ENABLED=true`. Then:

```bash
sudo $DC up -d --no-deps --force-recreate --wait web
sudo $DCC up -d --no-deps --force-recreate --wait communications-provisioner
readyz communications-provisioner
sudo $DCC logs --since 5m communications-provisioner | grep -cE 'provisioning_cycle"'
sudo $DCC logs --since 5m communications-provisioner | grep -cE 'provisioning_cycle_failed|provisioning_report_not_accepted'
```

- **Expect:** provisioner `"ready":true` with `crm_ping` true; the second count `0`. **Amended 15 Dec 2026:** the first count is `0` until a domain job exists, because `provisioning/loop.ts` logs `provisioning_cycle` only when a claim returned work (an empty claim logs nothing and makes no SES call); expect it above 0 only after M2 adds a domain.
- **Stop if:** `crm_ping` false (signing key or flag), or any AWS error code. **Rollback:** T5.

**Write (Super Admin):** Platform admin › Email domains → enable "Email domains" for the workspace, limit 3 (I2).

**M2. Domain wizard → DNS → verified** (Tenant Admin, browser): Communications › Domains → add the From domain (apex or subdomain, Q5) → copy the three DKIM CNAMEs and, on `bounce.<domain>`, the MX and SPF TXT → the workspace's DNS editor adds them (proxy off) → "Check now". Read back (SQL):

```sql
select d.domain, d.state, d."dkimStatus", d."mailFromStatus", d."associationPresent", d."verifiedForSending", st."sesTenantName", st.state as ses_tenant
  from "CommunicationDomain" d join "CommunicationSesTenant" st on st.id = d."sesTenantId" and st."tenantId" = d."tenantId"
 where d."tenantId" = '<workspace id>';
select kind, outcome, "fromState", "toState", "recordedAt" from "CommunicationDomainCheck" where "tenantId" = '<workspace id>' order by "recordedAt" desc limit 10;
```

- **Expect:** `VERIFIED | SUCCESS | SUCCESS | t | t | unnatify-prod-tenant-<12> | ACTIVE`. DNS takes hours to days on the client side; SES stops checking after about 72 h (VERIFICATION_TIMED_OUT: since 14 Dec 2026 the Tenant Admin adds the records and chooses "Check again", which restarts verification at most once per 6 h; a scheduled check every 6 h for 7 days also restarts it once the DKIM CNAMEs resolve. No re-add needed).
- **Stop if:** REVIEW_REQUIRED (an untagged existing identity: never adopted) or FAILED with an AccessDenied code (policy). **Rollback:** the domain stays unverified and can't send; removal from AWS is a manual owner step (Q3).

**M3. Configuration sets READY** (after A1 + the A2 amendment, both already in F1/F2). `sudoedit deploy/vps/.env.communications`: `COMM_TENANT_CONFIGURATION_SETS_ENABLED=true`, recreate the provisioner, "Check now" on the domain. Read back:

```sql
select name, profile, state, "readyAt" from "CommunicationConfigurationSet" where "tenantId" = '<workspace id>' order by profile;
```

```zsh
aws sesv2 get-configuration-set-event-destinations --configuration-set-name unnatify-prod-tenant-<opaque>-tx --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'EventDestinations[].[Name,Enabled,SnsDestination.TopicArn]' --output text
aws sesv2 get-configuration-set --configuration-set-name unnatify-prod-tenant-<opaque>-mkt --profile unnatify-production --region ap-south-1 --no-cli-pager --query '{tracking:TrackingOptions,reputation:ReputationOptions,sending:SendingOptions}'
bash deploy/aws/p1/verify-event-pipeline.sh
```

- **Expect:** two rows `READY`; `crm-email-events  True  arn:aws:sns:ap-south-1:433464105528:unnatify-ses-events`; no tracking options, reputation metrics on, sending enabled; the pipeline verified.
- **Stop if:** REVIEW_REQUIRED (WP-F risk: `GetConfigurationSet` without `ReputationOptions` marks it so; paste the output, nothing is re-created) or FAILED AccessDenied (A1/A2 amendment not applied). **Rollback:** `COMM_TENANT_CONFIGURATION_SETS_ENABLED=false`; sets already created stay (no delete path; Q3).

**M4. Senders, postal address, price and credits, features** (writes, audited screens):
- **Tenant Admin:** Communications › Senders → one SHARED sender on the verified domain (all needed categories; grant the automation principal `WORKFLOW` if workflows or campaigns will use it, WP-3F); optional Reply-To (a verified-domain address, or an outside mailbox confirmed by link, which needs `COMMUNICATIONS_EMAIL` on to deliver the confirmation); Settings › Messaging › Email preferences → **postal address** (required before any template with the footer can send, `POSTAL_ADDRESS_REQUIRED`) and the I6 fields (privacy URL, acceptable-use URL, support contact).
- **Super Admin:** Platform admin › Email credits → create the first **price version** (input I3; until then `PRICE_NOT_CONFIGURED`), set the account's included quota / prepaid grant / postpaid cap (each with a reason).
- **Super Admin:** Platform admin › Communications controls → feature keys for this workspace only: `COMMUNICATIONS_EMAIL` and `COMMUNICATIONS_EMAIL_WORKFLOW` (needed by WP-N readiness), `_BULK` / `_API` only if used. `_CAMPAIGNS` waits for Phase S.
- **Tenant Admin:** Communications › Setup (the nine-item checklist) shows every item done.

```sql
select "moduleKey", status from "TenantModuleEntitlement" where "tenantId" = '<workspace id>' and "moduleKey" like 'COMMUNICATIONS_%' order by 1;
select kind, status, address, categories from "SenderIdentity" where "tenantId" = '<workspace id>' and kind is not null;
select (select count(*) from "CommunicationPriceVersion" where "tenantId" is null or "tenantId" = '<workspace id>') as prices,
       (select "postalAddress" is not null from "CommunicationPreferenceSettings" where "tenantId" = '<workspace id>') as postal;
select action, "occurredAt" from "PlatformAuditLog" where "targetTenantId" = '<workspace id>' order by "occurredAt" desc limit 10;
```

- **Expect:** only the chosen keys `ENABLED`; one ACTIVE SHARED sender; `prices ≥ 1`, `postal = t`; an audit row for every Super Admin change.

**M5. Tenant sending path on** (after A3 + E2). `sudoedit deploy/vps/.env.communications`: `COMM_TENANT_SEND_ENABLED=true`; `sudoedit deploy/vps/.env`: `COMM_TENANT_DISPATCH_ENABLED=true` (and `COMM_AWS_SENDER_TENANT_HOST_FILE` from E4). Then:

```bash
sudo $DC up -d --no-deps --force-recreate --wait web worker
sudo $DCC up -d --no-deps --force-recreate --wait communications-sender
readyz communications-sender
sudo $DCC exec -T communications-sender ls /run/secrets
```

- **Expect:** sender ready with a `tenant_sender` check true; secrets now `comm_aws_ses_sender comm_aws_sender_tenant comm_database_url comm_redis_url comm_signing_keys`.
- **Stop if:** `tenant_sender` false (file code shown) or `ready` false. **Rollback:** T4.
- Note: there is no credential-check run for the tenant file (G-W9); the negative tests in F3 and the first simulator send prove it.

**M6. WP-N routing LEGACY → SES_CANARY → SES** (Super Admin, Platform admin › Communications › Email routing; owner approval per transition):
1. **START_CANARY** with named staff users and/or chosen sources (or a small percent). Readiness must be green (features, verified domain, both sets READY, an automation-usable transactional sender, priced credits).
2. **Monitor** for the owner's canary minimum duration (input; WP-N enforces none) with the J3-style queries below, once a day.
3. **MOVE_TO_SES** only when "canary healthy" (≥ 1 accepted, no open manual decision, failed + bounced + complained ≤ 5 %) **and** the agreed duration has passed. This starts the **14-day rollback window** (`legacyRollbackUntil = sesSince + 14 days`).
4. During the window **ROLLBACK** returns new email to the legacy connector (T3). After it, the daily job moves the workspace to **BLOCKED** (final: legacy EMAIL connectors refused; WhatsApp/SMS untouched).

```sql
select state, "canaryPercent", cardinality("canaryUserIds") as canary_users, "canaryStartedAt", "sesSince", "legacyRollbackUntil", version from "TenantEmailRouting" where "tenantId" = '<workspace id>';
select status, "deliveryState", count(*) from "CommunicationOutbox" where "tenantId" = '<workspace id>' and dispatcher = 'COMM_SERVICE' and "createdAt" > now() - interval '24 hours' group by 1, 2 order by 1, 2;
select count(*) filter (where status = 'UNKNOWN_ACCEPTANCE' or "needsManualDecision") as unknown_or_manual from "CommunicationOutbox" where "tenantId" = '<workspace id>' and dispatcher = 'COMM_SERVICE';
select state, "observedState" from "CommunicationSendingState" where "tenantId" = '<workspace id>' and scope = 'TENANT';
```

- **Stop (T1/T3) if:** any UNKNOWN_ACCEPTANCE or manual decision you can't explain, a bounce or complaint alarm, a DLQ message, an observed reputation state above WARNED, or a send outside the canary selection.

**Evidence for Phase M:** each step's read-back, the audit rows, the routing transitions with dates, the daily canary queries.

---

## Phase J: real DNS and event round trip on a test domain (input I8; P2 exit item 2)

Run on the **internal test workspace** with the I8 domain (not `unnatify.com` or its platform subdomains, not the independent website's domain) before any customer workspace sends. M1–M5 for that workspace first.

1. **Provisioning is idempotent and resumable (T04):** click "Check now" twice quickly (one open job per domain), then recreate the provisioner while a PROVISION job is CLAIMED (`sudo $DCC up -d --no-deps --force-recreate --wait communications-provisioner`). Read back, owner laptop:

   ```zsh
   aws sesv2 list-tenant-resources --tenant-name unnatify-prod-tenant-<opaque> --profile unnatify-production --region ap-south-1 --no-cli-pager --output text
   aws sesv2 list-email-identities --profile unnatify-production --region ap-south-1 --no-cli-pager --query 'EmailIdentities[].IdentityName' --output text
   ```

   **Expect:** exactly one identity for the test domain and exactly 3 resources on the tenant (identity, `-tx`, `-mkt`); no duplicate SES tenant (one `CommunicationSesTenant` row).
2. **Controlled sends** (Tenant Admin, browser): create leads whose email is a **staff mailbox from I9** and leads at `success@`, `bounce@` and `complaint@simulator.amazonses.com`; send one individual email to each from the shared sender.
3. **Events reach the timeline (T06):**

   ```sql
   select o.recipient, o.status, o."deliveryState", o."latestEventType", e."eventType", e."isSimulator", e."occurredAt"
     from "CommunicationOutbox" o left join "CommunicationMessageEvent" e on e."outboxId" = o.id and e."tenantId" = o."tenantId"
    where o."tenantId" = '<test workspace id>' and o.dispatcher = 'COMM_SERVICE' and o."createdAt" > now() - interval '1 hour'
    order by o."createdAt", e."occurredAt";
   select "eventType", "isSimulator", "configurationSet", count(*) from comm.provider_event_inbox where "receivedAt" > now() - interval '1 hour' group by 1, 2, 3;
   ```

   **Expect:** staff and success: SEND, DELIVERY; bounce: BOUNCE; complaint: COMPLAINT; events from `unnatify-prod-tenant-<opaque>-tx`; the lead's timeline shows one Email activity with nested history. Record whether a simulator bounce set Do not Email or a suppression (P1 never suppresses simulator events; not verified for the tenant path).
4. **Received headers (T05):** in the staff mailbox, show original: `Authentication-Results` with `spf=pass` (for `bounce.<test domain>`), `dkim=pass header.d=<test domain>`, `dmarc=pass`; From the shared sender; `List-Unsubscribe` and `List-Unsubscribe-Post` only on marketing; no tracking redirect unless Phase P is done.
5. **Modal shows the sent snapshot (T10):** edit the template afterwards, open the history modal: the original sent content shows.

- **Stop if:** a duplicate SES resource, DMARC fail, an event in a DLQ, or a send to anyone outside the staff list and simulator. **Rollback:** T1/T4.

**Evidence for Phase J:** the AWS list outputs, the SQL outputs, header lines (no personal data beyond the staff address), date, image id.

---

## Phase K: two-tenant isolation checks

**K1. Automated, disposable PostgreSQL 16 (never production)** — on the release commit, by engineering or the owner:

```zsh
cd /Users/arjunh/Documents/crm/crm
WPO_PG_ADMIN_URL='postgresql://postgres:<password>@127.0.0.1:55810/postgres' WPO_SCRATCH=<scratch folder> npx tsx scripts/comm-two-tenant-isolation-check.ts
WPO_PG_ADMIN_URL='postgresql://postgres:<password>@127.0.0.1:55810/postgres' WPO_SCRATCH=<scratch folder> npx tsx scripts/comm-two-tenant-isolation-check.ts --no-comm-reader
```

The cluster must be a throwaway one on port 55810–55819 (`unix_socket_directories=''`); the script refuses anything else. It computes the table set from the catalogue (every table created by 0171–0205, the pre-existing tables they alter, and `FileObject`), seeds two workspaces, and probes every table through the app's restricted transaction with `ENFORCE_TENANT_RLS=true`. **Result on 14 December 2026** (local working tree, disposable PG 16.14; logs `wpo-iso-final-reader.log`, `wpo-iso-final-noreader.log` in the session scratchpad; cluster removed afterwards):
- 89 tables (77 new, 11 altered, `FileObject`); 158 seed statements, 0 failed; 74 tenant tables and 15 platform tables.
- **Without** the comm reader grant: **0 failing checks**, exit 0. **With** it: **1 failing check, `comm.attempt`** (each workspace reads the other's attempt rows; policy `comm_read using (true)`), exit 1. See G-W1.
- 71 tenant tables proven with rows in both workspaces (70 with the reader grant); read probes vacuous for 3 (`CommunicationDomainOwnership`, `ImportJob`, `PasswordResetToken`: not seeded). In 9 tables a trigger or CHECK refused the forged write before row security could (`SenderIdentity`, `CommunicationSenderDefault`, `CommunicationSenderPermission`, `CommunicationRoutingRule`, `CommunicationApprovalRequest`, `CommunicationCreditBucket`, `MarketingCampaign`, `MarketingCampaignRun`, `MarketingCampaignAudienceSnapshotMember`): no row was written and reads were isolated, but RLS on those writes is not separately proven.
- TenantBranding → the other workspace's FileObject: refused by the composite FK (23503) both ways; the other workspace's FileObject is not readable.
- Not covered by the script: API, worker, export, file, realtime and event-projection paths under concurrent requests (T01's other paths); those rest on each WP's native check.

**K2. Production, read-only, with two internal workspaces** (owner, browser; after M4 on both): as workspace A's Tenant Admin, open workspace B's domain, sender, campaign, template and message-history URLs by pasting B's ids (from the Super Admin screens): each must answer 404/403 or "not found", never B's data. Branded sign-in link of B used to sign in with A's account: refused as a workspace mismatch. Record each URL pattern and result (no ids in the ledger beyond the last 4 characters).

---

## Phase P: click/open tracking switch-on (owner approval; only after the manual check)

Tracking stays `COMM_CLICK_TRACKING=off` until this passes (WP-3L §12; P3-Q7 default-on per campaign applies only once the platform switch is on).

1. **Manual check, internal workspace, staff recipients only:** temporarily set `COMM_CLICK_TRACKING=clicks` (`sudoedit deploy/vps/.env`, then `sudo $DC up -d --no-deps --force-recreate --wait web worker`), send a marketing test from a template to staff mailboxes in **Gmail (web + Android/iOS), Outlook (desktop + web) and Apple Mail (dark mode)**, and to at least one mailbox behind a **corporate link scanner** (Microsoft Defender Safe Links or the scanner the pilot client uses). Check: links open the real destination through `https://<APP_DOMAIN>/t/c/<token>`; unsubscribe/preference links and transactional mail are **not** rewritten; a tampered token answers the 404 page (no open redirect); scanner and prefetch clicks show as "suspected automated" in the campaign links report and are not attributed.
2. If anything fails: `COMM_CLICK_TRACKING=off` and recreate web and worker (T8). Already-sent links keep working either way.
3. With owner approval: leave `clicks`, or later `on` (adds the open pixel; opens are estimates). Privacy-notice wording (P3-I5/P2 I6) must be in place first.

**Evidence:** clients tested, scanner used, the three report rows (human, automated, unsubscribe untouched), the final setting and date.

---

## Phase Q: reputation from observe to enforce (owner approval)

`COMM_REPUTATION_ENFORCE=observe` from deploy: the job records what it **would** do (`OBSERVED_WOULD_*` history, Super Admin alerts) and holds nothing; warm-up caps apply in both modes (P3-E-K3).

1. Observe for the owner-agreed window (P3_PLAN §8 step 6; input) with real tenant traffic. Review Platform admin › Reputation daily: no unexplained `OBSERVED_WOULD_ESCALATE`.
2. Switch: `sudoedit deploy/vps/.env` → `COMM_REPUTATION_ENFORCE=enforce`; `sudo $DC up -d --no-deps --force-recreate --wait web worker`.
3. Read back the page's mode badge ("enforce") and:

   ```sql
   select scope, state, "observedState", count(*) from "CommunicationSendingState" group by 1, 2, 3;
   select kind, enforced, mode, count(*) from "CommunicationSendingStateEvent" where "createdAt" > now() - interval '1 day' group by 1, 2, 3;
   ```

- **Effect:** RESTRICTED holds marketing (transactional continues); PAUSED holds every tenant send; only a Super Admin restores.
- **Rollback:** `COMM_REPUTATION_ENFORCE=observe` and recreate web and worker; states already enforced stay until a Super Admin restores them (audited).

---

## Phase S: first real campaign (owner approval)

**Preconditions:** P2 exit items recorded (Phases J and K, ledger and consent races locally); the workspace is on `SES` (or `BLOCKED`) routing — campaigns use the new engine only there (`campaignEmailEngineForTenant`); P3-AWS3 approved **or** the planned volume fits inside 30 % of today's quota and the warm-up stage (500/day at stage 0); P3-I1 forecast; P3-I6 legal review of consent, tracking and unsubscribe; P3-I8 postal address in place; Phase P decided; reputation in at least observe with alerts reviewed; `COMMUNICATIONS_EMAIL_BULK` and `COMMUNICATIONS_EMAIL_CAMPAIGNS` enabled for the pilot only (Super Admin, audited); the sender grants `AUTOMATION:WORKFLOW`; role rights "Email campaigns: Manage/Approve" given to the right people (no self-approval). Approval policies are off by default (Q4); add one if the pilot wants a review.

1. A small first audience (staff + a few consenting contacts), a template built in the builder, a budget cap, then submit → APPROVED → Send now (or schedule).
2. Watch:

   ```sql
   select r.kind, r.status, r."statusReason", r.counts, r."dispatchState"->>'waitingReason' as waiting from "MarketingCampaignRun" r where r."tenantId" = '<workspace id>' order by r."createdAt" desc limit 5;
   select kind, count(*) from "MarketingCampaignRunEvent" where "tenantId" = '<workspace id>' and "createdAt" > now() - interval '1 day' group by 1;
   select o.status, o."deliveryState", count(*) from "CommunicationOutbox" o where o."tenantId" = '<workspace id>' and o."campaignRunId" is not null and o."createdAt" > now() - interval '1 day' group by 1, 2;
   ```

3. After the run: campaign summary report (accepted / delivered / bounced / complained, credits captured) matches the outbox counts; reputation rates normal; credits journal shows one capture per accepted recipient.

- **Stop (T6 pause, then T1 if needed) if:** bounce ≥ 2 % or complaint ≥ 0.03 % (warn thresholds), any UNKNOWN_ACCEPTANCE, a stalled-run alert, or a send outside the audience.

---

## Phase R: tenant custom CRM subdomains (separate, later; owner approval)

**Not part of this release.** `TENANT_CUSTOM_DOMAINS_ENABLED` stays `false` (Phase C). Activation is a separate operator phase with its own live acceptance, run exactly as [TENANT_BRANDING_AND_CUSTOM_DOMAINS.md](../TENANT_BRANDING_AND_CUSTOM_DOMAINS.md) "Controlled activation commands", "Live acceptance before declaring completion" and "Rollback" describe (prerequisites: deployed image, Caddy validated and reloaded in Phase C, a real test tenant subdomain, ports 80/443 and ACME egress, `caddy-data` volume preserved). Those commands are not repeated here so the two documents can't drift. Its kill switch is T11.

---

## Phase T: rollback and kill switches

Use the narrowest switch that stops the problem. **Never:** return to the previous CRM image (roll forward only, Phase B box); hand-edit routing, ledger, gate or campaign rows (every change goes through its audited screen); delete AWS resources from the app; purge SQS while events run; resend an UNKNOWN_ACCEPTANCE blindly. P1 K1–K11 still apply to platform mail and the containers.

| # | Stops | Who / where | How | Effect / read-back |
|---|---|---|---|---|
| T1 | **Every tenant send, all workspaces** (emergency stop) | Super Admin, Platform admin › Communications controls → Stop (typed `STOP`, reason) | audited | New tenant enqueues recorded SUPPRESSED `COMMUNICATIONS_PAUSED`; queued rows held at claim; B10 claims nothing; platform auth mail unaffected. `select active from "CommunicationEmergencyStop";` → `t`. Resume with `RESUME` |
| T2 | One workspace's sending | Super Admin: feature key `COMMUNICATIONS_EMAIL` → Off (Communications controls), or Reputation → PAUSE | audited | Intents refused; queued rows cancelled (feature off) or held (pause) at claim |
| T3 | One workspace's move to SES | Super Admin, Email routing → ROLLBACK (from SES_CANARY anytime; from SES only before `legacyRollbackUntil`) | audited | New email goes through the legacy connector again; queued SES intents drain or expire, **never re-sent by SMTP**. After the window (BLOCKED) there is no reopen (G-W5); T1/T4 are the levers |
| T4 | All tenant SES sends at the service | Operator: `COMM_TENANT_SEND_ENABLED=false` in `.env.communications`, recreate `communications-sender` | — | Tenant claims answered TRANSIENT `TENANT_SEND_DISABLED` (held), no SES call. Also `COMM_TENANT_DISPATCH_ENABLED=false` in `.env` + recreate web: the CRM hands out no tenant claim |
| T5 | Provisioning | Operator: `COMM_TENANT_PROVISIONING_ENABLED=false` (recreate provisioner) and/or `COMM_PROVISIONING_API_ENABLED=false` (recreate web); `COMM_TENANT_CONFIGURATION_SETS_ENABLED=false` for set creation only | — | No claims, no AWS calls; domains stay as they are |
| T6 | One campaign / run | Campaign author or admin: Pause or Cancel (campaign page / `/api/communications/campaigns/[id]/…`) | audited | Unclaimed messages cancelled, reservations released; claimed/accepted untouched; resume re-checks approval |
| T7 | All campaigns of a workspace | Super Admin: `COMMUNICATIONS_EMAIL_CAMPAIGNS` → Off | audited | Runs refused/held at start and chunk (gate); P3_PLAN's `COMM_CAMPAIGN_ENGINE_ENABLED` / `COMM_CAMPAIGN_DISPATCH_ENABLED` **do not exist** (G-W3) |
| T8 | Click/open tracking | Operator: `COMM_CLICK_TRACKING=off`, recreate web and worker | — | New mail not rewritten; sent links keep redirecting |
| T9 | Automatic reputation actions | Operator: `COMM_REPUTATION_ENFORCE=observe`, recreate web and worker | — | No new enforced states; existing ones need a Super Admin restore |
| T10 | A leaked provisioner or tenant-send key | Owner, laptop: `aws iam update-access-key --user-name unnatify-prod-comm-provision` (or `…-send-tenant`) `--access-key-id <id from list-access-keys> --status Inactive …`; then T5 or T4 | — | Then rotate (E1/E2 with a new key, new `.created`), CloudTrail review |
| T11 | Tenant custom CRM subdomains | Operator: `TENANT_CUSTOM_DOMAINS_ENABLED=false`, recreate web | — | Custom hosts fail closed even with cached certificates; canonical links unaffected |
| T12 | Caddy change | Operator: previous Caddyfile, `caddy validate`, `caddy reload` (C2) | — | Canonical CRM and website re-checked (C3) |
| T13 | Bad communications image | Operator: `sudo deploy/vps/scripts/deploy-communications.sh <previous version> --build --with-provisioner` (checkout at that commit) | — | P1 K8. The CRM image is **not** rolled back (Phase B box) |

**After any switch:** `readyz` on the comm containers, `/api/health`, the M6 unknown/manual query, and a LEDGER line (time, switch, reason, read-back).

---

## Evidence to record per phase (engineering writes it to the P2/P3 ledgers; no secrets; ids shortened)

| Phase | Evidence |
|---|---|
| A | P0-exit and P1 J references, CI run id, full-suite result, owner approval, K1 summary |
| B | pending list, B1/B2 outputs, `Activity` count before B2 |
| C | grep, `Valid configuration`, five status codes, `sharp-ok`, branding smoke |
| D | D2 output |
| E | E5 output |
| F | each approval (date, approver, exact text version), validate-policy findings, user ARNs, negative-test error lines, topic-policy Sids before/after, quota before/after |
| G | G1–G3 outputs |
| H | daily job-failure counts and dead letters |
| M | per step read-backs, audit rows, routing transitions and dates, daily canary queries |
| J | AWS resource lists, timeline SQL, header lines, modal result |
| K | K1 summary lines and logs, K2 URL results |
| P, Q, S | as each phase lists |

Status vocabulary stays separate: implemented locally → locally tested → reviewed → committed → **deployed** (B–G) → **integration tested** (M, J, K2) → **production accepted** (after P/Q/S and the owner's acceptance).

---

## Owner inputs still needed

| ID | Input | Needed by |
|---|---|---|
| I1 | First pilot workspace, its From domain(s) and who edits its DNS | Phase M |
| I3 | Currency and price versions (and packs, included allowances); billable sends stay `PRICE_NOT_CONFIGURED` until the first price version exists | M4 |
| I6 | Per workspace: privacy policy URL, acceptable-use URL, support contact (and the postal address) for the preference page and footer | M4 |
| I8 | A real test domain the owner controls (not `unnatify.com` or its platform subdomains, not the website's domain) | Phase J |
| I9 | Staff recipients for tenant canary and round-trip sends | Phases J, M6, P |
| Canary minimum duration | How long a workspace stays in SES_CANARY before MOVE_TO_SES (WP-N enforces none) | M6 |
| Observe window | How long reputation stays in observe before enforce | Phase Q |
| P3-I1 | Campaign forecast (sizes the quota request and the load test) | F4, Phase S |
| P3-I5 / P3-I6 | Privacy-notice wording on tracking; legal review of consent, tracking and unsubscribe | Phases P, S |
| A1, A2 (+ amendment), A3, P3-AWS3 | The approvals themselves, each when its phase is next | Phase F |
| DKIM restart | **Decided 14 Dec 2026: yes** (in A2 F2; restart built, `reports/DKIM-RESTART-REPORT.md`) (G-W6) | — |

---

## Gaps found

Found while writing this runbook and the isolation check (14 December 2026). None was worked around silently.

| # | Gap | Affects | Needed |
|---|---|---|---|
| G-W1 | **Cross-tenant read of `comm.attempt` if the tenant runtime gets the comm reader grant.** The WP-J report §3 lists "reads `comm.attempt` and `comm.attempt_result` (`comm_admin_grant_crm_reader`)" for the tenant runtime login, but every `comm` table has `comm_read … using (true)` and `comm.attempt` carries `tenantId`. With that grant the isolation check shows each workspace reading the other's attempts (1 FAIL); without it, 0 FAIL. Today only `crm_app` (BYPASSRLS) gets the grant (`comm-service-role.sql`), so production is unaffected until phase F | D1, phase F (`ENFORCE_TENANT_RLS=true`) | Decide before phase F: keep those reads on the owner pool, or add a tenant-scoped policy/view for the runtime. Don't grant the reader to the tenant runtime meanwhile |
| G-W2 | `scripts/db-setup-tenant-role-local.js` revokes UPDATE/DELETE/TRUNCATE on only 3 append-only tables, while `APPEND_ONLY_TABLES` in `db-migrate-local.js` lists 15; and it grants blanket DELETE where reports ask for none (WP-3N tables) or SELECT only (WP-A, WP-3K, WP-N). Triggers and SELECT-only policies still refuse the writes (seen in the isolation check), so it is defence in depth, not a hole | D1, phase F | Align the local grant step and the future production runtime-role SQL with D1 |
| G-W3 | P3_PLAN §8 names `COMM_CAMPAIGN_ENGINE_ENABLED` and `COMM_CAMPAIGN_DISPATCH_ENABLED`; neither exists in code or `.env.example`. The campaign jobs run from deploy; the levers are the feature key, the emergency stop and reputation pause | T7 | Correct P3_PLAN §8, or add the switches |
| G-W4 | `COMM_SES_SEND_MODE` is one setting for platform and tenant mail. After P1 Phase J it may already be `live`, so there is no "tenant allowlist" mode for the tenant canary; containment rests on WP-N's canary selection, staff recipients and simulator addresses | Phases J, M6 | Owner awareness, or a per-scope mode |
| G-W5 | BLOCKED is final (Q14); no break-glass reopen. After the 14-day window an SES problem stops that workspace's email | T3 | Owner decision on a Super Admin reopen (WP-N open point) |
| G-W6 | Restarting DKIM verification after VERIFICATION_TIMED_OUT is not built and needs `ses:PutEmailIdentityDkimAttributes`, which is not in the A2 draft | F2, M2 | **Closed 14 Dec 2026:** owner approved; A2 (F2) amended; restart built and locally tested (`reports/DKIM-RESTART-REPORT.md`) |
| G-W7 | No report shows `check-db-roles.sql` / `harden-db-roles.sh --check` run against the **final** 0171–0205 chain; earlier drift (four append-only tables missing from the SQL lists) was reported fixed by WP-H/WP-3A separately | B2 | Run `db-restricted-login-smoke.ts` and the hardening check on the final chain before A3 |
| G-W8 | WP-3K's 30 % per-workspace cap uses a Super Admin setting (default 50,000), not the live SES quota (in the service's Redis only); a quota increase needs a manual settings change | F4 | Follow-up: publish quota/enforcement status in `comm.service_heartbeat` |
| G-W9 | No credential-check covers the tenant sender file (`credential-check.ts` checks the role's main AWS file); readiness `tenant_sender` checks the file, not the IAM user | M5 | Optional: extend the credential check |
| G-W10 | Report conflict, PAUSED on the legacy path: WP-N §1.6 says PAUSED holds all legacy channels; the DNC report and the ledger say it now holds **email only** (coordinator ruling, implemented in the DNC slice). The ledger wins | release notes | WP-N report is stale on this point |
| G-W11 | Report conflict, WP-F says `CommunicationConfigurationSet` has "no grants", WP-J says the runtime reads it at intent and claim | D1 | D1 lists SELECT |
| G-W12 | Report conflict, the WP-K report keeps the plan's "1 year" text in places; the owner's I7 decision is 2 years (ledger) | retention | Ledger wins |
| G-W13 | Report conflict, the 0194 indexes "create concurrently beforehand" (WP-L) is impossible before 0194 adds the columns | B0 | Let 0194 build them in a quiet window (B0) |
| G-W14 | `npx tsc --noEmit -p .` on 14 Dec reports 30 errors, all in stale generated `.next/types` / `.next/dev/types` files that reference the pre-WP-3O page paths (`settings/messaging/email-domains`, `email-senders`, `email-templates`), which WP-3O moved under `/dashboard/communications`. Not caused by this runbook or the isolation script; a fresh `next build`/dev type generation should clear them | A3 | Re-run after regenerating `.next` |
| G-W15 | The branding handoff records full-suite failures (Reports module gate, two `provider-secrets-at-rest` tests) still open on 14 Dec | A3 | Owner of those files |
| G-W16 | WP-3N open point: the worker's `processDueAutomationJobs` reads automations without a tenant context; with `ENFORCE_TENANT_RLS=true` waits/resumes may cancel. Pre-existing, matters at phase F | phase F | Check before RLS enforcement |
| G-W17 | Tenant timeline cards show no subject (encryption decision); "configurable significant events", domain/tenant pause notifications and a tenant action for `needsManualDecision` rows are not built (WP-L) | product | Owner decisions |
| G-W18 | The isolation check covers the database layer only; T01's API, worker, export, file, realtime and projection paths under concurrent requests rest on each WP's native check and K2 | P2 exit item 1 | A combined concurrent-request harness (WP-3P) |

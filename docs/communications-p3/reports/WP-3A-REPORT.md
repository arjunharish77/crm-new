# P3 WP-3A (campaign foundation): report

**Date:** 14 December 2026.

**Scope:** P3_PLAN §5 WP-3A, §6.1 and §7 M3-1 (WP-3A part), plus spec §14 (the campaign state machine) and §6 (`/api/communications/campaigns`).

**Owner decisions applied:**
- **P3-Q2:** there are no existing campaigns, so nothing is converted. The legacy part shrinks to refusing the legacy email launch.
- **P3-Q3:** two rights, "Email campaigns: Manage" and "Email campaigns: Approve". Nobody may approve their own campaign.
- **P3-Q4:** no approvals by default.
- **P3-Q16:** no external recipients, so no MANUAL audience on the engine.

**State:**
- **Implemented and tested locally.** That covers unit and route tests, the full vitest suite, and a disposable PostgreSQL 16.14 cluster run in both `ENFORCE_TENANT_RLS` modes. The cluster was removed afterwards.
- **Not** normal-dev-applied, deployed or production-activated.
- No git write, no `npm install`, no AWS, VPS or Docker work.
- `apps/unnatividya`, `apps/communications/**`, `packages/communication-contracts/**`, `job-registry.ts`, `scripts/worker.ts`, the comm-* server files, the template catalogue, and the LEDGER and HANDOFF files were **not** touched.

**Nothing sends:**
- The RUNNING transition exists in the table, but every move into RUNNING is refused with `EXECUTION_NOT_AVAILABLE` before any state changes.
- No code in this slice writes a run, a recipient row, an outbox row or a send intent. The PG16 run asserts zero rows in `MarketingCampaignRun`, `MarketingCampaignRecipient` and `CommunicationOutbox` for the test workspace.

## 1. Design in short

**Engine flag.**
- `MarketingCampaign.engine` is `LEGACY` (the default, today's path unchanged) or `COMM_V1` (the Communications engine). It can never change.
- COMM_V1 rows are always EMAIL BROADCAST campaigns, with a LEAD_LIST or SAVED_VIEW audience and no legacy provider. The database enforces this, including "no MANUAL list" (Q16).
- In WP-3A, every campaign created through `/api/communications/campaigns` is COMM_V1. Choosing the engine by the tenant's `emailDispatcher` is P2 WP-N (§4). It doesn't matter yet, because COMM_V1 campaigns can't run.

**One guarded transition function.**
- `transitionCampaign` and `applyTransition` live in `src/lib/server/communication-campaigns.ts`. Every status change of an engine campaign goes through them:
  1. take the row lock;
  2. call the pure `decideCampaignTransition` (`src/lib/communication-campaigns/state-machine.ts`);
  3. run one UPDATE guarded by the expected `lockVersion` and the current status;
  4. write one `AuditLog` row with the actor, action, reason and version IDs.
- The pure guard checks, in this order:
  1. the right (403);
  2. the optimistic `lockVersion` (409 `CAMPAIGN_VERSION_CONFLICT`);
  3. the spec §14 table (409 `INVALID_TRANSITION`);
  4. no self-approval (403 `SELF_APPROVAL_FORBIDDEN`);
  5. per-action requirements (reject reason, future schedule, frozen version);
  6. the RUNNING refusal (409 `EXECUTION_NOT_AVAILABLE`).
- The table is exactly the one in P3_PLAN §6.1:
  - PAUSED, CANCELLED and REJECTED are explicit states;
  - COMPLETED, PARTIAL, FAILED and CANCELLED are terminal;
  - the system outcomes (`validation_*`, `run_*`, `occurrences_remain`) are not available to a person.

**The database mirrors it.** Migration 0186 adds the `marketing_campaign_guard` trigger (`ENABLE ALWAYS`, `SECURITY INVOKER`, fixed `search_path`, no PUBLIC execute). It does the following:
- refuses any engine status change outside the same table, which sits between `BEGIN/END CAMPAIGN_TRANSITIONS` markers. A unit test compares it with the TypeScript table pair by pair;
- refuses self-approval **on both engines** (P3-F2): the approver may not be the author (`createdBy`) or the submitter (`submittedBy`). For engine campaigns it also checks the author of the frozen version;
- refuses changes to an engine campaign's material columns outside DRAFT;
- refuses engine, tenant or author changes;
- bumps `lockVersion` on every engine-row change, so system paths such as suspension pause also invalidate stale clients.

Check constraints add the following engine rules:
- a submitted state has a frozen version;
- DRAFT, VALIDATING, PENDING_APPROVAL and REJECTED carry no approval;
- APPROVED through FAILED are approved for exactly the current version, with a recorded approval basis;
- PENDING_APPROVAL has a submitter.

**Submit and approval.**
- Submit runs the pure draft validation and the reference checks first. A failure returns 422 `VALIDATION_FAILED` with the list of problems, and **writes nothing**.
- After that, submit:
  1. freezes an immutable `MarketingCampaignVersion` holding the material draft, with a SHA-256 `contentHash` and variant A in `MarketingCampaignVariant`. An unchanged resubmission reuses the current version.
  2. moves DRAFT → VALIDATING.
  3. lets the system validation step move the campaign to **APPROVED** (basis `NO_POLICY`; Q4, no approvals by default), or to **PENDING_APPROVAL** (basis `REQUESTED`) when the submitter asked for a review with `requestApproval: true`.
- Approval policies are WP-3H.
- A material PATCH of a PENDING_APPROVAL, APPROVED, SCHEDULED or REJECTED campaign first moves it back to DRAFT through the same function (action `edit`). That drops the approval, and the response says `approvalReset: true`. Name and description are not material.

**Version hash.**
- `src/lib/communication-campaigns/version.ts` defines the frozen content: category, variant A (subject, template, sender), body, audience (type, config, snapshot or dynamic policy), caps, schedule, tracking mode, UTM defaults, tokens, quiet hours and throttle. It also defines `stableJson`.
- `stableJson` is the canonicaliser the legacy `campaignContentKey` already used. `marketing-communications.ts` now imports it from here, so there is one copy, not two.
- `contentHash` is `sha256(stableJson(content))`. It is stable across key order, Date versus ISO strings, bigint strings and a JSONB round trip, and pinned by an inline snapshot.

**Rights (Q3).**
- The rights are stored like the existing `voiceBotBulkCalls` switch: `Role.permissions.emailCampaignsManage` and `.emailCampaignsApprove`, or the same keys on permission templates. Missing means not granted. Workspace admins hold both. Partners and platform-admin flags never grant them.
- They are mapped into the WP-A action registry through a new rule kind, `ROLE_RIGHT`:
  - `communication.campaign.manage` maps to `emailCampaignsManage`;
  - `communication.campaign.approve` maps to `emailCampaignsApprove`;
  - both actions are now `built: true`.
- The role dialog (`Settings › Access › Roles`) shows the two switches, using the labels from `CAMPAIGN_RIGHTS`.
- Reading campaigns needs either right. Approve and reject need Approve; every other action needs Manage.
- The campaign's author, the submitter and the author of the frozen version can't approve or reject, admins included. The author can still withdraw.

**Template actions for WP-3B (coordinator request).**
- `communication.template.manage` and `communication.template.html` (custom-HTML mode) are added to the WP-A registry. Both are built and need `COMMUNICATIONS_EMAIL`.
- Both map onto the existing workspace-admin rule (`TENANT_ADMIN`), matching WP-3B's routes, which are Tenant Admin only today. Custom HTML is admin-only by default (P3_PLAN §6.7).
- WP-3B's routes don't use them yet; switching to them is WP-3B's later step. A role right can replace `TENANT_ADMIN` if the owner asks for one.

**Template versions marked used.**
- When submit freezes a **new** campaign version, it calls `markTemplateVersionUsed(tx, tenantId, templateId)` from `src/lib/server/communication-template-catalogue.ts`, in the same transaction, for each distinct template version the variants bind.
- An unchanged resubmission reuses the version and doesn't call it again.
- If WP-3B reports `TEMPLATE_NOT_FOUND`, the submit is refused with `REFERENCE_NOT_FOUND` and the whole transaction rolls back.
- The PG16 world stops at 0186, and the `usedAt` column is WP-3B's 0187, so this call is unit-tested only (mocked catalogue). The smoke campaigns use a body, not a template.

**Feature key.**
- `COMMUNICATIONS_EMAIL_CAMPAIGNS` is now **built and switchable** per workspace through the existing module path, so dependencies and both audit logs still apply. It is **still off by default**: no entitlement row is written, and a missing row means off.
- Removing it from `NOT_BUILT` is the whole module-registry change. Migration 0186 also updates its `PlatformModule` description.
- Every campaign route needs `COMMUNICATIONS_EMAIL`, `_BULK` and `_CAMPAIGNS` (the CAMPAIGN entry point), plus the MARKETING module.

**Legacy routes.**
- `/api/marketing/campaigns/**` and the legacy functions serve LEGACY campaigns only:
  - the list filters to them;
  - GET, PUT, status, launch and test-send refuse an engine campaign with 409 `CAMPAIGN_ENGINE_MISMATCH`;
  - the legacy upsert's `ON CONFLICT` update is guarded with `engine = 'LEGACY'`.
- Once a workspace's campaigns key is on, these legacy actions are refused with 409 `LEGACY_EMAIL_CAMPAIGNS_MOVED`:
  - **launching** an EMAIL campaign;
  - **resuming** it (status → RUNNING);
  - **creating** a new EMAIL campaign.
- Launches already running finish on the legacy worker (P3_PLAN §6.1). WhatsApp and SMS are untouched.
- `processDueCampaignLaunches` now also filters to `engine = 'LEGACY'`.

**P3-F2 fix, with the owner decision of 14 December 2026.**
- **No approval unless asked**, for legacy campaigns too (SMS and WhatsApp included), matching Q4:
  - the legacy table now allows **DRAFT → APPROVED** directly, recorded with `approvalBasis = 'NO_POLICY'` and `approvedBy` = the person who approved it;
  - asking for a review (→ PENDING_APPROVAL) records `submittedBy`, `submittedAt` and `approvalBasis = 'REQUESTED'`;
  - withdrawing to DRAFT clears the basis.
  - The legacy Marketing page's existing "Approve" button now works from a draft; no UI change was needed.
- **Once a review is requested,** the author and the submitter can neither approve it (PENDING_APPROVAL → APPROVED) nor reject it (PENDING_APPROVAL → CANCELLED, which is what the approval inbox's reject does). Both are refused with `CAMPAIGN_SELF_APPROVAL` (403). They can still withdraw to DRAFT.
- Legacy campaigns have no frozen versions, so the author and the submitter are the whole "version author" set.
- The status route and the approval inbox both go through `updateMarketingCampaignStatusForTenant`.
- **What the database enforces:**
  - The guard trigger refuses self-**approval** on both engines. It has no transition table for legacy rows, so the direct DRAFT → APPROVED path needed no migration change.
  - Self-**rejection** is refused in code only, on both engines. The trigger can't know who cancelled a campaign: `updatedBy` is not set reliably by every system path.
- The update is guarded by the current status: a concurrent change answers 409 `CAMPAIGN_STATUS_CHANGED` instead of being lost.
- The approval inbox lists only LEGACY pending campaigns. Engine reviews go through `/api/communications/campaigns` until WP-3H adds them to the inbox.

## 2. Files

### New

| File | What it is |
|---|---|
| `migrations/0186_communication_campaign_foundation.sql` | Migration M3-1, the WP-3A part (§3) |
| `src/lib/communication-campaigns/state-machine.ts` | Pure, browser-safe: statuses, the transition table, rights, actions, `decideCampaignTransition` |
| `src/lib/communication-campaigns/version.ts` | Frozen content, `stableJson`, `campaignContentHash` |
| `src/lib/communication-campaigns/schemas.ts` | Strict zod bodies |
| `src/lib/server/communication-campaigns.ts` | Service and the guarded transition function |
| `src/lib/server/communication-campaigns-http.ts` | Error mapping and no-store helpers |
| `src/lib/server/marketing-campaign-http.ts` | Stable refusals for the legacy routes |
| `src/app/api/communications/campaigns/route.ts` | Routes (§4) |
| `src/app/api/communications/campaigns/[id]/route.ts` | Routes (§4) |
| `src/app/api/communications/campaigns/[id]/transitions/route.ts` | Routes (§4) |
| `src/app/api/communications/campaigns/[id]/versions/route.ts` | Routes (§4) |
| `src/app/api/communications/campaigns/[id]/versions/[versionId]/route.ts` | Routes (§4) |
| `tests/comm-campaign-state.test.ts` | State machine tests |
| `tests/comm-campaign-version.test.ts` | Version and hash tests |
| `tests/comm-campaign-routes.test.ts` | Route and service tests |
| `scripts/comm-campaigns-smoke.ts` | The native PG16 check |

### Pre-existing files changed

| File | Change |
|---|---|
| `src/lib/communication-gates/registry.ts` | Campaigns feature `built: true` (description updated); `COMMUNICATION_NOT_BUILT_MODULE_KEYS = []`; new permission kind `ROLE_RIGHT`, plus `rights` on `CommunicationActor`; the two campaign actions are built and mapped to the role rights; WP-3B's `communication.template.manage` and `.template.html` added (`TENANT_ADMIN`). Minimal edits only |
| `src/lib/server/marketing-communications.ts` | Engine refusals; legacy email refusal once the key is on; self-approval refusal; `submittedBy`; status-guarded update; `ON CONFLICT … where "runId" is null` (the 0159 key is now partial); worker filter; shared `stableJson` |
| `src/lib/server/approval-inbox.ts` | Lists LEGACY campaigns only |
| `src/lib/server/comm-gates.ts` | `actorFor` now passes the role's campaign `rights` (`campaignRoleRightsFor`), so `/api/communications/entitlements` reports the campaign actions correctly for non-admins who hold a right (owner permission to edit, 14 Dec) |
| `src/app/api/marketing/campaigns/{route, [id], [id]/status, [id]/launch, [id]/test-send}` | Map the new refusals. GET `[id]` refuses engine campaigns |
| `src/app/api/approvals/decide/route.ts` | Maps campaign refusals (self-approval → 403) |
| `src/app/dashboard/settings/access/roles/role-dialog.tsx` | The two campaign-right switches |
| `scripts/db-migrate-local.js` | `MarketingCampaignVersion` and `MarketingCampaignVariant` added to `APPEND_ONLY_TABLES` |
| `deploy/vps/sql/harden-db-roles.sql`, `deploy/vps/sql/check-db-roles.sql`, `scripts/db-restricted-login-smoke.ts` | The same two tables in their append-only lists (coordinator item; the WP-H agent's entries kept) |
| `scripts/comm-gates-smoke.ts` | Dropped the "campaigns unbuilt" assertion, now covered by the campaigns smoke |
| `tests/comm-gates.test.ts`, `tests/comm-gates-routes.test.ts`, `tests/module-availability.test.ts` | Campaigns key built and default off |
| `tests/marketing-campaign-launch-transaction.test.ts` | The partial `ON CONFLICT` |
| `tests/marketing-campaign-transitions.test.ts` | New P3-F2, engine and legacy-refusal tests; direct DRAFT → APPROVED for EMAIL, SMS and WhatsApp; no self-approval or self-rejection of a requested review |
| `tests/comm-gates-routes.test.ts` (again) | The tenant read reports campaign actions from role rights and template rights for non-admins |

## 3. Migration 0186

All changes are additive and idempotent. The runner applies them in one transaction, with `lock_timeout` 5 s and `statement_timeout` 60 s. They work as the non-superuser, non-CREATEROLE, non-BYPASSRLS owner, and no role or LOGIN is created.

**`MarketingCampaign`:**
- new columns: `engine`, `category`, `scheduleTimezone`, `recurrence`, `nextOccurrenceAt`, `missedRunPolicy`, `audiencePolicy`, `maxRecipients`, `budgetCredits`, `currentVersionId`, `approvedVersionId`, `trackingMode`, `lockVersion`, `submittedBy`, `submittedAt`, `approvalBasis`, `statusReason`;
- status CHECK widened to the 12 spec states. Legacy rows are held to the old 8 by a separate check;
- value, shape and version checks as described in §1;
- tenant-composite foreign keys to versions;
- the scheduler's partial index (`engine = 'COMM_V1' and status = 'SCHEDULED' and nextOccurrenceAt is not null`), plus a `(tenantId, engine, updatedAt)` index;
- the guard trigger.

**`MarketingCampaignVersion`:**
- immutable;
- `contentHash` checked as 64 lowercase hex characters;
- JSONB content of at most 256 KB;
- unique `(campaignId, versionNumber)`;
- tenant-composite foreign key to the campaign.

**`MarketingCampaignVariant`:** immutable, keys A–D, unique `(versionId, variantKey)`.

On both of these tables, a trigger refuses UPDATE and refuses DELETE while the campaign exists. Delete is possible only through a campaign-row cascade.

**`MarketingCampaignRun`:**
- columns: kind, parent, `occurrenceKey`, `idempotencyKey`, status (PENDING, EXPANDING, DISPATCHING, COMPLETED, PARTIAL, FAILED, PAUSED, CANCELLED, HELD, SKIPPED), reason, execution owner, cursor, lease, generation, counts and reasons;
- **unique `(campaignId, occurrenceKey)`** and **unique `(tenantId, idempotencyKey)`**;
- RESEND and REMAINDER rows must name a parent run.

**`MarketingCampaignRecipient`:**
- new columns: `runId`, `channel`, `recipientId`, `normalizedAddress`, `variantKey`, `bucket`, `eligibility`, `exclusionReason`, `reservationId`;
- status widened with READY, EXCLUDED, HELD and CANCELLED. CANCELLED was already written by `tenant-suspension.ts`, which the old check did not allow;
- engine rows must name their channel and address;
- tenant-composite foreign key to runs;
- **the 0159 unique key is replaced** by a partial one for legacy rows (`where "runId" is null`), plus a new partial unique `(runId, channel, normalizedAddress)`. Q2 says there are no campaigns, so the tables are small.

**`CommunicationOutbox`:** `campaignRunId` and `campaignVariantKey`, with the check and the foreign key both `NOT VALID`. No index yet; that is WP-3F.

**Row security and grants:**
- the three new tables use the 0180 `tenant_scope` policy (enabled, not forced);
- `revoke all … from public` and from `comm_service`;
- `crm_app`, when it exists, gets SELECT and INSERT on versions and variants, and full DML on runs;
- the runner and `harden-db-roles.sql` keep versions and variants append-only. The PG16 check asserts the app login has SELECT and INSERT but not UPDATE or DELETE there.

**Not in this migration:**
- `MarketingCampaignAudienceSnapshot` (M3-1 lists it) is left for WP-3D, where it is first used;
- outbox routing-decision columns are left for WP-3J.

## 4. Routes

Every route uses `requireInternalUser`, so partners get 403. The workspace always comes from the session. Bodies are strict zod, so an unknown field such as `tenantId`, `engine`, `status` or `approvedBy` gets 400. Every answer, errors included, is `Cache-Control: no-store`. Unknown failures go through `serverError`, with no request body logged.

| Route | What |
|---|---|
| `GET /api/communications/campaigns` | List (read right) plus the caller's rights |
| `POST /api/communications/campaigns` | Create a DRAFT (Manage); references must belong to this workspace |
| `GET /api/communications/campaigns/:id` | Detail plus the current version summary |
| `PATCH /api/communications/campaigns/:id` | Edit; needs `expectedLockVersion`; a material edit returns a submitted campaign to DRAFT |
| `DELETE /api/communications/campaigns/:id` | Cancel; `expectedLockVersion`, optional reason. Campaigns are never deleted |
| `POST /api/communications/campaigns/:id/transitions` | `{action, expectedLockVersion, reason?, requestApproval?}`; actions: submit, approve, reject, withdraw, reopen, schedule, launch (refused), pause, resume, cancel |
| `GET /api/communications/campaigns/:id/versions` | Version list (number, hash, author, time) |
| `GET /api/communications/campaigns/:id/versions/:versionId` | One version with its content |

**Error codes:** `CAMPAIGN_NOT_FOUND` (another workspace's ID gives 404), `CAMPAIGN_ENGINE_MISMATCH`, `CAMPAIGN_VERSION_CONFLICT`, `CAMPAIGN_LOCKED`, `INVALID_TRANSITION`, `SELF_APPROVAL_FORBIDDEN`, `EXECUTION_NOT_AVAILABLE`, `REASON_REQUIRED`, `SCHEDULE_REQUIRED`, `SCHEDULE_IN_PAST`, `VALIDATION_FAILED` (with `errors[]`), `REFERENCE_NOT_FOUND`. The WP-A gate codes are `FEATURE_DISABLED`, `TRIAL_EXPIRED`, `FORBIDDEN` and `ACTION_UNAVAILABLE`.

**Schedule** sets `nextOccurrenceAt` from the **approved** version's send time, which must be in the future. Nothing reads that value yet; the scheduler is WP-3E.

## 5. Checks run

Node was 24.24.0 from the given `PATH`. Logs are in the scratchpad, in files named `p3a-*.log`.

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 0 |
| eslint on the 33 changed or new files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (no new setting) |
| WP-3A tests + `tests/log-redaction-guard.test.ts` + affected suites (20 files) | 249/249 passed |
| `npx vitest run` (full), before the template-action addition | **487 files passed, 8 skipped; 6,167 tests passed, 67 skipped, 0 failed** |
| `npx vitest run` (full), final, after the template-action addition | 17 failures in 6 files, none in WP-3A code: `comm-release`, `comm-review-fixes` (`comm-claims.ts` and `comm-rows.ts` were being edited by another agent minutes earlier), `backup-restore-test-script`, and three suites that couldn't load `node_modules/bcryptjs` / `date-fns` files at that moment. **Rerun of those 6 files: 70/70 passed.** All WP-3A suites passed in both runs |
| Re-checks after the owner decision (legacy direct approval) and the `actorFor` fix | Typecheck scoped to every WP-3A file, test and smoke (scratch `p3a-tsconfig.json`): exit 0. The full `tsc -p .` was blocked first by another agent's half-written `comm-reply-to-confirmation.ts`, then failed only in `apps/communications/src/sender-dispatch.ts`; both are other agents' in-progress files, none mine. eslint on changed files exit 0; `lint:crm` exit 0; `env:check` exit 0; focused suites 129/129. Full vitest: 6,172 passed, 1 failed (`tests/communications-service/dispatch/pipeline.test.ts`, the same in-progress `apps/communications` work). `comm-campaigns-smoke.ts` **PASS** on a new disposable PG16.14 cluster (port 55610, loopback, no Unix socket), extended with: legacy WhatsApp draft approved directly (`NO_POLICY`), legacy self-rejection refused, and the entitlements read reporting Manage and Approve for non-admin rights holders, in both RLS modes. Cluster stopped and deleted; DB/role count 0:0; no secret in the log |
| Final re-checks after the template-action addition | `tsc` exit 0; eslint exit 0; `lint:crm` exit 0; `env:check` exit 0; WP-3A and gates suites 74/74; `comm-campaigns-smoke.ts` **PASS** again on a new disposable PG16.14 cluster (same settings), which was then stopped and deleted |
| `scripts/comm-campaigns-smoke.ts` on disposable PG16.14 (`…/scratchpad/p3a-pg`, port 55611, `listen_addresses=127.0.0.1`, `unix_socket_directories=''`, SCRAM) | **PASS**; generated DB/role count after cleanup 0:0; no secret in the log |
| `scripts/db-restricted-login-smoke.ts`, same cluster (full migration chain incl. 0186 and WP-3B's 0187) | PASS (HARDENED, idempotent, rollback and re-harden) |
| `scripts/comm-gates-smoke.ts`, same cluster (WP-A, against the changed registry) | PASS |

The cluster was stopped and deleted afterwards. The dev database was never used: every URL was explicit and asserted as loopback, the cluster's port and the generated database.

**What the PG16 check proves:**
- **Migration:** the chain below 0186 was bootstrapped as described in the task (`BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql`, `db-migrate-local.js`) and hardened. 0186 was then applied by the **non-superuser owner** with `--upgrade`. Afterwards:
  - `check-db-roles.sql` is still **HARDENED**, including check 14 with the new append-only tables;
  - a rerun skips 0186;
  - the file body itself can be run again as the owner;
  - the owner owns the new tables.
- **Database rules, run as a generated NOBYPASSRLS runtime login with `app.tenant_id`:**
  - engine shape: DRAFT-only insert, email only, no MANUAL audience, legacy rows can't use the new states;
  - transitions: the table, version required, approval dropped on the way back to DRAFT;
  - self-approval refused for author and submitter, and an approver is required;
  - frozen content and engine immutability;
  - versions can't be updated or deleted;
  - run occurrence, idempotency and parent rules;
  - recipient dedupe per run, channel and address, with the legacy key still working through the partial `ON CONFLICT`;
  - **legacy self-approval refused in the database**;
  - row security: the other workspace sees 0 rows in all five tables and can't insert or update;
  - privileges on versions, variants and runs; RLS on; nothing for PUBLIC; trigger functions hardened.
- **Service, run twice:** with `ENFORCE_TENANT_RLS=false` (owner pool) and with `=true` (restricted pool, `current_user` asserted):
  - the key is off by default (FEATURE_DISABLED) and **switchable through the module path**, which is audited;
  - rights: a viewer is refused; Approve alone can't create; Manage is not Approve;
  - a `tenantId` in the body is refused, and another workspace's list is refused;
  - submit with no approval gives APPROVED / `NO_POLICY`; the hash recomputed from the stored JSONB matches; one variant is written;
  - launch gives `EXECUTION_NOT_AVAILABLE` from both APPROVED and SCHEDULED;
  - schedule, pause, resume and cancel work, and a stale `lockVersion` gives a conflict;
  - a requested review: the author (an admin) is refused and the approver approves;
  - a material edit returns the campaign to DRAFT with the approval dropped;
  - tenant isolation: not found, can't change, empty list;
  - audit rows are written;
  - legacy: the email launch and a new email campaign are refused with the key on; an engine campaign is refused; **legacy self-approval is refused by the code** and another admin can approve; the legacy list hides engine campaigns;
  - **0 rows in runs, recipients and outbox.**

**Unit and route tests cover:**
- all 144 state pairs;
- every user action from every state;
- that the migration's table equals the code's table;
- system actions refused to people;
- rights, including templates, partners and wrongly typed values;
- self-approval: author, submitter, version author, admins;
- reject reason, schedule rules, RUNNING refusals;
- hash stability and sensitivity to all 21 material changes, with name and description excluded;
- 401, 403, feature-off, strict bodies, MANUAL audience refused, references from another workspace refused;
- 404 isolation, with every statement scoped to `$1` = the session's workspace;
- versions reused or created;
- rollback of refused writes;
- that no statement touches runs, recipients, outbox or `comm.`;
- the legacy refusals and their route mapping.

## 6. Not done and limits

- **Resolved on 14 December:**
  - Single-admin workspaces can approve legacy campaigns again: owner decision, no approval unless asked (§1).
  - The WP-A tenant read now knows the campaign rights (`comm-gates.ts` `actorFor`; §2).
- **Approval inbox:** engine campaigns are not in the unified inbox yet; they are reviewed through the transitions route. That is WP-3H, together with policies, levels and invalidation notices.
- **The RUNNING refusal is code-only.** The database allows RUNNING per the table, so that WP-3F can use it later. No path in this slice reaches it, and the suspension and module-pause system paths only flip existing RUNNING rows, of which there are none.
- **SCHEDULED → DRAFT is allowed only "before any run started" (§6.1).** No runs exist yet. WP-3E or 3F must add that check when runs appear.
- **Scheduling:** `recurrence` is refused at submit (`RECURRENCE_NOT_AVAILABLE`). There is no scheduler and no missed-run policy (WP-3E). Nothing reads `nextOccurrenceAt`.
- **Audience:** no field-permission validation, snapshot, count or expansion (WP-3D). The audience snapshot table is deferred to WP-3D.
- **Templates:** the engine draft accepts an existing EMAIL `CommunicationTemplate` ID or a plain-text body. The WP-3B catalogue fields and approved-version checks come later.
- **Engine selection by `emailDispatcher` (WP-N):** not built. The legacy migration job (Q2) is reduced to the launch refusal.
- **UI:** there is no campaign page; that is WP-3O. Only the role dialog switches were added. None of this was run in a browser.
- **The approval reset in PATCH is all-or-nothing per request.** A material edit of a SCHEDULED campaign clears `nextOccurrenceAt`. That is intended, but no notification is sent yet (WP-3H).
- **Rollback image:** the previous CRM image doesn't select `engine`. It would list COMM_V1 campaigns on the Marketing page and could try to act on them. The database trigger and checks would refuse illegal changes, and none of these campaigns can send. Its `ON CONFLICT` without the predicate would fail against the now-partial legacy unique index, so **legacy campaign launches fail on the old image after 0186**. Roll back the image only together with a plan for that index, or keep the new image.
- **Records:** this folder's HANDOFF and LEDGER, and the P0 PROGRESS and TRACEABILITY files, were not updated, by instruction; the coordinator owns them. Suggested TRACEABILITY notes:
  - D08 and D12: foundation, partial;
  - T01: campaign tables and routes locally tested;
  - T14: transitions, re-approval on material change and the RUNNING refusal locally tested; pause, cancel and recurrence with runs still open.

## 7. Engineering choices (recorded; object if needed)

1. **Rights as role switches** (`permissions.emailCampaignsManage` / `emailCampaignsApprove`), like `voiceBotBulkCalls`, not as a `PERMISSION_MODULES` level. In the module system an unset level means "allowed", which would hand every existing role both rights. The two rights are also independent: an approver need not be a manager.
2. **One transitions route with an `action` field**, instead of one route per action (spec §6 lists `/approve`, `/schedule` and others). There is one guard and one error mapping. Per-action aliases can be added in WP-3O if the UI prefers them.
3. **Submit validates before freezing.** A failed submit writes no version and doesn't pass through VALIDATING. The VALIDATING → DRAFT edge stays in the table for the asynchronous validation and dry run (WP-3G).
4. **`requestApproval`:** an optional author-requested review. It gives Q4's "no approvals by default" a working PENDING_APPROVAL path, and the self-approval rule, before WP-3H policies exist.
5. **No self-rejection:** the author and submitter are refused for reject as well as approve, on both engines; on the legacy path, reject is PENDING_APPROVAL → CANCELLED. The author uses withdraw instead.
6. **The legacy refusal reuses `isModuleEnabledForTenant`** for the campaigns key (missing row = off, inline trial), so legacy code needs no new Communications import.
7. **Cancel instead of delete:** campaigns, versions and audit history are never deleted through the API.

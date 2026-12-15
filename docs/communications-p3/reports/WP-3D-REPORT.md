# P3 WP-3D (audiences): report

**Date:** 14 December 2026.

**Scope:** P3_PLAN §5 WP-3D, §6.4 and §6.5 (the WP-3D part), §7 M3-1 (`MarketingCampaignAudienceSnapshot`); spec §14 audiences (field permissions, conservative normalisation, dedupe per run/channel/address).

**Owner decisions applied:**
- **P3-Q9:** one-time campaigns use a snapshot by default, with dynamic as an option and a recheck against the approved cap. Recurring campaigns are always dynamic. Consent and suppression are checked again when the run expands, and WP-3F/WP-J check them again at enqueue and claim.
- **P3-Q16:** CRM records only. There is no MANUAL or external source, and the DB check still refuses MANUAL on the engine.
- **P3-Q14:** no frequency limit is applied here (none is configured by default; the policy path owns frequency).

**State:**
- **Implemented and tested locally**: unit tests, plus a native run on a disposable PostgreSQL 16.14 in both `ENFORCE_TENANT_RLS` modes. The cluster was removed afterwards.
- **Not** normal-dev-applied, deployed or production-activated.
- No git write, no `npm install`, no AWS/VPS/Docker. `apps/unnatividya` was not touched, and neither were any off-limits files (`communication-campaigns.ts`, the WP-J comm files, `apps/communications/**`, `packages/communication-contracts/**`, `job-registry.ts`, `scripts/worker.ts`, the WP-3E/3K modules, LEDGER, HANDOFF).

**Nothing sends.** No code here writes a send intent, an outbox row, a credit reservation or a provider call. A finished run stays `EXPANDING` with `cursor.phase = "EXPANDED"`. WP-3F moves it on.

## 1. Design

**Sources (`src/lib/communication-audiences/definition.ts`, pure):**
- `LEAD_LIST`: smart or static.
- `SAVED_VIEW`: the LEADS tab, or the OPPORTUNITIES tab with `module: "OPPORTUNITIES"`. There is no fallback to another module's tab.
- `FILTER`: a lead filter in the CRM's one-level filter AST, strict zod, bounded at 20 groups, 50 conditions and 4 KB per value.
- `OPPORTUNITY`: an opportunity filter. The recipient is the linked lead's email.

Record reads reuse the CRM's own audience paths: `listLeadAudiencePageForTenant` / `countLeadAudienceForTenant`, `listOpportunityAudienceIdsForTenant`, `buildLeadWhere`, and opportunities `buildWhere`. Filters, `@me`/`@myteam`, custom fields, phone normalisation, OWN/TEAM/ALL scope with shares, and the strict "unsupported condition stops the send" rule are therefore identical to the lists.

**Field permissions (P3-F4):**
- **Fields checked:** every field the audience reads: each filter field (custom fields by key; `statusCategory` → `status`, `stageCategory` → `stageId`), the recipient address (`leads.email`, always), and personalisation fields. Personalisation fields come from the variants' template `variableSchema` through the WP-3B field catalogue, plus legacy `{{tokens}}` in the subject and body (`name`, `email`, `company`, `lead.phone…`, …).
- **At freeze:** checked for the author. A `hidden` field gives `FIELD_NOT_PERMITTED` with `fields: ["leads.salary", …]` and writes nothing. A field is refused, never ignored. The idempotent re-freeze path checks the caller too.
- **In preview:** checked for the caller, the same way.
- **At run time:** checked for the execution owner. If the owner can no longer read a field, the run is **held** (`FIELD_NOT_PERMITTED`) before anything is read.
- **Per record:** opportunity field permissions can differ by opportunity type. A record whose type hides a used opportunity field is excluded with `FIELD_NOT_PERMITTED`.

**Frozen definition per version** (`MarketingCampaignAudienceDefinition`, append-only, unique per version):
- It holds the source, the **copied** filters (a smart list's or view's filters as they were at freeze), the static list id, the policy plus whether it was forced, the consent purpose, the approved cap, the field refs and the permission-check record, plus a SHA-256 `definitionHash`.
- **Purpose:** WP-3A versions carry no purpose. `freezeAudienceDefinition(tx, user, { campaignId, versionId, purposeKey? })` freezes the requested purpose, or the workspace's first active MARKETING purpose.
- It validates strictly with an exact count under the author's scope, writes one audit row (`COMM_CAMPAIGN_AUDIENCE_FROZEN`) and, for SNAPSHOT, queues the snapshot header.

**Snapshot** (`MarketingCampaignAudienceSnapshot` + append-only `…SnapshotMember`):
- It is built by `buildSnapshotChunk` / `processDueAudienceSnapshots` under the **author's** record scope.
- **Chunks:** keyset over the live source in bounded chunks (header `chunkSize`, default 500, max 1,000).
- **Lease:** a lease with a generation fence. A takeover bumps the generation, and each chunk transaction re-locks the header and re-checks owner, generation, liveness and cursor.
- **Membership hash:** chained, `sha256(prev ‖ ids)`.
- **READY is frozen by triggers:** no new members, and no change to the count, hash or cursor.
- Members are record ids only, never addresses.

**Run expansion** (`expandRunChunk` / `processDueAudienceExpansions`):
- **Claiming:** a run is claimed (PENDING→EXPANDING) only while its campaign is `RUNNING` (COMM_V1) and its `scheduledFor` has come.
- **Execution owner:** the run's `executionOwnerId`, else the definition author. The owner must be active, in the workspace and hold "Email campaigns: Manage". Otherwise the run is HELD with `OWNER_INACTIVE` or `OWNER_FORBIDDEN`.
- **Purpose:** an inactive or unknown purpose holds the run (`PURPOSE_UNAVAILABLE`).
- **DYNAMIC:** re-evaluates the frozen filters now. A deleted list or view, or a filter that can't be applied strictly, gives HELD `AUDIENCE_SOURCE_UNAVAILABLE`.
- **SNAPSHOT:** waits (`WAITING`, lease released) until the snapshot is READY; a FAILED snapshot gives HELD `SNAPSHOT_FAILED`. It then reads only the frozen members, each re-checked for visibility. A merged, deleted or out-of-scope record gives `NOT_VISIBLE`.
- **Each chunk is one transaction:**
  1. lock the run row and verify lease, generation and cursor;
  2. hydrate the records;
  3. normalise with P1's `recipient-hash` (via `comm-suppression.normalizeRecipientForHash`);
  4. load the existing rows for those addresses;
  5. bulk-load the WP-H facts (suppressions, registry, links, consent state) and apply the pure `checkRecipientEligibility`;
  6. write the plan (bounded `unnest` statements);
  7. advance the cursor.
- **Restarts** continue from the cursor. A stale worker writes nothing (`LEASE_LOST`).
- **Approved-cap recheck:** the running eligible count is kept. Above the version's `maxRecipients` the run goes **HELD `AUDIENCE_CAP_EXCEEDED`** (cursor records `approvedCap`) at the first chunk that crosses it. It is never truncated. The check applies to dynamic and snapshot runs.
- **Final counts** are SQL aggregates (`runAudienceCounts`) written to `counts` and `reasons`.

**Dedupe and reasons (`dedupe.ts`, pure):**
- **One row per address:** one `MarketingCampaignRecipient` row per (run, `EMAIL`, normalised address), using WP-3A's unique key. The status is `READY`/`ELIGIBLE` or `EXCLUDED` with an address reason: `SUPPRESSED`, `OPTED_OUT`, `CONSENT_REQUIRED`, or defensively `PURPOSE_UNAVAILABLE`.
- **Records without a row of their own** get one append-only `MarketingCampaignAudienceExclusion` row: `NO_EMAIL`, `INVALID_ADDRESS`, `DUPLICATE_ADDRESS` (carrying the P1 address hash, never the address), `FIELD_NOT_PERMITTED` or `NOT_VISIBLE`.
- **Winner:** the record with the most recent activity (`updatedAt`; for an opportunity, the later of the opportunity's and its lead's), with ties broken by type then id. A later chunk with a more recent record re-links the row and excludes the earlier winner.
- **Invariant:** each record ends in exactly one place, so records = rows + exclusions.
- **Shared addresses:** the decision considers every record seen for the address (bounded at 50). An opt-out on any of them blocks the address (conservative).

**Preview / count API:**
- `POST /api/communications/audiences/preview` takes `{ source, templateIds?, subject?, body?, purposeKey?, samples? }` as a strict body.
- **Permission-checked:** WP-A gates `COMMUNICATIONS_EMAIL`/`_BULK`/`_CAMPAIGNS` plus "Email campaigns: Manage" plus MARKETING, exactly like `/api/communications/campaigns`.
- **Tenant-scoped:** the workspace comes from the session; another workspace's list is `AUDIENCE_SOURCE_NOT_FOUND`.
- **Rate-limited:** 30 per minute per user.
- **Returns:** the **exact** total under the caller's scope, a breakdown by reason over the first 200 records (`sample.complete` says whether that is everything), and at most 5 **masked** samples (`maskRecipient`). It is read-only.
- `GET /api/communications/campaigns/:id/audience` (Manage or Approve) returns the frozen definition (approved version, else current), the snapshot state and the last 10 runs' expansion counts by reason. It returns no addresses.

## 2. Files

**New:**

| File | What |
|---|---|
| `migrations/0189_communication_campaign_audiences.sql` | M3-1 audience part (§3) |
| `src/lib/communication-audiences/definition.ts` | Pure: sources, filter AST, field-permission refs and refusal, Q9 policy, definition hash, reasons, bounds |
| `src/lib/communication-audiences/dedupe.ts` | Pure: chunk grouping, per-address merge, winner rule, chunk plan |
| `src/lib/server/communication-audience-records.ts` | Source resolution, record reads, hydration, personalisation fields, purpose, bulk WP-H eligibility |
| `src/lib/server/communication-audiences.ts` | `freezeAudienceDefinition`, `validateAudienceFields`, `previewAudience`, `getCampaignAudience`, errors |
| `src/lib/server/communication-audience-expansion.ts` | `buildSnapshotChunk`, `processDueAudienceSnapshots`, `expandRunChunk`, `processDueAudienceExpansions`, `runAudienceCounts`, `loadExecutionOwner`, `chainMembershipHash` |
| `src/lib/server/communication-audiences-http.ts` | Error mapping (no-store) |
| `src/app/api/communications/audiences/preview/route.ts` | Route: preview / count API |
| `src/app/api/communications/campaigns/[id]/audience/route.ts` | Route: campaign audience read |
| `tests/comm-audience-definition.test.ts` | Unit tests: field-permission refusal, sources, Q9, reasons (and that the migration's reason check matches), chunk bounds, hash |
| `tests/comm-audience-dedupe.test.ts` | Unit tests: record reasons, P1 normalisation, winner rule, cross-chunk re-link, chunked equals single pass for chunk sizes 1/7/64/600 |
| `tests/comm-audience-service.test.ts` | Service tests on an in-memory stand-in: bounded chunks, dedupe and reasons, consent and suppression reasons, 1,000 ceiling, cap hold, lease fence, live-lease refusal, RUNNING-only, owner/field/purpose/definition holds, snapshot WAITING then members, FAILED snapshot, freeze refusals, Q9 forced dynamic, MANUAL refused, masked preview, route gates |
| `tests/comm-audience-runner-owner.test.ts` | The runner fix (§4) |
| `scripts/comm-audiences-smoke.ts` | The native PG16 check |

**Pre-existing files changed:**
- `scripts/db-migrate-local.js`: the three new tables appended to `APPEND_ONLY_TABLES` (existing entries kept, including WP-3K's), plus the **owner fix** (§4).
- `deploy/vps/sql/harden-db-roles.sql`, `deploy/vps/sql/check-db-roles.sql` and `scripts/db-restricted-login-smoke.ts`: the three tables appended to their append-only lists. The coordinator's owner-grant step and check 20 were left as they are.

## 3. Migration 0189

It is additive and idempotent, runs in one transaction with lock timeout 5 s and statement timeout 60 s, and works as the non-superuser owner. It creates no role.

**Engine audience types:**
- `audienceType` is widened to add `FILTER` and `OPPORTUNITY`.
- A new check keeps legacy campaigns at `LEAD_LIST`/`SAVED_VIEW`/`MANUAL`.
- WP-3A's `MarketingCampaign_comm_shape` is re-created with the four CRM-record types. MANUAL is still refused on the engine.

**New tables:**
- `MarketingCampaignAudienceDefinition`, `MarketingCampaignAudienceSnapshot`, `MarketingCampaignAudienceSnapshotMember` and `MarketingCampaignAudienceExclusion`.
- They use tenant-composite foreign keys, and the exclusion reason check equals the record-level reasons.
- The recipient table gets the index `(runId, eligibility, id)`.

**Guards:**
- **`marketing_audience_append_only`** (definition, member, exclusion): refuses UPDATE. It refuses DELETE while every parent still exists, so cascades from a campaign removal work (proved natively).
- **`marketing_audience_snapshot_guard`:** identity is immutable and READY is frozen.
- **`marketing_audience_member_guard`:** members can be inserted only while their snapshot is PENDING or BUILDING.
- All guard functions are `SECURITY INVOKER`, have a fixed `search_path` and no PUBLIC execute.

**Row security and grants:**
- The 0180 `tenant_scope` policy, enabled but not forced, as in 0186.
- `revoke all … from public` and from `comm_service`.
- `crm_app`, if it exists: SELECT and INSERT on the three append-only tables, full DML on the snapshot header.
- The app login stays at SELECT and INSERT on the append-only tables through the hardening lists; check 14 and the native check both verify it.

## 4. Bug found and fixed: owner UPDATE stripped on the bootstrap path (P3E-F1)

**What went wrong:**
- `grantAppRolePrivileges` revoked UPDATE, DELETE and TRUNCATE on append-only tables from the app login even while that login **owned** the table. That happens on the bootstrap path, and in local development where one login both migrates and serves.
- Doing so stripped the owner's own UPDATE, and hardening's `ALTER OWNER` carried the stripped ACL over (`owner=arxt`).
- Foreign-key checks into those tables (`SELECT … FOR KEY SHARE`, run as the owner) then failed with `permission denied for table MarketingCampaignVersion`.
- That broke WP-3A submit (variant → version) and the WP-3D definition (→ version) on any freshly bootstrapped database.

**Fix:** in `db-migrate-local.js`, skip the revoke when the app login owns the table. The blanket grant has already given the owner its UPDATE and DELETE back, the triggers still refuse changes, and hardening revokes from the app login once the migration owner owns the table.

**Coverage and coordination:**
- Unit test: `tests/comm-audience-runner-owner.test.ts`. The existing `db-migrate-runner` tests pass.
- The coordinator made the harden-script grant and check 20; I did not redo them.
- Natively: bootstrapped-then-hardened is HARDENED **including check 20**. The owner keeps UPDATE on `MarketingCampaignVersion` and `MarketingCampaignVariant`, and the app login has none. **WP-3A's real `requestCampaignTransition(submit)` worked in both RLS modes** in that database (run 2 in §5).
- An existing local database that already lost the privilege gets it back on its next runner run, because the blanket grant to the owner restores UPDATE and DELETE.

## 5. Checks run

Node came from the given `PATH`. Logs are in the scratchpad (`p3d-*.log`).

| Command | Result |
|---|---|
| `npx tsc --noEmit -p .` | exit 2. **No error in WP-3D files.** The 4 remaining errors are in other agents' in-flight tests: `tests/comm-approval-routes.test.ts` (WP-3H) and `tests/comm-campaign-routes.test.ts` (WP-3A). A scoped tsc over WP-3D files alone: 0 errors |
| eslint on the 15 changed or new files | exit 0 |
| `npm run lint:crm` | exit 0 |
| `npm run env:check` | exit 0 (no new setting) |
| WP-3D tests, `log-redaction-guard`, `db-migrate-runner`, `harden-db-roles-script`, `comm-campaign-state`/`-version`/`-routes` | **10 files, 126/126 passed** |
| Full vitest suite | **not run** (other agents were editing shared files at the same time) |

**Native check, `scripts/comm-audiences-smoke.ts`:**
- **Cluster:** PostgreSQL 16.14 under `…/scratchpad/p3d-pg`, port 55651, `listen_addresses=127.0.0.1`, `unix_socket_directories=''`, SCRAM, binaries from `/opt/homebrew/opt/postgresql@16/bin`.
- **Run 1 (default world below 0193): PASS** (`p3d-smoke-10.log`).
- **Run 2 with WP-3H's 0193 included: PASS** (`p3d-smoke-11-with0193.log`), including the WP-3A service submit.
- The generated DB and role count after cleanup was 0:0. The cluster was then stopped and **deleted**, and the port is closed.
- The dev database was never used: every URL was explicit and asserted as loopback, the cluster port and the generated database.

What the native check proves:

**Migration:**
- The chain below 0189 was bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`, then hardened: **HARDENED, check 20 ok**.
- 0189 was then applied with `--upgrade` by the **non-superuser owner**: **HARDENED, check 20 ok**, the owner owns the 4 tables, a rerun skips it, and the file body re-runs as the owner.
- The other agents' 0190 and 0191 (and 0193 in run 2) were applied afterwards, because the current `comm-gates.ts` reads WP-3K's 0191 table. The database was still HARDENED at the end.

**Service, run in both `ENFORCE_TENANT_RLS` modes** (restricted mode asserts `current_user` = the NOBYPASSRLS runtime login), each on two fresh workspaces:
- **10,000 synthetic leads, dynamic**, in **21 chunks**: 20 of 500 plus the closing one, each asserted ≤ 500.
  - 6,819 address rows, 6,779 eligible.
  - Reasons match an independent JS computation exactly: NO_EMAIL 200, INVALID_ADDRESS 101, DUPLICATE_ADDRESS 2,880, SUPPRESSED 20, OPTED_OUT 20.
  - records = rows + exclusions = 10,000; each record is in exactly one place; one row per address.
  - **The most recent record is linked for every address.**
  - Duplicates carry the hash, others don't.
  - The bulk eligibility equals WP-H's `evaluateRecipientEligibility` on 40 single-record addresses.
  - **0 outbox rows.**
- **The cap:** maxRecipients 100 gives HELD `AUDIENCE_CAP_EXCEEDED` after one chunk.
- **Field permission:**
  - freeze is refused for an author with `leads.source` hidden, and no definition is written;
  - preview is refused the same way;
  - an execution owner with `leads.email` hidden gives a HELD run with 0 rows.
- **Snapshot:**
  - the expansion WAITs until READY;
  - the snapshot is built in 6 chunks with 2,500 members, and the chained hash recomputes;
  - after the snapshot, one new matching lead was added and one member merged. The snapshot run reads exactly the 2,500 frozen records, with 1 `NOT_VISIBLE` and the new lead absent;
  - the same list as **dynamic** includes the new lead and drops the merged one.
- **Preview:** the exact total is 10,000, the sample is 200 records, `CONSENT_REQUIRED` appears under the opt-in purpose, and the output is masked (no address pattern). A FILTER-AST source counts correctly.
- **Two workspaces:**
  - B's run (expanded by `processDueAudienceExpansions`) holds only B's records;
  - B can't preview with A's list, and can't read A's campaign audience;
  - the audience read carries no address.

**Database, as the restricted runtime login:**
- Definitions, exclusions and members refuse UPDATE and stand-alone DELETE.
- A READY snapshot refuses members and changes.
- An address-level reason is refused in the exclusion table.
- RLS: workspace B sees 0 rows in all 5 tables and can't write into A; with no workspace set, nothing is visible.
- The app login has SELECT and INSERT only on the append-only tables and UPDATE on the header; PUBLIC has nothing.
- A campaign removal cascades through every audience table.

## 6. For WP-3F: job entries (not registered, by instruction)

Add the jobs to `src/lib/server/job-registry.ts`:

```ts
  // Communications P3 WP-3D: snapshot audiences (SNAPSHOT policy) in bounded chunks; never sends.
  "communications.buildAudienceSnapshots": {
    name: "communications.buildAudienceSnapshots",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Builds due campaign audience snapshots across all tenants in bounded keyset chunks under a lease (P3 WP-3D); never sends.",
  },
  // Communications P3 WP-3D: expands due campaign runs into per-address recipient rows; never sends.
  "communications.expandCampaignAudiences": {
    name: "communications.expandCampaignAudiences",
    queueClass: "operational",
    isRecurring: true,
    isTenantScoped: false,
    description: "Expands due campaign runs (campaign RUNNING) into per-address recipient rows with eligibility and reasons, holding runs above their approved cap (P3 WP-3D); never sends.",
  },
```

Add the processors to `scripts/worker.ts`, in `RECURRING_PROCESSORS`:

```ts
import { processDueAudienceExpansions, processDueAudienceSnapshots } from "@/lib/server/communication-audience-expansion";
  "communications.buildAudienceSnapshots": () => processDueAudienceSnapshots({ limit: 5, timeBudgetMs: 45_000 }),
  "communications.expandCampaignAudiences": () => processDueAudienceExpansions({ limit: 5, timeBudgetMs: 45_000, chunkSize: 500 }),
```

**Contract for WP-3F:**
1. Create the run as `PENDING` with `executionOwnerId` set.
2. Either call `expandRunChunk({ tenantId, runId, leaseOwner })` yourself, or let the job do it.
3. Dispatch **only** after `cursor.phase === "EXPANDED"`, and move EXPANDING to DISPATCHING yourself.
4. Never dispatch a `HELD` run. A held cap run needs re-approval: a new version, and then a new run (or a WP-3F resume path that clears the rows).
5. Dispatch reads `READY`/`ELIGIBLE` rows by `(runId, eligibility, id)`.
6. Variant and bucket assignment are left NULL here, for WP-3I/3F.

## 7. Proposed changes to off-limits files (not made)

1. **WP-3A, `communication-campaigns.ts` submit:** right after `freezeVersion` creates a **new** version, call `freezeAudienceDefinition(tx, user, { campaignId: row.id, versionId: version.id })` in the same transaction. Map `AudienceServiceError` to `CampaignServiceError("VALIDATION_FAILED", { errors: [code], field })`. On `FIELD_NOT_PERMITTED`, pass `details.fields`. Until this is wired, no definition exists and runs are held with `AUDIENCE_DEFINITION_MISSING`. This also closes P3-F4 for submit: today WP-3A's submit doesn't check field permissions.
2. **WP-3A, `schemas.ts`:** allow `{ type: "FILTER", filters }`, `{ type: "OPPORTUNITY", filters }` and `SAVED_VIEW.module`, reusing `filterAstSchema` from `communication-audiences/definition.ts`. Map them in `audienceOf` and `referenceErrors`. 0189 already allows these types in the DB. Add an optional `purposeKey` to the version content and pass it to the freeze.
3. **WP-3A:** a material edit after freeze creates a new version, and therefore a new definition and snapshot. An unchanged resubmission reuses both.
4. **WP-3H:** bind approval requests to the snapshot's `membershipHash` once READY, and show the approver the definition's `recordCountAtFreeze`.

## 8. Limits and open points

- **Activity proxy:** "most recent activity" uses `Lead.updatedAt` (for an opportunity, the later of its own and its lead's). A dedicated last-activity column would be more exact. Say if you want it.
- **Snapshots** store records, not addresses. A run uses each frozen record's **current** address and re-checks visibility, consent and suppression.
- **Ties at the cap:** the cap counts eligible addresses after dedupe, so a run whose raw record count is above the cap can still pass.
- **Bulk eligibility** is a superset of WP-H's single loader: it also considers every record sharing the address. It is equal on single-record addresses, as proved natively.
- **Preview sample:** the breakdown covers the first 200 records. The full eligible count is the dry run (WP-3G), which can reuse `expandRunChunk`'s planner on a scratch run.
- **Not built:** the UI (WP-3O), external lists (excluded by Q16), CSV import (WP-3M), and per-variant allocation (WP-3I).
- **Records:** this folder's HANDOFF and LEDGER, and the P0 PROGRESS and TRACEABILITY files, were not updated, by instruction. Suggested notes: D22 audiences partial (CRM records); T15 address dedupe, field-permission refusals and count reconciliation locally tested; T01 for the 4 new tables and 2 routes locally tested.

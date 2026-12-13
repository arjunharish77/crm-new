# B18 / B19: system-started automations

**12 December 2026 — P0 local implementation, P0-31.** This follows the [B16/B17 producers](B16_B17_COMMUNICATION_PRODUCERS_CONTRACT.md) slice. Requirements touched: D08/D13/D14/D21 and T01/T25 prerequisites; all D01–D23/T01–T30 remain mandatory. No migration, schema, environment, dependency, production, provider or website change.

## What starts automations without a person

These events call `runAutomationsForEvent` with the `"system"` actor:
- `COMMUNICATION_*` delivery events, from `dispatchDeliveryEventEffects` after a worker result;
- `CASE_SLA_WARNING` (cases-postgres.ts);
- `CASE_SATISFACTION_SUBMITTED` (case-survey-postgres.ts);
- `CASE_CREATED` / `CASE_ASSIGNED` from inbound capture (B17 repaired case creation).

Queued (backlog) runs and delayed resumes carry the same actor. Every run path goes through `runAutomationInSegments`.

## Measured gaps (before)

The new native probe, [system-automation-check.ts](../../scripts/lib/system-automation-check.ts), fires a system `COMMUNICATION_DELIVERED` event on a lead, in the tenant scope with no user (as the worker does). It runs one automation per step type. The expanded ID-only audit exited **2 / B18**.

| Step | Observed |
|---|---|
| Create task | **Failed every system run**: `Task_createdBy_fkey`; the default owner was also `"system"` |
| Notify user (no recipient chosen) | Inserted a notification for user id `"system"`, which nobody can ever see (`Notification.userId` has no FK, so nothing failed) |
| Add opportunity | **Failed every run, for every actor**: the insert used a null `stageId`, but the column is NOT NULL (legacy run: `null value in column "stageId"`). Recorded separately as **B19** |
| Add activity, field update | Passed in legacy mode: they already used `resolveAutomationActor` |

Other steps that hand `user` to other modules (share opportunity, task playbooks, complete task, case steps, points) had the same exposure through `user.id`.

## Contract now

- **B18:** `runAutomationInSegments` resolves the actor once when the run's actor is the system label (`isSystemActor`). It uses `resolveAutomationActor`: the automation's author, else the workspace's first user. That rule already applied to automation audit rows and activities.
  - The lookup runs in the tenant's scope with no user, so it works in restricted mode.
  - Every step, and every module it calls, then acts as a real user.
  - Writes still carry the automation as their change source (`executeAutomationWorkflow` sets it), so history shows "via automation X", not a manual action by the author.
  - Real triggering users are unchanged. The delayed-job transaction label (`"automation-worker"`) is a transaction context only and is unchanged.
- **B19:** add-opportunity uses the step's `stageId` when it is an open (non-archived) stage of the chosen type in this workspace, else the type's first open stage by order. If the type is not this workspace's or has no open stage, the step fails with `AUTOMATION_OPPORTUNITY_TYPE_HAS_NO_STAGE` instead of inserting.

## Verification (Node 24.24.0, disposable PostgreSQL 16.14)

- **Before:** expanded ID-only audit **2 / B18**. Legacy: create-task FK, add-opportunity stageId, notification to `"system"`. Restricted: the same, plus fixture-grant gaps (DuplicateRule, LeadScoringRule), corrected before the final runs.
- **After:**
  - Default focused harness exit **0**, with 23 PASS lines. `checkSystemAutomations` now runs by default.
  - Expanded ID-only **0**; historical producer **2 / B07 only**.
  - Both modes: every step completes; the task's creator/owner, the default notification recipient and the opportunity creator are the automation's author; the activity is marked AUTOMATION; the field update applies; the opportunity uses the step's chosen stage (second of two).
- **Unit:** full **360 files / 4,346 tests**. Two new add-opportunity cases in `tests/automations-postgres.test.ts`: chosen stage plus tenant-joined lookup, and a loud failure with no insert. TypeScript, ESLint on changed files and `npm run lint:crm` pass.
- **Smokes on a separate migrated disposable database** (all DB URLs pinned, Redis cleared):

  | Smoke | Checks |
  |---|---|
  | activity-history | 16 |
  | archive-owner | 12 |
  | archive | 25 |
  | automation-queue-lease | 6 |
  | automation-event-backlog | 13 |
  | automation-drafts | 21 |
  | automation-engine | 28 |
  | automation-step-handlers | 29 |
  | system-activity | 27 |
  | voice-bot-triggers | 31 |

  **form-submit-side-effects failed** in `createAutomationForTenant`'s audit write, before any changed code runs. Its admin fixture claims `isPlatformAdmin: true` with no `PlatformAdmin` row, which the B04-A audit writer correctly refuses. This is a stale phase A smoke fixture, handed to the phase A final gate (ledger), not a regression.
- **Incident (recorded):** the first smoke attempt built the environment in a zsh variable that was not word-split. The migration runner therefore read `DIRECT_DATABASE_URL` from `.env` and connected to the **normal local dev database**.
  - Log and code show only no-op steps there: Tenant present, so no base schema; no "Repaired" line; all 169 migrations "Skipped"; phone normalization returned at its version marker.
  - It then failed at its first grant statement (`alter role "comm_admin"`, a role that does not exist on the dev server).
  - The 11 smokes in that attempt failed to connect to the disposable cluster and never reached dev.
  - Read-only `npm run db:check-migrations` afterwards: 169 files applied and unmodified.
  - The rerun passed every variable explicitly and asserted the target port and database before running.
- **Cleanup:** generated databases/roles **0:0**; the smoke database was dropped; the cluster was stopped and deleted.

## Limits and what stays open

- Only the five representative steps were exercised natively. The others benefit from the same single resolution point and are covered by the existing unit/smoke suites, but not by a system-run native test each.
- Attribution to the author is the existing rule. If the owner later wants a dedicated "Automation" user or a null creator, that is a product change.
- `processKnowledgeSource` (voice-bot null-context transaction), Group 2 service principals/grants and release groups 3–7 remain open. **P0 incomplete; P1 not started.**

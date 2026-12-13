# FIX-A report (data / automations final-review findings)

Status: DONE_WITH_CONCERNS. Commits created: none (owner commits at the end).

## I1. Lead lock blocked steps on other connections
- Fix:
  - `auditedRecordUpdate` now locks with `for no key update`.
  - `add_to_list` / `remove_from_list` run on the run's own client, inside a savepoint (`bestEffort`, so a failure still doesn't fail the run). The LEAD_ADDED_TO_LIST automations the add triggers start after the segment commits (afterCommit), so they never wait on the parent's lock.
  - `create_case` is deferred to afterCommit (its result and errors were already swallowed). A rolled-back run now creates no case.
  - Outside a segment (no client or no afterCommit) the old path is kept.
- Files:
  - src/lib/repositories/automations-postgres.ts
  - src/lib/repositories/lead-lists-postgres.ts (new `addLeadsToStaticListOnClient`; optional client on remove)
  - src/lib/repositories/leads-postgres.ts (`filterVisibleLeadIds` takes an optional client)
- Tests:
  - scripts/automation-step-handlers-smoke.ts: real DB, "tag lead then add to list" with a LEAD_ADDED_TO_LIST automation that also tags the lead. Finishes in well under 10 s, the membership exists, the nested automation ran. With the fix reverted the same smoke fails at 30085 ms.
  - tests/automations-postgres.test.ts: 4 new tests (add on the run's client, no afterCommit when already a member, remove on the client, create_case deferred).
  - tests/automation-change-source.test.ts and one mock in automations-postgres.test.ts updated to the new lock string.
- M7 side-connection steps, decision per step:
  - `create_case`: deferred to afterCommit (above). `createCaseForTenant` owns its transaction and ~8 lookups and fires CASE_* automations, so threading a client through the service-desk module isn't a small change.
  - `call_app_action` (`invokeAppAction`): stays separate on purpose. It makes an outbound HTTP call and records a MarketplaceAppActionRun row that must persist even if the segment rolls back. It touches no row the run locks.
  - `assign_case`, `update_case`, `close_case`, `reopen_case`, `add_case_to_queue`, `add_case_comment`, `apply_case_macro`, `pause/resume_case_sla`: left on their own connections (pre-existing, errors surface as before). Only `escalate_case` writes a Case row on the run's client; a following case step in the same run can still wait on that row. Not changed here (parked).

## I2. Long suspension now cuts the event backlog
- Fix: in the long branch of `releaseWorkspaceAfterSuspension`, one statement closes AutomationEventBacklog rows older than 7 days (PENDING, or PROCESSING with a lapsed lease) as DONE with the held-too-long reason, and marks their QUEUED AutomationExecution rows CANCELLED with the same reason. New `cancelledBacklogEventCount` on SuspensionRelease.
- Files: src/lib/server/tenant-suspension.ts.
- Tests:
  - tests/tenant-suspension.test.ts (2 new tests and updated expectations).
  - tests/admin-audit-logging.test.ts (fixture field).
  - scripts/tenant-suspend-audit-smoke.ts: real DB, a 9-day-old event is closed with its run CANCELLED, a 1-day-old one is untouched.

## I3. Suspended workspaces no longer run automations
- Fix:
  - Journey enrolment refresh and the overdue-task sweep now filter `"tenantId" in (select id from "Tenant" where status = 'ACTIVE')`.
  - `runAutomationInSegments` refuses a non-ACTIVE tenant before writing anything (outcome FAILED, `TENANT_NOT_ACTIVE`), so every path is covered.
- Files:
  - src/lib/server/marketing-journeys.ts
  - src/lib/repositories/tasks-postgres.ts
  - src/lib/repositories/automations-postgres.ts
- Tests:
  - tests/tenant-suspension-sweeps.test.ts (2 new tests).
  - tests/automations-postgres.test.ts (a suspended tenant's run does nothing).

## I4. Lead scores are rules only
- Fix:
  - "Change lead score" removed from the builder palette.
  - `score` removed from AUTOMATION_STEP_WRITABLE_FIELDS.Lead.
  - `increment_score` removed from AUTOMATION_NODE_TYPES (can't be saved or published any more) and added to the new AUTOMATION_RETIRED_STEP_TYPES.
  - Saved steps still load (the settings dialog and node rendering are untouched). At run time they fail with `AUTOMATION_STEP_RETIRED:increment_score`, described in run history as "no longer supported ... scoring rules only".
  - The workflow audit script reports them as a blocking RETIRED_STEP.
  - Form-created leads get `ruleScoreForLead` at insert.
- Files:
  - src/lib/repositories/automations-postgres.ts
  - src/lib/server/automation-writable-fields.ts
  - src/lib/server/automation-workflow-audit.ts
  - src/lib/automation-run-errors.ts
  - src/app/dashboard/automations-v2/[id]/builder-shared.tsx
  - src/lib/repositories/forms-postgres.ts
- Tests:
  - tests/automation-writable-fields.test.ts
  - tests/automation-workflow-audit.test.ts
  - tests/automation-run-errors.test.ts
  - tests/automation-palette.test.ts (new)
  - tests/automations-postgres.test.ts (retired step fails, nothing written)
  - tests/forms-public-submit.test.ts (form insert carries the rule score)
- Not done (not asked): automation field updates, and the form's duplicate "UPDATE" path, still don't rescore.

## M3. Backlog double run
- Fix: `runBacklogEvent` claims each execution with `update ... set status='RUNNING' where id=$1 and status='QUEUED' returning id` after the cap check, and skips if the claim is lost. The claim comes after the cap check so the run doesn't count itself.
- Files: src/lib/repositories/automations-postgres.ts. Test: tests/automations-postgres.test.ts (lost claim runs nothing; the existing backlog tests route the claim). The automation-event-backlog smoke passes.

## M5. Classes 22/23 are recipient errors
- Fix: `isSystemError` returns false for SQLSTATE `22xxx` / `23xxx`.
- File: src/lib/server/marketing-communications.ts. Test: tests/marketing-campaign-launch-transaction.test.ts (22P02 and 23503 become FAILED recipients, the launch carries on).

## Minor: invalid phone and the failure streak
- Fix: a `PhoneValidationError` is recorded FAILED for that recipient (as before, never retried) and does not count toward the 5-in-a-row streak. A bad number is specific to the person and deterministic, so it says nothing about the campaign. Previously a list with 5 bad numbers in a row stopped the whole launch.
- Behaviour change to be aware of: after the owner fixes phones, a relaunch does not retry those FAILED recipients (same as any skipped recipient).
- Files: src/lib/server/marketing-communications.ts. Tests: tests/marketing-campaign-launch-transaction.test.ts (6 bad phones in a row, launch completes). scripts/campaign-launch-atomic-smoke.ts: its "all phones invalid" scenario encoded the old stop-at-5 behaviour. It now asserts all 30 are skipped and the launch completes. The generic 5-failures streak is still covered by the unit test.

## Gate
- tsc: clean.
- eslint on the changed files, and `npm run lint:crm`: clean.
- Full `npx vitest run`: 3826 passed, 3 failed. All 3 were 5 s timeouts under load in unrelated files (export-formats, journey-launch-routes, report-infra-postgres). All three pass when re-run.
- Smokes, one at a time, all pass:
  - automation-engine 28
  - automation-step-handlers 29
  - automation-queue-lease 6
  - automation-event-backlog 13
  - tenant-suspend-audit 26
  - campaign-launch-atomic 13
  - form-submit-side-effects 15
  - lead-list-scope 5
  - system-activity 27

## Parked (not touched)
- M1: migration 0160 isn't re-run safe.
- M2: lock order lead then rule advisory lock in distribute. Not a tiny change, so left.
- M4: abandoned RUNNING / SENDING claims survive the cut-off.
- M6: form fills take a second pooled connection mid-transaction.
- Also: `escalate_case` followed by another case step can still self-wait.

Commits created: none (owner commits at the end).

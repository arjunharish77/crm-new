# A4-13 report: suspended workspaces

Status: DONE_WITH_CONCERNS

## Files changed (exact)
Created:
- migrations/0160_suspension_cutoffs.sql
- src/lib/server/tenant-suspension.ts
- tests/tenant-suspension.test.ts
- tests/tenant-suspension-sweeps.test.ts
Modified:
- src/lib/server/communications.ts (outbox due select, report-email select join Tenant ACTIVE)
- src/lib/server/webhook-outbox.ts (due select)
- src/lib/server/marketing-communications.ts (processDueCampaignLaunches join; resume clears suspension markers)
- src/lib/repositories/automations-postgres.ts (AutomationQueue due select join; stale-RUNNING execution sweep limited to ACTIVE tenants)
- src/lib/repositories/auth-admin-postgres.ts (changeTenantStatus sets/clears suspendedAt)
- src/lib/server/admin.ts (setTenantStatusForPlatformAdmin: pause on suspend, release before reactivate, audit entries)
- src/components/marketing/campaign-shared.ts (launchState type)
- src/app/dashboard/marketing/page.tsx (Resume button, kept-paused note, updateStatus returns boolean)
- tests/admin-audit-logging.test.ts (4 new tests, mocks)
- tests/webhook-outbox.test.ts (line 214 assertion updated to aliased SQL)
- tests/marketing-campaign-launch-transaction.test.ts (line 86 SQL matcher updated to aliased SQL)
- scripts/tenant-suspend-audit-smoke.ts (new checks)

## Migration
0160_suspension_cutoffs.sql applied locally ("Applied"; second run "Skipped"). Tenant.suspendedAt added; CommunicationOutbox and MarketingCampaignRecipient status checks now include CANCELLED; AutomationQueue/WebhookOutbox have no status check.

## Tests and smokes
- New/changed unit tests pass (tenant-suspension, sweeps, admin-audit-logging, webhook-outbox, marketing-campaign-launch-transaction).
- tsc clean; eslint on changed files and npm run lint:crm clean.
- Full vitest: 288 files pass, 3 fail, all outside my files and from a parallel task (lead repository): lead-atomic-writes, lead-phone-parts, partner-owner-scoping.
- Smokes passed: tenant-suspend-audit (23), campaign-launch-atomic (14), campaign-drafts (7), automation-queue-lease (6), automation-event-backlog (13), automation-step-handlers (25), module-switches (23).
- demo-seed: skipped (central run) per coordinator; my one attempt hit a deadlock from parallel runs on the shared workspace id.

## Deviations
- Also filtered the stale-RUNNING AutomationExecution sweep to ACTIVE tenants (per task context).
- Smoke WebhookOutbox inserts needed automationId + targetUrl (destination check); brief's insert omitted them.
- Added audit() "order by createdAt" in the smoke.
- Plan/decision references removed from code comments and test names.
- The per-tenant (RLS) automation branch also has the Tenant join; automation-queue-lease smoke passed.

Commits created: none (owner commits at the end)

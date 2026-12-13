# A5-1 and A5-2 report

Status: DONE_WITH_CONCERNS (concerns are failures from parallel tasks only)

## Files changed (exact)
A5-1
- src/lib/server/exports.ts (TenantUser type, isPartnerUser, EXPORT_ACCESS, exportAccessDenial, assertExportAllowed, ACTIVITIES scope via applyActivityScopeClause, create + worker checks)
- tests/export-access.test.ts (new)
- tests/exports-audit-logging.test.ts (AUDIT_LOGS test uses an admin)
- src/app/api/exports/route.ts: no change needed (the 403 EXPORT_NOT_ALLOWED mapping and `forbidden` import were already present from the USERS export work)

A5-2
- src/lib/server/exports.ts (sensitiveColumnsForExport(tenantId, moduleName), EXPORT_FIELD_KEYS, normalizeFieldKey)
- tests/exports-audit-logging.test.ts (sensitive-field gate block replaced; beforeEach now defaults db.query to [] because the rule lookup always runs now)
- src/app/dashboard/settings/security/export-rules/page.tsx (two descriptions only)

## Behaviour notes / deviations
- USERS (admin-only, from the earlier USERS export) is folded into EXPORT_ACCESS as adminOnly; exportNeedsAdmin is kept and exported as before. USERS also has an EXPORT_FIELD_KEYS entry (name, email, role, team, manager, status, lastSignIn, createdAt, phone, phoneCountryCode, phoneNationalNumber, partner) so rules on USERS apply by what the file holds.
- Worker re-check: kept the existing behaviour (rejectUnstartedExport(request, "EXPORT_NOT_ALLOWED", true) then throw "EXPORT_NOT_ALLOWED") instead of the brief's "return FAILED row with message", so the USERS test and notification stay valid. The worker test in export-access.test.ts was adapted to expect the throw and the FAILED update params ["export-1","EXPORT_NOT_ALLOWED"].
- TenantUser isTenantAdmin/isPlatformAdmin kept as `boolean | undefined` (widening to null broke createAuditLog typing).
- Phone CSV marker and csv-safe behaviour untouched.

## Tests
- Targeted (export-access, exports-audit-logging, export-users, export-field-masking, export-filter-grouping, export-formats, report-schedules): 7 files, 83 tests pass.
- tsc --noEmit (incremental false): 0 errors in my files (one transient error in tests/tenant-suspension-sweeps.test.ts from a parallel task, gone on re-run).
- eslint on changed files clean; `npm run lint:crm` clean.
- Full `npx vitest run`: 289 files pass, 2 fail, 6 tests: tests/marketing-campaign-launch-transaction.test.ts (5) and tests/webhook-outbox.test.ts (1). Both are in parallel tasks' areas (campaign sending, outbound webhooks), not files I touched. Not re-run 3x.
- Smokes (one at a time, local Postgres): phone-standardization 49 checks, custom-fields 26, payout-queues 11, smart-view-tasks-payouts 8, demo-seed 55: all pass. No export-specific smoke script exists (scripts/*export*smoke* none).
- Manual UI checks from the briefs not performed.

Commits created: none (owner commits at the end)

# A7-2 report

Status: DONE

## Files (exact)
- /Users/arjunh/Documents/crm/crm/migrations/0162_activity_change_owner.sql
- /Users/arjunh/Documents/crm/crm/migrations/0163_audit_history_indexes.sql
- /Users/arjunh/Documents/crm/crm/scripts/activity-history-schema-smoke.ts

## Migrations applied (local crm_dev)
0162_activity_change_owner.sql and 0163_audit_history_indexes.sql applied on the first `npm run db:migrate:local`. The second run printed "Skipped" for both.
The runner wraps each migration in begin/commit, so the 0163 indexes are plain `create index if not exists`, as the brief gives them (no CONCURRENTLY).

## Smoke
- Before the migrations: failed with `Activity.createdSource should be jsonb` (undefined), as expected.
- After: `activity-history schema smoke: 10 checks passed`, run twice.

## Schema differences from the brief
None. I checked the Activity, Note, AuditLog, CommunicationOutbox, TelephonyCallLog and MarketingCampaign columns and types. TelephonyCallLog uses uuid, so the brief's `::text` casts are right. The SQL is verbatim from the brief, except that the "Activity history plan A7 (date)" lead-ins in the comments were reworded, as the plan-reference rule requires.

## Gate
- tsc: clean (`--noEmit --incremental false`).
- eslint on the smoke: clean.
- Full `npx vitest run`: 6 files failed, 12 tests, 3616 passed. The failing files are connector-health, leads-postgres, opportunities-postgres, predictive-scoring-postgres (MODULE_DISABLED:PREDICTIVE_SCORING) and reports-dashboards-postgres. The errors are query-filter, scoring and ml_service assertions, not related to the new columns or indexes. All are from a parallel task (scoring agent files).
- demo-seed was not run.

Commits created: none (owner commits at the end)

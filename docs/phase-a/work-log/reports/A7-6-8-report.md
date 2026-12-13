# A7-6, A7-7, A7-8 report

Status: DONE_WITH_CONCERNS (see Deviations)

Commits created: none (owner commits at the end)

## Files changed

A7-6
- created src/lib/server/change-source-lookup.ts
- created tests/automation-change-source.test.ts (5 tests)
- src/lib/repositories/automations-postgres.ts (run sets changeSource; exported auditedRecordUpdate replaces AUTOMATION_UPDATE row and every bare updateTable call; add_activity writes createdSource and a real createdBy)
- src/lib/server/automation-writable-fields.ts (Activity updatedBy/updatedSource)
- src/lib/server/communications.ts (createMessageActivity gets sourceId and changeSource)
- src/lib/server/marketing-communications.ts (campaign sender carries CAMPAIGN source)
- tests/automations-postgres.test.ts (expectations: UPDATE audit with before/after, mocks for the new row read)
- scripts/automation-engine-smoke.ts (audit assertion now UPDATE + metadata.source)

A7-7
- src/lib/repositories/forms-postgres.ts (actor carries WEB_FORM source; UPDATE branch reads before, audits old/new incl. custom fields; activity createdSource; passes source to timeline log)
- src/lib/repositories/activities-postgres.ts (logFormSubmissionOnLead writes createdSource)
- src/lib/server/crm.ts (importFileLabel, ImportInput.fileName, queueImportForTenant stores the name, processImportJob writer with IMPORT source, transactional updateImportedRecord with old/new audit, saveImportedCustomFields client)
- src/app/dashboard/settings/integrations/use-integrations-settings.tsx (keeps and sends file name)
- tests/forms-public-submit.test.ts (appended 2 tests, mock gains loadCustomFieldValues, one existing mock query renamed)
- tests/import-governance.test.ts (appended 2 tests)

A7-8
- src/lib/server/api-keys.ts, src/lib/server/marketplace-inbound.ts, src/lib/server/inbound-webhooks.ts, src/lib/server/crm.ts (website visit), src/lib/repositories/demo-data-postgres.ts, src/lib/repositories/stages-postgres.ts
- created tests/write-path-sources.test.ts (2 tests)
- tests/marketplace-inbound.test.ts (two "no db call" assertions now "no team lookup")

## Tests and gate
- Full `npx vitest run`: 307 files / 3705 tests passed. tsc --noEmit (no incremental): clean. `npm run lint:crm`: clean.
- Smokes (one at a time), all passed: automation-engine 28, automation-step-handlers 25, campaign-launch-atomic 14, journey-exit 7, form-submit-side-effects 15, form-duplicates 17, custom-fields 26, duplicate-rules 16, system-activity 27, activity-history-schema 10, phone-standardization 49. No *import*smoke* script exists. demo-seed not run.

## Deviations
1. forms-postgres: A7-3 already builds `source` inside writeFormSubmission and threads it to the module helpers, so FormSubmissionWrite did not gain a `source` field.
2. The brief's sync path (marketplace-sync applyModuleUpdate) receives the user from buildAppScopedActor, which now carries the APP source; no separate change.
3. Import update diff skips phoneCountryCode/phoneNational (parts follow the phone).
4. updateImportedRecord keeps the old tenant-less ("tenantId" is null) behaviour.
5. updateImportedRecord's new transactional path has no unit test (only exercised indirectly); custom-fields and phone smokes pass.
6. auditedRecordUpdate also bumps updatedAt when only custom fields changed.
7. Not done by design: voice-bot type change, marketplace app create succeeding against AuditLog_userId_fkey (app actor id is an app id, not a User id) was not verified against a real DB; flagged in the brief as a pre-existing risk.

# A7-3, A7-4, A7-5 report

Status: DONE_WITH_CONCERNS (concerns: communications.ts not passing sourceId; see Deviations)

Commits created: none (owner commits at the end)

## Files changed

A7-3
- created src/lib/server/audit-write.ts
- created tests/audit-source.test.ts
- src/lib/repositories/leads-postgres.ts (TenantUser.changeSource type, createAuditLog via writeAuditRow, system sources skip the anomaly flag; the existing bestEffort savepoint on the flag is kept)
- src/lib/repositories/opportunities-postgres.ts
- src/lib/repositories/activities-postgres.ts (TenantUser, local createAuditLog now takes a client)
- src/lib/repositories/automations-postgres.ts
- src/lib/repositories/forms-postgres.ts (createFormAuditLog(client, row); `source` threaded into the opportunity, activity and task module helpers; built in writeFormSubmission as WEB_FORM id/name)
- src/lib/server/distribution-engine.ts (writeAssignmentLog previousOwnerId/source; distributeRecord reads previous owner `for update`; manual reassign passes previousOwnerId)
- src/lib/server/crm.ts (TenantUser: changeSource, apiKeyId)
- tests/opportunities-postgres.test.ts (audit assertion: entityType is now a bound value, indexes shifted)

A7-4
- src/lib/repositories/activities-postgres.ts (ACTIVITY_COLUMNS, createdSource on create, exported activityDiff, transactional locked updateActivityForTenant, applyActivitySystemChange, createMessageActivity changeSource/sourceId/createdSource, updateMessageActivityForEvent via helper, hydrateActivities author lookup)
- src/lib/server/telephony-webhook.ts (syncCallActivity)
- src/lib/server/plivo.ts (savePlivoRecording syncActivity)
- src/lib/server/voice-bot-calls.ts (bot activity changeSource + comment)
- src/lib/server/crm.ts (createTelephonyCallLogForTenant: provider calls get telephonySource; manual stays the person)
- src/lib/repositories/retention-postgres.ts (clearActivityNotesSql)
- created tests/activity-change-tracking.test.ts
- tests/activities-postgres.test.ts (withTransaction mock)
- tests/retention.test.ts (retention assertions)

A7-5
- created src/lib/repositories/notes-postgres.ts
- src/lib/server/crm.ts (update/delete/pin delegate; listNotesForTenant selects NOTE_COLUMNS)
- src/app/api/notes/[id]/route.ts (404 on NOTE_NOT_FOUND for PATCH and DELETE; pin route already did)
- created tests/note-audit.test.ts

## Audit row shape (all writers, via writeAuditRow)
AuditLog(id, tenantId, userId, action, entityType, entityId, before, after, diff, metadata, createdAt)
- metadata = auditMetadataFor(user) merged with extraMetadata: { apiKeyId? | impersonatedBy?, source?: ChangeSource }, null when none. Compatible with A7-9 (normalizeStoredSource reads metadata.source).
- ASSIGN: userId = actorId ?? assignee (unchanged for the fairness report), before { ownerId: previous }, after { ownerId }, diff { ruleId, strategy, reason, assignedById } (unchanged), metadata.source = ASSIGNMENT_RULE {id, label = rule name} for rule assignments; manual reassign stores no source (a person).
- Form rows: userId = form actor, metadata.source = { kind: WEB_FORM, id, label } (replaces the legacy "FORM" string).
- Activity UPDATE: before/after = history snapshot (core fields + customFields object), diff = { field: {before, after}, "customFields.<key>": ... }; system changes use userId = creator and metadata.source.
- Retention clear: UPDATE/ACTIVITY, before = null, after = null, diff = { notes: { before: null, after: null, cleared: true } }, metadata.source = { kind: RETENTION }; "userId" = activity creator. Erased text is never selected into the insert.
- Note UPDATE: before = full row, after = full row, diff { content } or { isPinned }. Note DELETE: before = full row (entityType, entityId, authorId, content...), after = null, diff = null.

## Tests and smokes
- tests: audit-source 5, activity-change-tracking 7, note-audit 5, plus the changed existing files; full `npx vitest run`: 305 files / 3694 tests passed.
- tsc --noEmit (no incremental): clean at the end. eslint on changed files and `npm run lint:crm`: clean.
- Smokes, one at a time, all passed: activity-history-schema (10), system-activity (27), lead-list-scope (5), duplicate-rules (16), form-submit-side-effects (15), automation-step-handlers (25), plivo (17), call-queue-access (12), contextual-prefill (13), activity-scope (39), db-note-reference.cjs (6 checks, rolled back). No notes smoke exists other than db-note-reference. demo-seed not run.
- grep: `insert into "AuditLog"` no longer in leads, opportunities, activities, automations, forms or distribution-engine; `update "Note"`/`delete from "Note"` only in notes-postgres.ts (+ privacy erasure); `update "Activity"` outside activities-postgres only in retention (by design) and voice-bot-calls (bot's own completion, comment added).
- Notes UI (notes-panel.tsx) already shows an error on any failed PATCH/DELETE/pin, so the new 404s are handled.

## Deviations
1. hydrateActivities: kept the original creator `User` lookup in the Promise.all (an existing test depends on query call order) and added one extra lookup only for last editors/audit authors not already loaded. Same result as the brief, fewer queries.
2. Brief's anomaly-flag `.catch` is stale; leads createAuditLog already wraps the flag in bestEffort, which I kept.
3. Retention amendment implemented as one CTE (update ... returning ids, then insert audit rows), so the count returned is the number of audit rows inserted (equals rows cleared).
4. In activity-change-tracking.test.ts the brief's first test needed `mockResolvedValue` (not a second `Once`) for the custom-values loader, since hydrateActivities also calls it.
5. NEEDS FOLLOW-UP (file outside my list): `src/lib/server/communications.ts` (~line 932) does not yet pass `sourceId` to createMessageActivity, so campaign messages only get the CAMPAIGN createdSource once that call adds `sourceId: row.sourceId` (the activities side is ready; A7-6 owns campaign/automation sources). logFormSubmissionOnLead still inserts its activity without createdSource (A7-7).
6. Pre-existing tests/case-defaults.test.ts tsc errors seen mid-run came from the parallel cases task and are gone at the end.

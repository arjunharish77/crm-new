# A7-1, A7-9, A7-12 report

Status: DONE

## Files created (all under /Users/arjunh/Documents/crm/crm)
- src/lib/change-source.ts
- tests/change-source.test.ts
- src/types/record-feed.ts
- src/lib/server/change-history.ts
- tests/change-history.test.ts
- src/lib/display/change-value.ts
- src/components/record-feed/feed-row.tsx
- tests/change-value.test.ts
- tests/feed-row-markup.test.ts
No existing file modified.

## Exported interfaces
- change-source.ts: ChangeSourceKind, ChangeSource, ChangeActor, cleanSource, isSystemSource, userIdForWrite, auditMetadataFor, normalizeStoredSource, telephonySource(provider, phase, callId?), messageProviderSource(channel), describeChangeSource(source, person, {isAdmin?, impersonator?}) -> ChangeActor.
- record-feed.ts: ChangeValueType, FieldChange, ChangeEntry, FeedField, FeedItem, FeedPage, HistoryPage.
- change-history.ts: HistoryEntity, AuditRowLike, HistoryContext, historyContextFrom, loadHistoryContext(user, rows, {userIds?, recordIds?}), toChangeEntry, groupChangeEntries(entries, windowMs=2000), snapshotFields.
- change-value.ts: formatChangeValue, formatDuration, summarizeEntry, describeChange.
- feed-row.tsx: FeedRow, ChangeList, FeedRowModel, useOpenSet.

## Tests
change-source 11, change-history 10, change-value + feed-row-markup 6: all pass. tsc clean, eslint clean on new files. Full vitest: 299/300 files pass; 4 failures all in tests/lead-atomic-writes.test.ts (enqueueWebhookEvent reading `.length` of undefined via leads-postgres.ts; a mock mismatch in an existing test / parallel scoring work, not from my files). client-phone-bundle guard passes.

## Deviations
- Brief code used verbatim; only plan/task references removed from comments and test names.
- change-value.ts has no phone formatting: the server resolves phones (formatPhone in change-history.ts) and the brief's formatter has no phone type, so the client helpers were not needed.
- Verified against schema: ApiKey, AssignmentRule, AutomationV2 have name and tenantId; listLeadStatusesForTenant supports includeInactive; object names 'lead'/'opportunity' match existing code ('activity' matches nothing today, harmless).
- Visual 390/1440 light/dark checks deferred to A7-13/A7-14 as the brief states; component uses the button/aria-expanded/aria-controls/region pattern with focus rings and 44px min height.

Commits created: none (owner commits at the end)

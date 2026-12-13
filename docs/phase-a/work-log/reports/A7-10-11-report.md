# A7-10, A7-11 report

Status: DONE

Commits created: none (owner commits at the end)

## Files changed (all under /Users/arjunh/Documents/crm/crm)
Created:
- src/lib/server/record-feed.ts
- src/lib/server/record-history.ts
- src/app/api/records/[entityType]/[entityId]/feed/route.ts
- tests/record-feed.test.ts (7 tests incl. hidden-field masking)
- tests/record-history.test.ts (4)
- tests/record-feed-route.test.ts (3: params passed, 404/400, history route dispatch)
- scripts/record-feed-smoke.ts (real DB, 66 checks; optional for A7-15 to reuse)
Modified:
- src/lib/repositories/activities-postgres.ts (export maskActivityForUser, ACTIVITY_COLUMNS)
- src/lib/server/change-history.ts (export fieldValue)
- src/lib/display/status.ts (delivery map gains NOT_SENT -> "Not sent")
- src/app/api/governance/history/[entityType]/[entityId]/route.ts (LEAD/OPPORTUNITY use getRecordHistoryForUser with ?cursor=; other types unchanged)
- src/lib/server/crm.ts (getGovernanceHistoryForTenant stripHidden also removes `customFields.<key>` keys and hidden keys inside nested `customFields`)

## API shapes (types in src/types/record-feed.ts)
- GET /api/records/{lead|opportunity}/{id}/feed?cursor=&kind=all|notes|<activityTypeId>&since=<ISO>
  -> 200 FeedPage { items: FeedItem[], nextCursor: string | null }; 25 per page, newest first; 404 { message: "Record not found" } when the record is not visible or in another tenant; 400 for other entity types; 401 unauthenticated.
  FeedItem: { id, kind: "activity"|"note"|"deleted", entity: "ACTIVITY"|"NOTE", at, icon, color, title, outcome: {label,tone}|null, excerpt, addedBy: ChangeActor, details: FeedField[], links, lastModified: {by, at}|null, history: ChangeEntry[] }.
  Cursor is opaque base64url of "<microsecond ISO>|<id>"; pass nextCursor back unchanged.
- GET /api/governance/history/{LEAD|OPPORTUNITY}/{id}?cursor= (case-insensitive type)
  -> 200 HistoryPage { items: ChangeEntry[], nextCursor }; 25 groups per page, a save is never split across pages; 404 when not visible. Other types still return the old array from getGovernanceHistoryForTenant.
- Server: getRecordFeedForUser(user, "LEAD"|"OPPORTUNITY", id, {cursor, kind, since, limit}), getRecordHistoryForUser(user, entityType, id, cursor), HISTORY_WINDOW/HISTORY_PAGE_SIZE, encode/decodeFeedCursor, buildFeedQuery, userNotes, firstLine.
- Errors thrown: feed RECORD_NOT_FOUND (route -> 404), history HISTORY_NOT_FOUND (-> 404).

## Tests and smokes
- Unit: record-feed 7, record-history 4, record-feed-route 3, change-history 10: pass. Full `npx vitest run`: 310 files / 3720 tests pass. tsc --noEmit (no incremental) clean; eslint on changed files and `npm run lint:crm` clean.
- scripts/record-feed-smoke.ts (real local DB, temp tenants removed, exit 0, 66 checks): cursor paging with 60 rows (ties in one millisecond, microsecond differences) while 5 new notes arrive between page loads -> no duplicates, no gaps, newest first; notes/type filters; deleted note leaves tombstone with last content and the note is gone; hidden activity notes absent from the whole response and visible to an unrestricted viewer; OWN rep gets RECORD_NOT_FOUND / HISTORY_NOT_FOUND on another user's lead; other-tenant admin gets not found; 120 audit rows -> 40 grouped saves across pages, no split, no duplicates; hidden lead phone never in history.
- Smokes one at a time: activity-history-schema 10, system-activity 27, lead-list-scope 5, all pass. demo-seed-smoke not run.

## Deviations
1. Real-DB bug fixed in the brief's code: `kind=notes` left the activity scope parameters unused, so Postgres failed "could not determine data type of parameter $1". buildFeedQuery now omits the scope for notes-only.
2. Cursor precision: Activity/Note/AuditLog "createdAt" are timestamp(6); a cursor rounded to milliseconds would repeat or skip rows that share a millisecond. The feed query now also selects `atText` (to_char, microseconds) and the history query `cursorAt`; decodeFeedCursor no longer re-rounds. Round trip and the brief's SQL assertions unchanged.
3. Brief's history test fixture was inconsistent (timestamps not descending; a 100 ms spacing exceeds the 2 s group window across 60 rows). Fixture now keeps rows descending with 20 ms spacing; assertions unchanged.
4. "Masked fields show hidden": per the A7-9 builder and the section decision, hidden fields are dropped from changes/details (never the value, never a placeholder). Tests assert the values and field absence.
5. Added NOT_SENT to the delivery status map (the brief said to if missing).
6. record-history.ts has a small HistoryRow type (AuditRowLike + cursorAt).
7. Added scripts/record-feed-smoke.ts and tests/record-feed-route.test.ts beyond the brief's file list.

Commits created: none (owner commits at the end)

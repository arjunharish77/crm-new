# A7-13, A7-14, A7-15 report

Status: DONE

## Files (under /Users/arjunh/Documents/crm/crm)
Modified:
- src/components/detail-shell/record-activity-feed.tsx (rewritten: loads /api/records/{lead|opportunity}/{id}/feed with cursor, FeedRows grouped by day; chips, date menu, "Load older activity" kept; read-only)
- src/components/governance/record-history.tsx (rewritten: /api/governance/history/{type}/{id} with cursor, FeedRows, field filter now on change labels, "Load older changes")
Created:
- tests/record-activity-feed.test.ts
- tests/record-history-rows.test.ts
- scripts/activity-history-smoke.ts
Not touched: lead and opportunity detail pages (props unchanged, so P-block prefill, A5-5 edit form and P12 call tracker are intact), telephony files.

## Tests and smokes
- New unit tests: record-activity-feed 2, record-history-rows 4, pass (with feed-row-markup).
- tsc --noEmit clean; eslint on changed files and `npm run lint:crm` clean.
- Full `npx vitest run`: 312 files / 3726 tests pass (includes the client-phone bundle guard).
- Smokes, one at a time, all exit clean: activity-history-smoke 16 checks (run twice), record-feed-smoke 66, activity-history-schema-smoke 10, system-activity-smoke 27, contextual-prefill-smoke 13. demo-seed-smoke not run.
- A7-15 reused no code from record-feed-smoke (it covers paging/hidden fields separately); the new script is the brief's verbatim, with the plan reference removed from its header.

## What a counsellor sees (no browser was available; derived from FeedRow and the code)
Each entry is one compact line: round icon, bold title, " · outcome" in grey, time right-aligned (never wraps), first line of text, then the "added by" name in small grey. The whole line is the button; clicking again closes it; several can be open at once. Opening hides the excerpt (no repeats) and shows the rest.

1. Field edit by a user (History tab).
   Compact: pencil icon, "Status changed: New → Contacted", "2:30 PM"; below: "Priya Nair".
   Expanded: "Changed by  Priya Nair · 03/12/2026, 02:30 PM". Nothing else, because a single short change is already fully in the summary. For a 3-field save: compact "3 fields changed"; expanded adds the reason (if any) and "Label: old → new" for each field with names, option labels, dd/mm/yyyy dates and amounts.
2. Automation change (History tab).
   Compact: "Status changed: New → Contacted · ..." line titled the same way, time at right; below: "Automation: Welcome flow".
   Expanded: "Changed by  Automation: Welcome flow (link to the automation, plain text if the viewer may not open it) · 03/12/2026, 02:30 PM", plus any reason. Owner is the automation, not a stand-in user.
3. Deleted note (Activity tab).
   Compact: muted grey row, icon, "Note deleted", time; excerpt shows the note's last text; below: who deleted it.
   Expanded: the details the feed supplies for the tombstone (last content in full, who deleted and when), plus the note's change history. No edit or delete buttons anywhere.
Activity tab entries are grouped under "Today" / "Yesterday" / dd/mm/yyyy headings.

## Deviations
- None to code: brief code used verbatim; plan/task references removed from comments and test names. Brief's example `Select` markup unchanged.
- The field-filter popover is now wrapped with the "Clear field filters" button in one flex row (was stacked); lists labels instead of raw keys.
- src/app/dashboard/leads/lead-quick-view.tsx: confirmed unused (no importers in src or tests); it only uses RecordHistory with unchanged props, so no edit was made. Reported as dead code.
- Visual checks at 390/1440, light/dark were not done (no browser); the manual lists in the briefs remain for the owner.
- The record preview keeps the old Timeline (per brief).

Commits created: none (owner commits at the end)

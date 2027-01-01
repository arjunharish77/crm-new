# Data import and export

## What it is

- **CSV import** for Leads, Opportunities and Activities (Settings › Integrations › Imports): column mapping (custom fields as `customFields.<key>`, saved mappings), duplicate mode (Skip / Update / Create; workspace dedupe rules), preview with row errors grouped by reason, approval for destructive imports, background processing with leases and saved progress (0139), row report download (`GET /api/integrations/csv/jobs/{id}/report`, 0203).
- **Import wizard** (since 16 Dec): "Import" button on Leads and Opportunities lists → full-page 5-step wizard `/dashboard/imports/new?module=LEAD|OPPORTUNITY` (Upload → Map with auto-match incl. custom fields, required flags, no double mapping, saved mappings → Duplicates in plain words + workspace rules → server Preview → Import with status polling, approve/reject/cancel, row report). The old dialog remains as "Quick import (all modules)" (covers activities). Admin-only (same check as the CSV API).
- **Exports**: leads, opportunities, activities, users (Users export, decision 43), reports; CSV/XLSX with field masking and formula-safe cells (`csvQuotedCell`), export approval (applies to scheduled report deliveries too), "Your exports" page, files expire after 7 days (`exports.processExpiry`, FileObject row kept as history), recovery after worker stops (0139). Phone exports carry `phoneCountryCode` and `phoneNational` columns.
- **Privacy requests**: export and delete (erasure) requests (see [security-secrets.md](security-secrets.md) for the erasure gaps).

## How it works

- Imports run in the worker in the workspace's context (P3M-F1 fix: with RLS enforced the worker used to run without context); invalid phones fail the row with a reason; contact-flag columns only add restrictions (`false` never clears a flag); **smarter phone import** (deployed in `05c5c97`, 22 Dec): numbers invalid for the workspace country but valid with "+" are read as international with a warning and row-report note, refused when one dropped digit gives a valid local number.
- Template actions apply: import per lead or row type (preview, queue, worker rows; refusal text in the row report); export refused for leads without the Export action; denied types left out of opportunity/activity files (16 Dec).
- **Where a table can be exported (owner, 23 Dec 2026, built locally).** Three ways, by what the table holds:
  - Lists and reports with records go through the export queue, with approval, masking and history. Lists without their own export module use module `REPORTS` with `reportKind: "TABLE"` (`src/lib/server/table-exports.ts`, keys in `src/lib/table-export-keys.ts`). No migration. The WhatsApp log exports this way too ("WhatsApp messages"; [whatsapp.md](whatsapp.md)).
  - The records behind a report number use the same queue: `reportKind: "INBUILT"` with `records: "1"`. The file has the same rows as the drill-down window.
  - Settings, summary and figure tables download in the browser as CSV (`exportName` on `Table`, `download` on `ReportTable`, `src/lib/table-download.ts`); formula-safe.
  - **Left out on purpose:** tables with lead contact details that have no queued export (marketing audience, suppressions and recipients, messaging recipients, privacy requests, phone review). A direct download would go round export approval.
  - Views export the whole view with its filters and search (before, "All matching this view" exported every record), and the same check of the template applies.
  - Lead, opportunity, activity and task exports follow the search box. A custom report's "Most rows" limit also applies to its file; at 1,000, the highest setting, the file has every row.
  - The Forms export failed on a missing column and works again. The privacy export file is refused to an admin who has any lead field or, since 26 Dec 2026, any opportunity field hidden (the file holds the opportunities and messages in full).
- **Row limit (23 Dec 2026, local):** a file has at most 25,000 rows (`EXPORT_ROW_LIMIT`, `src/lib/export-labels.ts`). When there is more, the export dialog warns first, the file name ends in `-first-25000-rows-`, and the notification and the Exports page say so. Records behind a custom metric come from its newest 20,000 records, said the same way. Voice bot calls and custom reports follow the same limit.
- Exports is in the menu under Insights for all staff (23 Dec 2026, local).
- **What the import preview knows** (26 Dec 2026, local). It judges each row's custom fields exactly as the run does (`refusalOf`, one judgement for both; `src/lib/server/import-field-check.ts`) and counts rows that will be refused under "With errors", grouped by reason with example rows: a field rule, a choice that doesn't belong to its parent dropdown, a parent dropdown changed without its dependent one, a custom value of the wrong kind. A file that repeats a new email is previewed as the run handles it.
- **Duplicates are looked up a batch of rows at a time**, 500 in the preview and 100 in the run, one query each (`src/lib/server/import-duplicates.ts`). Same answers as row by row. 20,000 rows with workspace isolation enforced: the whole preview takes 0.9 s; it took about 110 s.
- Large previews use `apiFetch`'s 30 s timeout (Try again on failure).

## Owner decisions

- Phase A: **26** export approvals apply to every export including scheduled reports; **27** audit-log export admins only; **38** invalid phones on import or API: reject the row; **43** add a Users export.
- Piece 4 (16 Dec 2026): Import button on list pages + full-page wizard reusing the existing engine; history stays in Settings.
- Round 1 (3 Oct 2026): remove 3 direct-export routes.

- 25 and 26 Dec 2026: an import that changes a parent dropdown and would leave a dependent choice that doesn't fit is refused for that row ("B"); the preview counts refused rows ("A"); the run's duplicate answers per batch of 100 rows are accepted; the preview stays without the phone and the workspace's duplicate rules ("B"), the run reports those rows afterwards; compulsory custom fields are not demanded from imports.
- 23 Dec 2026: "also need export for wherever there is tabular data and exportable data, like reports and drilldown."
- **28 Dec 2026, owner: "yes, add it to the daily clean-up":** the stored rows (names, phones, emails) of a failed import are removed 14 days after it failed; its counts, errors and row report stay. **Later the same day: "yes, add rejected and cancelled imports too".**

## Done

| Item | Status | Release |
|---|---|---|
| **The preview names the new options an import will add** to dropdowns with "Add new values by themselves" (leads, opportunities, activities, applications; `src/components/imports/new-options-list.tsx`). An import prepared by an AI app adds none | reviewed, 1 Jan 2027 (release C of the audit) | not deployed |
| **An import that was interrupted goes on without doing a row twice (INT-21):** each row that writes a record notes its outcome in the same transaction (`src/lib/server/import-rows.ts`), and the next run starts after the last such row. The row report has no gaps. When the worker stopped right after a record was saved, its row says "The record was saved, but its assignment or automations may not have finished." An import already interrupted at the moment of the release can still repeat up to 25 rows once. `scripts/import-resume-smoke.ts` (25 checks) | reviewed, 1 Jan 2027 (release C of the audit) | not deployed |
| **Both import windows show "How dates will be read"** (`src/components/imports/date-preview.tsx`), also for an activity's due date | reviewed, 1 Jan 2027 (release C of the audit) | not deployed |
| **Rows with a wrong email or a too long text (INT-14):** the preview marks them. A wrong email is left out and the lead is still imported; a name over 200 or a text over 500 characters stops that row | deployed 1 Jan 2027 (release B of the audit) | `sha-488722ca` |
| **Dates in a file are read day first, never guessed (INT-17):** the Preview step shows "How dates will be read" with a few values per column and counts those it can't read. A file exported from the CRM can be imported again without its dates changing. The same holds for an opportunity's expected close date, in new rows and in rows that update an existing opportunity. (the older import window in Settings: since release C) | deployed 1 Jan 2027 (release A of the audit) | `sha-a0400668` |
| **Files of an agency (31 Dec 2026):** "From an agency" on the import page opens the upload window of that lead source (admins). Excel (.xlsx) and CSV, read in the browser, columns matched once per agency; the rows follow the capture rules, not the import's own duplicate choice. The ordinary import is unchanged. See [integrations-api](integrations-api.md) | deployed 31 Dec 2026 | `sha-6778466e` |
| **Undo an import (#33, part of #273; 27 Dec 2026, built by choice while the owner was away):** "Undo" at the end of the import window and in Settings › Integrations › Imports, for leads and opportunities, admins only. Shows first what goes and what stays, then moves what the import created to the recycle bin (30 days), 500 at a time, 12 s per request, and goes on by itself. Kept: records a person, an app or another import has worked on since, leads with opportunities, opportunities with commission entries. Changes to records that were there before are not taken back. Only imports with a row report (0203) can be undone. `src/lib/import-undo.ts`, `src/lib/server/import-undo.ts`, `scripts/import-undo-smoke.ts` (23 checks; 1,200 leads in 0.6 s). No migration | deployed 28 Dec 2026 | `sha-2a316c8` |
| **Import says how a duplicate is found (27 Dec 2026):** the same email; capitals and spaces around it are ignored (wording only, the matching is unchanged). The example row in the template is "Demo Student 1" | deployed 28 Dec 2026 (`sha-2a316c8`) | — |
| **Old small faults settled (25 Dec 2026):** a built export and its shareable link re-check the export right and the requester's account (403 otherwise); a failed export removes its file; privacy erasure deletes rows before stored files and ends as Partial when a file can't be removed. `scripts/old-minors-smoke.ts` (40 checks) | deployed 27 Dec 2026 (`sha-9b80988`) | — |
| **Import preview counts refused rows; duplicates looked up in batches (25–26 Dec 2026):** see How it works. `scripts/import-preview-rules-smoke.ts` (37 checks; 20,000 rows with `IMPORT_PREVIEW_TIMING_ROWS=20000`) | deployed 27 Dec 2026 (`sha-9b80988`) | — |
| CSV import governance (templates, staged validation, duplicate strategy, history, row failures) | deployed | Sep 2026 |
| **Rows of old failed, rejected and cancelled imports are cleared (28 Dec 2026):** 14 days after they ended, by `housekeeping.run` (every six hours). It covers imports that ended before this release and those the queue gave up on; an import that fails now loses its rows at once in most cases | implemented locally, locally tested | `ENDED_IMPORT_ROWS` in `src/lib/server/housekeeping.ts`; `recurring-jobs-smoke` |
| **Imports prepared by an AI app (28 Dec 2026):** always wait; **Check rows** shows every row with its result and holds the start button; `mapping.prepared` marks them, `src/lib/server/mcp/imports.ts` ([mcp](mcp.md)). **Rows are cleared** when an import is rejected, cancelled before it starts, or fails; waiting imports always stay in the list | deployed 28 Dec 2026 | `sha-2a316c8` |
| Import/export leases and recovery (0139) | deployed | 28 Oct 2026 |
| Phase A A5 exports access, A9 phone columns and Users export, CSV phone `'` marker | deployed | `c606f5e` |
| Row report (0203), worker tenant context fix | deployed | `sha-7eafaae` |
| Import wizard | deployed | `sha-1a09c6a` (16 Dec) |
| Template-action checks on import/export | deployed | `sha-ae8d52b` |
| Smarter phone import + review fix | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |
| **One way to export (23–24 Dec 2026):** the Export button opens the same box on every list (current page or everything matching, "Start export"); the import mapping step uses the shared pick lists; Exports no longer jumps while loading | deployed 25 Dec 2026 (`b0b244f`) | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status) |
| **Export box follows the ticks (24 Dec 2026, release review):** with rows ticked the box opens on "Selected rows"; call record files stop at 25,000 rows; the whole Call log and Disposition log wait for approval when export rules cover name or phone | deployed 25 Dec 2026 (`b0b244f`) | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status), [DESIGN_SYSTEM](../DESIGN_SYSTEM.md) |
| **"Due at" of an activities import (27 Dec 2026):** a time without a time zone (`2026-12-28 10:00`, `9:00`, `28 Dec 2026 10:00`) is the workspace's time, for the duplicate check too; a Date field keeps its day when the file has a time beside it | locally tested | `withWorkspaceTimes` in `src/lib/server/date-format.ts`; `tests/workspace-wall-clock.test.ts` |

## Pending

- Browser click-through of the import wizard (owner) (Piece 4 report).
- Wizard limits: job status comes from the newest-50 job list; ACTIVITY imports stay in the quick dialog (Piece 4 report).
- Header on list pages now has 3–4 secondary actions — could move Import into More (P2 ledger 16 Dec).
- ~~BE-29~~ done, locally tested 27 Dec 2026: the server refuses an import above 10 MB with a clear message (`src/lib/server/import-body.ts`; the import window stops at 9 MB), and the older import window in Settings shows the real reason. The other half was fixed on 25 Dec 2026.
- ~~M-16~~ checked 27 Dec 2026: a download asks again whether the person may still export (`assertExportStillAllowed`).
- ~~A failed export leaves its written file unreferenced; privacy erase deletes files before rows~~ (checked 27 Dec 2026: both are right in the code).
- ~~Import rollback~~ (27 Dec 2026, see Done; it doesn't bring back old values of records an import changed); approval for destructive imports exists for "Update the existing record" (old checklist #33/#273); ~~bulk field update with preview and undo (#275)~~ (built 25 Dec 2026, see [core-records](core-records.md)); unified request history (#270) — [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).

## Known issues / risks

- The preview doesn't know the phone or the workspace's duplicate rules: a "block" rule fails such a row only in the run (owner, 26 Dec 2026: leave).
- The run's duplicate answers are as of the start of each batch of 100 rows: a lead somebody else adds with the same email in those moments isn't seen, so a second one can be made. The run's own earlier rows are always seen.
- Expired exports keep their FileObject row without a file (by design; the restore test skips them).
- Fixed locally, 25 Dec 2026: a lead import found an existing lead only when the email matched to the letter; capitals and spaces are now ignored, and a merged-away lead is never the match. An import or export that never reached the queue is queued again after five minutes (BE-29). One that has waited more than a day is marked failed instead, and the person who asked is told: an old file could overwrite newer values.

## Where the code is

`src/lib/server/{exports,import-report,import-field-check,import-duplicates,transfer-limits,transfer-recovery}.ts`, `src/app/dashboard/imports/`, `src/app/dashboard/exports/`, `src/components/imports/`, `src/components/exports/`, `src/app/api/integrations/csv/`, `src/lib/phone.ts` (`phoneForImport`). Migrations 0139, 0203.

## Older sources

`ui-work-2026-12-16/PIECE-4-IMPORT-WIZARD-REPORT.md`, `phase-a/a5-data-settings.md`, `communications-p3/reports/WP-3M-REPORT.md`, `UI_UX_ROUND_2_PLAN.md` §8.5 (B4), `phase-b/LEDGER.md` (export expiry finding), `communications-p2/LEDGER.md` (16, 21 Dec).

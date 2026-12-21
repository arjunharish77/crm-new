# Data import and export

## What it is

- **CSV import** for Leads, Opportunities and Activities (Settings › Integrations › Imports): column mapping (custom fields as `customFields.<key>`, saved mappings), duplicate mode (Skip / Update / Create; workspace dedupe rules), preview with row errors, approval for destructive imports, background processing with leases and saved progress (0139), row report download (`GET /api/integrations/csv/jobs/{id}/report`, 0203).
- **Import wizard** (since 16 Dec): "Import" button on Leads and Opportunities lists → full-page 5-step wizard `/dashboard/imports/new?module=LEAD|OPPORTUNITY` (Upload → Map with auto-match incl. custom fields, required flags, no double mapping, saved mappings → Duplicates in plain words + workspace rules → server Preview → Import with status polling, approve/reject/cancel, row report). The old dialog remains as "Quick import (all modules)" (covers activities). Admin-only (same check as the CSV API).
- **Exports**: leads, opportunities, activities, users (Users export, decision 43), reports; CSV/XLSX with field masking and formula-safe cells (`csvQuotedCell`), export approval (applies to scheduled report deliveries too), "Your exports" page, files expire after 7 days (`exports.processExpiry`, FileObject row kept as history), recovery after worker stops (0139). Phone exports carry `phoneCountryCode` and `phoneNational` columns.
- **Privacy requests**: export and delete (erasure) requests (see [security-secrets.md](security-secrets.md) for the erasure gaps).

## How it works

- Imports run in the worker in the workspace's context (P3M-F1 fix: with RLS enforced the worker used to run without context); invalid phones fail the row with a reason; contact-flag columns only add restrictions (`false` never clears a flag); **smarter phone import** (deployed in `05c5c97`, 22 Dec): numbers invalid for the workspace country but valid with "+" are read as international with a warning and row-report note, refused when one dropped digit gives a valid local number.
- Template actions apply: import per lead or row type (preview, queue, worker rows; refusal text in the row report); export refused for leads without the Export action; denied types left out of opportunity/activity files (16 Dec).
- Large previews use `apiFetch`'s 30 s timeout (Try again on failure).

## Owner decisions

- Phase A: **26** export approvals apply to every export including scheduled reports; **27** audit-log export admins only; **38** invalid phones on import or API: reject the row; **43** add a Users export.
- Piece 4 (16 Dec 2026): Import button on list pages + full-page wizard reusing the existing engine; history stays in Settings.
- Round 1 (3 Oct 2026): remove 3 direct-export routes.

## Done

| Item | Status | Release |
|---|---|---|
| CSV import governance (templates, staged validation, duplicate strategy, history, row failures) | deployed | Sep 2026 |
| Import/export leases and recovery (0139) | deployed | 28 Oct 2026 |
| Phase A A5 exports access, A9 phone columns and Users export, CSV phone `'` marker | deployed | `c606f5e` |
| Row report (0203), worker tenant context fix | deployed | `sha-7eafaae` |
| Import wizard | deployed | `sha-1a09c6a` (16 Dec) |
| Template-action checks on import/export | deployed | `sha-ae8d52b` |
| Smarter phone import + review fix | production accepted (`05c5c97`, 22 Dec) | owner browser checks passed 22 Dec |

## Pending

- Browser click-through of the import wizard (owner) (Piece 4 report).
- Wizard limits: preview of very large files can hit the 30 s timeout; job status comes from the newest-50 job list; the preview doesn't evaluate workspace duplicate rules (the server dry run never did); ACTIVITY imports stay in the quick dialog (Piece 4 report).
- Header on list pages now has 3–4 secondary actions — could move Import into More (P2 ledger 16 Dec).
- BE-30 exports stop at 25,000 rows without saying so; BE-29 imports with no size cap / stuck "Queued" if the queue push fails (partly fixed by leases — verify) (audit §4.2).
- Export downloads don't re-check access after rights are removed (messaging M-16; unverified).
- A failed export leaves its written file unreferenced; privacy erase deletes files before rows (phase-b ledger, parked).
- Import rollback/cancel and approval for destructive imports (old checklist #33/#273, verified 22 Dec 2026: still open); bulk field update with preview and undo (#275); unified request history (#270) — [BACKLOG](../BACKLOG.md#leadsquared-checklist-gaps-verified-22-dec-2026).
- UI-14: make imports and "Your exports" easy to find (UX-3 export history in the account menu) (UI review).

## Known issues / risks

- Expired exports keep their FileObject row without a file (by design; the restore test skips them).

## Where the code is

`src/lib/server/{exports,import-report,transfer-limits,transfer-recovery}.ts`, `src/app/dashboard/imports/`, `src/app/dashboard/exports/`, `src/components/imports/`, `src/components/exports/`, `src/app/api/integrations/csv/`, `src/lib/phone.ts` (`phoneForImport`). Migrations 0139, 0203.

## Older sources

`ui-work-2026-12-16/PIECE-4-IMPORT-WIZARD-REPORT.md`, `phase-a/a5-data-settings.md`, `communications-p3/reports/WP-3M-REPORT.md`, `UI_UX_ROUND_2_PLAN.md` §8.5 (B4), `phase-b/LEDGER.md` (export expiry finding), `communications-p2/LEDGER.md` (16, 21 Dec).

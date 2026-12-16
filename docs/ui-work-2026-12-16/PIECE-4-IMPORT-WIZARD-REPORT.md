# Piece 4: CSV import wizard (report, 2026-12-16)

Status: implemented locally and tested. Not deployed, not committed, nothing run against production,
AWS or any database. No server or API changes.

## What it does

- **Import button** on the Leads list and the Opportunities list (page header, secondary actions).
  It is shown only to people the CSV import API lets in.
- **Full-page wizard** at `/dashboard/imports/new?module=LEAD|OPPORTUNITY` (any other value means LEAD),
  with a stepper (numbered, current step marked `aria-current="step"`, done steps ticked; earlier steps
  are clickable, later ones only when every step before them is complete):
  1. **Upload CSV**: drag and drop or Choose file. Shows the file name, row count and column count.
     Clear errors: spreadsheet file (save as CSV), not a .csv/.txt file, empty file, over 25 MB, no header,
     a column with no name, two columns with the same name, a header but no data rows. Link to download a
     sample CSV for the module (every field as a column, including custom fields, with example values).
  2. **Map columns**: each column auto-matched by normalised header (built-in field key, label or a short
     list of common names, then custom field key or label). Shows sample values, the field type, Required
     and Custom badges and a help line. Required fields are listed at the top (mapped or not) and block
     Continue. Any column can be "Don't import". A field used by one column is disabled in the other
     columns' lists, so nothing is mapped twice. Load a saved mapping or save the current one (the
     existing templates API).
  3. **Duplicates**: the three existing modes in plain words (Skip, Update the existing record, Always add
     as new), how a match is found (lead: same Email; opportunity: same Lead ID and same Title), a note when
     the match columns aren't mapped, and the workspace's enabled duplicate rules for the module (Block or
     Warn), with a link to Settings › Data › Duplicates.
  4. **Preview**: the existing server dry run: To create, To update, To skip, With errors, up to 10 sample
     row errors and warnings, the approval notice for Update imports, a "Go back and change the mapping"
     link, and Try again if the preview fails. A change to the mapping or the duplicate mode drops the
     preview, and it runs again when you come back to this step.
  5. **Import**: creates the job (existing endpoint), polls the existing job list every 3 s (10 s while it
     waits for approval, paused while the tab is hidden), shows status in plain words, a progress bar and
     counts, Approve and run / Reject while it waits for approval, Cancel import while it runs, then
     Download row report. Links: Back to Leads/Opportunities, Import history (Settings › Integrations ›
     Imports), Import another file.

## Files

New:
- `src/app/dashboard/imports/new/page.tsx`: the route (server component; reads `?module=`; `RoleGuard requiredRole="Tenant Admin"`, falling back to the list page).
- `src/components/imports/import-mapping.ts`: pure mapping logic (fields and types, header normalisation, auto-match, saved-mapping apply, payload and rows, file checks, size limit, sample CSV).
- `src/components/imports/wizard-state.ts`: pure step state machine (reducer, step blockers, stepper navigation, request body, job status text).
- `src/components/imports/import-wizard.tsx`: the wizard (data loading, preview, job, polling, actions).
- `src/components/imports/import-stepper.tsx`, `step-upload.tsx`, `step-map.tsx`, `step-duplicates.tsx`, `step-preview.tsx`, `step-import.tsx`: the steps (presentational).
- `src/components/imports/import-button.tsx`: the list pages' Import button.
- `src/components/imports/can-import.ts`: who may import or approve.
- `src/components/imports/download-report.ts`: the row report download (moved out of the Settings section so both use it) and a text-file download for the sample.
- Tests: `tests/import-wizard-mapping.test.ts`, `tests/import-wizard-state.test.ts`, `tests/import-wizard-ui.test.ts`, `tests/import-wizard-page.test.ts`.

Changed:
- `src/app/dashboard/leads/page.tsx`: one import and `<ImportButton module="LEAD" />` in the header's secondary actions.
- `src/app/dashboard/opportunities/page.tsx`: the same with `module="OPPORTUNITY"`.
- `src/app/dashboard/settings/integrations/section-imports.tsx`: uses the shared report download; the header now has "Import leads" and "Import opportunities" (links to the wizard) and "Quick import (all modules)", which opens the existing dialog. The history table is unchanged.

Not touched: the import engine and API routes (`src/lib/server/crm.ts`, `src/app/api/integrations/csv/**`), the old dialog in `page.tsx` and `use-integrations-settings.tsx`, `section-external-push.tsx` (piece 1) and the detail pages and composer (piece 2).

## Decisions

1. **Permissions are the same as today.** Every CSV route uses `requireTenantAdmin` (platform admin or
   `isTenantAdmin`). The button uses `canImport` (platform admin, or `isTenantAdmin` and not a partner
   role, which is the Settings `RoleGuard` rule), and the page sits behind that same `RoleGuard`.
   Approve/Reject in step 5 use the approve route's own rule (`canApproveImport`). The server still
   enforces everything, and tenant isolation is unchanged because the same endpoints are used.
2. **Settings keeps the old dialog** (the safer option). It also covers ACTIVITY imports, which the
   wizard doesn't (the approved design is LEAD|OPPORTUNITY), and archived-mapping upkeep. The section
   links to the wizard for leads and opportunities. The old button was relabelled "Quick import (all modules)".
3. **No server change was needed.** Custom fields come from the existing `GET /api/custom-fields?objectType=`
   (the old dialog used it too), duplicate rules from `GET /api/settings/duplicate-rules` (admin-only, like
   the wizard; if it fails the rules box is just hidden), and job status from the existing job list
   (`GET /api/integrations/csv/jobs`, newest 50), polled and filtered by id.
4. **Only mapped columns are sent.** When a mapping is given, the engine (`mapImportRow`) reads nothing
   else, and the row report doesn't use raw cells. Row order and count are kept, so row numbers still
   match. This makes requests smaller and stops unmapped data being stored on the ImportJob. The old
   dialog still sends whole rows.
5. **Required and blocking** means the built-in required fields (lead: Lead Name; opportunity: Title,
   Lead ID, Opportunity Type ID), the same list and rule the old dialog uses. Custom fields marked
   required on forms are labelled "Required on forms; rows without it are still imported" but don't block,
   because the import engine doesn't enforce them. Blocking on them would refuse files that import fine today.
6. **Auto-match is conservative.** Exact key or label first, then a short list of common names (Phone
   Number/Mobile → phone, E-mail/Email Address → email, Organisation → company, Value → amount, etc.). A
   built-in field beats a custom field with the same name, a stronger match beats a weaker one, and on a
   tie the earlier column wins. "Stage", "Type" and "Lead" are not matched to the ID fields, because those
   columns usually hold names, and a name in an ID field fails the row.
7. **Duplicate matching is described as the engine does it** (`findDuplicateForImport`: lead Email,
   exact; opportunity Lead ID + Title). Workspace duplicate rules are enforced by the database trigger
   (migrations 0116/0117) on every insert or update, imports included: a Block rule fails the row, a Warn
   rule saves it as a possible duplicate. The step says so, and also says the preview doesn't check these rules.
8. **The approval state is per import, not a workspace setting.** In the code, an import goes to
   PENDING_APPROVAL exactly when the duplicate mode is Update (`queueImportForTenant`). The wizard shows
   that on the Duplicates step (in the Update option's text), the Preview step and the Import step.
9. **Size limit**: the app has no explicit row limit. The real limit is the proxy's 10 MB request body
   buffer (Next.js `proxyClientMaxBodySize` default; `src/proxy.ts` matches `/api/:path*`). The wizard
   blocks the Map step when the mapped request body is over 9 MB, with a "skip columns or split the
   file" message. It also refuses files over 25 MB before reading them, so a huge file isn't loaded into the browser.
10. **Header budget**: the Import button is added as a secondary action, as the design asked. The Leads
    header now has 3 secondary actions and Opportunities has 4, over the UI plan's R5 budget (2 plus a
    More menu). If that matters, move Import into `menuItems`. It's a one-line change.
11. The page is a server component that awaits `searchParams` (a Promise in this Next.js), following
    `src/app/dashboard/communications/templates/new/page.tsx`. `/dashboard/imports` is not in
    `MODULE_PAGES` (module-access), so no module gate applies beyond the admin guard.

## Tests run (Node 24.24.0)

- `npx tsc --noEmit -p tsconfig.json`: passes (exit 0). An earlier run hit syntax errors in another
  agent's in-progress composer files. A scoped tsconfig over this piece's files was clean then, and the
  full run is clean now.
- `npx eslint` on every changed and new file, including the tests: clean.
- `npm run -s lint:crm`: clean (exit 0).
- `npx vitest run` on the 4 new files plus the existing import, CSV and leads-page tests
  (`import-governance`, `wp3m-import-flags`, `wp3m-import-report`, `csv-safe`, `lead-quick-preview`):
  9 files, 106 tests passed.
  - `import-wizard-mapping` (16 tests): normalisation, module parsing, field types and required, custom
    fields, auto-match (synonyms, custom key/label, no double mapping, strength and order, built-in over
    custom, no ID guessing), moving a mapping, missing required fields, duplicate targets, saved-mapping
    apply, payload and row projection, file checks, sample CSV round trip.
  - `import-wizard-state` (13 tests): upload gating, late field load re-matching until the user edits,
    map blockers (required, double mapping, nothing mapped, over the size limit), request body, the step
    order, preview gating, stale previews ignored, preview dropped on edits, stepper jumps, job lock,
    status updates, reset, status text.
  - `import-wizard-ui` (15 tests, `renderToStaticMarkup`): `canImport`/`canApproveImport`, Import button
    hidden or shown with the right link, stepper, upload (labelled picker, sample link, file summary,
    error alert), map (labels, samples, types, disabled used fields, required list, saved mappings),
    duplicates (modes, match text, only enabled rules for the module, unmapped notice), preview (counts,
    errors, warnings, approval, retry), import (progress, cancel, approval for approvers and others,
    report, links), and the whole wizard's first render.
  - `import-wizard-page` (4 tests): the route picks the module and uses the admin guard with the right
    fallback, the list pages include the button, and the Settings section links to the wizard and keeps the dialog.
- The 12 existing Settings › Integrations tests (phone system, webhook reveal, external integrations,
  telephony draft, etc.) were re-run: 203 tests passed.
- No DB-backed tests were added and no database was started, because no server code changed.

## Limits and follow-ups

- Not checked in a browser: no dev server was run, because that would use the dev database. Drag and
  drop, focus moving to each new step, and the narrow-screen layout are checked only in code and static
  markup. Click through once before release.
- The preview and job POSTs use `apiFetch`'s 30-second timeout. A preview of a very large file (one
  duplicate lookup per row on the server) can time out. The wizard then shows the error with Try again.
  This is the existing behaviour of the old dialog too.
- Job status comes from the newest-50 job list. If more than 50 newer imports were started while one
  runs (very unlikely), the wizard stops updating; Import history still shows it.
- The preview doesn't evaluate workspace duplicate rules (the server dry run never did). The wizard says so.
- Row numbers count non-blank data rows. The existing CSV parser skips fully blank lines, the same as the old dialog.
- ACTIVITY imports stay in the Settings quick-import dialog.

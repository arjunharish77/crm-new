# A8-4 and A8-5 report

Status: DONE (one design note, see Deviations)

## Files
### A8-4
- NEW src/lib/lead-identity.ts (rule-key normalisation and SQL expressions matching the trigger; no-rules fallback)
- NEW migrations/0157_form_submission_activity_type.sql (applied locally)
- src/lib/repositories/forms-postgres.ts: FORM_DUPLICATE_ACTIONS, formDuplicateAction, findFormDuplicateLead; writeFormSubmission existing-lead block, UPDATE branch (savepoint), timeline note, FormSubmission isDuplicate/duplicateLeadId; getFormSubmissionsForTenant select
- src/lib/repositories/activities-postgres.ts: FORM_SUBMISSION system type, logFormSubmissionOnLead
- src/components/forms/form-editor.tsx (Duplicate block + help), form-analytics.tsx (subtitle), submissions-table.tsx (Duplicate badge)
- Tests: NEW tests/lead-identity.test.ts, tests/form-submission-activity.test.ts; tests/forms-public-submit.test.ts (matcher, duplicateRules, U05 block, plus a signed-in Skip-on-invisible-lead test)
- NEW scripts/form-duplicates-smoke.ts (real DB, 17 checks)
### A8-5
- forms-postgres.ts: FORM_IGNORED_CONFIG_KEYS (update strips it; formContentOf excludes it; stored value kept)
- form-editor.tsx: notificationEmails removed from settingsFromForm and the input block deleted
- tests/forms-postgres.test.ts: 3 tests appended

## Duplicate-option table (verified by unit tests and the real-DB smoke)
| Setting (builder label) | Match found | Lead | Opportunity/activity/task | Submission | Timeline |
|---|---|---|---|---|---|
| Create a new lead | none | new lead | on new lead | isDuplicate false | none |
| Create a new lead | match, WARN rule or no rules | new second lead | on new lead | isDuplicate true, duplicateLeadId = existing | none (new lead carries trigger's warning) |
| Create a new lead | match, BLOCK rule | existing kept, no insert | on existing | isDuplicate true | "No second lead was created..." |
| Update the existing lead | match | safe fields only (name, company, phone if empty; status/source/non-empty phone/email never); custom fields; update in savepoint so a BLOCK refusal skips it | on existing | isDuplicate true | "Form submission" note |
| Keep the existing lead as it is | match | untouched | still created on existing | isDuplicate true | "wasn't changed" note |
Match = enabled lead duplicate rules (BLOCK first, then id; rule applies only if all its fields present; merged/deleted ignored; oldest lead wins). No enabled rules: email (trim, lower-case), phone only when no email (phoneReviewReason null). With rules present there is no email fallback.
Signed-in path (A2-6): a duplicate the user cannot open (filterVisibleLeadIds) counts as no match (next rule tried; fallback returns none), so no update, no timeline note, no id leaked.

## A8-5
Builder no longer shows or loads the field; updateFormForTenant drops it from incoming config (stored value kept, not overwritten); drafts omit it, publish merges over stored config so the stored value survives. Existing values neither break loading nor saving.

## UI description (no browser)
Settings panel: the Notification Emails box is gone. "Duplicate Handling" is now a labelled select ("When the person is already a lead", id/htmlFor wired, aria-describedby) with options Create a new lead / Update the existing lead / Keep the existing lead as it is, and a text-xs muted help paragraph below naming the real behaviour plus how duplicates are recognised (Settings, Duplicates). Analytics Duplicates card subtitle: "N% from people already in your leads". Submissions table: an outline "Duplicate" badge beside the status badge. Uses existing tokens/components, wraps at 390px, no new colours (dark mode inherits).

## Tests and smokes
- New/changed unit files: 73 tests pass (4 files).
- Full vitest: 273 files / 3,445 tests pass (baseline 271 / 3,422).
- tsc --noEmit (incremental false): clean. npm run lint:crm: clean.
- Smokes (run one at a time, all passed): form-submit-side-effects 15, form-drafts 20, form-save 9, duplicate-rules 16 checks, custom-fields 26, phone-standardization 49, demo-seed 55; plus new form-duplicates 17.
- Migration 0157 applied via db:migrate:local.

## Deviations / notes
- Signed-in fill, Create under a BLOCK rule whose matching lead the user cannot open: treated as no match, so the trigger refuses the insert and the API returns the existing 409 "Duplicate blocked by rule: X" (does not reveal the lead). Choice made to keep A2-6.
- Candidate phone for matching is the stored (post-A8-2) phone; comments in code have no plan/wave references (brief's U05/amended notes stripped).
- Added scripts/form-duplicates-smoke.ts (not in the brief) because unit tests mock the SQL.
- Existing UPDATE body (name/company overwritten when provided) kept as A2-5 wrote it.

Commits created: none (owner commits at the end)

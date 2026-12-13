# A8-7 to A8-10 report

Status: DONE

## Files
A8-7: created src/lib/lead-status-options.ts, src/hooks/use-lead-status-options.ts, tests/lead-status-options.test.ts. Modified src/components/forms/form-editor.tsx, src/components/forms/crm-placement-editor.tsx, src/lib/repositories/forms-postgres.ts (assertFormStatusOptionsKnown in publish), src/lib/server/http.ts, tests/forms-postgres.test.ts.
A8-8: created src/lib/server/automation-status-check.ts, tests/automation-status-check.test.ts. Modified automations-postgres.ts, automation-route-errors.ts, automations-v2/[id]/builder-shared.tsx, use-automation-builder.tsx.
A8-9: modified lists/page.tsx, views/page.tsx, components/views/smart-view-fields.ts, save-view-dialog.tsx, reports/_components/custom-report-builder.tsx, view-row-actions.tsx; deleted components/bulk-actions/bulk-update-status-dialog.tsx; created tests/lead-status-pickers.test.ts.
A8-10: modified assignment-rules/rule-builder.tsx, recommended-actions/page.tsx, rewards/gamification/page.tsx, rewards/commission-rules/page.tsx; extended tests/lead-status-pickers.test.ts.

## Hard-coded status inventory (client code)
- form-editor MODULE_FIELDS.lead: options removed, filled from workspace (A8-7)
- crm-placement-editor RECORD_FIELDS lead.status: emptied, filled from workspace (A8-7)
- automations-v2 builder-shared LEAD_FIELDS: emptied, filled in use-automation-builder (A8-8)
- lists LEAD_FILTER_FIELDS, smart-view-fields STATUS_OPTIONS (now `leadStatuses` reference option), custom-report-builder STATUS_VALUES (lead status from workspace; task/user/opportunity values kept as OTHER_STATUS_VALUES) (A8-9)
- view-row-actions LEAD_STATUS_OPTIONS: deleted (dead). bulk-update-status-dialog.tsx: deleted (dead).
- assignment-rules, recommended-actions, gamification, commission-rules: workspace options (A8-10)
- Left on purpose: src/lib/lead-statuses-store.ts LEAD_STATUS_FALLBACK (shown until the workspace list loads); settings/data/lead-statuses page and leads page use the fixed OPEN/CONVERTED/LOST categories (not statuses); marketing journey enrollment statuses (different concept); leads/lead-quick-view.tsx `lead.status === "NEW"` only picks a badge variant (not a list).
- Final grep for "QUALIFIED"/"CONTACTED" in src/app and src/components is empty (enforced by a test).

## Save/publish checks
- Form publish: unknown status option -> 400 FORM_STATUS_OPTION_UNKNOWN message. Archived keys allowed; a workspace with no status rows isn't checked. Draft save unchecked.
- Automations: create (non-draft), publish and update refuse an unknown/archived literal status in update_lead/update_field steps (400 message). Template values ({{...}}) skipped. Old configs stay loadable: drafts unchecked; update only checks when the save changes what runs or switches on, so renaming/switching off an older automation still works.

## Tests and smokes
- Full vitest: 276 files / 3468 tests pass (bundle guard included). tsc clean, eslint changed files clean, npm run lint:crm clean.
- Smokes (run one at a time, nothing left running): lead-statuses 21, automation-drafts 21, automation-step-handlers 25, form-save 9, smart-view-tasks-payouts 8, report-drafts 17, report-scope 25, report-sharing 11, report-sweeps 10, demo-seed 55. All passed.

## UI description (no browser)
Pickers show workspace labels (key stored). Form builder status question: the free-text Options box is replaced by a read-only list of status labels plus a "Use the current statuses" outline button. Archived-but-used statuses show "Name (archived)". Existing layouts/tokens unchanged; button is the standard small outline Button; list is text-sm and wraps at 390px.

## Deviations
- Added AUTOMATION_LEAD_STATUS_UNKNOWN to isAutomationValidationError (older create/update routes would otherwise return 500).
- Automation update checks status only when the save changes what runs or turns it on (brief: same as A3-4 condition; chosen to keep old configs saveable).
- Assignment rules: in-use source is `config.conditions` (conditions live in `config`, not `form`).
- Comments carry no plan/task references (dropped the "U13" prefixes from the brief's snippets).
- Added a new forms-postgres test using the file's existing mock style (queryOne returns the row for any "Form" SQL) rather than the brief's `for update` routing.

Commits created: none (owner commits at the end)

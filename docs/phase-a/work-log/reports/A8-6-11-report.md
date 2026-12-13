# A8-6 and A8-11 report

Status: DONE

## A8-6 (lead quick preview Edit)
- src/components/common/record-preview.tsx: props now `{ isOpen, onClose, entityId, onEdit? }`; entityType, RESOURCE_PATHS and the opportunity/activity variants removed; Edit button renders only when `onEdit` is given and calls `onEdit(data)`; links go to `/dashboard/leads/<id>`.
- src/app/dashboard/leads/page.tsx: `<RecordPreview ... onEdit={(lead) => { setQuickViewLeadId(null); setLeadToEdit(lead); }} />`.
- tests/lead-quick-preview.test.ts (new, 3 tests).
- Note: src/app/dashboard/leads/lead-quick-view.tsx (with the left-on-purpose badge variant) is unused dead code and was not touched.

## A8-11 (recommended actions)
- src/lib/next-best-action-labels.ts (new): NBA_ACTION_LABELS, NbaOutcome, nbaOutcomeFor.
- src/lib/server/next-best-action.ts: respondToRecommendation returns the row plus `outcome` on ACCEPTED; audit log still uses the claimed row.
- src/components/next-best-action/nba-panel.tsx: labels from the shared module (ACTION_LABELS re-exported for nba-pending-approvals-panel); after Accept a `role="status"` line shows the outcome message with an "Open task" link (/dashboard/tasks?taskId=<id>); panel stays visible when the last recommendation is accepted.
- tests/next-best-action-labels.test.ts (new, 4), tests/next-best-action.test.ts (+2).
- UI description (no browser): a muted rounded line under the panel title, text-xs, with the message and a bold primary underlined link; wraps naturally at 390px; uses existing tokens (muted, primary) so light/dark follow the theme.

## Tests and smokes
- New/changed tests: 39 passed. tsc clean. eslint on changed files clean. `npm run lint:crm` clean.
- Full vitest: 278 files / 3,477 tests passed (baseline 276 / 3,468).
- No NBA smoke script exists. lead-list-scope-smoke: 5 checks passed. demo-seed-smoke: 55 checks passed. Nothing left running.
- Bundle guard test is part of the full run and passed.

## Deviations
- The brief's test regex `/<RecordPreview[^>]*onEdit=.../` can never match because `[^>]*` stops at the `=>` in `onClose`. I used `[^\n]*` in tests/lead-quick-preview.test.ts (both the onEdit and entityType assertions). Implementation is verbatim.
- Test and comment text omit the brief's "U12/U15" references per the comment rule.

Commits created: none (owner commits at the end)

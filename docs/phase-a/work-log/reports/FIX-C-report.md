# FIX-C report

Status: DONE (one note on I1 strictness below)

## I1 form pattern ReDoS
Fix (src/lib/forms/form-schema.ts, `formPatternProblem` rewritten):
- A repeated group (any quantifier after `)`) is refused if it holds a repeat, a choice or an optional part (propagated up through nested groups).
- Repeat counts: any n or m above 50 refused, including `{n,}` with n above 50.
- Budgets: at most 2 open-ended repeats (`*`, `+`, `{n,}`) and at most 8 variable parts (`?`, `{n,m}`, `*`, `+`, `|`) per pattern, so unquantified chains like `a?a?...a` and `(a|aa)(a|aa)...` can't go exponential.
- Back-references and look-arounds were already refused. Pattern length cap stays 200.
- Answer length checked against a pattern: cap raised to 256 (`FORM_PATTERN_ANSWER_MAX_LENGTH`); a longer value gives "Use 256 characters or fewer."
- Stored unsafe patterns: `safePattern` returns null before any `new RegExp`, so they are never compiled (tested).
- Client and server share the check: both public-form-renderer.tsx and contextual-forms-panel.tsx call `checkFormValues`; the builder calls `formPatternProblem`.
- Behaviour change to note: patterns such as `(\d{3}-){2}\d{4}` and `[a-z]+(-[a-z]{2})?` are now refused (quantifier inside a repeated group), per the brief. Rewrite as `\d{3}-\d{3}-\d{4}` or `(-[a-z][a-z])?`.
Files: src/lib/forms/form-schema.ts; tests/form-pattern.test.ts (catastrophic list: `(a+)+$`, `(a|aa){30}`, `((a?){10}){10}`, `(a|a)*`, `(.*a){20}`, `([a-z]+)*$`, `(\w+\s?)*$` plus 5 more, all refused, never compiled, each runs under 50 ms; 10 allowed shapes run under 50 ms on a 255-char worst-case input; `^[A-Z]{2}[0-9]{4}$` and `^\d{6}$` accepted); tests/forms-postgres.test.ts (expected message text only).

## I2 record feed ignores Activities module
Fix: `getRecordFeedForUser` (src/lib/server/record-feed.ts) uses `canUseModule(user, "activities", "read")`; without it the kind is forced to "notes" (notes were never module-gated, `/api/notes` has no prefix). The route has no module prefix in module-access.ts; the check sits in the reader, which the route calls.
Test: tests/record-feed.test.ts "returns notes only when the role has no Activities access" (no Activity or ACTIVITY tombstone branch in SQL; with read it is back).

## Minors
- M1: src/lib/server/record-history.ts reads up to 5 windows until it has items or runs out (`historyWindow` extracted); src/components/governance/record-history.tsx shows "Load older changes" in the empty state when a cursor exists. Tests: tests/record-history.test.ts (empty first window), tests/phase-a-ui-fixes.test.ts.
- M2: src/lib/server/change-history.ts now loads `getTenantPhoneSettings` and `HistoryContext.phoneDisplayFormat`; both change-history.ts and record-feed.ts format with it. Tests: tests/record-feed.test.ts (E164 case); mocks in tests/record-history.test.ts and tests/record-feed.test.ts updated.
- M3: AbortController per request in src/components/detail-shell/record-activity-feed.tsx and src/components/governance/record-history.tsx (new filter/refresh cancels in-flight, cursor reset on reload, aborted results ignored). Test: tests/phase-a-ui-fixes.test.ts (source-level, node env).
- M4: src/components/record-feed/feed-row.tsx key is `index:label`. Test: tests/feed-row-markup.test.ts (duplicate labels, no key warning).
- M6: src/components/forms/contextual-forms-panel.tsx uses `formFieldKind(field) === "phone"` and shows the required marker. Test: tests/phase-a-ui-fixes.test.ts (source-level).
- M7: src/components/cases/create-case-button.tsx resets subject/error/description on open and when the related ids change; src/lib/contextual-defaults.ts leaves requesterPhone out when `phoneReviewReason` is set (lead and opportunity's lead). Tests: tests/contextual-defaults.test.ts, tests/phase-a-ui-fixes.test.ts.
- M10: scripts/demo/build.ts `SafetyCounts`/`safetyViolations`/`auditDemoSafety` add `automationWebhookDeliveries` (WebhookOutbox with automationId, PENDING/SENDING) and `automationEventBacklog` (PENDING/PROCESSING). Test: tests/demo-build.test.ts. demo-seed-smoke not run (coordinator).

## Left alone
- M5 (linked-record names are not scope-checked): not fixed.
- M8 (create-opportunity-dialog re-fetch): not fixed.
- M9: src/app/dashboard/leads/lead-quick-view.tsx is unused, so the owner can delete it later. `contextualRecordDefaults` fallback is optional cleanup.

## Gate
- New and changed tests pass; full `npx vitest run`: 325 files, 3867 tests, all pass after updating the one message assertion in forms-postgres.test.ts (client-phone-bundle test passes).
- `npx tsc --noEmit -p . --incremental false`: clean (one earlier error in untracked tests/lead-rule-score.test.ts, from a parallel task, gone on re-run).
- eslint on changed files clean; `npm run lint:crm` clean.
- Smokes (one at a time, local Postgres): record-feed 66, activity-history 16, form-save 9, form-drafts 20, contextual-prefill 13, all passed.
- UI: no browser available; the changes keep the existing markup and tokens (only a button added to the History empty state, same variant as Load older), so 1440/390 and light/dark layout are unchanged by inspection.

Commits created: none (owner commits at the end)

# FIX: cases and points (4 bugs)

## Bug 1: case create did not check the linked lead/opportunity
- Root cause: createCaseForTenant only used the caller's access to fill requester fields; ids the caller could not open were stored as given.
- Fix: new `assertCaseLinksVisible(user, input)` in cases-postgres.ts. It calls getLeadForTenant/getOpportunityForTenant with the caller (record access and masking). Missing, hidden or throwing means `CASE_LINK_NOT_ACCESSIBLE`. POST /api/cases calls it before createCaseForTenant and returns 403 "You can't link a case to a lead or opportunity you can't open." The dialog already posts through that route and shows the server message in its error toast.
- Why the route and not createCaseForTenant: automations (run actor) and inbound email (system user) call createCaseForTenant and must keep creating the case, and P5's fill step deliberately fills nothing when hidden. A check inside it would break those callers or need a flag. The route is the one user-initiated entry point. The same message for missing and hidden avoids leaking existence.
- Files: src/lib/repositories/cases-postgres.ts, src/app/api/cases/route.ts.
- Tests: tests/cases-route-link-check.test.ts (new: 200 when visible, 403 and no create when not), tests/cases-postgres.test.ts ("refuses a lead or opportunity the caller can't open, for user-initiated creates only", includes the system-caller case), smoke (OWN-records rep refused for an admin's lead, allowed once owner).

## Bug 2: non-admin Cases UI called admin-only endpoints
- Root cause: dashboard/cases/page.tsx fetched /case-statuses, /case-priorities, /case-queues, /case-types (all requireTenantAdmin); Promise.all failed, so filters were empty and a config error showed. The detail page called /case-statuses and /case-priorities (errors swallowed, status shown as "Status unavailable").
- Fix: GET /api/cases/options (any internal user) now also returns `statuses` (id, name, category, isClosedStatus) and `queues` (id, name), alongside types and priorities. Cases list and case detail now load from it. Admin endpoints are unchanged and still admin-only. `/users` and `/case-macros` were already internal-user.
- Files: src/lib/repositories/cases-postgres.ts (listCaseCreateOptions), src/lib/case-defaults.ts (CaseCreateOptions type), src/app/dashboard/cases/page.tsx, src/app/dashboard/cases/[id]/page.tsx. No visual change; same components and tokens.
- Tests: tests/case-options-route.test.ts (extended), tests/case-defaults.test.ts (fixtures), smoke (non-admin gets statuses, queues, priorities).
- Not exercised: UI checked by code reading only (1440/390, light/dark unchanged since markup is untouched); no browser run.

## Bug 3: SLA pause/resume
- Intended semantics (from code and migration 0084): pause stamps slaPausedAt and stops escalation passes; resume adds the paused minutes (rounded up) to slaPausedTotalMinutes and moves firstResponseDueAt/resolutionDueAt out by that, except a due date already satisfied (firstRespondedAt/resolvedAt set).
- Root cause: CASE_COLUMNS omitted slaPausedAt and slaPausedTotalMinutes. Every SELECT/RETURNING of a case lacked them, so `existing.slaPausedAt` was always undefined: pause never saw "already paused" (a second pause overwrote the start time), resumeCaseSla always hit "not paused" and returned unchanged (due dates never shifted, clock never restarted), and the detail page never showed paused state or the Resume button.
- Fix: added both columns to CASE_COLUMNS. Also made the updates conditional (`and "slaPausedAt" is null` on pause, `is not null` on resume) so concurrent calls cannot double-shift; the loser returns the current row.
- Files: src/lib/repositories/cases-postgres.ts. Routes and UI needed no change.
- Tests: tests/cases-extensions.test.ts: the select mock now returns only the selected columns, so the existing "resumeCaseSla shifts the resolution due date..." test fails without the fix (verified by reverting the columns) and passes with it. Smoke: pause, double pause keeps first time, back-dated 30 min, resume shifts due date about 30 min and accumulates paused minutes.

## Bug 4: gamification redemption used a missing column
- Root cause: updateGamificationRedemptionStatus (admin FULFILLED/FAILED review) selected `"deletedAt" is null` from "GamificationRedemption". `\d` on local crm_dev (and migrations 0006/0011) show no such column ("column deletedAt does not exist"), so every review failed. The request path was fine.
- Fix: removed the `deletedAt` predicate. Also added `and status = 'REQUESTED'` to the review UPDATE so two concurrent reviewers cannot both refund. The ledger is never updated: spend and refund are new rows (REDEEMED, then MANUAL_ADJUSTMENT refund).
- Files: src/lib/server/gamification.ts.
- Tests: tests/gamification.test.ts (mock rejects any "deletedAt" use on the redemption table; refund test asserts 3 ledger rows and the spend row unchanged). Real DB: scripts/case-points-fixes-smoke.ts (request, FAILED refund, second request, FULFILLED, balance 100 -> 60 -> 100 -> 60, ledger UPDATE refused by trigger; cleanup uses replica role on the owner connection).

## Gate
- New and changed tests pass; tsc clean; eslint clean on changed files and `npm run lint:crm` clean.
- Full `npx vitest run`: 305 files / 3694 tests pass (an earlier run had 2 failures in activity-history tests, from the parallel task; gone on re-run).
- Smokes (one at a time, local Postgres): case-points-fixes-smoke 15 checks OK; contextual-prefill-smoke 13 checks OK; system-activity-smoke 27 checks OK. demo-seed not run. No existing case/gamification/sla smoke scripts existed besides these.

## All files changed or added
- src/lib/repositories/cases-postgres.ts
- src/app/api/cases/route.ts
- src/lib/case-defaults.ts
- src/app/dashboard/cases/page.tsx
- src/app/dashboard/cases/[id]/page.tsx
- src/lib/server/gamification.ts
- tests/cases-route-link-check.test.ts (new)
- tests/cases-postgres.test.ts, tests/cases-extensions.test.ts, tests/case-options-route.test.ts, tests/case-defaults.test.ts, tests/gamification.test.ts
- scripts/case-points-fixes-smoke.ts (new)

## Open
- A first smoke run failed during cleanup (my script then); the leftover temporary tenant was removed.
- None. (tsc and lint:crm were clean on the final run.)

Commits created: none (owner commits at the end)

# FIX: open bugs (app actor audit FK, lock order, hidden linked-record names, dead code)

## 1. Marketplace app actor vs AuditLog foreign key — VERIFIED, FIXED
- **Evidence (before the fix):** new smoke `scripts/app-actor-audit-smoke.ts` builds the actor with `buildAppScopedActor`, as `/api/v1/apps/**` does, then creates a lead. It threw `AUDIT_ACTOR_SCOPE_INVALID` from `writeAuditRow` (the actor id is a MarketplaceApp id, not a User). So app writes returned 500. `AuditLog."userId"` is `not null` with an FK to User.
- **Fix:** `buildAppScopedActor` (`src/lib/server/marketplace-inbound.ts`) now uses a real stand-in user id: the install's owner, else the workspace's oldest non-deleted user, as API-key writes do. The actor keeps `changeSource: { kind: "APP", id, label }`. The app is recorded in `AuditLog.metadata.source`; `userIdForWrite` gives null for created/updated-by columns. The app id is the fallback only if the workspace has no user.
- **After:** the smoke passes 7 checks: lead create and update, opportunity create and update; the userId is never the app id; every row has source APP with the app id.
- **Files:** `src/lib/server/marketplace-inbound.ts`, `scripts/app-actor-audit-smoke.ts` (new), `tests/marketplace-inbound.test.ts` (updated first test and a new test for the stand-in lookup).

## 2. M2 lock order — FIXED
- **Paths:** an automation run locks the lead (`for update`) and then its distribute step takes the rule advisory lock (`acquireRuleLock`, via `resolveDistribution`). `distributeRecord` took the rule lock first and the record `for update` after.
- **Fix:** `distributeRecord`'s `assign` (`src/lib/server/distribution-engine.ts`) now takes the record `for update` before `resolveDistribution`, so both paths lock record then rule. Inside an automation run it is the same transaction and the lock is already held, so it is a no-op there. Nothing else changes: the previous owner is read from the same locked row.
- **Test:** `tests/distribution-engine-postgres.test.ts`, "locks the record before the assignment-rule lock" (call-order assertion).

## 3. M5 hidden linked-record names — FIXED
- **Fix:** in `loadHistoryContext` (`src/lib/server/change-history.ts`) the lead and opportunity name queries use the existing `applyRecordScopeClause` (record-scope.ts). The result has `records` for openable names and a new `hiddenRecords` set for the rest, so names the viewer can't open are never loaded into the context.
- **Neutral labels:** "a lead you can't open" and "an opportunity you can't open" (exported constants) appear:
  - in LEAD_REF/OPPORTUNITY_REF changes;
  - in "Merged with ...";
  - in the feed's links (`record-feed.ts`).
  A hidden link has `href: null` and renders as plain text (`feed-row.tsx`, `src/types/record-feed.ts`).
- **Files:** `src/lib/server/change-history.ts`, `src/lib/server/record-feed.ts`, `src/types/record-feed.ts`, `src/components/record-feed/feed-row.tsx`.
- **Test:** `tests/change-history-record-scope.test.ts` (new, 2 tests: scope in the query and no name in the context; neutral label for a changed link and a merge).
- **UI:** the feed's hidden link is non-interactive text in the muted colour; no layout change, so 1440/390 and light/dark are unaffected (no browser available).

## 4. Dead code
- `src/app/dashboard/leads/lead-quick-view.tsx`: grep across src, tests and scripts found only its own definition. Deleted with plain `rm`.
- `contextualRecordDefaults`: KEPT. It still has a caller (`src/components/search/global-search.tsx:125`) and a test.

## Gate
- `npx tsc --noEmit -p . --incremental false`: clean.
- eslint on the changed files: clean. `npm run lint:crm`: clean.
- Full `npx vitest run`: 351 files, 4203 tests, all passing.
- Smokes (local DB, one at a time):
  - record-feed: 66 checks passed
  - activity-history: 16 checks passed
  - app-signing-rotation: 7 checks passed
  - app-actor-audit (new): 7 checks passed
  - lead-list-scope: 5 checks passed
  - automation-engine: 28 checks passed on the rerun. The first run, during parallel DB load, ended with a thrown query error on "TenantModuleEntitlement" (a tenant removed mid-run by another task's cleanup); the rerun is clean.
  - No other marketplace smoke script exists (only the browser-only `ui-platform-marketplace-smoke.cjs`, not run).
- The shared dev DB was slow (parallel tasks); the smokes' cleanup passes took minutes.

Commits created: none (owner commits at the end).

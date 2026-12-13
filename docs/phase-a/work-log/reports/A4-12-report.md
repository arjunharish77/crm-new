# A4-12 report: suspended workspaces refuse API keys and SCIM

Status: DONE_WITH_CONCERNS (remaining failures are in files from the parallel task)

## Files changed
- src/lib/repositories/api-keys-postgres.ts (WORKSPACE_SUSPENDED reason, tenantStatus on ApiKeyRow, lookup subselect, check after expiry, stripped in toPublicApiKey)
- src/lib/server/http.ts (message + 403 mapping)
- tests/api-keys.test.ts (fixture tenantStatus + 3 tests)
- tests/api-keys-encryption.test.ts (fixture needed tenantStatus: "ACTIVE", otherwise its keys read as suspended)
- tests/http.test.ts (403 test for apiKeyAuthErrorResponse)

scim-http.ts needed no change: it uses apiKeyAuthErrorResponse, so SCIM gets 403 automatically. scim.test.ts mocks do not reach authenticateApiKeyRequest, so no SCIM test was added.

## Tests / smokes
- api-keys, http, scim tests: 57 pass.
- tsc: clean for my files (one earlier error in tests/tenant-suspension-sweeps.test.ts, from A4-13, was gone on re-run).
- eslint on changed files: clean.
- Full vitest: 289/291 files, 3603/3609 tests pass. The 6 failures are tests/marketing-campaign-launch-transaction.test.ts (5, parallel task) and tests/webhook-outbox.test.ts (1, lease-expiry test, not touched by me). Both persisted after waiting about 4 minutes.
- Smokes: duplicate-rules passed (16 checks); demo-seed passed (55 checks). No SCIM / api-key / suspend-specific smoke exists besides tenant-suspend-audit-smoke (not run, not named in the task).
- npm run lint:crm skipped (parallel task's files); eslint on my files is clean.
- Manual curl check from the brief not run (no dev server).

## Deviations
Updated tests/api-keys-encryption.test.ts fixture (not in brief).

Commits created: none (owner commits at the end)

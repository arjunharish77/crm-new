# A5-3 / A5-4 / A5-5 report

Status: DONE_WITH_CONCERNS (full vitest: only tests/self-learning-scoring.test.ts fails, 7 tests, MODULE_DISABLED:PREDICTIVE_SCORING, from a parallel task)

## Files changed
A5-3: src/lib/repositories/leads-postgres.ts (updateLeadForTenant), tests/leads-postgres.test.ts
  Existing tests adapted to the new query sequence (lock read added): tests/partner-owner-scoping.test.ts, tests/lead-atomic-writes.test.ts, tests/lead-phone-parts.test.ts (phoneReviewReason is now a bound null param, not a SQL literal).
A5-4: src/lib/repositories/opportunities-postgres.ts (updateOpportunityForTenant; shiftSqlPlaceholders kept, still used elsewhere), tests/opportunities-postgres.test.ts
A5-5: src/components/common/record-save-payload.ts (new), src/components/common/DynamicFormRenderer.tsx, tests/record-save-payload.test.ts (new)

Phone: validated before the transaction; phone, phoneCountryCode, phoneNational and phoneReviewReason=null are written together only when phone is sent. Status resolution, custom fields, sanitizeWritePayload, scoped lock read, audit (diff against locked row) all kept.

## Tests
- Per task: leads-postgres/leads-crud, opportunities (3 files), record-save-payload all pass.
- tsc clean; npm run lint:crm clean.
- Full vitest: 3620 pass, 7 fail, all in self-learning-scoring.test.ts (parallel A5-11 work, not mine).
- Smokes passed: lead-statuses (21), lead-list-scope (5), lead-list-paging (9), duplicate-rules (16), custom-fields (26), phone-standardization (49), contextual-prefill (13), opportunity-bulk-delete (7).
- demo-seed: skipped (central run).

## Deviations
- Comments carry no plan references. Existing "WP08 (F13)" comment retained as it was pre-existing.
- Edited 3 extra existing test files listed above, as their mocks depended on the old query order.

Commits created: none (owner commits at the end)

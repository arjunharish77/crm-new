# A5-11..A5-14 report

Status: DONE_WITH_CONCERNS

## What A5-8 already covered
`isModelScoringEnabled()` (src/lib/server/platform-modules.ts, MODEL_SCORING_ENABLED default off), the PLATFORM_OFF rule for PREDICTIVE_SCORING in src/lib/module-availability.ts (so all assertModuleEnabled gates, settings/scores/models/promote/override routes and useModuleEnabled already refuse/return false), and the .env.example entries. No second switch added; everything below reuses it.

## Files changed (all under /Users/arjunh/Documents/crm/crm)
### A5-11
- src/lib/server/ml-service-client.ts (mlServiceConfig returns null when off)
- src/lib/server/self-learning-scoring.ts (scheduled retraining skip; recompute throws MODULE_DISABLED:PREDICTIVE_SCORING)
- scripts/worker.ts (queued scoring.recomputeSelfLearning -> { skipped: "MODEL_SCORING_OFF" })
- src/lib/repositories/leads-postgres.ts, src/lib/repositories/opportunities-postgres.ts (subquery `enabled`, getPredictiveScoreMap returns empty when off)
- src/lib/query-filters.ts (subquery.enabled; off -> `false`)
- src/lib/server/exports.ts (no predictive columns/joins when off, predictive conditions -> null; lead header "Score (rules)" + alias)
- src/lib/server/reporting-query.ts (recordScore not read when off)
- src/lib/server/connector-health.ts (ML Service not_configured when off)
- tests: tests/model-scoring-switch.test.ts (new); stubEnv MODEL_SCORING_ENABLED=true added to tests/leads-postgres.test.ts, tests/opportunities-postgres.test.ts, tests/predictive-scoring-postgres.test.ts, tests/reports-dashboards-postgres.test.ts, tests/ai-assistant.test.ts, tests/inbuilt-reports-postgres.test.ts; tests/connector-health.test.ts (env set inside the "ok" test, new "off" test; process.env is reset per test there)
### A5-12
- src/lib/server/lead-rule-score.ts (new), src/lib/server/admin-modules.ts (uses it; recompute no longer touches updatedAt)
- src/lib/repositories/leads-postgres.ts (score on create: placeholders renumbered, score $13, tags $14, time $15; score on update inside the locked transaction, written only if changed, patch array not mutated)
- scripts/recompute-rule-scores.ts (new; loads dotenv, runs each tenant inside runWithTenantContext, closes pools). Ran locally: {"status":"done","tenants":6,"leads":1519,"changed":15}; 0 scores outside 0..100.
- tests/lead-rule-score.test.ts (new), tests/leads-postgres.test.ts (rescore test), tests/lead-atomic-writes.test.ts (extra mocked rules query result in create tests; webhook assertion index 0->1; fixed per coordinator message)
### A5-13
- src/lib/display/score.ts (new), tests/score-display.test.ts (new)
- src/app/dashboard/leads/columns.tsx (rule score cell + tooltip, no confidence; column now accessorKey "score")
- src/app/dashboard/leads/[id]/page.tsx, src/app/dashboard/opportunities/[id]/page.tsx (Scoring tab only when on; ?tab=scoring falls back to Activity; Key facts "30 (rules)")
- src/app/dashboard/opportunities/page.tsx (Score column + score filters only when on)
- src/app/dashboard/leads/page.tsx (model filters removed when off, "Score" number filter + chip label added)
- src/app/dashboard/settings/automation/lead-scoring/page.tsx (info alert, Rules only, no ML fetches when off, Objective / Fallback Mode / Promotion Approval controls deleted, fields kept in type and save body)
- src/lib/settings-pages.ts (gate removed, description "Scoring rules for leads.")
### A5-14
- src/lib/server/reporting-query.ts (catalog omits recordScore), src/lib/server/crm.ts (predictive widget returns 0 for STAT, [] otherwise: the real shapes, not the brief's {value}/{data})
- src/lib/server/ai-assistant.ts (explainPredictiveScore throws), src/app/api/ai/assist/route.ts (maps it to forbidden("Model scoring is switched off.") before the generic AI Copilot message)
- src/lib/server/inbuilt-reports.ts (scoring_quality only when on)
- src/components/ai/ai-assistant-panel.tsx, src/components/dashboard/dashboard-manager.tsx (source hidden unless on or already selected)
- src/components/views/smart-view-fields.ts (+ modelScoringOn reference option, default off), src/app/dashboard/views/page.tsx, src/components/views/save-view-dialog.tsx (pass it)
- src/app/dashboard/automations-v2/[id]/use-automation-builder.tsx (filters LEAD_FIELDS/OPPORTUNITY_FIELDS; builder-shared.tsx left unchanged because the lists are consumed here)
- src/app/dashboard/settings/automation/recommended-actions/page.tsx, src/app/dashboard/settings/calling/scripts/page.tsx
- src/components/common/condition-builder.tsx (a saved model-score condition shows as a disabled "Model score (switched off)" option instead of a blank field)
- tests/model-score-surfaces.test.ts (new)

## UI description (no browser available)
Leads list: Score column shows plain number with tooltip "Rule score from your workspace's scoring rules"; keyboard focusable, sr-only label. Lead page: Key facts "Score: N (rules)", no Scoring tab. Opportunities: no Score column / Scoring tab. Filter pickers: no band/confidence/likelihood/stall risk; "Score" number added on leads. Lead scoring settings: info Alert under header, no tab list, only Rules. Not visually verified at 1440/390 or in dark mode.

## Tests and smokes
- Full `npx vitest run`: 301 files / 3674 tests pass. `tsc --noEmit --incremental false` clean. `npm run lint:crm` clean.
- Smokes passed (one at a time): lead-list-scope (5), lead-list-paging (9), module-switches (24), module-health (18), report-drafts (17), report-scope (25), report-sharing (11), report-sweeps (10), system-activity (27). No *scor*smoke .ts exists (only browser ui-scoring-settings-smoke.cjs, not run); ui-*.cjs browser smokes not run. demo-seed not run.
- Not run: the manual worker-log / docker ml-service / enabled-switch restart checks from A5-11 Step 5.

## Deviations / concerns
- Extra files outside the briefs: use-automation-builder.tsx, views/page.tsx, save-view-dialog.tsx, condition-builder.tsx, api/ai/assist/route.ts, lead-atomic-writes test. None are in another agent's list.
- crm.ts widget shapes differ from the brief (see above).
- Deploy note for the ml-service container not added to docs (docs/VPS_DEPLOYMENT.md is outside my list; deploy/vps/.env.example already says the switch is off). The release checklist must run `npx tsx scripts/recompute-rule-scores.ts` once.
- Opportunity filter chip labels for removed score fields fall back to the raw key for old saved views (they match nothing anyway).
- The lead-scoring page's active section is derived (forced to "rules" when off) so it can't land on a missing tab before auth loads.

Commits created: none (owner commits at the end)

# FIX-D report

Status: DONE_WITH_CONCERNS

## 1. Plain-text email bodies not escaped
- Fix: email bodies use the "none" escape; subjects keep "header".
- Files: src/lib/server/marketing-communications.ts (campaign step body), src/lib/repositories/automations-postgres.ts (send_email body and fallback body).
- Tests: tests/automation-phone-tokens.test.ts (email step now expects unescaped body, header-cleaned subject).
- Concern: the marketing-communications path has no dedicated unit test (campaign-launch-atomic and campaign-drafts smokes pass, but do not assert body text).

## 2. utm cap
- Fix: new cleanUtmParams keeps the 5 standard keys first, then other utm_ keys (key length <= 50), max 10 keys total, values cut to 200 characters. Used at both sites.
- Files: src/lib/form-utm.ts (new), src/lib/repositories/forms-postgres.ts.
- Tests: tests/form-utm.test.ts (new, 2 tests).

## 3. Phone equals / contains normalisation
- Fix: normalizePhoneConditionValues in src/lib/phone-filters.ts reuses convertPhoneFilters for equals/in (E.164), and converts contains to digits. It is applied to the INPUT with the workspace default country:
  - the automation workflow (conditions, branches, exit conditions) at run start, and trigger conditions in matchingAutomations;
  - distribution rule conditions in ruleMatches;
  - report filters (report, metric and pivot queries) via phoneAwareFilters.
- Files: src/lib/phone-filters.ts, src/lib/repositories/automations-postgres.ts, src/lib/server/distribution-engine.ts, src/lib/server/reporting-query.ts.
- Tests: tests/phone-condition-values.test.ts (new, 3 tests, includes automation evaluator match).
- Not covered by a dedicated test: the distribution and report call sites. They are covered by the existing distribution and report tests/smokes only.

## 4. Rules-only scoring gaps
- Fix: new refreshLeadRuleScore(tenantId, leadId, client) in src/lib/server/lead-rule-score.ts. It reloads the lead, recomputes via ruleScoreForLead, and writes the score only if it changed, on the caller's client. It is called after update_field / update_lead steps (Lead table) and after the form duplicate UPDATE path (after custom fields are saved).
- Files: src/lib/server/lead-rule-score.ts, src/lib/repositories/automations-postgres.ts, src/lib/repositories/forms-postgres.ts.
- Tests:
  - tests/lead-rule-score.test.ts (refreshLeadRuleScore);
  - tests/automation-phone-tokens.test.ts ("automation field updates re-score the lead");
  - scripts/form-duplicates-smoke.ts (new check: duplicate UPDATE recomputes score to 40 with a name rule).

## Gate
- tsc: clean.
- eslint on changed files: clean.
- npm run lint:crm: clean.
- Full vitest: one failure on the first run (forms-postgres "unsafe pattern" test), which came from the parallel UI task editing form-schema. It passed on re-run (tests/forms-postgres.test.ts and lead-rule-score pass).
- Smokes pass: automation-engine 28, automation-step-handlers 29, campaign-launch-atomic 13, campaign-drafts 7, form-submit-side-effects 15, form-duplicates 18, phone-standardization 49, report-drafts 17, report-scope 25, report-sharing 11, report-sweeps 10.
- Browser-based ui-*report* smokes (.cjs) were not usable (they exit with a Node error here, and they are not DB smokes).

Commits created: none (owner commits at the end)

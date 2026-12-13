# A8-12 report: a question's Pattern is enforced, safely

Status: DONE

## Files changed
- src/lib/forms/form-schema.ts: pattern constants, `formPatternProblem`, `formFieldsPatternProblem`, compiled-pattern cache, `patternMessage` on validation, pattern check and 200-char answer cap in `cleanAnswer` (verbatim from brief).
- src/lib/repositories/forms-postgres.ts: `assertFormPatternsSafe`, called in `updateFormForTenant` (only when fields are sent, before the transaction) and `publishFormForTenant`. Draft autosave not checked.
- src/lib/server/http.ts: `FORM_PATTERN_INVALID:` maps to 400 with the user message.
- src/components/forms/form-editor.tsx: Pattern box with help text, live red check using `formPatternProblem`, optional "message when it doesn't match" box; `patternMessage` type.
- src/lib/server/form-fills.ts: precheck change (below).
- tests: new tests/form-pattern.test.ts; appended to tests/forms-postgres.test.ts and tests/form-fills.test.ts.

## Tests and smokes
- New/changed: form-pattern (29), forms-postgres, form-fills all pass.
- tsc --noEmit --incremental false: clean. eslint on changed files: clean. `npm run lint:crm`: clean.
- Full vitest: 271 files / 3,422 tests pass (baseline 270 / 3,390).
- Smokes, run one at a time: form-submit-side-effects 15, form-drafts 20, form-save 9, custom-fields 26, demo-seed 55 checks, all passed.
- The client-bundle guard test is part of the full suite and passes.

## ReDoS proof
- `formPatternProblem("(a+)+$")` returns the "repeated group" refusal, so it is refused at save and publish.
- If such a pattern is already stored, `safePattern` ignores it, so it is never compiled or run. Test: `(a+)+$` against 30 and 400 characters plus "!" returns ok, well under 500 ms.
- Slowest accepted shape `a*a*a*b` on 200 `a` characters finishes under 500 ms and returns not-ok.
- Other refusals are tested: `(a|aa)*`, `(\d{1,3})+`, `(.*a){5}`, back-references, look-arounds, more than 3 open-ended repeats, repeat counts above 100, invalid syntax, and patterns over 200 characters.
- Answers to pattern questions are capped at 200 characters before the pattern runs.

## Precheck change (form-fills.ts)
- New `shownAnswers(form, answers)` uses the shared `formVisibility` and `formAnswersByFieldId` to keep only the answers to questions the form shows for those answers.
- The "empty answers" check (`FORM_FILL_EMPTY`) and the module-write permission precheck now run on those surviving answers.
- The full original answers are still passed to `submitContextualForm`, which re-filters them.
- Test: a form with a hidden task question and a role that is read-only on tasks. The hidden-only answer now gives `FORM_FILL_EMPTY` (not `FORM_FILL_MODULE_WRITE:tasks`), and nothing is written.

## Deviations
- Added one extra test in form-pattern.test.ts ("a pattern can't hang the server") with the catastrophic pattern.
- Dropped "owner A8 decision 1" wording from test titles and comments, since code comments must not carry decision references.
- `shownAnswers` does not drop opportunity questions when that module is off. The repository still does that.
- An earlier test run timed out on unrelated tests because the machine was under load (load average about 16). A rerun passed.

## Not done
- The pre-deploy query that lists existing stored patterns is for the owner to run against production.
- Manual browser check not performed.

Commits created: none (owner commits at the end)

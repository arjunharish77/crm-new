# A5-6 and A5-7 report

Status: DONE_WITH_CONCERNS

## A5-6 (personal currency override removed)
Files changed:
- src/lib/repositories/user-preferences-postgres.ts (type loses currencyOverride; update deletes it from merged prefs)
- src/providers/general-settings-provider.tsx (currency always the workspace currency; comment updated)
- src/components/account/personal-preferences.tsx (CURRENCIES/Prefs/EMPTY/loader; reset text; "Time zone" section now single-column, max-w-md; reset PATCH still sends currencyOverride: null)
- src/app/dashboard/settings/workspace/page.tsx (Regional settings description)
- tests/user-preferences-postgres.test.ts (new test; failed first, passes now)
`grep currencyOverride src` leaves only the reset body and the delete line.

## A5-7
Already done before this task: platform security-policies page has no "Enforce Audit Logging" switch (only the type field remains); enforceAuditLogging was already absent from EDITABLE_FIELDS; tests/security-policy-unenforced.test.ts already covered it. Skipped the platform page card retitle (no switch left in it to change).
Files changed:
- src/app/dashboard/settings/workspace/page.tsx (Language field, LANGUAGES, type/EMPTY/loader removed; grid keeps time zone, currency, phone country, phone display. Skipped the optional "The app is in English" line.)
- src/lib/repositories/admin-modules-postgres.ts (language always "en" on read and write)
- src/lib/server/security-policy.ts (comment only)
- tests/security-policy.test.ts (brief's test added; passes immediately because the code was already done)

## Tests
- Targeted: user-preferences-postgres, security-policy, security-policy-unenforced, settings-check: 31 pass.
- eslint on changed files and `eslint src tests scripts` (lint:crm): clean on final run (first run errored from parallel work).
- tsc: no errors in my files. Remaining errors are from parallel work: src/lib/server/exports.ts (isTenantAdmin null type) and src/app/dashboard/marketing/page.tsx (resumeCampaign).
- Full vitest: 3589 pass, 6 fail, all from parallel tasks: tests/marketing-campaign-launch-transaction.test.ts (5) and tests/webhook-outbox.test.ts (1).
- Smokes: demo-seed-smoke FAILED 4 times with varying errors (a check failing, a deadlock in createDemoWorkspace, then "admin@... signs in through the login route"). The login failure is likely from parallel auth/suspension work or concurrent DB use. My changes do not touch demo seed, login or policy writes (security-policy.ts is comment only). Needs a re-run when the parallel work settles. No settings/preferences smoke exists locally (ui-*-settings-smoke.cjs need Playwright and an auth state; not run).

## UI description (no browser)
Workspace profile: Regional settings card shows Time zone, Currency, Default phone country, Phone display format (no Language). My account > Preferences: a "Time zone" split section with one select (Workspace default plus zones); no currency.

## Deviations
None beyond the above.

Commits created: none (owner commits at the end)

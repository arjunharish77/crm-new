# A5-8, A5-9, A5-10 report
Status: DONE

## Files changed (all under /Users/arjunh/Documents/crm/crm)
A5-8: src/lib/module-availability.ts (new); src/lib/server/platform-modules.ts (new); src/lib/server/module-entitlements.ts; src/lib/server/module-access.ts; src/lib/server/module-health.ts; src/lib/repositories/auth-admin-postgres.ts; src/components/auth/feature-gate.tsx; src/lib/server/http.ts; .env.example; deploy/vps/.env.example; tests/module-availability.test.ts (new); tests/module-entitlements.test.ts; scripts/demo/config.ts (DEMO_MODULES_OFF = ["VOICE_BOT", ...NOT_BUILT_MODULE_KEYS]).
A5-9: src/lib/tenant-provisioning.ts (also optional `availability` on PlatformModuleOption); src/lib/server/module-access.ts (saveModuleBundle); src/app/api/platform-admin/modules/route.ts; src/app/platform-admin/tenants/create-tenant-dialog.tsx; migrations/0161_module_defaults_phase_a.sql (new); scripts/module-defaults-smoke.ts (new); scripts/tenant-provisioning-smoke.ts; scripts/module-switches-smoke.ts; tests/tenant-provisioning.test.ts.
A5-10: src/app/platform-admin/tenants/[id]/page.tsx; src/app/dashboard/settings/workspace/modules/page.tsx; src/components/admin/module-health.tsx; scripts/ui-module-health-smoke.cjs (assertion text now "Not available"; not run, needs a browser).
Coordinator request: tests/self-learning-scoring.test.ts. It failed 7 tests with MODULE_DISABLED:PREDICTIVE_SCORING. That is the intended A5-8 rule (Predictive Scoring is PLATFORM_OFF unless MODEL_SCORING_ENABLED=true). The test now stubs MODEL_SCORING_ENABLED=true in beforeEach and unstubs in afterEach. It passes (11/11). I did not add the A5-11 switch to any app code.

## Migration
0161_module_defaults_phase_a.sql applied locally with `npm run db:migrate:local`, verbatim from the brief. DECLINED and resolutionNote were checked against 0118. `db:check-migrations` passes (162 files applied, unmodified). It only writes entitlement and audit rows; it does not pause module work (Voice bots with no bot has none).

## Tests
Full `npx vitest run`: 293 files / 3628 tests passed. tsc clean, `npm run lint:crm` clean, eslint on changed files clean.
Smokes passed: module-switches (24), module-health (18), tenant-provisioning (22), module-defaults (10), voice-bot-triggers (31), tenant-admin-roles (9). demo-seed was not run. tests/demo-config.test.ts passes.

## UI description (not viewed in a browser)
- Create-tenant dialog: Counseling, Quality Management and DevOps & Ops show "Not built yet. It can't be switched on for any workspace." in place of the category, with a disabled, off switch. Voice bots starts off and can be switched on. Predictive Scoring shows the platform-off note and stays usable. Bundles leave unbuilt modules off, and the bundle module counts exclude them. The "N of 29 enabled" count drops by 4.
- Platform-admin tenant Modules: unbuilt rows get a "Not built yet" badge and a note, and the status menu offers only Suspended and Disabled. Predictive Scoring gets an "Off platform-wide" badge and note.
- Tenant Settings > Modules: wording no longer mentions a platform administrator (header, toast "Request for X sent", dialog text). Unbuilt, platform-off and unused Voice bots modules are filtered out by the server.
- Module health label for NOT_AVAILABLE is "Not available".

## Deviations
- Added `availability?` to the shared PlatformModuleOption type in tenant-provisioning.ts instead of a dialog-local type.
- Edited scripts/ui-module-health-smoke.cjs (the brief said to if it asserts the text).
- Removed the "A5-x/audit ID" references from code comments, as required.

Commits created: none (owner commits at the end)

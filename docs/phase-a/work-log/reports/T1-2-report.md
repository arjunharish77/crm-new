# T1 + T2 report

Status: DONE_WITH_CONCERNS (one smoke, voice-bot-calls, fails; see Concerns)

Note: briefs/T1-brief.md and T2-brief.md were missing at start; I worked from docs/phase-a/t-telephony.md (same text). constraints.md does not exist at the given path, so was not read.

## Files changed (all under /Users/arjunh/Documents/crm/crm)
Created:
- migrations/0164_telephony_call_updates.sql
- src/lib/telephony-config.ts
- src/lib/server/telephony-settings.ts
- src/lib/server/telephony-click-to-call.ts
- src/lib/server/uuid.ts (asUuidOrNull, moved from crm.ts)
- tests/telephony-config.test.ts (9 tests)
- tests/telephony-module-move.test.ts
Modified:
- src/lib/server/crm.ts: moved bodies deleted, two re-export lines added, `TenantUser` type now exported, now-unused imports dropped, asUuidOrNull imported from uuid.ts then removed (no longer used)
- tests/telephony-module-gate.test.ts: source-contract test now reads telephony-settings.ts + telephony-click-to-call.ts instead of crm.ts
- tests/no-bare-fetch.test.ts: SEC-11 safeOutboundFetch list entry crm.ts -> telephony-click-to-call.ts
(Both test edits are path-only; the checks are unchanged.)

## Migration
0164 applied locally via npm run db:migrate:local. 0 TELEPHONY IntegrationSetting rows with null webhookToken.

## Exported names
From @/lib/telephony-config: TELEPHONY_PROVIDER_KINDS, TelephonyProviderKind, telephonyProviderKind, CRM_CALL_STATUSES, CrmCallStatus, CRM_CALL_STATUS_LABELS, StatusMapping, DEFAULT_CALL_STATUS_MAPPINGS, normalizeStatusMappings, mapProviderStatus, UserAgentMapping, normalizeUserAgentMappings, CALL_UPDATE_FIELDS, CallUpdateField, CallUpdateFieldMap, DEFAULT_CALL_UPDATE_FIELD_MAP, CALL_UPDATE_FIELD_LABELS, normalizeCallUpdateFieldMap, TeamTelephony, normalizeTeamTelephony, TELEPHONY_REQUEST_TYPES, TelephonyRequestType, telephonyRequestType.
telephony-settings.ts: getTelephonySettingsForTenant, saveTelephonySettingsForTenant, listTelephonyCallLogsForTenant, createTelephonyCallLogForTenant, getAgentPopupContextForTenant.
telephony-click-to-call.ts: buildClickToCallPayloadForTenant (CLICK_TO_CALL_* consts stay module-private as before).
crm.ts re-exports all six. New modules import helpers from their repository homes (pgLeads.createAuditLog, pg activities, etc.; the crm.ts wrappers were pure pass-throughs) and only `import type { TenantUser }` from crm.ts, so no runtime cycle.

## Verification
- tsc clean; eslint clean on changed files; npm run lint:crm clean.
- Full npx vitest run: 314 files, 3736 tests, all pass.
- Smokes: plivo 17 ok, call-queue-access 12 ok, contextual-prefill 13 ok, my-call-campaigns 7 ok, voice-bot-calls FAILED (below).

## Deviations
- The two test path edits above (anticipated by the brief).
- TenantUser exported from crm.ts; asUuidOrNull moved to uuid.ts.

## Concerns
voice-bot-calls-smoke fails at line 182 ("at most two calls run at once": 0 !== 2). It was run at ~00:15 IST; the voice-bot dispatch path applies the bot's calling window (nextCallingTime) and appears to defer calls ("wait") at that hour. voice-bot-calls.ts does not use any moved function (only telephony-webhook helpers) and has its own uncommitted edits from earlier work. Likely time-of-day related and unrelated to T2, but I could not prove it (no git stash allowed). Worth re-running during daytime.

Commits created: none (owner commits at the end)

# T3 + T4 report

Status: DONE (see deviations)

## Files changed (under /Users/arjunh/Documents/crm/crm)
Created:
- src/lib/server/telephony-call-update-token.ts (callUpdateUrl, ensureCallUpdateToken, rotateCallUpdateTokenForTenant)
- src/app/api/integrations/telephony/call-update-token/rotate/route.ts
- src/lib/server/telephony-request.ts (TelephonyTokenContext, buildTelephonyTokens, ProviderRequestTemplate, BuiltProviderRequest, buildProviderRequest, maskSecretTokens, validateProviderTemplate, readResponseCallId, TELEPHONY_TOKEN_SAMPLE)
- tests/telephony-settings-validation.test.ts, tests/telephony-request.test.ts
Modified:
- src/lib/server/telephony-settings.ts (save validation/normalisation; select and return "webhookToken"; uses validateProviderTemplate)
- src/lib/server/telephony-secrets.ts (disposition headers + connectorApiKeyEncrypted sealed/opened; admin view hides key, adds hasConnectorApiKey; new export openConnectorApiKey)
- src/app/api/integrations/telephony/route.ts (callUpdateUrl, webhookToken stripped, new error map)
- src/lib/phone-token-names.ts (new @ aliases, TELEPHONY_TOKEN_HELP, callerId rows)
- src/components/common/phone-token-help.tsx (extraRows prop, PhoneTokenHelpRow type)
- tests/telephony-settings-crud.test.ts, tests/telephony-secrets.test.ts, tests/phone-token-help.test.ts

## Tests / smokes
- Full vitest: 316 files, 3768 tests pass. tsc clean. eslint clean. npm run lint:crm clean.
- Smokes pass: secrets-at-rest 18, plivo 17, call-queue-access 12, contextual-prefill 13, voice-bot-calls 46.
- No migration needed.

## Deviations
- callerId tokens use the workspace display format, not the customer format (the brief's own test expects "+91-8045000000" with customerFormat E164).
- Team number uniqueness: two teams may not share a number, and a team's inbound number may not equal the workspace inbound number; a team caller ID may equal the workspace number.
- Save returns webhookToken from the update/insert; ensureCallUpdateToken only runs when neither the row nor the existing row has one.
- Existing CRUD tests edited: custom saves now carry an https click-to-call URL (active custom needs one), mocked outbound guard, extra queryOne mock for the new-row token, and the provider assertion now expects provider "custom" + customProviderName "new" (old free-text provider is normalised). Plain-text provider is no longer passed through.
- T3's private checkTemplate was replaced by validateProviderTemplate (T4 step 3).
- "Place a manual check" not run (no browser/UI in this task).

Commits created: none (owner commits at the end)

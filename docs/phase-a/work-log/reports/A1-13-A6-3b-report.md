# A1-13 + A6-3b report

Status: DONE

## Files changed (all new)
- /Users/arjunh/Documents/crm/crm/src/lib/server/secret-backfill.ts
- /Users/arjunh/Documents/crm/crm/scripts/encrypt-secrets-at-rest.ts
- /Users/arjunh/Documents/crm/crm/scripts/secrets-at-rest-smoke.ts
No change to src/lib/db/query.ts (queryAsSystem/executeAsSystem already exist).

## Secrets covered
| Table | Column / path | Treatment |
|---|---|---|
| ApiKey | secret, previousSecret | sealSecret |
| CommunicationProviderConfig | secretConfig | sealed JSON envelope (`{}` skipped) |
| ExternalIntegration | secretConfig | sealed JSON envelope |
| IntegrationSetting INBOUND_WEBHOOK | config.currentSecret, config.previousSecret | sealSecret |
| IntegrationSetting TELEPHONY | config.webhookSecret, previousWebhookSecret, clickToCallHeaders[].value | sealTelephonySecrets (header names untouched) |
| User | mfaSecret | sealSecret |
Left alone: AiProviderSettings (own scheme); CommunicationProviderConfig.webhookToken (A4-5 per-connector token: stored plain by design, compared with tokensMatch, shown in the URL, not hashed and not legacy; not in the brief, so untouched. Worth a decision if the owner wants it hashed).
Updates are optimistic (where id and the value read). Counts: apiKeys, communicationProviders, externalIntegrations, inboundWebhooks, telephony, totpSeeds.

## Smoke (npx tsx scripts/secrets-at-rest-smoke.ts), run twice
Run 1: `secrets-at-rest-smoke: 18 checks passed`
Run 2: `secrets-at-rest-smoke: 18 checks passed`
Covers dry run (counts, no change), real run equals dry counts, readers (readStoredSecret/openSecretJson/openClickToCallHeaders, plus real verifyInboundWebhookRequest and verifyTelephonyWebhookRequest accepting the old secrets), second run all zero, ciphertext unchanged (no double-encrypt). Brief had 15 checks; 3 added.

## Gate
- tsc --noEmit --incremental false: clean. eslint on 3 files: clean. npm run lint:crm: clean.
- vitest full: first run 3 failures in tests/self-learning-scoring.test.ts (and other agents' files; from a parallel task); re-run after ~3 min: 293 files / 3628 tests all pass.
- Smokes: duplicate-rules 16 checks passed; plivo 17 checks passed; session-revocation 6 checks passed.
- demo-seed smoke: skipped (central run), per coordinator.
- Local dry-run command works: `Would encrypt: {"apiKeys":0,"communicationProviders":0,"externalIntegrations":0,"inboundWebhooks":2,"telephony":0,"totpSeeds":0}` (2 legacy dev rows; I did not run the real backfill on the dev DB).

## Deviations
- Removed plan/task references from comments; header comment lists telephony.
- TOTP query also skips empty-string seeds.
- Smoke extended (3 extra checks above). Did not directly exercise authenticateApiKeyRequest (needs tenant feature setup); API-key readers covered by duplicate-rules smoke and unit tests.

Commits created: none (owner commits at the end)

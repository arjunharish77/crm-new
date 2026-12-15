# G5 remaining redaction gaps (contract §3.6 rule 1), agent report

**13 December 2026. Scope:** the three "Response shaping outside telephony" items in the [G5 core report](G5_CORE_REPORT.md) "Not done" list, against [G5_CREDENTIAL_CONTRACT.md](../G5_CREDENTIAL_CONTRACT.md) §3.5 and §3.6 rule 1. The finished telephony Reveal ([G5_TELEPHONY_REVEAL_REPORT.md](G5_TELEPHONY_REVEAL_REPORT.md)) is the pattern followed.

**State:** implemented and route/unit-tested in the working tree only. No database was used (mocked route tests), no migration, no new dependency, no git writes, nothing deployed or production-activated. The shared records (PROGRESS, AGENT_HANDOFF, TRACEABILITY, NEXT_AGENT_PROMPT, phase-a/phase-b ledgers) were not edited and are left for the coordinator. `secret-access.ts`, `secret-locations.ts`, `secret-encryption.ts` and every telephony file are unchanged; no new purpose was needed (`inbound_webhook.secret`, `comm_provider.webhook_token` and `voice_provider.key` already existed).

## 1. Inbound webhook signing secret (lead capture and case messages, B11)

| Endpoint | Before | After |
|---|---|---|
| `GET /api/integrations/inbound/settings` | `{ currentSecret: "<plaintext>", hasPreviousSecret, previousSecretExpiresAt, isActive }` on every load. The first load also **created** a secret silently | `{ configured, lastChangedAt, hasPreviousSecret, previousSecretExpiresAt, isActive }`. No secret, no ciphertext, no REVEAL. A read never creates a secret. `Cache-Control: no-store` |
| `POST /api/integrations/inbound/settings/rotate` | Rotated only; returned the same shape with the new secret | **Create or rotate.** With no setting it creates one (`CREATE INBOUND_WEBHOOK_SECRET` audit, REVEAL reason `create`, no previous secret); otherwise rotates as before (24 h grace, `UPDATE` audit, REVEAL reason `rotate`). Returns the browser shape plus `currentSecret` (the only time it is sent without Reveal) and `created`. If the REVEAL rows can't be written it answers 500 "...can't be shown because the audit log couldn't be written. Use Reveal in a moment." without the secret; the new secret stands. `no-store` |
| `POST /api/integrations/inbound/settings/reveal` (**new**) | — | `hasIntegrationsAccess` (workspace admin, platform admin or Integrations = Full, the same rule as the settings route), then a workspace is required, then **5 a minute per user** (`inbound-secret-reveal:<userId>`, 429 + Retry-After), then the DATA_PLATFORM module (403 `MODULE_DISABLED`). Writes the REVEAL rows **before** answering `{ currentSecret, lastChangedAt }`; never answers without them (500). 404 when no secret exists, 409 when it can't be opened. `no-store` |
| `POST /api/integrations/inbound/settings/test` | Created a secret silently when none existed | 400 "Create the signing secret first, then send a test payload." when none exists. Otherwise unchanged (it returns the HMAC signature, never the secret) |

- `lastChangedAt` comes from a new non-secret `config.secretChangedAt` written at create/rotate, falling back to the row's `updatedAt` for secrets saved before this change. The pre-auth credential projection (`getInboundWebhookCredential`) and the verifier are unchanged.
- **Screen** (Settings › Integrations › Lead capture, `section-lead-capture.tsx`): the secret block is now `InboundSigningSecret`. It shows `••••••••` with **Reveal** (confirm: "Reveal the inbound webhook signing secret?"), **Last changed ...**, the previous-secret note, and **Create secret** / **Rotate secret**. The new secret is shown once with Copy and the note "Copy this secret now ... You won't see it again here; later an admin can Reveal it, and each reveal is recorded in the audit log." A shown secret lives only in that block's state and is hidden on Hide, when the settings tab is left (tabpanel `hidden` observer) and when the browser tab is hidden. The old show/hide eye toggle and `showInboundSecret` state are gone.

## 2. Messaging connector delivery-webhook URL (token in the path)

| Endpoint | Before | After |
|---|---|---|
| `GET /api/communications/providers` | Each row had `webhookUrl` = `.../api/communications/webhooks/provider/<id>/<64-hex token>` | Each row has `webhookConfigured: boolean` and `webhookUrlMasked` = `.../provider/<id>/********`. No `webhookUrl`, no token, no ciphertext, no REVEAL. `no-store` |
| `PUT /api/communications/providers` | Returned `webhookUrl` with the token on every save | On **create** (detected with `returning (xmax = 0) as inserted`): the masked shape plus `webhookUrl` once, after a REVEAL row (reason `create`). If that row can't be written the connector is still saved and the answer simply has no `webhookUrl` (Reveal later). On **update**: masked shape only, no REVEAL. `no-store` |
| `POST /api/communications/providers/[id]/webhook-token` ("New URL") | Returned `webhookUrl` | Masked shape plus `webhookUrl` once, after a REVEAL row (reason `rotate`). If the row can't be written: 500 "...Use Reveal in a moment." without the URL (the new token stands). `no-store` |
| `POST /api/communications/providers/[id]/webhook-token/reveal` (**new**) | — | `requireTenantAdmin` (workspace or platform admin, the same rule as the provider routes; Integrations = Full alone is refused), **5 a minute per user** (`comm-provider-webhook-reveal:<userId>`), then `{ id, webhookUrl }` after the REVEAL row (reason `reveal`). 404 for an unknown or other-workspace connector or no token, 409 when unreadable, 500 (no URL) when the audit write fails. `no-store` |

- **Screen** (Settings › Integrations › Email, SMS & WhatsApp, `section-messaging.tsx`): each connector row's "Delivery webhook" line shows the masked URL with **Reveal** (confirm) and **New URL**. After Reveal, New URL, or saving a new connector, the full URL is shown in that row with **Copy** and **Hide** (plus the "Copy this URL now ..." note for the one-time display). It is held in `shownProviderWebhook` (one at a time), never in the provider list or the editor draft, and hidden on Hide, leaving the tab, or hiding the browser tab. The old always-visible URL and its direct Copy button are gone; Copy now needs Reveal first (that is the audited copy action).
- `connector-health.ts` only reads `channel`/`isActive`/`providerType` from the list and is unaffected.

## 3. Voice provider key hint

| Before | After |
|---|---|
| `keyHint` = `…` + last 4 for keys **longer than 8** characters, worked out on **every** call of `getVoiceProviderSettings` (also by the Voice bots dashboard stats, which never used it), no REVEAL | `keyHint` = `…` + last 4 only for keys of **at least 16** characters (`KEY_HINT_MIN_LENGTH`), only when a named viewer is passed (the `/api/voice-bots/providers` GET and PUT pass the signed-in user), and each hint shown first writes `recordSecretReveal({ actor: viewer, purpose: "voice_provider.key", tenantId, rowId: tenantId, field: "<provider>Key", reason: "hint" })` (SecretAccess + tenant AuditLog). If that write fails, or the key is shorter or unreadable, `keyHint` is `null`. Without a viewer (stats, smokes) no key is opened and every hint is `null`. Both routes now send `no-store` |

- **Screen** (`providers-panel.tsx`): "Saved key ends …WXYZ. Leave empty to keep it." when there is a hint, otherwise "A key is saved. Leave empty to keep it." (`savedKeyHelp`).
- **Decision on noise (as asked):** the contract lists the hint under "Allowed exceptions, **each audited as REVEAL**", and §3.5 says REVEAL is "one row each" in the AuditLog and the access log. So every hint shown is audited; no de-duplication or summary was added. The noise is bounded instead: hints are produced only for the Providers settings endpoint (one GET per page open, one PUT per save), at most one row pair per configured long key (so at most 4 SecretAccess + 4 AuditLog rows per open), and nothing for dashboards. If the owner finds the AuditLog too busy, the alternatives are (a) `auditLog: false` for reason `hint` (SecretAccess only, a contract change) or (b) dropping hints entirely (always allowed by the contract). Neither was done.
- Access to the Providers page is unchanged (Voice bots = Manage).

## Audit behaviour summary

All reveals call `recordSecretReveal` from `secret-access.ts` with the default `auditLog: true`: one `SecretAccess` row (action `REVEAL`, principal kind `user`, principal id = the actor) and one tenant `AuditLog` row (action `REVEAL`, entity type `CREDENTIAL`, entity id `credref:<location>:<rowId>`, metadata `{ purpose, field, reason }`). Field names only, never values (tested). Reasons used: `create` and `rotate` (one-time displays), `reveal` (the new endpoints), `hint` (voice keys). Every display is fail-closed: no row, no value.

## Files changed

| File | Change |
|---|---|
| `src/lib/server/inbound-webhooks.ts` | `inboundSettingsForBrowser`; `getInboundWebhookSettingsForTenant` returns flags only and no longer creates; `rotateInboundWebhookSecret` creates or rotates with REVEAL `create`/`rotate` and stores `secretChangedAt`; new `revealInboundWebhookSecret`; `sendTestInboundWebhookPayload` no longer creates. `ensureInboundWebhookSetting` removed |
| `src/app/api/integrations/inbound/settings/route.ts`, `.../rotate/route.ts`, `.../test/route.ts` | `no-store`, audit-failure and missing-secret messages |
| `src/app/api/integrations/inbound/settings/reveal/route.ts` (new) | Audited Reveal |
| `src/lib/server/communications.ts` | `toAdminProvider` returns `webhookConfigured`/`webhookUrlMasked`; `PROVIDER_WEBHOOK_TOKEN_MASK`; create returns `webhookUrl` once (REVEAL `create`); rotate returns it once (REVEAL `rotate`, fail closed); new `revealCommunicationProviderWebhookUrlForTenant` |
| `src/app/api/communications/providers/route.ts`, `.../[id]/webhook-token/route.ts` | `no-store`, audit-failure message |
| `src/app/api/communications/providers/[id]/webhook-token/reveal/route.ts` (new) | Audited reveal |
| `src/lib/server/voice-providers.ts` | `KEY_HINT_MIN_LENGTH = 16`, audited `keyHint`, optional `viewer` on `getVoiceProviderSettings` / `saveVoiceProviderSettings` |
| `src/app/api/voice-bots/providers/route.ts` | Passes the user as viewer; `no-store` |
| `src/app/dashboard/settings/integrations/revealed-secret.tsx` (new) | `SECRET_MASK`, `useHideSecretOnLeave`, `RevealedSecretValue` (the telephony behaviour, shared) |
| `src/app/dashboard/settings/integrations/section-lead-capture.tsx` | `InboundSigningSecret` block |
| `src/app/dashboard/settings/integrations/section-messaging.tsx` | `ProviderDeliveryWebhook` row |
| `src/app/dashboard/settings/integrations/use-integrations-settings.tsx` | Inbound create/rotate returns the secret to the block; new `handleRevealInboundSecret`; `shownProviderWebhook` state; provider save strips `webhookUrl` into it. Telephony handlers untouched |
| `src/app/dashboard/settings/integrations/integrations-shared.tsx` | `InboundWebhookSettings` and `CommunicationProvider` types |
| `src/components/voice-bots/providers-panel.tsx`, `types.ts` | `savedKeyHelp`, comment |
| `scripts/voice-bots-smoke.ts` | Passes a viewer for the hint check and asserts no hint without one (not run: needs a database) |
| `docs/VOICE_BOT_SETUP.md` | Key hint wording (16 characters, audited) |
| Tests | New: `tests/inbound-webhook-secret-view.test.ts` (18), `tests/communications-provider-webhook-reveal.test.ts` (20), `tests/voice-provider-key-hint.test.ts` (9). Updated: `tests/inbound-webhook-secrets-at-rest.test.ts` (read no longer creates; create shows once), `tests/communications-provider-webhook.test.ts` (list masked; create REVEAL) |

## Verification (13 Dec 2026, Node 24, no database)

- New tests: `inbound-webhook-secret-view` 18/18, `communications-provider-webhook-reveal` 20/20, `voice-provider-key-hint` 9/9. They prove: GET/list/ordinary-save answers contain no secret, token or `"v1:`/`"v2:` ciphertext; one-time displays carry REVEAL `create`/`rotate`; reveals are admin-only (rep / non-admin 403 with no audit), module-gated (inbound), rate-limited (429 + Retry-After, no audit), audited before answering, fail closed (500 without the value), 404/409 cases; hints only ≥16 characters, last 4, audited per key, none without a viewer or when the audit fails; the screens render the mask, Reveal, Create/Rotate/New URL and the one-time note, and never a value.
- Updated tests and neighbours (`inbound-webhooks`, `inbound-webhook-secrets-at-rest`, `data-platform-module-gate`, `communications-provider-webhook`, `communications`, `provider-secrets-at-rest`, `connector-health`, `communications-smtp-guard`): all pass.
- `npx tsc --noEmit`: exit 0.
- `eslint` on every changed file: exit 0, no output.
- `npm run lint:crm`: exit 0.
- Full `npx vitest run`: **390 files passed, 4847 tests passed, 0 failed** (93.9 s). The backup shell-stub tests did not time out in this run.
- Not run: smokes (need a database), build, browser, Docker, remote CI.

## Owner browser checks to add

1. **Lead capture secret hidden.** Settings › Integrations › Lead capture. DevTools › Network › `/api/integrations/inbound/settings` shows `configured`/`lastChangedAt`, never a secret. The box shows `••••••••`.
2. **Create (new workspace).** With no secret yet the block says "No secret created yet" and offers **Create secret**. Create shows the secret once with Copy and the "won't see it again" note. Audit shows `REVEAL` (`CREDENTIAL`, purpose `inbound_webhook.secret`, reason `create`).
3. **Rotate.** Rotate secret shows the new one once; leave the tab and come back, or reload: it is gone. Audit shows `UPDATE INBOUND_WEBHOOK_SECRET` and `REVEAL` reason `rotate`. A lead signed with the old secret still works for 24 hours.
4. **Reveal.** Press Reveal and confirm: the secret shows with Copy/Hide; Audit shows `REVEAL` reason `reveal`. Press it 6 times in a minute: the 6th says "Too many reveals" (needs Redis). As a user with Integrations below Full, `POST /api/integrations/inbound/settings/reveal` answers 403.
5. **Test payload console** still succeeds with a saved secret; a test lead signed by the console verifies.
6. **Messaging connector URL masked.** Settings › Integrations › Email, SMS & WhatsApp: each connector shows `.../provider/<id>/********`; `/api/communications/providers` contains no 64-hex token.
7. **New connector.** Save a new connector: its row shows the full URL once with Copy and the note; Audit `REVEAL` reason `create`. Edit and save it again: no URL, no REVEAL.
8. **New URL and Reveal.** New URL shows the new URL once (REVEAL `rotate`); the old URL stops working. Reveal shows the current URL (REVEAL `reveal`); Copy puts it on the clipboard; paste it into the provider and send a delivery event. A non-admin gets 403 from the reveal endpoint.
9. **Voice keys.** Voice bots › Providers: a key of 16+ characters reads "Saved key ends …XXXX", a shorter one "A key is saved". Audit shows one `REVEAL` (purpose `voice_provider.key`, field `<provider>Key`, reason `hint`) per hinted key per page open. Voice bots › Overview writes none.

## Not done or out of scope

- **No `lastChangedAt` for the connector webhook token**: `CommunicationProviderConfig` has no column for it and migrations were out of scope. The list carries `webhookConfigured` and the masked URL only.
- **No `credentialVersion`** in these answers (arrives with `comm_connections`, per the contract).
- **Rate limit without Redis** allows every request (the shared limiter's behaviour, same as telephony).
- **Hint noise** is audited per the contract text; see the decision above.
- **The telephony call-update URL and routing lookup URL** still carry their token in GET (already listed as out of scope in the telephony report).
- **Historical records** that describe the old behaviour were left as written: [B11_INBOUND_HMAC_CONTRACT.md](../B11_INBOUND_HMAC_CONTRACT.md) line 44 ("admin-visible plaintext"), `docs/phase-a/a4-messaging.md` and `docs/phase-a/OWNER_SUMMARY.md` line 79. `docs/VPS_DEPLOYMENT.md` line 358 ("a per-connector URL shown in Settings › Integrations") is still true and was not edited.
- **For the coordinator:** merge this into PROGRESS, AGENT_HANDOFF and TRACEABILITY (G5 §3.6 rule 1 now closed for inbound, comm provider URL and voice hints: implemented and unit/route-tested; not normal-dev-applied, not deployed, not production-activated). Existing admins who used to copy the inbound secret or connector URL from the page now use Reveal; worth one line in release notes.

## Review fix round (13 Dec 2026, independent G5 security review)

### IMPORTANT 3: masked secret bags written back as `********`

**The bug.** Lists mask each saved secret key as `"********"`. The messaging connector upsert sealed `input.secretConfig` as given (only `{}` meant keep). The screen loaded the masked object into the form (channel switch, and again after every save). So "save, toggle Enabled, save again" replaced the real SMTP password or token with the literal `********`. AI settings dropped `********` entries, but any other change replaced the whole bag, so the keys that were not re-typed were lost.

**The fix.** The same kept-value merge now applies to both bags.
- **Server helper:** `src/lib/server/secret-bag-merge.ts` provides `mergeSecretBag` and `SecretBagKeptError`. The client-safe `src/lib/secret-bag.ts` provides `SECRET_BAG_KEPT` and `secretBagChanges`.
- **Merge rule.** The input is merged into the opened stored bag key by key:
  - a key that is absent or set to `"********"` keeps the stored value;
  - `null` removes the key;
  - any other value is new or replaced, and is sealed;
  - a `"********"` with no stored value behind it is refused, and nothing is written;
  - an unreadable stored bag can be replaced but not kept (`SECRET_KEPT_UNREADABLE`).
- **"No change" path.** `{}`, or a bag that is entirely `********`, changes nothing. An explicit "replace the bag?" flag decides the SQL (`$12` for connectors, `$15` for AI), so the stored bag is not re-sealed when nothing changed. That flag also lets an admin remove every key, which `{}`-means-keep could not do. `CREDENTIAL_CHANGED` now names only the keys that really changed.
- **Messaging connectors:**
  - `upsertCommunicationProviderForTenant` looks up the stored bag by `(tenantId, channel, name)` before it saves, and seals under that row's id.
  - `PUT /api/communications/providers` answers 400 with the key name, never a value, for `SECRET_KEPT_MISSING` and `SECRET_KEPT_UNREADABLE`.
  - The screen sends `secretBagChanges(secretConfig)`: only the keys that were typed or changed, or `{}`.
  - The Secret Config JSON box gained the note "Saved values show as ******** and are kept when you save. Type a new value to replace one, or set a key to null to remove it."
- **AI settings:**
  - `upsertAiProviderSettingsForTenant` uses the same merge, where `""` means keep (the screen's "Leave blank to keep existing").
  - `PATCH /api/ai/settings` answers 400 for the same two errors.
  - The AI screen already sent only `{apiKey}` or `{}` and is unchanged.
- **Behaviour change to note:** removing a key from the JSON text no longer deletes it, because an absent key means keep. Set the key to `null` to remove it.

### MINOR: rate-limit the rotate routes

- `POST /api/integrations/inbound/settings/rotate`: 5 a minute per user (`inbound-secret-rotate:<userId>`), checked after the access check. When exceeded it answers 429 with Retry-After and changes nothing.
- `POST /api/communications/providers/[id]/webhook-token` ("New URL"): 5 a minute per user (`comm-provider-webhook-rotate:<userId>`). Same behaviour.

### Files changed in this round

| File | Change |
|---|---|
| `src/lib/server/secret-bag-merge.ts` (new) | `mergeSecretBag`, `SecretBagKeptError` |
| `src/lib/secret-bag.ts` (new) | `SECRET_BAG_KEPT`, `secretBagChanges` (client-safe) |
| `src/lib/server/communications.ts` | Stored-bag lookup, merge, replace flag `$12`, changed keys only. The other agent's `redactForLog` wrappers are kept |
| `src/lib/server/ai-assistant.ts` | Merge, replace flag `$15`, changed keys only |
| `src/app/api/communications/providers/route.ts`, `src/app/api/ai/settings/route.ts` | 400 for the kept-value errors |
| `src/app/api/integrations/inbound/settings/rotate/route.ts`, `src/app/api/communications/providers/[id]/webhook-token/route.ts` | Rate limit |
| `src/app/dashboard/settings/integrations/use-integrations-settings.tsx`, `section-messaging.tsx` | Send only changed keys; help note |
| `tests/secret-bag-kept-values.test.ts` (new, 15) | Helper rules. Connector: a masked round trip keeps every value; save / toggle Enabled / save keeps the secrets; the screen's payload changes one key and keeps the others; a full masked bag plus `null` removes only that key; a masked key with nothing stored is refused for both existing and new connectors, with nothing written; the marker is never stored. AI: GET masks and sending it back (or toggling) keeps every value; changing one key keeps the other; a masked key with nothing stored is refused. No response contains a stored value or ciphertext |
| `tests/inbound-webhook-secret-view.test.ts`, `tests/communications-provider-webhook-reveal.test.ts` | +1 each: the rotate route is rate limited (429 with Retry-After, nothing changes, no REVEAL) |
| `tests/provider-secrets-at-rest.test.ts` | Accounts for the stored-bag lookup call and asserts the replace flag |

### Verification (Node 24, no database)

- Targeted run, 14 files (the new and updated tests plus `inbound-webhooks`, `inbound-webhook-secrets-at-rest`, `data-platform-module-gate`, `communications-provider-webhook(-route)`, `communications`, `provider-secrets-at-rest`, `connector-health`, `communications-smtp-guard`, `ai-assistant`): **14 files, 263 tests, all passed.**
- `npx tsc --noEmit`: exit 0. `eslint` on the changed files: exit 0. `npm run lint:crm` (now `eslint src tests scripts apps/communications packages/communication-contracts`): exit 0.
- Full `npx vitest run`: **405 files, 401 passed and 4 failed; 4994 tests, 4985 passed and 9 failed.** All 9 failures are outside this work. They fail the same way when those 4 files run alone, and none of the 4 files imports a module changed here:
  - `tests/secret-keyring.test.ts`, 4 tests: the canary mock receives `undefined` ids from `src/lib/server/secret-key-check.ts:58`, which the G5 core agent is editing;
  - `tests/telephony-settings-crud.test.ts`, 2 tests: they expect the plaintext webhook secret but get a `v1:` value;
  - `tests/telephony-settings-validation.test.ts`, 1 test;
  - `tests/telephony-test-tools.test.ts`, 2 tests.

  The telephony agent is editing `telephony-settings.ts` and the other telephony files now. Left for those agents.
- `scripts/system-activity-smoke.ts` (AI key save) is compatible but was not run (no database).

### Owner browser checks to add (this round)

10. **Connector secrets survive a re-save.** Open an SMTP connector with a saved password. The Secret Config JSON shows `"password": "********"`. Save without changes, toggle Enabled, save again, then send a test email: it still authenticates. DevTools › Network: the PUT body's `secretConfig` is `{}`.
11. **Change one key.** Replace only `password` with a new value and save. The username still works, and Audit shows `CREDENTIAL_CHANGED` naming only `password`. Set a key to `null` and save: that key is removed.
12. **Refused marker.** Type `"apiKey": "********"` for a key that was never saved: the save is refused with a message naming `apiKey`, and nothing changes.
13. **AI key.** Settings › Messaging › AI assistant: change the model only and save; the AI test still works with the saved key.
14. **Rotate rate limits** (need Redis). Rotate the lead-capture secret, or press New URL on a connector, 6 times within a minute: the 6th is refused with "Too many ...".

# CRM phone number standard and rollout

Status: implemented (final design, phase A section A9). Deployment requires migrations 0148 and 0149 and the post-migration normaliser `0149-phone-v2`, together, in deploy 1. The VPS has not been updated by this work.

## Agreed behavior

- **Storage is E.164 everywhere**: `+919876543210`, no separators. The same value is stored, returned by the CRM API (`/api/v1/*`, record create responses), written to exports and sent to webhooks by default. Lead phone, user phone, custom Phone fields (`CustomFieldValue.valueString`) and `Case.requesterPhone` all use it.
- **Two export-only parts.** `Lead` and `User` also have `phoneCountryCode` (digits, `91`) and `phoneNational` (national significant number, `9876543210`). The app writes `phone`, `phoneCountryCode` and `phoneNational` together from one `phoneColumns()` call. They exist only for exports (columns "Phone Country Code" and "Phone National Number" next to every exported phone) and are never shown in the UI, forms, filters, audit/history diffs or any API response (`stripPhoneParts()` removes them). Custom Phone fields and case requester phones get their parts computed at export time.
- **Workspace display format.** Settings -> Workspace -> Phone display format (`TenantConfig.featureFlags.generalSettings.phoneDisplayFormat`): `DASHED` (default, `+91-9876543210`), `E164`, or `DIGITS`. It changes only how phones are shown on screen (`PhoneText` / `displayPhone`) and in tokens with no format of their own; `tel:` and WhatsApp links always use E.164.
- Enter a lead phone through a searchable country/calling-code dropdown and a separate national-number input. India (+91) is initially selected through the workspace default (Settings -> Workspace -> Default phone country).
- Accept existing compact international, formatted, `00` international-prefix, dashed (`+91-9876543210`) and valid local-number inputs. Interpret local numbers using the workspace default country.
- The default includes the country/region, rather than only the calling code, because several countries share a calling code. Changing the setting affects subsequent input; it does not reinterpret already saved international numbers.
- Reject a new invalid phone through the UI, APIs, public forms, automations, imports and custom Phone fields. An import reports affected rows and continues with valid rows. The phone remains optional wherever it was already optional.
- Automatically convert valid historic values during deployment. Retain invalid historic values, mark leads for review, and retain every lead when normalisation exposes existing duplicates. Never automatically merge leads.
- Telephony numbers (inbound, caller ID, agent phones and team numbers, custom connector too) are saved in E.164; a dialler that wants the 10-digit national number gets it through the token variant `{{lead.phone.national}}` (and `{{agent.phone.national}}`). See [TELEPHONY_CUSTOM_CONNECTOR.md](TELEPHONY_CUSTOM_CONNECTOR.md).
- Provider-specific output is configured on the connection or field mapping (see the token reference). Native Plivo always receives E.164.
- Admins can export the user list (Users export); it carries the same two extra phone columns.

## Parsing and identity

`src/lib/phone.ts` uses libphonenumber-js/max metadata for country-aware validation on the server. Do not introduce another ad-hoc digit-count or last-ten-digits parser. The shared parser supplies the full international identity through `phoneKey()` (E.164) and the parts through `phoneParts()` / `phoneColumns()`. The browser never loads `libphonenumber-js/max`: client code imports `@/lib/phone-client` (a static country table plus lazily loaded `/min`), and the server stays the authority. `tests/client-phone-bundle.test.ts` fails if a client file reaches `@/lib/phone` or `libphonenumber-js`.

Regenerating the country table (after upgrading `libphonenumber-js`):

```bash
npx tsx scripts/generate-phone-countries.ts   # rewrites src/lib/phone-countries.generated.ts
```

A test pins the table against `/max`, so a stale table fails the suite.

Examples under the Indian default:

| Input | Stored phone | Country code | National number |
|---|---|---|---|
| `9876543210` | `+919876543210` | `91` | `9876543210` |
| `09876543210` | `+919876543210` | `91` | `9876543210` |
| `919876543210` | `+919876543210` | `91` | `9876543210` |
| `+91 98765 43210` | `+919876543210` | `91` | `9876543210` |
| `+91-9876543210` | `+919876543210` | `91` | `9876543210` |
| `0091 98765 43210` | `+919876543210` | `91` | `9876543210` |
| `+1-2025550123` | `+12025550123` | `1` | `2025550123` |

A bare sequence that could represent a different country's number is not guessed from its first digits. Supply `+countrycode number` for an international destination. Country-specific trunk prefixes are handled by the library; significant zeros, such as Italian landline zeros, are preserved. Phone values are strings, including in JSON and spreadsheet columns. Extensions, vanity text, short codes, and arbitrary alphanumeric sender IDs are not lead phone numbers. Metadata validation establishes a plausible assigned number range, not whether a subscriber currently owns the number or can receive calls/WhatsApp.

### Database guard

Migration 0149 adds `Lead_phone_parts_consistent` and `User_phone_parts_consistent`: the parts are either both NULL or both set and exactly equal to `phone` (`phone = '+' || code || national`). A write that changes `phone` without its parts fails. Writers must always set the three columns together (`tenantPhoneColumns(tenantId, value)` in `@/lib/server/phone`) and set `phoneReviewReason = null` on a lead phone write. `scripts/phone-standardization-smoke.ts` proves the constraint on the real tables.

## Token reference (one scheme everywhere)

Shape: `{{<record>.<field>}}` for the value in the context's default format, and `{{<record>.<field>.<variant>}}` for an exact format. Spaces inside the braces are allowed (`{{ lead.phone.e164 }}`). Unknown tokens render empty and are listed as "unresolved" where a preview exists. Every builder shows this list through the `PhoneTokenHelp` component; names live in `src/lib/phone-token-names.ts` and values are built by `src/lib/server/phone-tokens.ts`.

| Variant suffix | Format key | Example (`+919876543210`) | UK example (`+442079460958`) |
|---|---|---|---|
| *(none)* | context default, see below | `+91-9876543210` | `+44-2079460958` |
| `.e164` | `E164` | `+919876543210` | `+442079460958` |
| `.dashed` | `DASHED` | `+91-9876543210` | `+44-2079460958` |
| `.digits` | `DIGITS` | `919876543210` | `442079460958` |
| `.national` | `NATIONAL` | `9876543210` | `2079460958` |
| `.countryCode` | `COUNTRY_CODE` | `+91` | `+44` |
| `.countryCodeDigits` | `COUNTRY_CODE_DIGITS` | `91` | `44` |
| `.nationalDial` | `NATIONAL_DIAL` | `09876543210` | `02079460958` |

`.countryCode` and `.countryCodeDigits` (and `.national`) are separate-field formats, not complete dialable destinations.

| Phone field | Base token | Where it exists |
|---|---|---|
| Lead phone | `{{lead.phone}}` | push, webhooks (as structured data), mappings, automations, click-to-call, message templates, voice bots |
| Lead custom Phone field `<key>` | `{{lead.<key>}}` | push, automations, message templates, voice bots |
| Opportunity custom Phone field `<key>` | `{{opportunity.<key>}}` | push, automations, voice bots |
| Record owner's phone | `{{owner.phone}}` | push, automations, click-to-call, message templates, voice bots |
| Agent placing the call | `{{agent.phone}}` | click-to-call |
| Caller ID (team-aware) | `{{callerId}}` | click-to-call (custom connector) |
| Message recipient (SMS/WhatsApp HTTP connector) | `{{recipient}}` | messaging connector |

**Context default (the token without a suffix).** A context with its own phone output format setting uses it: external push (`config.phoneFormat`), messaging connector (`config.phoneFormat`, default E164), click-to-call customer (`phoneFormat`) and agent (`agentPhoneFormat`), marketplace mapping (`phoneFormat`), automation webhook/app-action step (`phoneFormat`). Every other context (message and campaign templates, voice bots, automation message steps) uses the workspace display format. Outgoing webhook subscriptions default to E164 and also send a sibling `phoneFormats` object (`e164`, `dashed`, `digits`, `national`, `countryCode`, `countryCodeDigits`, `nationalDial`) next to each phone key.

**Backward-compatible aliases kept:**

| Context | Alias | Same as |
|---|---|---|
| External push | `{{lead.phoneE164}}` `{{lead.phoneDigits}}` `{{lead.phoneNational}}` `{{lead.phoneCountryCodeDigits}}` `{{lead.phoneNationalDial}}` | `.e164` `.digits` `.national` `.countryCodeDigits` `.nationalDial` |
| External push | `{{lead.phoneCountryCode}}` | `.countryCode` (`+91`, with the plus) |
| Click-to-call | `@leadPhone` `@LeadPhone` `@phoneNumber` | `{{lead.phone}}` (customer output format) |
| Click-to-call | `@agentPhone` | `{{agent.phone}}` (agent output format) |
| Click-to-call | `@AgentNumberWithoutCC` | `{{agent.phone.national}}` |
| Click-to-call | `@phone` `@phoneE164` `@phoneDigits` `@phoneNational` `@phoneCountryCode` `@phoneCountryCodeDigits` `@phoneNationalDial` | `{{lead.phone.dashed}}` `.e164` `.digits` `.national` `.countryCode` `.countryCodeDigits` `.nationalDial` |
| Messaging connector | `{{recipientE164}}` `{{recipientDigits}}` `{{recipientNational}}` `{{recipientCountryCode}}` `{{recipientCountryCodeDigits}}` | `{{recipient.e164}}` ... |
| Messaging connector | `{{phone}}` `{{phoneE164}}` `{{phoneDigits}}` `{{phoneNational}}` `{{phoneCountryCode}}` `{{phoneCountryCodeDigits}}` `{{phoneNationalDial}}` | `{{recipient.dashed}}` `.e164` ... |
| Message/campaign templates | `{{phone}}` | `{{lead.phone}}` (workspace display format) |
| Voice bots | `{{lead.phone}}` | unchanged name; workspace display format |
| Marketplace mapping | CRM field `phone` + format | unchanged; new CRM fields `phone.e164` ... `phone.nationalDial` |

**Escaping** is done by the shared renderer, never by the caller: URL uses `encodeURIComponent` (so `+` becomes `%2B`); a JSON body string uses JSON string escaping; headers lose control characters and CR/LF; form bodies use `encodeURIComponent`; plain text (SMS, voice) none; email HTML is HTML-escaped. Push templates, messaging body templates and webhook payloads are substituted on parsed JSON leaves, so they are JSON-safe by construction.

Settings locations: Integrations -> External System Push (phone format and preview), Integrations -> Phone system (customer and agent output choices), Integrations -> Plivo (always E164), Integrations -> Phone system custom connector (`{{callerId}}` and `{{agent.phone}}` tokens in all seven formats), Integrations -> Messaging (`config.phoneFormat`), Integrations -> Webhooks (format selector and preview, applied before signing), Marketplace -> Sync -> Field mappings, automation webhook/app-action step settings. Consent/suppression checks always use the full international identity before any output transformation.

## Coverage

- Core lead create/update, API-key APIs, combined lead + opportunity creation, marketplace APIs, inbound webhooks, and website submissions that use the CRM APIs.
- Both public and CRM placement forms, including their direct repository writes.
- CSV preview, background create imports, background update imports, and row-specific invalid-phone errors. Queued lead imports retain the default country captured at upload; resumed older jobs capture it once on their first run. A later settings change does not reinterpret rows in the same job.
- Automation lead/field updates; bot field mappings that use the lead repository.
- Agent user create/edit and My account profile; searchable country inputs and normalized persistence.
- Duplicate rules, duplicate scans, data-quality grouping, phone search, inbound caller/partner lookup, native inbound routing, external agent popups, and recent-call matching. International identity is never reduced to its last ten digits.
- Phone suppression, SMS/WhatsApp suppression, call compliance, bot stop lists, bot same-day/queued-call comparisons, and telephony event phone normalization.
- CRM API and default webhook outputs, exports using stored lead data, and replayed API snapshots.
- Saved exact-match phone conditions are normalized during rollout, including saved views/reports and automation configuration. Partial contains/starts-with values remain unchanged. New exact-match filters use the country/number control.

## Existing data and review

Migration `0148_phone_standardization.sql` adds `Lead.phoneReviewReason`, webhook/mapping format settings, and normalisation bookkeeping. Migration `0149_phone_e164_parts.sql` adds `phoneCountryCode`/`phoneNational` on `Lead` and `User`, the two consistency CHECK constraints, a `version` column on `PhoneNormalizationBackup` (primary key `tableName, recordId, columnName, version`), the E164 webhook default, and widens the `ExportRequest.moduleName` check for `USERS` and `AUDIT_LOGS`. `scripts/db-migrate-local.js` then invokes `scripts/normalize-phone-data.js` under its existing deployment advisory lock.

### Normaliser v2 (`0149-phone-v2`)

`0149-phone-v2` replaces `0148-phone-v1` (which stored the dashed form). It reads raw, dashed or E.164 values and stores E.164 plus the two parts on `Lead` and `User`; it also converts custom Phone field values, `Case.requesterPhone`, suppression addresses, call-log numbers, bot stop-list values and saved exact-match phone conditions again. Each version keeps its own before/after rows in `PhoneNormalizationBackup` (the `version` column), so a v1 backup is never overwritten by v2. Completion is recorded in `PhoneNormalizationState` (v1 is marked superseded). Valid values are converted, invalid leads are flagged for review, equal leads are kept (the lead duplicate trigger is off only inside the conversion), and nothing is merged.

Two modes:

| Mode | When | Behaviour |
|---|---|---|
| `single` | at most 200,000 phone rows (`NORMALIZE_SINGLE_TRANSACTION_LIMIT`) | one transaction, `ACCESS EXCLUSIVE` on the phone tables for the whole run; a failure rolls back everything |
| `batch` | more rows than the limit | pages of 1,000 rows per transaction; resumable and safe to re-run, each page is committed |

Set `PHONE_NORMALIZE_MODE=single` or `PHONE_NORMALIZE_MODE=batch` to override the automatic choice (any other value is an error). Both modes produce the same data; `scripts/phone-normalization-v2-smoke.ts` runs both against a real database.

Historic values covered: lead phones, user phones, custom Phone field values, case requester phones, phone/SMS/WhatsApp suppression addresses, call-log from/to numbers, bot stop-list phone values, and saved exact-match phone conditions. Existing suppression IDs are retained if equivalent addresses collide; matching ignores punctuation. Audit entries, transcripts, notes, and messages are historical records and are not rewritten.

Open **Settings -> Workspace -> Review invalid existing numbers** (`/dashboard/settings/workspace/phone-review`). The admin-only paginated list links to each affected lead. Saving a valid replacement or clearing an optional phone clears its review flag. Main lead tables and detail pages identify flagged values. Calling/messaging services reject unusable destinations.

Normalisation can reveal duplicate groups in the existing data-quality/duplicate review tools. Existing duplicate rules continue controlling future saves. Normalisation does not create or enable new duplicate rules and does not merge records.

## Deployment (deploy 1)

Phone work ships together with phase A: migrations 0148 and 0149 and the normaliser run in the same deploy, so production goes from raw values to E.164 in one pass. The only optional environment variable is `PHONE_NORMALIZE_MODE`. Install the updated lockfile dependencies, rebuild the image, and run migrations before starting the new web/worker code. This release changes the existing API `phone` value (E.164) and the default webhook value (E164): update consumers that assume another format, or select a format on their connector/subscription.

Requirements and cautions:

- **Stop both web AND worker while the migrations and the normaliser run.** Migration 0149 takes table locks and validates its CHECK constraints, and the normaliser locks the phone tables (single mode) or rewrites rows in pages (batch mode). A running worker would write phones with the old format while the data is being converted.
- **Take and verify a database backup first.** Use the full backup for rollback; the `PhoneNormalizationBackup` rows (per version) hold original values for targeted investigation only.
- **Time the normaliser on a restored copy of the production backup before the window.** Run `node scripts/db-migrate-local.js --upgrade` against the restored backup, note the duration and the `stats.mode` it chose, and size the maintenance window from that. If it chose `single` and the run is too long for the window, rerun the rehearsal with `PHONE_NORMALIZE_MODE=batch`.

For this VPS's source-build Compose deployment:

1. Take and verify a normal database backup with the existing VPS backup procedure; rehearse on a restored copy and record the time.
2. Pull the committed release into `/opt/unnatify-crm`.
3. Build the new web/worker image. The parser dependency and data task are included in the Docker image.
4. Use a maintenance window; stop web and worker while the migration/data conversion runs.
5. Run the existing migration command with `--upgrade`. It runs the phone data task automatically.
6. Start web/worker from the new image, wait for health checks, then verify the default-country setting, the display format and the review list.
7. Check representative imports, incoming caller matching, generic payload previews, a lead export (three phone columns) and SMS/WhatsApp test delivery in the provider's sandbox. Make consented real Plivo calls only as part of a separate live-provider check.

Commands for steps 2-6, after the backup:

```bash
cd /opt/unnatify-crm
git pull --ff-only origin main
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env build web worker
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env stop web worker
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env run --rm --no-deps web node scripts/db-migrate-local.js --upgrade
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env up -d --no-deps --wait web worker
docker compose -f deploy/vps/docker-compose.yml --env-file deploy/vps/.env ps
```

If migration fails, keep the failed release stopped, inspect the migration error, and correct it before retrying. Do not delete normalisation completion rows to force a second conversion on an established installation. Use the database backup for a full rollback.

## Verification

Automated checks: `tests/phone-standardization.test.ts`, `tests/lead-phone-parts.test.ts`, `tests/migration-0149-phone.test.ts`, `tests/export-phone-parts.test.ts`, `tests/custom-field-phone.test.ts`, `tests/client-phone-bundle.test.ts`, the token tests, and the existing user/profile, connector, caller-context, communication, API, webhook, marketplace, reporting and migration tests; plus `scripts/phone-standardization-smoke.ts` (storage, parts, exports, tokens, custom Phone fields and the CHECK constraints against a real database with temporary tenants) and `scripts/phone-normalization-v2-smoke.ts` (the normaliser in both modes). Build and TypeScript/lint checks cover the shared inputs and setting controls. Real-browser checks cover settings save, country search, lead submission, invalid API errors, the review list, mobile layout, and messaging format persistence. No production database or external calling/messaging provider is contacted by those checks.

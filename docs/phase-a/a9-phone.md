# Phase A — Section A9: Phone numbers stored as E.164, export-only parts, one set of phone merge tokens

> **Migration numbers renumbered on 2026-12-04.** The owner's `0148_phone_standardization.sql` came first, and A9 runs first. The numbers in this file are the final ones; the authoritative list is in `docs/PHASE_A_STOP_SHIP_PLAN.md` (Global constraints).


> **Amended after owner A9 decisions 1–5 (2026-12-04):** (1) machine-facing default E.164 — as planned. (2) `{{lead.phoneCountryCode}}` stays `+91` — as planned. (3) custom Phone fields refuse invalid values; on public and in-CRM forms the error is shown **by the question**, through A8's shared form validator (A8-1/A8-2), so the applicant fixes it (A9-5 wording, A9-16 alignment step). (4) **Changed:** a new admin-only **Users export** (new Task A9-18, +4 h); the partner export stays as it is. (5) automation message steps merge tokens — as planned. **Deploy:** the owner's phone work (0148 / `0148-phone-v1`) ships **together with phase A**, so production takes the one-pass raw → E.164 path. Effort +5 h in total (A9-18 4 h, A9-16 form-schema alignment 1 h).

> **Amended after owner decision "A9 runs first" (2026-12-04):** A9 is carried out **right after A3-1/A3-2** (transaction-safety helpers) and **before every other phase-A section**, and it ships in **deploy 1** together with the owner's phone work (0148). Every task below is written against the **current code**; the "before/after A2-5, A3-10, A4, A5-3, A6" variants are removed. The later sections' obligations are listed in "What later sections must do because A9 ran first" below. A9-18 no longer depends on A5-1/A2-11: it carries its own admin check and creates `src/lib/csv-safe.ts` with A2-11's interface (+1 h). The public-form per-question phone error arrives with A8-2; until then the public form keeps skipping an invalid custom Phone answer (today's behaviour).

> Plan only. Written 2026-12-04 against the owner's uncommitted phone-standardisation work (migration 0148, `src/lib/phone.ts`, `src/lib/server/phone.ts`, `scripts/normalize-phone-data.js`, `scripts/phone-standardization-smoke.ts`, `tests/phone-standardization.test.ts`, `phone-input.tsx`, `phone-format-select.tsx`, the phone review page). **Don't commit or push:** the owner commits himself. Searches use `/usr/bin/grep`.

## Section summary

| Task | What | Effort |
|---|---|---|
| A9-1 | `src/lib/phone.ts`: storage becomes E.164; new `phoneParts`/`phoneColumns`; `formatPhone` unchanged; server helpers `tenantPhoneColumns`, `getTenantPhoneSettings` (adds the workspace **display format**) | M (4 h) |
| A9-2 | Migration **0149**: `phoneCountryCode` + `phoneNational` on `Lead` and `User`, a consistency CHECK, a `version` column on `PhoneNormalizationBackup`, webhook default output E.164 | S (2 h) |
| A9-3 | Every **Lead** write path writes all three columns (create, update, import, forms, automations, merge/unmerge, anonymise); read/API output is E.164 | M (6 h) |
| A9-4 | Every **User** write path (invite/create, edit, My account, tenant/partner creation); SCIM has no phone (checked) | S (2 h) |
| A9-5 | Custom fields of type **PHONE** and `Case.requesterPhone` stored as E.164 | S (3 h) |
| A9-6 | Phone filters: equality values normalised at query time; the filter's phone input emits E.164 | S (2 h) |
| A9-7 | `scripts/normalize-phone-data.js` **`0149-phone-v2`**: DASHED → E.164, backfill parts, custom phone values, case phones, saved filters again, backups by version; batching above a size threshold | M (6 h) |
| A9-8 | Exports: "Phone Country Code" and "Phone National Number" next to every exported phone (lead export, custom-report export, custom PHONE fields; Users export in A9-18); never in the UI | M (4 h) |
| A9-9 | One shared token builder `src/lib/phone-tokens.ts` (names, variants, aliases, per-context escaping) | M (4 h) |
| A9-10 | Wire tokens into external push, outgoing webhooks, marketplace field mappings, automation webhook / app-action steps | M (5 h) |
| A9-11 | Click-to-call custom provider: `{{…}}` tokens in URL/headers/body with correct escaping; `@` tokens kept as aliases | S (3 h) |
| A9-12 | Messaging: HTTP connector `{{recipient.*}}`, message/campaign templates, automation message steps | M (4 h) |
| A9-13 | Voice-bot placeholders: `{{lead.phone.e164}}` etc., `owner.phone` | S (2 h) |
| A9-14 | Token help in every builder (one `PhoneTokenHelp` component) | S (3 h) |
| A9-15 | On-screen display: workspace "Phone display format" setting, `PhoneText` component, sweep of every place a phone is shown; `tel:` links use E.164 | M (5 h) |
| A9-16 | Browser bundle: no `libphonenumber-js/max` on the client; static country table + lazily loaded `/min` in `PhoneInput`; `lenientPhoneCheck`/`strictPhoneCheck` ready for A8's shared form validator; server stays `/max` and is the authority | M (5 h) |
| A9-17 | Smoke script extension, `docs/PHONE_NUMBER_STANDARD.md` update, full gate | S (3 h) |
| A9-18 | **Users export** for workspace admins (name, email, role, team, manager, status, last sign-in, created, phone + both parts, partner flag); its own admin check and `src/lib/csv-safe.ts` (A2-11's interface); Exports screen and Users screen; `ExportRequest` module check widened in 0149 (owner A9 decision 4) | S (5 h) |

**Total effort:** about **8.5–9.5 developer-days** (≈ 68 h; was 62 h before owner A9 decision 4 (+4 h), the A8 phone-check helpers (+1 h) and A9-18's own admin check and `csv-safe` helper now that A9 runs first (+1 h)).

**Migration:** `migrations/0149_phone_e164_parts.sql` only (A9-2; A9-18 adds the `ExportRequest` module check to it). The data change runs in `scripts/normalize-phone-data.js` (version `0149-phone-v2`), which `scripts/db-migrate-local.js` already calls after migrations.

**Order inside the section:** A9-1 → A9-2 → A9-3, A9-4, A9-5 → A9-7 → A9-6 → A9-8 → A9-18 → A9-16 → A9-15 → A9-9 → A9-10 … A9-14 → A9-17.

**Order against other sections (amended, A9 runs first):** A3-1 → A3-2 → **A9 (all tasks)** → every other section in the order of `docs/PHASE_A_STOP_SHIP_PLAN.md`. A9 uses A3-1's `bestEffort` only where it adds a side effect inside a transaction (it doesn't add any). The A9 changes ship in **deploy 1**, with the owner's 0148 phone work. Later tasks that edit the same functions must keep A9's behaviour; the exact list is in the next section.

**What customers notice:**
- Phones look the same on screen (the default display format is still `+91-9876543210`). An admin can pick another display format in Settings → Workspace.
- The API (`/api/v1/*`, record create responses) and webhooks return phones as E.164 (`+919876543210`) unless the webhook/connector picks another format (owner A9 decision 1).
- Lead exports, custom-report exports and the new **Users export** have two extra columns after each phone: **Phone Country Code** (`91`) and **Phone National Number** (`9876543210`).
- Workspace admins can export the user list (Exports screen and Settings → Users).
- Every integration template, the click-to-call template, messaging connector templates, message templates and voice-bot lines accept the phone tokens in the table below; each builder lists them.
- The public form loads about 150 KB less JavaScript.
- A custom field of type Phone now refuses a value that isn't a phone number, like the main phone field (owner A9 decision 3). On a form the message appears under that question once A8-2/A8-3 are in; until then a public form skips the bad answer, as it does today.

### Token reference (one scheme everywhere)

**Shape:** `{{<record>.<field>}}` for the value in the context's default format, and `{{<record>.<field>.<variant>}}` for an exact format. Spaces inside the braces are allowed (`{{ lead.phone.e164 }}`). Unknown tokens render empty (as today) and are listed as "unresolved" where a preview exists.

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

| Phone field | Base token | Where it exists |
|---|---|---|
| Lead phone | `{{lead.phone}}` | push, webhooks (as structured data), mappings, automations, click-to-call, message templates, voice bots |
| Lead custom Phone field `<key>` | `{{lead.<key>}}` | push, automations, message templates, voice bots |
| Opportunity custom Phone field `<key>` | `{{opportunity.<key>}}` | push, automations, voice bots |
| Record owner's phone (`User.phone` of the lead/opportunity owner) | `{{owner.phone}}` | push, automations, click-to-call, message templates, voice bots |
| Agent placing the call (signed-in user, else default agent number) | `{{agent.phone}}` | click-to-call |
| Message recipient (SMS/WhatsApp HTTP connector) | `{{recipient}}` | messaging connector |

**Context default (the token without a suffix):**
- A context with its own *phone output format* setting uses that setting: external push (`config.phoneFormat`), messaging connector (`config.phoneFormat`, default E.164), click-to-call customer (`phoneFormat`) and agent (`agentPhoneFormat`), marketplace mapping (`phoneFormat`), automation webhook/app-action step (`phoneFormat`).
- Every other context (message templates, voice bots, automation message steps) uses the **workspace display format** (A9-15; default `DASHED`).

**Backward-compatible aliases kept (they exist in today's code):**

| Context | Alias | Same as |
|---|---|---|
| External push | `{{lead.phoneE164}}` `{{lead.phoneDigits}}` `{{lead.phoneNational}}` `{{lead.phoneCountryCodeDigits}}` `{{lead.phoneNationalDial}}` | `.e164` `.digits` `.national` `.countryCodeDigits` `.nationalDial` |
| External push | `{{lead.phoneCountryCode}}` | `.countryCode` (`+91`, with plus; see decision 2) |
| Click-to-call | `@leadPhone` `@LeadPhone` `@phoneNumber` | `{{lead.phone}}` (customer output format) |
| Click-to-call | `@agentPhone` | `{{agent.phone}}` (agent output format) |
| Click-to-call | `@AgentNumberWithoutCC` | `{{agent.phone.national}}` |
| Click-to-call | `@phone` `@phoneE164` `@phoneDigits` `@phoneNational` `@phoneCountryCode` `@phoneCountryCodeDigits` `@phoneNationalDial` | `{{lead.phone.dashed}}` `.e164` `.digits` `.national` `.countryCode` `.countryCodeDigits` `.nationalDial` |
| Messaging connector | `{{recipientE164}}` `{{recipientDigits}}` `{{recipientNational}}` `{{recipientCountryCode}}` `{{recipientCountryCodeDigits}}` | `{{recipient.e164}}` … |
| Messaging connector | `{{phone}}` `{{phoneE164}}` `{{phoneDigits}}` `{{phoneNational}}` `{{phoneCountryCode}}` `{{phoneCountryCodeDigits}}` `{{phoneNationalDial}}` | `{{recipient.dashed}}` `.e164` … (today they are spread from `phoneVariants`) |
| Message/campaign templates | `{{phone}}` | `{{lead.phone}}` (workspace display format; was the raw stored value) |
| Voice bots | `{{lead.phone}}` | unchanged name; now workspace display format instead of the raw stored value |
| Marketplace mapping | CRM field `phone` + format | unchanged; new CRM fields `phone.e164` … `phone.nationalDial` |

**Escaping (done by the shared renderer, never by the caller):** phone values only ever contain `+`, digits and `-`, so the one escape that changes anything is the URL one (`+` → `%2B`). The renderer still escapes per context so non-phone tokens in the same template are safe: URL → `encodeURIComponent`; JSON body string → JSON string escape (no surrounding quotes); header → control characters and CR/LF removed; form body → `encodeURIComponent`; plain text (SMS, voice) → none; email HTML → HTML escape. Push templates, messaging body templates and webhook payloads are substituted on *parsed* JSON leaves, so they are JSON-safe by construction.

**Webhook payloads have no template.** `WebhookSubscription` sends structured JSON. A9-10 keeps `phone` in the subscription's format and adds a sibling `phoneFormats` object (`{ e164, dashed, digits, national, countryCode, countryCodeDigits, nationalDial }`) next to each known phone key, so receivers can pick a format without a CRM change. Additive only.

---

## What later sections must do because A9 ran first

> **Added after owner decision "A9 runs first" (2026-12-04).** A9 lands right after A3-1/A3-2, so every later task that touches a phone, an export or a merge template edits code that A9 already changed. Each item names the A9 helper to call and what must not be undone. Two automatic guards back these items up:
> - the parts CHECK from migration 0149: a write that changes `phone` without its parts fails;
> - `tests/client-phone-bundle.test.ts` (A9-16): a client file that reaches `@/lib/phone` or `libphonenumber-js` fails.

**Rules for every later task**
- Write a lead or user phone only through `tenantPhoneColumns(tenantId, value, client?)` (`@/lib/server/phone`), or `phoneColumns(value, country)` (`@/lib/phone`) when the country is already known. Write all three columns together: `phone`, `"phoneCountryCode"`, `"phoneNational"`. Whenever a lead phone is written, also set `"phoneReviewReason" = null`.
- Never put `phoneCountryCode`/`phoneNational` in an API response, audit diff, history row, form, filter or column picker. `stripPhoneParts()` (`leads-postgres.ts`) removes them; `maskLead` already calls it.
- Compare phones with `phoneKey(value, country)` (E.164) or the digits index. Never compare raw text and never compare the last ten digits.
- Render `{{…}}` text with `renderTokens` / `escapeToken` (`@/lib/phone-token-names`) or the `renderTemplate` wrapper over it, and build phone tokens with `recordPhoneTokens` / `phoneTokenSet` (`@/lib/server/phone-tokens`). Don't add a new token map or call `phoneVariants` for tokens.
- On screen, show phones with `<PhoneText>` / `displayPhone`, and build links with `telHref` / `whatsAppHref` (`@/lib/phone-client`). Client code never imports `@/lib/phone`.

| Later task | What it must do because of A9 | What it must not undo |
|---|---|---|
| **A2-3** (public submit assigns in its transaction) | Keep computing `const phoneParts = await tenantPhoneColumns(tenantId, leadData.phone ?? leadData.Phone, client)` **before** the lead insert, and keep `phone`, `phoneCountryCode`, `phoneNational` in the `insertReturning("Lead", …)` object. The distribution and automation calls receive the inserted row; it already has the parts, which is harmless. | Going back to `tenantPhoneForStorage` for the lead insert. |
| **A2-5 / A2-6** (`writeFormSubmission`) | Replace A2-5's `const phone = text(leadData.phone) ?? text(leadData.Phone)` (`a2-forms.md:1239`) with `const phoneParts = await tenantPhoneColumns(tenantId, text(leadData.phone) ?? text(leadData.Phone) ?? null, client); const phone = phoneParts.phone;`. An invalid phone still throws `PhoneValidationError`, as today. The insert gets `phoneCountryCode: phoneParts.phoneCountryCode, phoneNational: phoneParts.phoneNational`. In the UPDATE branch use `if (phone && !text(existing?.phone)) Object.assign(updatePayload, phoneParts, { phoneReviewReason: null });`. Custom field values keep `saveCustomFieldValues(…, { skipInvalid: true })` until A8-2. | The parts on insert and update; clearing `phoneReviewReason`; E.164 output. A2-5's tests use `+919800000001`-style values, which already match. |
| **A2-9** (`publicFormView`) | Keep `config.defaultPhoneCountry` in the public view (A8-2 notes the same). | — |
| **A2-11** (CSV neutraliser) | `src/lib/csv-safe.ts` and `tests/csv-safe.test.ts` already exist (A9-18) with A2-11's interface and cases. A2-11's Step 1 "create" becomes "keep". Switch only the **other** writers: `crm.ts` custom-report `csvValue`, form submissions, payouts, partner invoices, marketplace diagnostics. | `exports.ts` `csvValue`'s neutralisation (A9-18). The phone-part columns A9-8 added to `exportCustomReportForTenant`. `+919876543210` must stay unquoted and unprefixed (A2-11's own test pins this). |
| **A3-3** (allowed fields, run time) | Check the allow-list against the fields the **step** asked to write, before `updateTable`'s A9 block adds the parts. `AUTOMATION_STEP_WRITABLE_FIELDS.Lead` must not contain `phoneCountryCode`/`phoneNational`. | `updateTable`'s first block: strip the parts from the incoming patch, spread `tenantPhoneColumns(tenantId, phone, client)`, set `phoneReviewReason: null`. |
| **A3-10a** (webhook step "wait for response") | `buildWebhookStepBody` (`a3-automations.md:3293-3297`) calls `formatPhonePayload(record, format, country, { withFormats: true })`. A9-10 added the fourth argument; keep it. | The step's DASHED fallback; the `phoneFormats` siblings. |
| **A3-10b** (webhook step "send in background") | Store the step's `phoneFormat` on the queued row, and have delivery format with it plus `{ withFormats: true }`. Subscription deliveries already use the subscription's format with `withFormats: true` (`webhook-outbox.ts:141`). | E.164 as the subscription fallback (owner A9 decision 1). |
| **A3-10c** (step settings UI) | Keep `PhoneFormatSelect` and add `<PhoneTokenHelp context="automation" />` next to it (A9-14 added it to today's dialog; move it with the controls). | — |
| **A4-1** (outbox lease, `outboxId` token) | Add `outboxId` to the token map in `replacePayloadTokens`. After A9-12 that map starts with `...message.phoneTokens` and is rendered by `renderTokens` through the `renderTemplate` wrapper. | `phoneTokens` first in the map; header templates rendered with `escape: "header"`. |
| **A4-3** (nodemailer) | The rewritten `sendMessage` keeps sending SMS/WhatsApp through `sendGenericHttp(provider, sender, message)` unchanged: A9-12 builds the recipient tokens and output format there. | The recipient-token block at the top of `sendGenericHttp`. |
| **A4-4** (unsubscribe link) | Add `unsubscribeUrl` to the same token map. In an HTML email body render it with `escapeToken(url, "html")`. | — |
| **A4-5** (provider webhook resolved from the outbox row) | When an event is matched by phone (an inbound reply or a delivery report without an outbox id), match on `phoneKey(from, country)` against the outbox `recipient`, which is E.164. | — |
| **A4-7** (one transaction per campaign recipient) | `leadTokens` is async after A9-12, with signature `leadTokens(tenantId, lead, extra, client?)`. Call `await leadTokens(tenantId, item.record, campaign.tokens ?? {}, client)` **inside** the per-recipient transaction (it replaces `a4-messaging.md:1845`), so the owner-phone lookup runs on the same client. | `{{phone}}` meaning the workspace display format (alias of `{{lead.phone}}`). |
| **A4-9 / A4-10** (recipient must be the record's own address) | For phone channels compare `phoneKey(input, country) === phoneKey(record.phone, country)`. The stored phone is E.164; a typed recipient may be in any format. | — |
| **A5-1** (export access rules) | Move `USERS` into `exportAccessDenial` next to `PARTNERS` and `AUDIT_LOGS`: admin yes, internal non-admin `"ADMIN_ONLY"`, partner `"PARTNER"`, no module entitlement. Then delete A9-18's `exportNeedsAdmin` / `ADMIN_ONLY_EXPORT_MODULES` and move its test cases into `tests/export-access.test.ts`. Keep the 403 wording, which A9-18 already uses. | The re-check in `processExportRequest`. |
| **A5-2** (sensitive fields from the file's columns) | Add `USERS: ["name", "email", "roleId", "teamId", "managerId", "status", "lastSignInAt", "createdAt", "phone", "isPartner"]` to `EXPORT_FIELD_KEYS`. The phone-part columns are not separate keys: they follow `phone`. A custom Phone field's two part columns follow that field's key. | `LEAD_EXPORT_FIELD_ALIASES` mapping `Phone Country Code` / `Phone National Number` to `phone`. |
| **A5-3** (patch-only lead update) | Replace `if (sanitized.phone !== undefined) patch.push(["phone", sanitized.phone \|\| null]);` (`a5-data-settings.md:567`) with the block below. Validation stays **before** the transaction. | The parts in `LEAD_COLUMNS`; `maskLead` → `stripPhoneParts`; clearing `phoneReviewReason`. |
| **A5-4** (patch-only opportunity update) | Opportunities have no phone column. Custom Phone fields still go through `saveCustomFieldValues`, which normalises them (A9-5); pass the values through unchanged. | — |
| **A5-5** (edit form sends only what changed) | Compare the phone with `initialData.phone` as stored (E.164; `PhoneInput` emits E.164 after A9-16). Don't reformat it before comparing. | — |
| **A6-2b** (`safeOutboundFetch`) | In click-to-call, pass the `url`, `headers` and `body` that A9-11's `merge` produced straight to `safeOutboundFetch`. They are already escaped; don't merge or encode them again. | — |
| **A6-3a** (header values encrypted; not returned to reps) | Decrypt each header value with `readStoredSecret` **before** `merge(header.value, "header")`. Redact the values in the returned `request.headers`. Change A9-11's assertion `result.request.headers["X-Agent"]` to the redacted value, and assert `"9000000001X-Evil: 1"` on the mocked `safeOutboundFetch` call instead. | Header escaping (`escape: "header"`). |
| **A7-3 / A7-6 / A7-7** (audit writers, automation writes, forms/imports audit) | Leave the parts out of audit diffs: add `"phoneCountryCode", "phoneNational"` to A7-6's `NOT_HISTORY` set (`a7-activity-history.md:1373`). Elsewhere, pass `stripPhoneParts(payload)` to the audit, as A9-3 does in `updateImportedRecord`. | `phoneReviewReason` stays out of history too (already in `NOT_HISTORY`). |
| **A7-9 / A7-12** (history builder, value formatter) | Show a lead phone (and custom Phone fields) through `displayPhone(value, phoneDisplayFormat)` / `<PhoneText>`. Old audit rows hold DASHED or raw values; `displayPhone` handles them and shows anything it can't parse as stored. | — |
| **A7-10 / A7-11** (feed and history APIs) | Never return the parts. | — |
| **A8-1** (shared form rules) | `src/lib/forms/form-schema.ts` must not import `@/lib/phone`. Import `PHONE_ERROR`, `CountryCode`, `PhoneAnswerCheck` and `lenientPhoneCheck` from `@/lib/phone-formats`. The signature is `checkFormValues(layout, values, { phoneCountry, checkPhone = lenientPhoneCheck })`. A custom field with `type === "PHONE"` counts as a phone answer. A8-1's tests that expect a cleaned phone pass `checkPhone: strictPhoneCheck` (`@/lib/server/phone`) and expect E.164 (`+919876543210`, not the DASHED value in `a8-truthful-forms-ui.md:628`). | — (the A9-16 guard test fails if `form-schema.ts` reaches `@/lib/phone`). |
| **A8-2** (server enforces the rules) | `validatedFormAnswers` passes `{ phoneCountry: await getTenantPhoneCountry(tenantId, client), checkPhone: strictPhoneCheck }`. The cleaned phone is E.164. The write path still calls `tenantPhoneColumns` on it (idempotent) to get the parts. Custom Phone answers are cleaned the same way, so an invalid one becomes a per-question 400 instead of being skipped (owner A9 decision 3). | — |
| **A8-3** (renderer uses the shared rules) | Show `fieldErrors[fieldId]` under a phone question. Keep `PhoneInput` (A9-16) and its lazy parser. Add no strict client-side phone check. | — |
| **A8-4** (duplicates by the workspace rules) | The phone fallback matches on E.164 (`phone = $n` with `phoneKey(value, country)`) or on the digits index `Lead_dup_phone_idx`. | — |

A5-3's phone block:
```ts
  if (sanitized.phone !== undefined) {
    const columns = await tenantPhoneColumns(user.tenantId, sanitized.phone);
    patch.push(["phone", columns.phone], ['"phoneCountryCode"', columns.phoneCountryCode], ['"phoneNational"', columns.phoneNational], ['"phoneReviewReason"', null]);
  }
```

---

## Findings (verified 2026-12-04 against the uncommitted code)

- **Storage today is DASHED.** `phoneForStorage` returns `+91-9876543210` (`src/lib/phone.ts:50-53`); `tenantPhoneForStorage` uses it (`src/lib/server/phone.ts:20-25`). Suppression, call log and stop-list values are already E.164 (`normalize-phone-data.js:163`, `communications.ts:373,612,785`, `telephony-webhook.ts:282`).
- **Reads re-format to DASHED.** `maskLead` (`leads-postgres.ts:178-180`), `create-records.ts:43`, `marketplace-events.ts:139` and the webhook default (`webhook-outbox.ts:141`) all output DASHED.
- **Lead phone writers:** `createLeadForTenant` (`leads-postgres.ts:528-545`; API v1, combined create, imports' create path and in-CRM forms go through it), `updateLeadForTenant` (`:653-668`), `updateImportedRecord` (`crm.ts:1673-1706`), import preview/processing (`crm.ts:1766,1948` convert first, then create/update), the public form's own insert/update (`forms-postgres.ts:600-660`), the automation `updateTable` (`automations-postgres.ts:289-307`), merge and unmerge (`dedupe-postgres.ts:448,503-512,573`), anonymise (`retention-postgres.ts:163`). No other `insert into "Lead"` in `src` (smoke scripts only).
- **User phone writers:** `PATCH /api/auth/me` (`auth/me/route.ts:32-34`), `createTenantScopedUser` / `updateTenantScopedUser` (`auth-admin-postgres.ts:428,454,474`), and two more `insertReturning("User", …)` (`auth-admin-postgres.ts:229,707`; tenant/partner bootstrap; check whether they pass `phone`). SCIM never reads or writes a phone (`/usr/bin/grep -rli phone src/app/api/scim` → nothing).
- **Other phone columns:** `Case.requesterPhone` (written unvalidated: `cases-postgres.ts:310`, `case-inbound-postgres.ts:224`, `automations-postgres.ts:754`), custom fields of type `PHONE` (`fields-editor.tsx:54`; stored as free text by `toStoredValue`, `custom-field-values-postgres.ts:36-59`), `VoiceBotNumber.number` (already `^\+\d{8,15}$`, `voice-bots.ts:417`), `VoiceBotCall.phone` (copied from `lead.phone`), `CommunicationOutbox.recipient` / `MarketingCampaignRecipient.recipient` (history; phone recipients already E.164 when queued). Telephony config numbers (`inboundNumber`, `defaultAgentNumber`, `outboundCallerId`, agent mappings) stay as typed in `IntegrationSetting.config` and are normalised on use (`plivo.ts:144-147`) — unchanged.
- **Exports:** only `LEADS` exports a phone (`exports.ts:405`). There is **no user export**; `PARTNERS` lists partner users without a phone (`exports.ts:575-590`). `ExportRequest."moduleName"` has a CHECK from migration 0017 (`base-schema.sql:797`) that lists only the original eight modules — **not `AUDIT_LOGS`**, which `exports.ts` accepts (added in 0081 "with no schema change"); on a real database an audit-log export request fails at insert. The unit test (`tests/exports-audit-logging.test.ts:84`) mocks the database, so it doesn't notice. A9-18 widens the CHECK for `USERS` and adds `AUDIT_LOGS` at the same time. The Exports screen has an unused `EXPORT_MODULE_OPTIONS` constant (`exports/page.tsx:76`) and no module picker; exports start from each module's own screen (`QueueExportButton`). Custom-report CSV export (`crm.ts:1409-1431`) can include `lead.phone` and telephony `fromNumber`/`toNumber` (`reporting-query.ts:130,143`).
- **Token systems today:** external push (`external-integrations-postgres.ts:274-279`, structured JSON substitution in `buildPushBody`), click-to-call `@Token` split/join with URL encoding only for the URL and no header or JSON escaping (`crm.ts:2323-2348`), messaging HTTP connector `{{…}}` via `renderTemplate` (`communications.ts:149-155,1028-1051`), campaign tokens (`marketing-communications.ts:84-97`), voice-bot placeholders limited to one dot level (`src/lib/voice-bot-placeholders.ts:6`), automation message steps send the builder text with **no** merge (`automations-postgres.ts:650-705`), app-action inputs resolve a full-string `{{path}}` (`automations-postgres.ts:881-887`).
- **Client bundle:** `phone-input.tsx:10`, `phone-format-select.tsx:5`, `workspace/page.tsx:4`, `contextual-forms-panel.tsx:15`, `public-form-renderer.tsx:5` import `@/lib/phone`, which imports `libphonenumber-js/max` (metadata 156,676 bytes, `node_modules/libphonenumber-js/metadata.max.json`; `/min` is 83,365 bytes).
- **Normaliser:** one transaction, `ACCESS EXCLUSIVE` on `Lead, User, CommunicationSuppression, TelephonyCallLog, VoiceBotStopList` for the whole run, one `update` per row (`normalize-phone-data.js:155-227`).

## Decisions made in this plan (not re-asked)

- **The two parts are real columns written by the app, protected by a CHECK.** Postgres can't run libphonenumber, so a generated column or view can't split `+1242…` correctly without a calling-code table. The app already parses every phone on write, so it writes `phone`, `phoneCountryCode`, `phoneNational` together from one `phoneColumns()` call. The CHECK (`phone = '+' || "phoneCountryCode" || "phoneNational"` whenever the parts are set) makes a stale pair impossible: a path that changes `phone` but forgets the parts fails loudly in tests instead of exporting wrong data. A completeness query (parts missing on a valid E.164 phone) runs in the smoke script and in the normaliser's stats.
- **Parts on `Lead` and `User` only** (the two entities with a primary phone; users appear in the Users export, A9-18). Custom Phone fields and case requester phones get their parts **computed at export time** from the stored E.164 (EAV rows have no place for extra columns, and cases have no phone export today).
- **Workspace display format** lives in `TenantConfig.featureFlags.generalSettings.phoneDisplayFormat` (no migration), choices `DASHED` (default), `E164`, `DIGITS` — complete, unambiguous numbers only. `NATIONAL`/`NATIONAL_DIAL` would hide the country of foreign leads.
- **Client:** a static country/calling-code table (≈ 4 KB, generated and pinned by a test against `/max`) plus `libphonenumber-js/min` loaded lazily inside `PhoneInput`. The browser never blocks a submit on its own parse; the server (`/max`) decides.

---

### Task A9-1: E.164 storage helpers and the workspace display format

**Why:** Owner decision 1: every stored phone is E.164; display formatting happens only on screen. Every later task needs one function that returns the stored value and its two parts together.

**Files:**
- Modify `src/lib/phone.ts` (`phoneForStorage` `:50-53`; add `phoneParts`, `phoneColumns`, `PHONE_DISPLAY_FORMATS`)
- Modify `src/lib/server/phone.ts` (add `tenantPhoneColumns`, `getTenantPhoneSettings`)
- Modify `src/lib/repositories/admin-modules-postgres.ts:300-345` and `src/lib/server/admin-modules.ts:26` (store/return `phoneDisplayFormat`)
- Modify `src/app/api/settings/phone/route.ts` (return `phoneDisplayFormat` too)
- Test: `tests/phone-standardization.test.ts` (update expectations), create `tests/phone-e164-storage.test.ts`

**Interfaces:**
- Consumes: `parsePhone`, `formatPhone`, `PhoneValidationError` (unchanged).
- Produces (in `@/lib/phone`):
  - `type PhoneColumns = { phone: string | null; phoneCountryCode: string | null; phoneNational: string | null }`
  - `phoneParts(value: unknown, country?: CountryCode): { phone: string; phoneCountryCode: string; phoneNational: string } | null` — throws `PhoneValidationError` for an invalid non-blank value; `null` for blank.
  - `phoneColumns(value, country?): PhoneColumns` — all-null for blank.
  - `phoneForStorage(value, country?)` now returns **E.164** (`"+919876543210"`).
  - `phonePartsOfStored(value: unknown): { phoneCountryCode: string; phoneNational: string } | null` — never throws; for exports of stored E.164 values (A9-8).
  - `PHONE_DISPLAY_FORMATS = ["DASHED", "E164", "DIGITS"] as const`, `type PhoneDisplayFormat`, `isPhoneDisplayFormat`.
- Produces (in `@/lib/server/phone`):
  - `tenantPhoneColumns(tenantId, value, client?): Promise<PhoneColumns>` (same validation as `tenantPhoneForStorage`)
  - `tenantPhoneForStorage` keeps its signature, returns E.164.
  - `getTenantPhoneSettings(tenantId, client?): Promise<{ defaultPhoneCountry: CountryCode; phoneDisplayFormat: PhoneDisplayFormat }>` (one query).
  - `GET /api/settings/phone` → `{ defaultPhoneCountry, phoneDisplayFormat }`.

- [ ] **Step 1: failing tests.**

  1. In `tests/phone-standardization.test.ts` change the storage expectations to E.164 (the parser is unchanged, so only the expected strings move):
```ts
  it.each(["9876543210", "09876543210", "+919876543210", "+91-9876543210", "+91 - 98765 43210", "0091 98765 43210", "919876543210", "'+91-9876543210"])("stores %s as E.164", input => {
    expect(phoneForStorage(input)).toBe("+919876543210");
    expect(phoneKey(input)).toBe("+919876543210");
  });
  it("uses regional rules, including significant Italian zeros and UK trunk prefixes", () => {
    expect(phoneForStorage("020 7946 0958", "GB")).toBe("+442079460958");
    expect(phoneForStorage("06 6982", "IT")).toBe("+39066982");
    expect(phoneForStorage("2025550123", "US")).toBe("+12025550123");
    expect(formatPhone("+44-2079460958", "NATIONAL_DIAL")).toBe("02079460958");
  });
```
  and in the `tenantPhoneForStorage` tests expect `"+12025550123"`, `"+919876543210"`, `"+442079460958"`, `"+919876543210"`.

  2. Create `tests/phone-e164-storage.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";
import { phoneColumns, phoneParts, phonePartsOfStored, PhoneValidationError, isPhoneDisplayFormat } from "@/lib/phone";
const db = vi.hoisted(() => ({ queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
import { getTenantPhoneSettings, tenantPhoneColumns } from "@/lib/server/phone";

// Phase A, A9-1 (owner decision 1 and 2): E.164 is stored; the calling code and the national
// significant number are stored beside it, and always agree with it.
describe("E.164 storage with parts", () => {
  beforeEach(() => db.queryOne.mockReset());

  it.each([
    ["9876543210", "IN", "+919876543210", "91", "9876543210"],
    ["020 7946 0958", "GB", "+442079460958", "44", "2079460958"],
    ["06 6982", "IT", "+39066982", "39", "066982"],
    ["+1 242 357 1234", "IN", "+12423571234", "1", "2423571234"],
  ] as const)("%s (%s) → %s", (input, country, e164, cc, national) => {
    expect(phoneParts(input, country)).toEqual({ phone: e164, phoneCountryCode: cc, phoneNational: national });
    const columns = phoneColumns(input, country);
    expect(`+${columns.phoneCountryCode}${columns.phoneNational}`).toBe(columns.phone);
  });

  it("blank is all-null; invalid throws", () => {
    expect(phoneColumns(" ")).toEqual({ phone: null, phoneCountryCode: null, phoneNational: null });
    expect(phoneColumns(null)).toEqual({ phone: null, phoneCountryCode: null, phoneNational: null });
    expect(() => phoneColumns("12")).toThrow(PhoneValidationError);
  });

  it("splits a stored value for exports without throwing", () => {
    expect(phonePartsOfStored("+919876543210")).toEqual({ phoneCountryCode: "91", phoneNational: "9876543210" });
    expect(phonePartsOfStored("+91-9876543210")).toEqual({ phoneCountryCode: "91", phoneNational: "9876543210" });
    expect(phonePartsOfStored("not a phone")).toBeNull();
    expect(phonePartsOfStored(null)).toBeNull();
  });

  it("only complete-number formats are display formats", () => {
    expect(["DASHED", "E164", "DIGITS"].every(isPhoneDisplayFormat)).toBe(true);
    expect(["NATIONAL", "COUNTRY_CODE", "NATIONAL_DIAL", "x"].some(isPhoneDisplayFormat)).toBe(false);
  });

  it("tenantPhoneColumns uses the workspace country for local numbers", async () => {
    db.queryOne.mockResolvedValueOnce({ country: "US" });
    expect(await tenantPhoneColumns("t-us", "2025550123")).toEqual({ phone: "+12025550123", phoneCountryCode: "1", phoneNational: "2025550123" });
    expect(await tenantPhoneColumns("t-us", "")).toEqual({ phone: null, phoneCountryCode: null, phoneNational: null });
  });

  it("reads country and display format in one query, with safe defaults", async () => {
    db.queryOne.mockResolvedValueOnce({ country: "GB", displayFormat: "E164" });
    expect(await getTenantPhoneSettings("t-1")).toEqual({ defaultPhoneCountry: "GB", phoneDisplayFormat: "E164" });
    db.queryOne.mockResolvedValueOnce({ country: null, displayFormat: "NATIONAL" });
    expect(await getTenantPhoneSettings("t-2")).toEqual({ defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" });
    expect(db.queryOne).toHaveBeenCalledTimes(2);
  });
});
```

- [ ] **Step 2: run, expected failure.** `npx vitest run tests/phone-standardization.test.ts tests/phone-e164-storage.test.ts` → the storage cases fail (`"+91-9876543210"` received); the new file fails to import `phoneColumns`, `phoneParts`, `phonePartsOfStored`, `isPhoneDisplayFormat`, `getTenantPhoneSettings`, `tenantPhoneColumns`.

- [ ] **Step 3: implementation.**

  1. `src/lib/phone.ts` — replace `phoneForStorage` (`:50-53`) and add below it:
```ts
export type PhoneColumns = { phone: string | null; phoneCountryCode: string | null; phoneNational: string | null };
const NO_PHONE: PhoneColumns = { phone: null, phoneCountryCode: null, phoneNational: null };

function isBlankPhone(value: unknown) {
  return value === null || value === undefined || (typeof value === "string" && !phoneInputText(value));
}

// The stored form (E.164) and its two parts. E.164 is "+" + calling code + national significant
// number by definition, so the three always agree (migration 0149's CHECK relies on that).
export function phoneParts(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY) {
  if (isBlankPhone(value)) return null;
  const parsed = parsePhone(value, country);
  return { phone: parsed.number as string, phoneCountryCode: String(parsed.countryCallingCode), phoneNational: String(parsed.nationalNumber) };
}

// Spread into every write of a phone column that has parts (Lead, User): all three or none.
export function phoneColumns(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY): PhoneColumns {
  return phoneParts(value, country) ?? NO_PHONE;
}

export function phoneForStorage(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY): string | null {
  return phoneParts(value, country)?.phone ?? null;
}

// Export-time split of an already stored value (custom Phone fields, case phones, legacy rows).
export function phonePartsOfStored(value: unknown) {
  if (typeof value !== "string" || !/^\s*'?(\+|00)/.test(value)) return null;
  try {
    const parts = phoneParts(value);
    return parts ? { phoneCountryCode: parts.phoneCountryCode, phoneNational: parts.phoneNational } : null;
  } catch { return null; }
}

// On-screen formats a workspace may choose: complete numbers only.
export const PHONE_DISPLAY_FORMATS = ["DASHED", "E164", "DIGITS"] as const;
export type PhoneDisplayFormat = typeof PHONE_DISPLAY_FORMATS[number];
export function isPhoneDisplayFormat(value: unknown): value is PhoneDisplayFormat {
  return typeof value === "string" && (PHONE_DISPLAY_FORMATS as readonly string[]).includes(value);
}
```
  Also change `phoneVariants` (`:73-80`) to keep its keys but build from one parse:
```ts
export function phoneVariants(value: unknown, country: CountryCode = DEFAULT_PHONE_COUNTRY) {
  const formats = Object.fromEntries(PHONE_FORMATS.map(format => [format, formatPhone(value, format, country)])) as Record<PhoneFormat, string>;
  return {
    phone: formats.DASHED, phoneE164: formats.E164, phoneDigits: formats.DIGITS, phoneNational: formats.NATIONAL,
    phoneCountryCode: formats.COUNTRY_CODE, phoneCountryCodeDigits: formats.COUNTRY_CODE_DIGITS, phoneNationalDial: formats.NATIONAL_DIAL,
  };
}
```
  (Behaviour unchanged; `tests/phone-standardization.test.ts` "supplies independent variants" still passes. A9-9 replaces callers with `phoneTokenSet`.)

  2. `src/lib/server/phone.ts` — add:
```ts
import { isPhoneDisplayFormat, phoneColumns, type PhoneColumns, type PhoneDisplayFormat } from "@/lib/phone";

export async function tenantPhoneColumns(tenantId: string | null, value: unknown, client?: Queryable): Promise<PhoneColumns> {
  if (value === null || value === undefined || value === "") return { phone: null, phoneCountryCode: null, phoneNational: null };
  if (typeof value !== "string" || !/^\+?[\d\s().-]+$/.test(phoneInputText(value))) throw new PhoneValidationError();
  return phoneColumns(value, await getPhoneInputCountry(tenantId, value, client));
}

export async function getTenantPhoneSettings(tenantId: string | null, client?: Queryable): Promise<{ defaultPhoneCountry: CountryCode; phoneDisplayFormat: PhoneDisplayFormat }> {
  if (!tenantId) return { defaultPhoneCountry: "IN", phoneDisplayFormat: "DASHED" };
  const row = await queryOne<{ country: unknown; displayFormat: unknown }>(
    `select "featureFlags"->'generalSettings'->>'defaultPhoneCountry' as country,
            "featureFlags"->'generalSettings'->>'phoneDisplayFormat' as "displayFormat"
       from "TenantConfig" where "tenantId" = $1 limit 1`,
    [tenantId], client,
  );
  return { defaultPhoneCountry: phoneCountry(row?.country), phoneDisplayFormat: isPhoneDisplayFormat(row?.displayFormat) ? row!.displayFormat as PhoneDisplayFormat : "DASHED" };
}
```
  and make `tenantPhoneForStorage` return `(await tenantPhoneColumns(tenantId, value, client)).phone`.

  3. `admin-modules-postgres.ts`: in the general-settings type (`:18`) add `phoneDisplayFormat: PhoneDisplayFormat`; in the getter (`:307`) `phoneDisplayFormat: isPhoneDisplayFormat(settings.phoneDisplayFormat) ? settings.phoneDisplayFormat : "DASHED"`; in the update (`:332-339`) refuse an invalid value with `new PhoneValidationError("Select a valid phone display format.")` and store `input.phoneDisplayFormat ?? previousGeneral.phoneDisplayFormat`. Mirror the type in `src/lib/server/admin-modules.ts:26`. (The route's admin-only check is A6-1's; nothing to add here.)

  4. `src/app/api/settings/phone/route.ts`: `return NextResponse.json(await getTenantPhoneSettings(user.tenantId));`.

- [ ] **Step 4: run, expected pass.** Same command → all pass. Then `npx vitest run` — expected failures only in tests that pin DASHED storage (`tests/import-governance.test.ts`, `tests/click-to-call.test.ts`, `tests/plivo-connector.test.ts`, `tests/telephony-settings-crud.test.ts`, `tests/webhook-outbox.test.ts`; check each with `/usr/bin/grep -n '"+91-' tests/*.ts`). Update only the stored/returned values to E.164 there; leave expectations of **formatted outputs** (a webhook with `phoneFormat: "DASHED"`, the click-to-call customer output) as they are.

- [ ] **Step 5: verify.** `npx tsc --noEmit -p .` clean. `/usr/bin/grep -rn "phoneForStorage(" src` — every caller now gets E.164; the two client callers (`phone-input.tsx:64`) are replaced in A9-16.

---

### Task A9-2: Migration 0149 — parts columns, consistency CHECK, versioned backups, webhook default

**Why:** Owner decision 2 needs two stored columns on `Lead` and `User`. The CHECK guarantees they never disagree with `phone`. The backup table's primary key `("tableName","recordId","columnName")` would drop the v2 backup of every row v1 already backed up (`on conflict do nothing`), so backups get a version.

**Files:** Create `migrations/0149_phone_e164_parts.sql`. Test: create `tests/migration-0149-phone.test.ts`.

**Interfaces:** Produces columns `Lead."phoneCountryCode"`, `Lead."phoneNational"`, `User."phoneCountryCode"`, `User."phoneNational"` (text, nullable); constraints `Lead_phone_parts_consistent`, `User_phone_parts_consistent`; `PhoneNormalizationBackup.version` (part of the primary key); `WebhookSubscription."phoneFormat"` default `'E164'` (owner A9 decision 1).

- [ ] **Step 1: failing test.** `tests/migration-0149-phone.test.ts`:
```ts
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Phase A, A9-2: text checks on the migration (the smoke script checks it against a real database).
const sql = readFileSync("migrations/0149_phone_e164_parts.sql", "utf8");

describe("migration 0149", () => {
  it("adds both parts to Lead and User", () => {
    for (const table of ["Lead", "User"]) {
      expect(sql).toMatch(new RegExp(`alter table "${table}"[^;]*add column if not exists "phoneCountryCode" text[^;]*add column if not exists "phoneNational" text`, "s"));
    }
  });
  it("adds consistency checks without a long full-table lock", () => {
    expect(sql).toMatch(/add constraint "Lead_phone_parts_consistent" check[\s\S]*not valid/);
    expect(sql).toMatch(/validate constraint "Lead_phone_parts_consistent"/);
    expect(sql).toMatch(/validate constraint "User_phone_parts_consistent"/);
  });
  it("versions the normalisation backups", () => {
    expect(sql).toMatch(/add column if not exists version text not null default '0148-phone-v1'/);
    expect(sql).toMatch(/primary key \("tableName", "recordId", "columnName", version\)/);
  });
  it("never rewrites phone values (the data task does that)", () => {
    expect(sql).not.toMatch(/update "(Lead|User)"/);
  });
});
```

- [ ] **Step 2: run, expected failure.** `npx vitest run tests/migration-0149-phone.test.ts` → `ENOENT … 0149_phone_e164_parts.sql`.

- [ ] **Step 3: implementation.** `migrations/0149_phone_e164_parts.sql`:
```sql
-- Phase A, A9-2 (owner decisions 1-2, 2026-12-03): phones are stored as E.164; the calling code
-- (digits, "91") and the national significant number ("9876543210") are stored beside the phone
-- of a lead and a user, for exports only. The app writes all three together (phoneColumns());
-- values are filled by scripts/normalize-phone-data.js (version 0149-phone-v2) after migrations.
alter table "Lead" add column if not exists "phoneCountryCode" text, add column if not exists "phoneNational" text;
alter table "User" add column if not exists "phoneCountryCode" text, add column if not exists "phoneNational" text;

-- Parts are either absent or exactly match the phone. A write that changes the phone but not its
-- parts fails instead of exporting stale parts. NOT VALID + VALIDATE: the scan doesn't block writes.
alter table "Lead" drop constraint if exists "Lead_phone_parts_consistent";
alter table "Lead" add constraint "Lead_phone_parts_consistent" check (
  ("phoneCountryCode" is null and "phoneNational" is null)
  or (phone = '+' || "phoneCountryCode" || "phoneNational" and "phoneCountryCode" ~ '^[1-9][0-9]{0,2}$' and "phoneNational" ~ '^[0-9]{2,17}$')
) not valid;
alter table "Lead" validate constraint "Lead_phone_parts_consistent";
alter table "User" drop constraint if exists "User_phone_parts_consistent";
alter table "User" add constraint "User_phone_parts_consistent" check (
  ("phoneCountryCode" is null and "phoneNational" is null)
  or (phone = '+' || "phoneCountryCode" || "phoneNational" and "phoneCountryCode" ~ '^[1-9][0-9]{0,2}$' and "phoneNational" ~ '^[0-9]{2,17}$')
) not valid;
alter table "User" validate constraint "User_phone_parts_consistent";

-- Each normalisation version keeps its own before/after row.
alter table "PhoneNormalizationBackup" add column if not exists version text not null default '0148-phone-v1';
alter table "PhoneNormalizationBackup" drop constraint if exists "PhoneNormalizationBackup_pkey";
alter table "PhoneNormalizationBackup" add primary key ("tableName", "recordId", "columnName", version);

-- Machine-facing default is the stored form (owner A9 decision 1). 0148 and 0149 ship in the same
-- deploy (deploy 1), so no admin has chosen DASHED yet; every existing row still has 0148's default.
alter table "WebhookSubscription" alter column "phoneFormat" set default 'E164';
update "WebhookSubscription" set "phoneFormat" = 'E164' where "phoneFormat" = 'DASHED';
```
  Check the backup primary-key name first: `/usr/bin/grep -n "PhoneNormalizationBackup" migrations/0148_phone_standardization.sql` shows an inline `primary key (…)`, which Postgres names `PhoneNormalizationBackup_pkey`.

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/migration-0149-phone.test.ts` → 4 passed. `npm run db:migrate:local` → `0149_phone_e164_parts.sql` applied (the v2 data task arrives in A9-7; until then the v1 task is already recorded and does nothing).

- [ ] **Step 5: verify.** In `psql` (local): `\d "Lead"` shows both columns and the constraint as valid; `insert … phone '+919876543210', "phoneCountryCode" '91', "phoneNational" '9876543211'` is refused with `Lead_phone_parts_consistent`. Re-run `npm run db:migrate:local` → no changes (idempotent).

---
### Task A9-3: Every Lead write keeps phone and parts together; Lead output is E.164

**Why:** With the CHECK from A9-2, a lead write that sets `phone` without the parts either fails (parts already set) or leaves the export columns empty (parts null). Each writer below must write the three columns from one `phoneColumns`/`tenantPhoneColumns` call. Reads must stop re-formatting to DASHED (owner A9 decision 1).

**Files:**
- Modify `src/lib/repositories/leads-postgres.ts`: `LEAD_COLUMNS` (`:54`), `maskLead` (`:175-182`), `createLeadForTenant` (`:528-545`), `updateLeadForTenant` (`:653-668`)
- Modify `src/lib/server/crm.ts`: `updateImportedRecord` (`:1673-1706`)
- Modify `src/lib/repositories/automations-postgres.ts`: `updateTable` (`:289-307`)
- Modify `src/lib/repositories/forms-postgres.ts`: public submit insert/update (`:600-660`)
- Modify `src/lib/repositories/dedupe-postgres.ts`: merge (`:448,503-512`) and unmerge (`:565-575`)
- Modify `src/lib/repositories/retention-postgres.ts:163`
- Modify `src/lib/server/create-records.ts:43`, `src/lib/server/marketplace-events.ts:139` (output E.164)
- Test: create `tests/lead-phone-parts.test.ts`; extend `scripts/phone-standardization-smoke.ts` (A9-17 lists the checks)

**Interfaces:**
- Consumes `tenantPhoneColumns`, `phoneColumns`, `phonePartsOfStored` (A9-1).
- Produces: `LEAD_COLUMNS` includes `"phoneCountryCode", "phoneNational"` so internal consumers (audit, webhooks, automations, push tokens) see them. `maskLead` **removes** both keys from every response (owner decision 2: never in the UI; API responses use the same function, so the API doesn't return them either — exports read them in SQL). New exported helper in `leads-postgres.ts`: `export function stripPhoneParts<T>(lead: T): T`.

- [ ] **Step 1: failing tests.** `tests/lead-phone-parts.test.ts` (same mocking style as `tests/leads-postgres.test.ts`; read its top 40 lines and copy its `vi.mock` block for `@/lib/db/query`, `@/lib/db/transaction`, audit, webhooks, automations and NBA):
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";
// … copy the vi.hoisted/vi.mock block from tests/leads-postgres.test.ts here …
const phone = vi.hoisted(() => ({ getPhoneInputCountry: vi.fn(async () => "IN"), getTenantPhoneCountry: vi.fn(async () => "IN") }));
vi.mock("@/lib/server/phone", async (original) => ({ ...(await original<any>()), ...phone }));
import { createLeadForTenant, updateLeadForTenant, stripPhoneParts } from "@/lib/repositories/leads-postgres";

const user = { id: "u-1", tenantId: "t-1", isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } } as any;
const writes = () => dbMocks.queryOne.mock.calls.filter(([sql]) => /insert into "Lead"|update "Lead"/.test(String(sql)));

describe("lead phone parts (A9-3)", () => {
  beforeEach(() => resetLeadMocks()); // the helper copied with the mock block

  it("create stores E.164 and both parts", async () => {
    await createLeadForTenant(user, { name: "Asha", phone: "098765 43210" });
    const [sql, values] = writes()[0];
    expect(String(sql)).toMatch(/"phoneCountryCode", "phoneNational"/);
    expect(values).toEqual(expect.arrayContaining(["+919876543210", "91", "9876543210"]));
  });

  it("update that changes the phone writes all three; clearing it nulls all three", async () => {
    await updateLeadForTenant(user, "lead-1", { phone: "+44 20 7946 0958" });
    expect(writes().at(-1)![1]).toEqual(expect.arrayContaining(["+442079460958", "44", "2079460958"]));
    await updateLeadForTenant(user, "lead-1", { phone: "" });
    const [sql, values] = writes().at(-1)!;
    expect(String(sql)).toMatch(/"phoneCountryCode" = \$\d+/);
    expect(values.filter((value: unknown) => value === null).length).toBeGreaterThanOrEqual(3);
  });

  it("an update without phone leaves the parts alone", async () => {
    await updateLeadForTenant(user, "lead-1", { company: "Acme" });
    expect(String(writes().at(-1)![0])).not.toMatch(/phoneCountryCode/);
  });

  it("responses never carry the parts and keep the stored E.164", () => {
    expect(stripPhoneParts({ id: "l", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" }))
      .toEqual({ id: "l", phone: "+919876543210" });
  });
});
```
  Note for the update-with-no-phone test: today's update SQL always sets `phone = $3` (to the existing value); the assertion only checks that the parts aren't written, because they are added only when `sanitized.phone !== undefined`. (A5-3 later makes the update patch-only; see "What later sections must do".)

  Add to `tests/automations-postgres*.test.ts` (whichever file tests `update_field` today; `/usr/bin/grep -ln "update_field" tests`) one case: an `update_field` step setting `phone` to `"9876543210"` executes `update "Lead" set "phone" = $1, "phoneCountryCode" = $2, "phoneNational" = $3, "phoneReviewReason" = $4 …` with `["+919876543210", "91", "9876543210", null, …]`.

  Add to the dedupe test file (`/usr/bin/grep -ln "mergeRecordsForTenant" tests`) one case: merging with `fieldChoices: { phone: "+12025550123" }` writes `phoneCountryCode = "1"`, `phoneNational = "2025550123"` on the survivor.

- [ ] **Step 2: run, expected failure.** `npx vitest run tests/lead-phone-parts.test.ts` plus the two extended files → the create/update SQL has no parts; `stripPhoneParts` is not exported; the automation and merge SQL have no parts.

- [ ] **Step 3: implementation.**

  1. `leads-postgres.ts`
     - `:54` → `const LEAD_COLUMNS = '"duplicateWarnings", "phoneReviewReason", "phoneCountryCode", "phoneNational", id, name, email, phone, company, source, status, score, tags, "createdBy", "createdAt", "updatedAt", "ownerId"';`
     - Replace `maskLead`'s phone block (`:178-180`):
```ts
export function stripPhoneParts<T extends Record<string, any>>(lead: T): T {
  if (!lead || typeof lead !== "object") return lead;
  const { phoneCountryCode: _cc, phoneNational: _national, ...rest } = lead;
  return rest as T;
}

function maskLead<T extends Record<string, any>>(user: TenantUser, lead: T): T {
  let visible = maskCustomFieldsForUser(user, "leads", maskFieldsForUser(user, "leads", lead));
  // Replayed idempotency snapshots can predate E.164 storage; never unmask a hidden field.
  if (visible.phone && !visible.phoneReviewReason) visible = { ...visible, phone: phoneKey(visible.phone) ?? visible.phone };
  // Owner decision 2: the parts exist for exports only.
  return stripPhoneParts(visible);
}
```
       (import `phoneKey` instead of `phoneForStorage` at `:1`).
     - `createLeadForTenant`: `const phone = await tenantPhoneColumns(user.tenantId, payload.phone, unit?.tx);` and the insert becomes
```ts
        `insert into "Lead" (id, name, email, phone, "phoneCountryCode", "phoneNational", company, source, status, "tenantId", "createdBy", "objectId", score, tags, "createdAt", "updatedAt")
         values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 0, $13, $14, $14)
         returning ${LEAD_COLUMNS}`,
        [id, payload.name, payload.email || null, phone.phone, phone.phoneCountryCode, phone.phoneNational, payload.company || null,
         payload.source || null, status, user.tenantId, user.id, objectId, [], now],
```
     - `updateLeadForTenant`: compute `const nextPhone = sanitized.phone !== undefined ? await tenantPhoneColumns(user.tenantId, sanitized.phone) : null;` and append to the SET list, only when `nextPhone`: `, "phoneCountryCode" = $N, "phoneNational" = $N+1, "phoneReviewReason" = null`; `phone = $3` gets `nextPhone ? nextPhone.phone : existing.phone`. Push the two values after the existing ones and renumber the tenant/id placeholders.
       (the validation must happen **before** the transaction starts, as it does today, so an invalid phone is refused without a lock.)

  2. `crm.ts` `updateImportedRecord` (`:1674`): replace the first line with
```ts
  if (module === "LEAD" && payload.phone !== undefined) {
    const columns = await tenantPhoneColumns(user.tenantId, payload.phone);
    payload = { ...payload, ...columns };
  }
```
     and add `"phoneCountryCode", "phoneNational"` to the LEAD `allowedFields` set (`:1678`). The audit `updatePayload` then lists the parts; strip them for the audit: `createAuditLog(…, stripPhoneParts(updatePayload))` (import from `leads-postgres`). The import **preview/processing** conversions at `:1766,1948` (`phoneForStorage`) now return E.164 automatically; the later create/update recomputes the parts, so nothing else changes there.

  3. `automations-postgres.ts` `updateTable` (`:290-292`):
```ts
  if (table === "Lead") {
    // The parts follow the phone; a step can never set them on their own.
    const { phoneCountryCode: _cc, phoneNational: _national, ...rest } = patch;
    patch = rest.phone !== undefined
      ? { ...rest, ...(await tenantPhoneColumns(tenantId, rest.phone, client)), phoneReviewReason: null }
      : rest;
  }
```
     (A3-3, which comes later, adds a writable-field allow-list without the parts; until then this is the only guard.) Key order matters for the test's expected SQL: `phone`, `phoneCountryCode`, `phoneNational`, `phoneReviewReason` — spreading `tenantPhoneColumns` after `rest` keeps `phone` in its original position, so write the test's expectation with `/"phone" = \$\d+.*"phoneCountryCode" = \$\d+/` if other keys precede it.

  4. `forms-postgres.ts` public submit.
     - Replace `leadData.phone = await tenantPhoneForStorage(tenantId, leadData.phone ?? leadData.Phone, client);` (`:603`) with `const phoneParts = await tenantPhoneColumns(tenantId, leadData.phone ?? leadData.Phone, client); leadData.phone = phoneParts.phone;`. In the insert (`insertReturning("Lead", {…})`, `:621-637`) add `phoneCountryCode: phoneParts.phoneCountryCode, phoneNational: phoneParts.phoneNational`. In the UPDATE branch (`:648-653`), when `updatePayload.phone !== undefined`, also set `updatePayload.phoneCountryCode` / `phoneNational` from `phoneParts`.
     - `phoneParts` is declared only when the form sent a phone; default it to `{ phone: null, phoneCountryCode: null, phoneNational: null }`.

  5. `dedupe-postgres.ts`
     - Merge, after `const finalChoices = …` (`:501`):
```ts
  // The parts follow whichever phone survives (A9-3); they are never chosen on their own.
  if (entityType === "LEAD") Object.assign(finalChoices, leadPhonePartsFor(finalChoices.phone));
```
       with, near `LEAD_MERGE_FIELDS`:
```ts
function leadPhonePartsFor(phone: unknown) {
  const parts = phonePartsOfStored(phone);
  return { phoneCountryCode: parts?.phoneCountryCode ?? null, phoneNational: parts?.phoneNational ?? null };
}
const LEAD_MERGE_WRITE_FIELDS = [...LEAD_MERGE_FIELDS, "phoneCountryCode", "phoneNational"];
```
       and use `LEAD_MERGE_WRITE_FIELDS` for the survivor `update` column list (keep `LEAD_MERGE_FIELDS` for what the merge screen offers, so the parts never show in the UI). `phonePartsOfStored` returns null for a legacy invalid phone flagged for review; nulls satisfy the CHECK.
     - Unmerge (`:565-575`): for `audit.entityType === "LEAD"`, write the same extended column list, with the parts taken from `leadPhonePartsFor(survivorBefore.phone)` (older snapshots don't have them).

  6. `retention-postgres.ts:163`: `phone = null, "phoneCountryCode" = null, "phoneNational" = null`.

  7. Output: `create-records.ts:43` → `return formatPhonePayload(stripPhoneParts(result), "E164", …)` (for the combined response, strip `result.lead`); `marketplace-events.ts:139` → `"E164"`. Webhooks are A9-10.

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/lead-phone-parts.test.ts tests/leads-postgres.test.ts` plus the automation and dedupe test files → pass. Then `npx vitest run` → only the DASHED-pinned expectations listed in A9-1 Step 4 may still need the E.164 update.

- [ ] **Step 5: verify.** `/usr/bin/grep -rnE '"Lead"[^;]*\bphone\b' src --include='*.ts'` and `/usr/bin/grep -rn 'phone' src/lib/repositories/forms-postgres.ts src/lib/repositories/dedupe-postgres.ts src/lib/repositories/retention-postgres.ts` — every place that writes `Lead.phone` is in the list above. Locally (dev server): create a lead in the UI with `98765 43210`, then `select phone, "phoneCountryCode", "phoneNational" from "Lead" order by "createdAt" desc limit 1` → `+919876543210 | 91 | 9876543210`; the lead page still shows `+91-9876543210` (A9-15 keeps the look); `GET /api/leads/<id>` has no `phoneCountryCode` key.

---

### Task A9-4: Every User write keeps phone and parts together

**Why:** Same rule as A9-3 for `User.phone` (agent phones; partner users).

**Files:** `src/app/api/auth/me/route.ts:32-34`; `src/lib/repositories/auth-admin-postgres.ts` (`createTenantScopedUser` `:428-454`, `updateTenantScopedUser` `:474`, and the two other `insertReturning("User", …)` at `:229` and `:707`); every `select … phone` that returns a user to the browser (`auth-admin-postgres.ts:454` returning list, `auth/me` returning list, the users list API). Test: create `tests/user-phone-parts.test.ts`.

**Interfaces:** Consumes `tenantPhoneColumns`. Produces: user rows written with all three columns; no response includes the parts (the `returning` lists name `phone` only, so nothing to strip as long as nobody adds `*`).

- [ ] **Step 1: failing test.** `tests/user-phone-parts.test.ts`:
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
const auth = vi.hoisted(() => ({ requireCurrentUser: vi.fn() }));
vi.mock("@/lib/server/auth", async (original) => ({ ...(await original<any>()), ...auth }));
vi.mock("@/lib/server/phone", async (original) => ({ ...(await original<any>()), getPhoneInputCountry: vi.fn(async () => "IN") }));
import { PATCH } from "@/app/api/auth/me/route";

// Phase A, A9-4: My account phone writes E.164 and its parts together.
describe("My account phone", () => {
  beforeEach(() => {
    db.queryOne.mockReset().mockImplementation(async (sql: string) => sql.includes("update \"User\"") ? { id: "u-1", name: "Asha", phone: "+919876543210" } : { name: "Asha", phone: null });
    auth.requireCurrentUser.mockReset().mockResolvedValue({ id: "u-1", tenantId: "t-1", name: "Asha" });
  });
  it("stores +91 9876543210 as E.164 with parts", async () => {
    const response = await PATCH(new Request("http://localhost/api/auth/me", { method: "PATCH", body: JSON.stringify({ phone: "98765 43210" }) }));
    expect(response.status).toBe(200);
    const update = db.queryOne.mock.calls.find(([sql]) => String(sql).includes('update "User"'))!;
    expect(String(update[0])).toContain('"phoneCountryCode" = $3, "phoneNational" = $4');
    expect(update[1]).toEqual(["Asha", "+919876543210", "91", "9876543210", "u-1"]);
    expect(await response.json()).not.toHaveProperty("phoneCountryCode");
  });
});
```
  Read `auth/me/route.ts` before writing the mock: it may use `withTransaction`/`queryOne` differently; adjust the mock to whatever it calls, keep the two assertions. Add one case each to the existing user-admin test (`/usr/bin/grep -ln "createTenantScopedUser\|updateTenantScopedUser" tests`): the insert row / patch contain `phoneCountryCode: "91", phoneNational: "9876543210"`; a patch with `phone: ""` sets all three to null.

- [ ] **Step 2: run, expected failure.** The SQL has no parts.

- [ ] **Step 3: implementation.**
  - `auth/me/route.ts:32-34`:
```ts
    const phone = Object.prototype.hasOwnProperty.call(body, "phone") ? await tenantPhoneColumns(user.tenantId, body.phone)
      : { phone: before?.phone ?? null, phoneCountryCode: before?.phoneCountryCode ?? null, phoneNational: before?.phoneNational ?? null };
    // … 'update "User" set name = $1, phone = $2, "phoneCountryCode" = $3, "phoneNational" = $4, "updatedAt" = now() where id = $5 returning id, name, phone',
    // [name, phone.phone, phone.phoneCountryCode, phone.phoneNational, user.id]
```
    (add the two columns to the `before` select.)
  - `createTenantScopedUser`: `const phone = input.phone === undefined ? { phone: null, phoneCountryCode: null, phoneNational: null } : await tenantPhoneColumns(tenantId, input.phone);` and spread `...phone` into `row`.
  - `updateTenantScopedUser`: `if (input.phone !== undefined) Object.assign(patch, await tenantPhoneColumns(tenantId, input.phone));`.
  - `:229` and `:707`: read both; if either passes a `phone`, route it through `tenantPhoneColumns` the same way. If neither does, nothing to change (write that in the Step 5 note).

- [ ] **Step 4: run, expected pass.**

- [ ] **Step 5: verify.** `/usr/bin/grep -rnE 'update "User"[^`]*phone|insertReturning\("User"' src` → every hit handled. SCIM: `/usr/bin/grep -rli phone src/app/api/scim src/lib/server/scim*.ts` → nothing (SCIM never sets a phone). Locally: My account → set `98765 43210` → `select phone, "phoneCountryCode", "phoneNational" from "User" where email = …` → `+919876543210 | 91 | 9876543210`.

---

### Task A9-5: Custom Phone fields and case requester phones stored as E.164

**Why:** Owner decision 1 covers "any custom-field phone values". Custom fields of type `PHONE` (`fields-editor.tsx:54`) are stored as free text (`toStoredValue` default branch). `Case.requesterPhone` is stored as typed.

**Files:** `src/lib/repositories/custom-field-values-postgres.ts` (`toStoredValue` `:36-59`, `saveCustomFieldValues` `:72-112`); `src/lib/repositories/cases-postgres.ts:300-312`; `src/lib/repositories/case-inbound-postgres.ts:224`; `src/lib/repositories/automations-postgres.ts:754`. Test: extend `tests/custom-field-values*.test.ts` (`/usr/bin/grep -ln toStoredValue tests`; create `tests/custom-field-phone.test.ts` if none).

**Interfaces:**
- `toStoredValue(type, value, options?: { phoneCountry?: CountryCode })` — for `PHONE`: `valueString = phoneForStorage(value, options.phoneCountry ?? "IN")`; an invalid value throws `PhoneValidationError` (owner A9 decision 3).
  > **Amended after owner A9 decision 3 and "A9 runs first":** while A9 alone is in, a public form keeps today's behaviour for a bad custom Phone answer: `saveCustomFieldValues(..., { skipInvalid: true })` skips it and the rest of the submission is saved. When A8-1/A8-2 land (later in phase A), an invalid phone never gets this far: A8-2's server check (`checkFormSubmission`, A8-1) treats a custom field of type `PHONE` as a phone answer (`formFieldKind` → `"phone"`, `isPhoneAnswer`), runs the shared phone validator on it and returns a 400 with a message **for that question** (`fieldErrors[fieldId] = PHONE_ERROR`), which A8-3 shows under the question so the applicant fixes it and resubmits. The cleaned answer it passes on is already E.164 (A8-1 calls `phoneForStorage`, which returns E.164 after A9-1). `skipInvalid` stays in `saveCustomFieldValues` only as a backstop for other value kinds; it no longer silently drops a phone in normal use.
- `saveCustomFieldValues` reads the tenant country once (`getTenantPhoneCountry(tenantId, client)`) **only if** a PHONE definition is among the keys being saved.
- `caseRequesterPhone(tenantId, value, client?)` in `cases-postgres.ts`: best effort — E.164 when it parses, the trimmed text when it doesn't (inbound SMS/WhatsApp senders can be short codes; today's behaviour of accepting them stays).

- [ ] **Step 1: failing test.**
```ts
import { describe, expect, it } from "vitest";
import { toStoredValue } from "@/lib/repositories/custom-field-values-postgres";
import { PhoneValidationError } from "@/lib/phone";

// Phase A, A9-5: a custom field of type Phone stores E.164, like the lead's own phone.
describe("custom Phone field values", () => {
  it("stores E.164, using the workspace country for local numbers", () => {
    expect(toStoredValue("PHONE", "098765 43210", { phoneCountry: "IN" })?.valueString).toBe("+919876543210");
    expect(toStoredValue("PHONE", "2025550123", { phoneCountry: "US" })?.valueString).toBe("+12025550123");
  });
  it("refuses a value that isn't a phone number", () => {
    expect(() => toStoredValue("PHONE", "call me", { phoneCountry: "IN" })).toThrow(PhoneValidationError);
  });
  it("blank still removes the value; other types are unchanged", () => {
    expect(toStoredValue("PHONE", "", { phoneCountry: "IN" })).toBeNull();
    expect(toStoredValue("TEXT", "098765 43210")?.valueString).toBe("098765 43210");
  });
});
```
  And in `tests/cases*.test.ts` (`/usr/bin/grep -ln createCaseForTenant tests`): creating a case with `requesterPhone: "98765 43210"` stores `+919876543210`; with `requesterPhone: "56161"` stores `56161`.

- [ ] **Step 2: run, expected failure.** PHONE values come back unchanged.

- [ ] **Step 3: implementation.**
```ts
// custom-field-values-postgres.ts, inside toStoredValue's switch:
    case "PHONE":
      return { ...EMPTY, valueString: phoneForStorage(value, options.phoneCountry ?? DEFAULT_PHONE_COUNTRY) };
```
  In `saveCustomFieldValues`, before the loop:
```ts
  const needsCountry = definitions.some((definition) => String(definition.type).toUpperCase() === "PHONE" && definition.key in values);
  const phoneCountry = needsCountry ? await getTenantPhoneCountry(tenantId, client) : undefined;
```
  and call `toStoredValue(definition.type, values[definition.key], { phoneCountry })`. The thrown `PhoneValidationError` reaches the caller's existing error mapping (`http.ts:2` already maps it to 400 with the phone message). Check `src/lib/server/http.ts` for the mapping; the import path's row errors use `error.message`, which is `PHONE_ERROR`.

  Cases:
```ts
export async function caseRequesterPhone(tenantId: string, value: unknown, client?: Queryable) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text) return null;
  try { return await tenantPhoneForStorage(tenantId, text, client); } catch { return text; }
}
```
  Use it at `cases-postgres.ts:310`, `case-inbound-postgres.ts:224` and `automations-postgres.ts:754`. Update paths: `/usr/bin/grep -n "requesterPhone" src/lib/repositories/cases-postgres.ts` — route every write through it.

  Matching: `cases-postgres.ts:903` compares `"requesterPhone" = $4` exactly; both sides are now produced by the same function, and the v2 normaliser converts old rows, so exact equality keeps working.

- [ ] **Step 4: run, expected pass.**

- [ ] **Step 5: verify.** Locally: Settings → Fields → add a lead field "Parent phone" of type Phone; edit a lead, enter `98765 43210` → `select "valueString" from "CustomFieldValue" …` → `+919876543210`. Entering `abc` shows the phone error. A public form with that field: `098765 43212` → stored as `+919876543212`; `abc` → the submission is saved without that answer (today's skip; after A8-2/A8-3 the form is refused and the message appears under "Parent phone").

---

### Task A9-6: Phone filters match whatever format was typed or saved

**Why:** Filters compare `phone` as text (`leads-postgres.ts:68`). After this section the stored value is E.164, while saved views, API callers and the filter's own phone input (`filter-builder.tsx:162-163`, which emits DASHED today) may send another format. The v2 normaliser rewrites saved filters once (A9-7); this task makes new and API-sent filters correct too.

**Files:** `src/lib/repositories/leads-postgres.ts` (`normalizeLeadFilters` `:89-91`); `src/lib/server/exports.ts` (`applyMappedConditions` input for LEADS, `:383-401`); `src/components/filters/filter-builder.tsx:162-163`. Test: create `tests/lead-phone-filter.test.ts`.

**Interfaces:** Produces `normalizePhoneFilterValues(filters, phoneFields = ["phone", "lead.phone"]): filters` in `src/lib/phone-filters.ts` (pure): for operators `equals, not_equals, eq, neq, in, not_in`, each string value that parses (`phoneKey`, explicit `+`/`00` or the default country) becomes E.164; others are left as typed. `contains`/`starts_with` are untouched (digits-only search keeps working through `applyLeadSearch`'s digit comparison, `:317-326`).

- [ ] **Step 1: failing test.**
```ts
import { describe, expect, it } from "vitest";
import { normalizePhoneFilterValues } from "@/lib/phone-filters";

describe("phone filter values (A9-6)", () => {
  it("turns exact-match phone values into E.164", () => {
    const groups = [{ logic: "AND", conditions: [
      { field: "phone", operator: "equals", value: "+91-9876543210" },
      { field: "lead.phone", operator: "in", value: ["98765 43210", "+1 202 555 0123", "junk"] },
      { field: "phone", operator: "contains", value: "98765" },
      { field: "email", operator: "equals", value: "+91-9876543210" },
    ] }];
    expect(normalizePhoneFilterValues(groups, "IN")[0].conditions.map((c: any) => c.value)).toEqual([
      "+919876543210", ["+919876543210", "+12025550123", "junk"], "98765", "+91-9876543210",
    ]);
  });
  it("walks nested groups and leaves non-arrays alone", () => {
    expect(normalizePhoneFilterValues(null, "IN")).toBeNull();
    const nested = { logic: "OR", groups: [{ logic: "AND", conditions: [{ field: "phone", operator: "eq", value: "9876543210" }] }] };
    expect((normalizePhoneFilterValues(nested, "IN") as any).groups[0].conditions[0].value).toBe("+919876543210");
  });
});
```

- [ ] **Step 2: run, expected failure.** Module not found.

- [ ] **Step 3: implementation.** `src/lib/phone-filters.ts`:
```ts
import { phoneKey, type CountryCode } from "@/lib/phone";

const EXACT = new Set(["equals", "not_equals", "eq", "neq", "in", "not_in"]);

// Exact-match phone conditions compare the stored E.164 value; whatever format was typed or saved
// is converted first. Values that aren't phones stay as typed (they simply match nothing).
export function normalizePhoneFilterValues<T>(filters: T, country: CountryCode, phoneFields: readonly string[] = ["phone", "lead.phone"]): T {
  const convert = (value: unknown) => typeof value === "string" && value.trim() ? phoneKey(value, country) ?? value : value;
  const walk = (node: any): any => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== "object") return node;
    const next = Object.fromEntries(Object.entries(node).map(([key, item]) => [key, key === "value" ? item : walk(item)]));
    if (phoneFields.includes(next.field) && EXACT.has(next.operator)) next.value = Array.isArray(next.value) ? next.value.map(convert) : convert(next.value);
    return next;
  };
  return walk(filters);
}
```
  `phoneKey` lives in `@/lib/phone` (server, `/max`); this module is server-only — don't import it from a client component (A9-16's guard test enforces that).
  - `leads-postgres.ts`: in `listLeadsForTenant`, `countLeadsForTenant`, `listLeadIdsForTenant` and every other caller of `normalizeLeadFilters` that runs a query, wrap: `normalizePhoneFilterValues(normalizeLeadFilters(filters), await getTenantPhoneCountry(user.tenantId))`. Simplest: make a single `async function prepareLeadFilters(user, filters)` that does `substituteUserTokens` + this, and use it where `substituteUserTokens(normalizeLeadFilters(filters), user)` appears today (`/usr/bin/grep -n "substituteUserTokens(normalizeLeadFilters" src/lib/repositories/leads-postgres.ts`).
  - `exports.ts` LEADS branch: `filters = { ...filters, groups: normalizePhoneFilterValues(filters.groups ?? filters.filters, country) }` — read `filterGroups()` (`:219-236`) first and apply the conversion to whatever key it reads.
  - `filter-builder.tsx:162-163`: `PhoneInput` will emit E.164 after A9-16; until then the server conversion covers it.

- [ ] **Step 4: run, expected pass.**

- [ ] **Step 5: verify.** Locally: leads list, filter "Phone equals" `+91-98765-43210` → finds the lead stored as `+919876543210`; API `GET /api/v1/leads?…` with a DASHED equality filter → same result.

---
### Task A9-7: Normaliser `0149-phone-v2` — E.164 everywhere, parts backfilled, filters converted again

**Why:** Local and staging databases already hold DASHED values from `0148-phone-v1`; production holds the original raw values (v1 has never run there). Both must end as E.164 with the parts filled. The v1 task takes `ACCESS EXCLUSIVE` locks on five tables for its whole run and updates row by row (`normalize-phone-data.js:159,166-189`), which is fine at launch size but not for a large workspace.

**Design:**
- **v2 replaces v1.** v2 parses any input (raw, DASHED, E.164) with the same parser, so it does everything v1 did. If v1 hasn't run (production), v2 records `0148-phone-v1` as `{ supersededBy: "0149-phone-v2" }` in `PhoneNormalizationState`, so v1's DASHED pass never runs. The v1 code is deleted from the script.
- **Targets:** `Lead.phone` (+ parts; invalid → `phoneReviewReason`, as v1), `User.phone` (+ parts; invalid left as is, as v1), `CustomFieldValue.valueString` of PHONE fields (new), `Case.requesterPhone` (new; invalid left as is), and v1's E.164 targets again (`CommunicationSuppression.address` for PHONE/SMS/WHATSAPP with v1's collision rule, `TelephonyCallLog.fromNumber/toNumber`, `VoiceBotStopList.phone`) so rows written between deploys are caught.
- **Saved filters:** same tables and JSON walk as v1 (`:194-224`), values converted with `phoneKey` (E.164). A9-6 also converts at query time, so a missed saved filter still works.
- **Backups:** one row per changed value in `PhoneNormalizationBackup` with `version = '0149-phone-v2'` (A9-2 made the version part of the key). The `original` is the value before v2 (DASHED on databases where v1 ran; v1's own row keeps the true original).
- **Locking and size threshold.** Count the rows that have a phone in the targets. **Up to 200,000 rows** (all launch customers together are far below this): one transaction, the same table locks as v1 plus `CustomFieldValue` and `Case`, duplicate trigger disabled for the run, run inside the deploy's maintenance window (web and worker stopped, as `docs/PHONE_NUMBER_STANDARD.md` says). At ≈ 0.5–1 ms per updated row that is under 4 minutes. **Above 200,000 rows** (or `PHONE_NORMALIZE_MODE=batch`): batches of 1,000 rows per target, each in its own short transaction (`ACCESS EXCLUSIVE` only for the moment the `Lead` trigger is disabled and re-enabled inside that batch, ≈ 1 s), no table-wide lock across batches; a crash part-way is safe to re-run (converted rows count as unchanged; backups are `on conflict do nothing`). The completion row is written only after the last batch and the filter pass. `PHONE_NORMALIZE_MODE=single` forces one transaction.
- **Rules are a TypeScript module** (`src/lib/phone-normalization.ts`) so vitest can test them; the script keeps only database plumbing.

**Files:**
- Create `src/lib/phone-normalization.ts` (pure rules)
- Rewrite `scripts/normalize-phone-data.js`
- Test: create `tests/phone-normalization-v2.test.ts`; create `scripts/phone-normalization-v2-smoke.ts` (real local database, temporary tenants)

**Interfaces:**
- `src/lib/phone-normalization.ts`:
  - `type PhoneTarget = { table: string; column: string; kind: "parts" | "e164"; review?: boolean; where?: string; suppression?: boolean }`
  - `PHONE_TARGETS: readonly PhoneTarget[]`
  - `convertStoredPhone(target, row: { value: string; phoneCountryCode?: string | null; phoneNational?: string | null }, country): { action: "unchanged" } | { action: "update"; phone: string; phoneCountryCode?: string; phoneNational?: string } | { action: "invalid" }`
  - `convertPhoneFilters(value: unknown, country): unknown` (v1's `normalizeFilters`, E.164 output)
  - `NORMALIZE_SINGLE_TRANSACTION_LIMIT = 200_000`
- `scripts/normalize-phone-data.js`: `normalizePhoneData(client)` (unchanged name, called by `db-migrate-local.js:178`), plus `runPhoneNormalization(client, { tenantIds?: string[] | null, mode?: "single" | "batch" })` for the smoke script (no state row when `tenantIds` is given).

- [ ] **Step 1: failing test.** `tests/phone-normalization-v2.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { convertPhoneFilters, convertStoredPhone, PHONE_TARGETS } from "@/lib/phone-normalization";

const lead = PHONE_TARGETS.find(target => target.table === "Lead")!;
const callLog = PHONE_TARGETS.find(target => target.table === "TelephonyCallLog")!;
const customPhone = PHONE_TARGETS.find(target => target.table === "CustomFieldValue")!;

// Phase A, A9-7: v2 turns raw, DASHED or E.164 values into E.164 and fills the parts.
describe("normaliser v2 rules", () => {
  it.each([["9876543210"], ["+91-9876543210"], ["+91 98765 43210"], ["09876543210"]])("lead %s → E.164 with parts", value => {
    expect(convertStoredPhone(lead, { value }, "IN")).toEqual({ action: "update", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" });
  });
  it("an already converted lead is unchanged; missing parts are filled", () => {
    expect(convertStoredPhone(lead, { value: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" }, "IN")).toEqual({ action: "unchanged" });
    expect(convertStoredPhone(lead, { value: "+919876543210", phoneCountryCode: null, phoneNational: null }, "IN")).toEqual({ action: "update", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210" });
  });
  it("uses the workspace country for local numbers", () => {
    expect(convertStoredPhone(lead, { value: "2025550123" }, "US")).toMatchObject({ phone: "+12025550123", phoneCountryCode: "1" });
  });
  it("E.164-only targets carry no parts", () => {
    expect(convertStoredPhone(callLog, { value: "+91-9876543210" }, "IN")).toEqual({ action: "update", phone: "+919876543210" });
    expect(convertStoredPhone(customPhone, { value: "098765 43210" }, "IN")).toEqual({ action: "update", phone: "+919876543210" });
  });
  it("invalid stays invalid", () => {
    expect(convertStoredPhone(lead, { value: "12" }, "IN")).toEqual({ action: "invalid" });
  });
  it("covers every phone column", () => {
    expect(PHONE_TARGETS.map(target => `${target.table}.${target.column}`)).toEqual([
      "Lead.phone", "User.phone", "CustomFieldValue.valueString", "Case.requesterPhone",
      "CommunicationSuppression.address", "TelephonyCallLog.fromNumber", "TelephonyCallLog.toNumber", "VoiceBotStopList.phone",
    ]);
  });
  it("converts exact-match saved filters again, E.164 this time", () => {
    const saved = { groups: [{ conditions: [
      { field: "phone", operator: "equals", value: "+91-9876543210" },
      { field: "lead.phone", operator: "in", value: ["+91-9876543210", "nonsense"] },
      { field: "phone", operator: "contains", value: "+91-98" },
    ] }] };
    expect(convertPhoneFilters(saved, "IN")).toEqual({ groups: [{ conditions: [
      { field: "phone", operator: "equals", value: "+919876543210" },
      { field: "lead.phone", operator: "in", value: ["+919876543210", "nonsense"] },
      { field: "phone", operator: "contains", value: "+91-98" },
    ] }] });
  });
});
```

- [ ] **Step 2: run, expected failure.** `npx vitest run tests/phone-normalization-v2.test.ts` → cannot find `@/lib/phone-normalization`.

- [ ] **Step 3: implementation.**

  1. `src/lib/phone-normalization.ts`:
```ts
import { phoneKey, phoneParts, type CountryCode } from "@/lib/phone";

// Phase A, A9-7: rules for scripts/normalize-phone-data.js (version 0149-phone-v2). Kept pure so
// vitest covers them; the script only moves rows.
export type PhoneTarget = { table: string; column: string; kind: "parts" | "e164"; review?: boolean; where?: string; suppression?: boolean };

export const PHONE_TARGETS: readonly PhoneTarget[] = [
  { table: "Lead", column: "phone", kind: "parts", review: true },
  { table: "User", column: "phone", kind: "parts" },
  { table: "CustomFieldValue", column: "valueString", kind: "e164", where: `"fieldDefinitionId" in (select id from "FieldDefinition" where upper(type) = 'PHONE')` },
  { table: "Case", column: "requesterPhone", kind: "e164" },
  { table: "CommunicationSuppression", column: "address", kind: "e164", where: "channel in ('PHONE', 'SMS', 'WHATSAPP')", suppression: true },
  { table: "TelephonyCallLog", column: "fromNumber", kind: "e164" },
  { table: "TelephonyCallLog", column: "toNumber", kind: "e164" },
  { table: "VoiceBotStopList", column: "phone", kind: "e164" },
];

export const NORMALIZE_SINGLE_TRANSACTION_LIMIT = 200_000;
export const PHONE_REVIEW_REASON = "Invalid or ambiguous phone number. Confirm the country and number.";

type StoredRow = { value: string; phoneCountryCode?: string | null; phoneNational?: string | null };
export type PhoneConversion =
  | { action: "unchanged" }
  | { action: "update"; phone: string; phoneCountryCode?: string; phoneNational?: string }
  | { action: "invalid" };

export function convertStoredPhone(target: PhoneTarget, row: StoredRow, country: CountryCode): PhoneConversion {
  let parts: ReturnType<typeof phoneParts>;
  try { parts = phoneParts(row.value, country); } catch { return { action: "invalid" }; }
  if (!parts) return { action: "unchanged" };
  if (target.kind === "e164") return parts.phone === row.value ? { action: "unchanged" } : { action: "update", phone: parts.phone };
  if (parts.phone === row.value && parts.phoneCountryCode === row.phoneCountryCode && parts.phoneNational === row.phoneNational) return { action: "unchanged" };
  return { action: "update", ...parts };
}

const EXACT = new Set(["equals", "not_equals", "eq", "neq", "in", "not_in"]);
export function convertPhoneFilters(value: unknown, country: CountryCode): unknown {
  if (Array.isArray(value)) return value.map(item => convertPhoneFilters(item, country));
  if (!value || typeof value !== "object") return value;
  const result: Record<string, unknown> = Object.fromEntries(Object.entries(value).map(([key, item]) => [key, convertPhoneFilters(item, country)]));
  if (["phone", "lead.phone"].includes(String(result.field)) && EXACT.has(String(result.operator))) {
    const convert = (item: unknown) => typeof item === "string" && item.trim() ? phoneKey(item, country) ?? item : item;
    result.value = Array.isArray(result.value) ? result.value.map(convert) : convert(result.value);
  }
  return result;
}
```
     (A9-6's `normalizePhoneFilterValues` and this function do the same walk; make `normalizePhoneFilterValues` call `convertPhoneFilters` to keep one copy.)

  2. `scripts/normalize-phone-data.js` (whole file):
```js
/* eslint-disable no-console */
// Phase A, A9-7: version 0149-phone-v2. Same parser as UI/API/imports. Called by
// scripts/db-migrate-local.js under the migration advisory lock, after migrations.
// Replaces 0148-phone-v1 (which wrote "+91-9876543210"): v2 stores E.164 and the two parts.
require("tsx/cjs");
const { phoneCountry } = require("../src/lib/phone.ts");
const { PHONE_TARGETS, PHONE_REVIEW_REASON, NORMALIZE_SINGLE_TRANSACTION_LIMIT, convertStoredPhone, convertPhoneFilters } = require("../src/lib/phone-normalization.ts");
const V1 = "0148-phone-v1";
const VERSION = "0149-phone-v2";
const BATCH_ROWS = 1000;
const FILTER_TABLES = ["CustomReport", "CustomReportVersion", "AutomationV2", "AutomationVersion", "MarketingCampaign", "MarketingJourney", "MarketingJourneyVersion", "LeadList", "AssignmentRule", "DashboardTab", "DashboardTabVersion"];

const tenantFilter = (tenantIds, alias = "") => tenantIds ? `and ${alias}"tenantId"::text = any($TENANTS::text[])` : "";
function bind(sql, values, tenantIds) {
  if (!tenantIds) return { sql, values };
  return { sql: sql.replace("$TENANTS", `$${values.length + 1}`), values: [...values, tenantIds] };
}

async function countPhoneRows(client, tenantIds) {
  let total = 0;
  for (const target of PHONE_TARGETS) {
    const q = bind(`select count(*)::int as n from "${target.table}" where "${target.column}" is not null ${target.where ? `and ${target.where}` : ""} ${tenantFilter(tenantIds)}`, [], tenantIds);
    total += (await client.query(q.sql, q.values)).rows[0].n;
  }
  return total;
}

async function backup(client, table, recordId, column, tenantId, original, normalized, error) {
  await client.query(
    'insert into "PhoneNormalizationBackup" ("tableName", "recordId", "columnName", "tenantId", original, normalized, error, version) values ($1,$2,$3,$4,$5,$6,$7,$8) on conflict do nothing',
    [table, recordId, column, tenantId, original, normalized, error, VERSION],
  );
}

// One page of one target; returns the last id seen, or null when the target is finished.
async function convertPage(client, target, defaults, stats, after, tenantIds) {
  const parts = target.kind === "parts" ? ', "phoneCountryCode", "phoneNational"' : "";
  const q = bind(
    `select id::text, "tenantId"::text, "${target.column}" as value${parts} from "${target.table}"
      where id::text > $1 and "${target.column}" is not null ${target.where ? `and ${target.where}` : ""} ${tenantFilter(tenantIds)}
      order by id::text limit ${BATCH_ROWS}`,
    [after], tenantIds,
  );
  const rows = (await client.query(q.sql, q.values)).rows;
  if (!rows.length) return null;
  for (const row of rows) {
    const result = convertStoredPhone(target, row, defaults.get(row.tenantId) || "IN");
    if (result.action === "unchanged") { stats.unchanged++; continue; }
    if (result.action === "invalid") {
      stats.invalid++;
      if (target.review) {
        await backup(client, target.table, row.id, target.column, row.tenantId, row.value, null, PHONE_REVIEW_REASON);
        await client.query('update "Lead" set "phoneReviewReason" = $1, "phoneCountryCode" = null, "phoneNational" = null where id::text = $2 and "phoneReviewReason" is distinct from $1', [PHONE_REVIEW_REASON, row.id]);
      }
      continue;
    }
    if (target.suppression) {
      // v1's rule: an equivalent opt-out already exists, keep both rows untouched.
      const collision = await client.query('select 1 from "CommunicationSuppression" where "tenantId"::text = $1 and channel = (select channel from "CommunicationSuppression" where id::text = $2) and address = $3 and id::text <> $2', [row.tenantId, row.id, result.phone]);
      if (collision.rowCount) { stats.unchanged++; continue; }
    }
    await backup(client, target.table, row.id, target.column, row.tenantId, row.value, result.phone, null);
    if (target.kind === "parts") {
      await client.query(
        `update "${target.table}" set "${target.column}" = $1, "phoneCountryCode" = $2, "phoneNational" = $3${target.review ? ', "phoneReviewReason" = null' : ""} where id::text = $4`,
        [result.phone, result.phoneCountryCode, result.phoneNational, row.id],
      );
    } else {
      await client.query(`update "${target.table}" set "${target.column}" = $1 where id::text = $2`, [result.phone, row.id]);
    }
    stats.converted++;
  }
  return rows[rows.length - 1].id;
}

async function convertFilters(client, defaults, stats, tenantIds) {
  const columns = (await client.query(`select table_name, column_name from information_schema.columns c where table_schema = 'public' and table_name = any($1::text[]) and data_type in ('json','jsonb') and exists(select 1 from information_schema.columns t where t.table_schema = c.table_schema and t.table_name = c.table_name and t.column_name = 'tenantId')`, [FILTER_TABLES])).rows;
  for (const { table_name: table, column_name: column } of columns) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(table) || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(column)) continue;
    const q = bind(`select id::text, "tenantId"::text, "${column}" as value from "${table}" where "${column}" is not null ${tenantFilter(tenantIds)} for update`, [], tenantIds);
    for (const row of (await client.query(q.sql, q.values)).rows) {
      const normalized = convertPhoneFilters(row.value, defaults.get(row.tenantId) || "IN");
      if (JSON.stringify(normalized) === JSON.stringify(row.value)) continue;
      await backup(client, table, row.id, column, row.tenantId, JSON.stringify(row.value), JSON.stringify(normalized), null);
      await client.query(`update "${table}" set "${column}" = $1 where id::text = $2`, [JSON.stringify(normalized), row.id]);
      stats.filtersUpdated++;
    }
  }
  const q = bind(`select id, "tenantId"::text, field, operator, value from "DistributionCondition" where field in ('phone', 'lead.phone') ${tenantFilter(tenantIds)} for update`, [], tenantIds);
  for (const row of (await client.query(q.sql, q.values)).rows) {
    const normalized = convertPhoneFilters({ field: row.field, operator: row.operator, value: row.value }, defaults.get(row.tenantId) || "IN").value;
    if (JSON.stringify(normalized) === JSON.stringify(row.value)) continue;
    await backup(client, "DistributionCondition", row.id, "value", row.tenantId, JSON.stringify(row.value), JSON.stringify(normalized), null);
    await client.query('update "DistributionCondition" set value = $1 where id = $2', [JSON.stringify(normalized), row.id]);
    stats.filtersUpdated++;
  }
}

async function tenantDefaults(client) {
  const rows = (await client.query(`select "tenantId"::text, "featureFlags"->'generalSettings'->>'defaultPhoneCountry' as country from "TenantConfig"`)).rows;
  return new Map(rows.map(row => [row.tenantId, phoneCountry(row.country)]));
}

async function runPhoneNormalization(client, { tenantIds = null, mode } = {}) {
  const stats = { converted: 0, invalid: 0, unchanged: 0, filtersUpdated: 0, rows: await countPhoneRows(client, tenantIds), mode: "" };
  stats.mode = mode || process.env.PHONE_NORMALIZE_MODE || (stats.rows > NORMALIZE_SINGLE_TRANSACTION_LIMIT ? "batch" : "single");
  const lockTables = [...new Set(PHONE_TARGETS.map(target => `"${target.table}"`))].join(", ");
  if (stats.mode === "single") {
    await client.query("begin");
    try {
      // Formatting can expose existing duplicates: keep every lead; the duplicate rules stay on
      // for every normal write afterwards (v1's rule).
      await client.query(`lock table ${lockTables} in access exclusive mode`);
      await client.query('lock table "TenantConfig" in share mode');
      const defaults = await tenantDefaults(client);
      await client.query('alter table "Lead" disable trigger lead_duplicate_rules');
      for (const target of PHONE_TARGETS) {
        let after = "";
        while ((after = await convertPage(client, target, defaults, stats, after, tenantIds)) !== null);
      }
      await convertFilters(client, defaults, stats, tenantIds);
      await client.query('alter table "Lead" enable trigger lead_duplicate_rules');
      if (!tenantIds) await recordDone(client, stats);
      await client.query("commit");
    } catch (error) { await client.query("rollback"); throw error; }
  } else {
    // Large data: short transactions, so normal traffic waits at most one batch.
    const defaults = await tenantDefaults(client);
    for (const target of PHONE_TARGETS) {
      let after = "";
      while (after !== null) {
        await client.query("begin");
        try {
          if (target.table === "Lead") await client.query('alter table "Lead" disable trigger lead_duplicate_rules');
          after = await convertPage(client, target, defaults, stats, after, tenantIds);
          if (target.table === "Lead") await client.query('alter table "Lead" enable trigger lead_duplicate_rules');
          await client.query("commit");
        } catch (error) { await client.query("rollback"); throw error; }
      }
    }
    await client.query("begin");
    try {
      await convertFilters(client, defaults, stats, tenantIds);
      if (!tenantIds) await recordDone(client, stats);
      await client.query("commit");
    } catch (error) { await client.query("rollback"); throw error; }
  }
  return stats;
}

async function recordDone(client, stats) {
  await client.query('insert into "PhoneNormalizationState" (version, stats) values ($1, $2) on conflict (version) do nothing', [V1, { supersededBy: VERSION }]);
  await client.query('insert into "PhoneNormalizationState" (version, stats) values ($1, $2)', [VERSION, stats]);
}

async function normalizePhoneData(client) {
  if ((await client.query('select 1 from "PhoneNormalizationState" where version = $1', [VERSION])).rowCount) return;
  const stats = await runPhoneNormalization(client);
  console.log("Phone normalization completed:", stats);
}

module.exports = { normalizePhoneData, runPhoneNormalization };
```
     Notes for the implementer:
     - `"Case"` and `"CustomFieldValue"` must exist when the script runs (`CustomFieldValue` is in `base-schema.sql:658`; `Case` from `0038`). Both always do after migrations.
     - The `phoneReviewReason` update for an invalid lead also nulls the parts (the CHECK allows null parts with any phone).
     - In batch mode the `rows` count is taken before the run; a workspace growing during the run is still covered because pages are read until empty.

  3. `scripts/phone-normalization-v2-smoke.ts` (local database only; copy the guard, tenant setup and cleanup from `scripts/phone-standardization-smoke.ts:12-30,79-88`):
```ts
// … same imports/guard/cleanup as phone-standardization-smoke.ts …
const { runPhoneNormalization } = require("./normalize-phone-data.js");
// For both modes: two temporary tenants (IN and US defaults).
for (const mode of ["single", "batch"] as const) {
  // seed (direct SQL, bypassing the app on purpose = legacy data):
  //  Lead a: phone '+91-9876543210' (v1 DASHED), parts null
  //  Lead b: phone '98765 43211' (raw, never normalised)
  //  Lead c: phone '12' (invalid)
  //  Lead d (US tenant): phone '2025550123'
  //  User: phone '+91-9000000001'
  //  FieldDefinition type PHONE on lead + CustomFieldValue '09876543212'
  //  Case: requesterPhone '+91 98765 43213'; Case 2: requesterPhone '56161'
  //  CustomReport config with { field: 'phone', operator: 'equals', value: '+91-9876543210' }
  //  DuplicateRule BLOCK on phone for the IN tenant + Lead e: phone '919876543210' (same digits as a)
  const client = await pool.connect();
  try { stats = await runPhoneNormalization(client, { tenantIds: tenants, mode }); } finally { client.release(); }
  // expect:
  //  a → '+919876543210' | '91' | '9876543210'; b → '+919876543211' | '91' | '9876543211'
  //  c → phone '12', parts null, phoneReviewReason set; d → '+12025550123' | '1' | '2025550123'
  //  e → '+919876543210' as well (both kept; the BLOCK rule did not stop the conversion)
  //  user → '+919000000001' | '91' | '9000000001'
  //  custom value → '+919876543212'; case → '+919876543213'; case 2 → '56161'
  //  saved report filter value → '+919876543210'
  //  PhoneNormalizationBackup rows for a, b, user, custom value, case, report with version '0149-phone-v2'
  //  lead_duplicate_rules is enabled again: select tgenabled from pg_trigger where tgname = 'lead_duplicate_rules' → 'O'
  //  a second runPhoneNormalization(...) → stats.converted === 0, stats.filtersUpdated === 0
  //  completeness: select count(*) from "Lead" where "tenantId" = any($1) and phone ~ '^\+[1-9][0-9]{6,14}$' and "phoneReviewReason" is null and "phoneCountryCode" is null → 0
}
```
     Write it as real code with `assert.equal` per expectation, like the existing smoke (each `equal(...)` increments `checks`). Delete the seeded rows between the two modes (or use fresh tenants per mode).

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/phone-normalization-v2.test.ts` → pass. `npx tsx scripts/phone-normalization-v2-smoke.ts` → "Phone normalization v2 smoke passed (N checks)." `npm run db:migrate:local` → prints `Phone normalization completed: { … mode: 'single' }` once; a second run prints nothing.

- [ ] **Step 5: verify.** On the local database (where v1 already ran):
  - `select version, stats from "PhoneNormalizationState" order by "completedAt"` → `0148-phone-v1` then `0149-phone-v2`.
  - `select count(*) from "Lead" where phone like '+%-%'` → 0; same for `"User"`.
  - `select count(*) from "Lead" where phone is not null and "phoneReviewReason" is null and "phoneCountryCode" is null` → 0 (completeness).
  - `PHONE_NORMALIZE_MODE=batch` path is covered by the smoke; also time the single run on a copy of production (see Risks) and confirm it stays under the maintenance window.

---
### Task A9-8: Export the parts next to every exported phone — and nowhere else

**Why:** Owner decision 2: the two parts are shown only in exports. Today only the lead export has a phone (`exports.ts:405`); custom-report exports can include `lead.phone` and call-log numbers; there is no user export (A9-18 adds one, owner A9 decision 4).

**Files:** `src/lib/server/exports.ts` (`LEAD_EXPORT_FIELD_ALIASES` `:31-34`, LEADS select `:405-418`, `appendCustomFieldColumns` `:337-366`, PARTNERS select `:575-590`); `src/lib/server/crm.ts` (`exportCustomReportForTenant` `:1419-1428`). Test: extend `tests/exports*.test.ts` (`/usr/bin/grep -ln "fetchExportRows" tests`) or create `tests/export-phone-parts.test.ts`.

**Interfaces:**
- Consumes `phonePartsOfStored` (A9-1) for values that have no stored parts (custom Phone fields, report columns, legacy rows).
- Produces export headers: `"Phone Country Code"`, `"Phone National Number"` right after `"Phone"`; for a custom Phone field labelled *L*: `"L Country Code"`, `"L National Number"` right after *L*; for a custom-report column labelled *C* (lead phone, call from/to): `"C Country Code"`, `"C National Number"` right after *C*. All three are hidden whenever the phone itself is hidden for the user (field permission `hidden`), and they follow the phone's sensitive-field approval (the request's `columns` list names `phone`; the parts are never a choosable column).

- [ ] **Step 1: failing test** (`tests/export-phone-parts.test.ts`, mocking `@/lib/db/query` as the existing export tests do):
```ts
import { beforeEach, describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ query: vi.fn(), queryOne: vi.fn(), execute: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
vi.mock("@/lib/repositories/custom-field-values-postgres", () => ({ loadCustomFieldValues: vi.fn(async () => new Map([["lead-1", { parentPhone: "+447700900123" }]])) }));
import { fetchExportRows } from "@/lib/server/exports";

const admin = { id: "u-1", tenantId: "t-1", role: { permissions: { recordAccess: "ALL" } } } as any;

// Phase A, A9-8 (owner decision 2): the calling code and the national number appear in exports only.
describe("phone parts in the lead export", () => {
  beforeEach(() => {
    db.query.mockReset().mockImplementation(async (sql: string) => {
      if (sql.includes('from "Lead" l')) return [{ "Lead Name": "Asha", Email: null, Phone: "+919876543210", "Phone Country Code": "91", "Phone National Number": "9876543210", Company: null, __id: "lead-1" }];
      if (sql.includes('"FieldDefinition"')) return [{ key: "parentPhone", label: "Parent phone", type: "PHONE", entityTypeId: null }];
      return [];
    });
  });

  it("selects the stored parts right after Phone", async () => {
    await fetchExportRows(admin, "LEADS", {});
    const sql = String(db.query.mock.calls.find(([text]) => String(text).includes('from "Lead" l'))![0]);
    expect(sql).toMatch(/l\.phone as "Phone", l\."phoneCountryCode" as "Phone Country Code", l\."phoneNational" as "Phone National Number"/);
  });

  it("splits custom Phone fields into the same two columns", async () => {
    const [row] = await fetchExportRows(admin, "LEADS", {});
    expect(Object.keys(row)).toEqual(expect.arrayContaining(["Parent phone", "Parent phone Country Code", "Parent phone National Number"]));
    expect(row["Parent phone Country Code"]).toBe("44");
    expect(row["Parent phone National Number"]).toBe("7700900123");
  });

  it("hides the parts when the phone is hidden", async () => {
    const rep = { ...admin, role: { permissions: { recordAccess: "ALL", fieldPermissions: { leads: { phone: "hidden" } } } } };
    const [row] = await fetchExportRows(rep, "LEADS", {});
    expect([row.Phone, row["Phone Country Code"], row["Phone National Number"]]).toEqual([null, null, null]);
  });
});
```
  Check the shape `fieldPermissionMap` reads (`src/lib/server/field-permissions.ts`) and build `rep` accordingly. Add a test for `exportCustomReportForTenant` (mock `executeReportQueryForTenant` to return a `lead.phone` column labelled "Lead Phone" with value `+919876543210`): the CSV header line is `…,Lead Phone,Lead Phone Country Code,Lead Phone National Number,…` and the row has `91,9876543210`. (The Users export's phone columns are tested in A9-18.)

- [ ] **Step 2: run, expected failure.** No parts in the SQL or the rows.

- [ ] **Step 3: implementation.**
  1. `LEAD_EXPORT_FIELD_ALIASES`: add `"Phone Country Code": "phone", "Phone National Number": "phone"` (so `maskExportRows` hides them with the phone).
  2. LEADS select: `l.phone as "Phone", l."phoneCountryCode" as "Phone Country Code", l."phoneNational" as "Phone National Number", l.company as "Company", …`.
  3. `appendCustomFieldColumns`: select `fd.type` too; for a field with `upper(type) = 'PHONE'`:
```ts
      if (String(field.type).toUpperCase() === "PHONE") {
        const parts = value == null ? null : phonePartsOfStored(value);
        extra[header(`${field.label} Country Code`)] = parts?.phoneCountryCode ?? null;
        extra[header(`${field.label} National Number`)] = parts?.phoneNational ?? null;
      }
```
     right after `extra[header(field.label)] = …` (object key order = column order).
  4. ~~PARTNERS: add the phone columns.~~ **Amended after owner A9 decision 4:** the partner export stays as it is; partner users' phones are in the new Users export (A9-18, with a Partner column).
  5. `exportCustomReportForTenant`: build the output column list with inserted part columns:
```ts
    const PHONE_COLUMNS = new Set(["lead.phone", "telephonyCall.fromNumber", "telephonyCall.toNumber"]);
    const output: Array<{ header: string; value: (row: Record<string, unknown>) => unknown }> = [];
    for (const column of result.columns) {
      const header = column.label || column.key;
      output.push({ header, value: (row) => row[column.key] });
      if (PHONE_COLUMNS.has(`${column.object}.${column.field}`)) {
        output.push({ header: `${header} Country Code`, value: (row) => phonePartsOfStored(row[column.key])?.phoneCountryCode ?? null });
        output.push({ header: `${header} National Number`, value: (row) => phonePartsOfStored(row[column.key])?.phoneNational ?? null });
      }
    }
    return [output.map(item => csvValue(item.header, timeZone)).join(","), ...result.rows.map(row => output.map(item => csvValue(item.value(row), timeZone)).join(","))].join("\n");
```
     The report builder's field catalogue (`reporting-query.ts:130`) is **not** changed, so the parts never appear in the report builder, its column picker or on-screen report results.
  6. CSV safety: `csvValue` (`exports.ts:114`) already protects a leading `+` (the `'` text marker the owner's `phoneInputText` strips on re-import). The country-code and national columns are digits only; check that `csvValue` keeps leading zeros as text (Italian `066982`, UK `NATIONAL_DIAL` isn't exported). If `csvValue` passes digits through raw, spreadsheets drop the leading zero of `066982`; prefix digit-only values that start with `0` with the same text marker. Add that case to the test.

- [ ] **Step 4: run, expected pass.**

- [ ] **Step 5: verify.** UI sweep that the parts are **not** shown: `/usr/bin/grep -rn "phoneCountryCode\|phoneNational" src/app src/components` → no hits (the client never receives them: A9-3 strips them from lead responses; user list/`auth/me` select `phone` only). Locally: Leads → Export (CSV) → open the file: `Phone`, `Phone Country Code`, `Phone National Number` columns, values `+919876543210`, `91`, `9876543210`. Export column picker (if A5 adds one) lists `phone` once.

---

### Task A9-9: One shared phone token builder and renderer

**Why:** Owner decision 3 needs one naming scheme for every phone token, built in one place, with aliases for today's tokens and per-context escaping. Today there are four separate token maps (push, click-to-call, messaging connector, campaign tokens) with different names.

**Files:**
- Create `src/lib/phone-token-names.ts` (**client-safe**: names, variant list, aliases, help rows, escaping and `renderTokens`; no libphonenumber import)
- Create `src/lib/server/phone-tokens.ts` (server: builds values with `formatPhone`, loads the workspace format, owner phone and custom Phone field keys)
- Test: create `tests/phone-tokens.test.ts`

**Interfaces:**
```ts
// src/lib/phone-token-names.ts
export const PHONE_TOKEN_VARIANTS: Record<"e164" | "dashed" | "digits" | "national" | "countryCode" | "countryCodeDigits" | "nationalDial", PhoneFormat>;
export type TokenEscape = "none" | "url" | "json" | "header" | "form" | "html";
export function escapeToken(value: string, escape: TokenEscape): string;
// {{ key }} and {{key|fallback}}; unknown keys → fallback or "" and are added to `unresolved`.
export function renderTokens(text: string, tokens: Record<string, unknown>, options?: { escape?: TokenEscape; unresolved?: Set<string> }): string;
export const PHONE_TOKEN_ALIASES: { externalPush: Record<string, string>; messaging: Record<string, string>; clickToCall: Record<string, string>; templates: Record<string, string> };
export function withAliases(tokens: Record<string, string>, aliases: Record<string, string>): Record<string, string>; // alias → value of its canonical key
export type PhoneTokenContext = "externalPush" | "webhook" | "marketplaceMapping" | "automation" | "clickToCall" | "messaging" | "messageTemplate" | "voiceBot";
export function phoneTokenHelp(context: PhoneTokenContext, customPhoneFields?: Array<{ object: "lead" | "opportunity"; key: string; label: string }>): Array<{ token: string; description: string; example: string; alias?: boolean }>;

// src/lib/server/phone-tokens.ts
export function phoneTokenSet(base: string, value: unknown, options: { country: CountryCode; defaultFormat: PhoneFormat }): Record<string, string>;
export async function recordPhoneTokens(tenantId: string, input: {
  lead?: Record<string, any> | null; opportunity?: Record<string, any> | null;
  ownerPhone?: string | null; agentPhone?: string | null; recipient?: string | null;
}, options?: { defaultFormat?: PhoneFormat; agentFormat?: PhoneFormat; client?: Queryable }): Promise<Record<string, string>>;
```
- `phoneTokenSet("lead.phone", "+919876543210", { country: "IN", defaultFormat: "DASHED" })` → `{ "lead.phone": "+91-9876543210", "lead.phone.e164": "+919876543210", "lead.phone.dashed": …, "lead.phone.digits": …, "lead.phone.national": …, "lead.phone.countryCode": "+91", "lead.phone.countryCodeDigits": "91", "lead.phone.nationalDial": "09876543210" }`. Blank → every key `""`. A legacy invalid value → the base key is the stored text, every variant `""` (never guess a destination; same rule as `formatPhonePayload`).
- `recordPhoneTokens` adds `lead.phone`, each lead custom Phone field (`lead.<key>`), each opportunity custom Phone field, `owner.phone` (looked up from `User.phone` of `lead.ownerId ?? opportunity.ownerId` when `ownerPhone` isn't given), `agent.phone` (with `agentFormat`), `recipient`. Default format: `options.defaultFormat ?? (await getTenantPhoneSettings(tenantId)).phoneDisplayFormat`.

- [ ] **Step 1: failing test.** `tests/phone-tokens.test.ts`:
```ts
import { describe, expect, it, vi } from "vitest";
const db = vi.hoisted(() => ({ query: vi.fn(async () => []), queryOne: vi.fn() }));
vi.mock("@/lib/db/query", () => db);
import { escapeToken, phoneTokenHelp, renderTokens, withAliases, PHONE_TOKEN_ALIASES } from "@/lib/phone-token-names";
import { phoneTokenSet, recordPhoneTokens } from "@/lib/server/phone-tokens";

// Phase A, A9-9 (owner decision 3): one token scheme for every phone, everywhere.
describe("phone tokens", () => {
  const lead = phoneTokenSet("lead.phone", "+442079460958", { country: "IN", defaultFormat: "DASHED" });

  it("builds every variant", () => {
    expect(lead).toEqual({
      "lead.phone": "+44-2079460958", "lead.phone.e164": "+442079460958", "lead.phone.dashed": "+44-2079460958",
      "lead.phone.digits": "442079460958", "lead.phone.national": "2079460958", "lead.phone.countryCode": "+44",
      "lead.phone.countryCodeDigits": "44", "lead.phone.nationalDial": "02079460958",
    });
  });

  it("blank → empty; invalid legacy → stored text for the base, no variants", () => {
    expect(Object.values(phoneTokenSet("lead.phone", null, { country: "IN", defaultFormat: "E164" })).every(v => v === "")).toBe(true);
    const legacy = phoneTokenSet("lead.phone", "12345", { country: "IN", defaultFormat: "E164" });
    expect(legacy["lead.phone"]).toBe("12345");
    expect(legacy["lead.phone.e164"]).toBe("");
  });

  it("renders with the right escaping", () => {
    expect(renderTokens("https://dial.example/?to={{lead.phone.e164}}", lead, { escape: "url" })).toBe("https://dial.example/?to=%2B442079460958");
    expect(renderTokens('{"to":"{{ lead.phone.e164 }}","n":"{{x}}"}', { ...lead, x: 'a"b\\c' }, { escape: "json" })).toBe('{"to":"+442079460958","n":"a\\"b\\\\c"}');
    expect(escapeToken("a\r\nX-Evil: 1", "header")).toBe("aX-Evil: 1");
    expect(escapeToken("<b>&", "html")).toBe("&lt;b&gt;&amp;");
    expect(renderTokens("{{lead.phone.cc|none}} {{missing}}", lead)).toBe("none ");
  });

  it("collects unresolved tokens", () => {
    const unresolved = new Set<string>();
    renderTokens("{{lead.phone}} {{lead.fax}}", lead, { unresolved });
    expect([...unresolved]).toEqual(["lead.fax"]);
  });

  it("keeps today's aliases", () => {
    const push = withAliases(lead, PHONE_TOKEN_ALIASES.externalPush);
    expect([push["lead.phoneE164"], push["lead.phoneDigits"], push["lead.phoneNational"], push["lead.phoneCountryCode"], push["lead.phoneCountryCodeDigits"], push["lead.phoneNationalDial"]])
      .toEqual(["+442079460958", "442079460958", "2079460958", "+44", "44", "02079460958"]);
    const call = withAliases({ ...lead, ...phoneTokenSet("agent.phone", "+919876543210", { country: "IN", defaultFormat: "E164" }) }, PHONE_TOKEN_ALIASES.clickToCall);
    expect([call["@leadPhone"], call["@phoneNumber"], call["@agentPhone"], call["@AgentNumberWithoutCC"], call["@phone"], call["@phoneE164"]])
      .toEqual(["+44-2079460958", "+44-2079460958", "+919876543210", "9876543210", "+44-2079460958", "+442079460958"]);
  });

  it("adds owner and custom phone fields from the record", async () => {
    db.queryOne.mockImplementation(async (sql: string) => sql.includes('from "User"') ? { phone: "+919000000001" } : { country: "IN", displayFormat: "E164" });
    db.query.mockResolvedValueOnce([{ key: "parentPhone", object: "lead" }]);
    const tokens = await recordPhoneTokens("t-1", { lead: { phone: "+919876543210", ownerId: "u-2", customFields: { parentPhone: "+447700900123" } } });
    expect(tokens["lead.phone"]).toBe("+919876543210"); // workspace display format E164
    expect(tokens["owner.phone.national"]).toBe("9000000001");
    expect(tokens["lead.parentPhone.countryCodeDigits"]).toBe("44");
  });

  it("lists help rows per context (client-safe module)", () => {
    const rows = phoneTokenHelp("clickToCall");
    expect(rows.map(row => row.token)).toEqual(expect.arrayContaining(["{{lead.phone}}", "{{lead.phone.e164}}", "{{agent.phone.national}}", "@leadPhone"]));
    expect(phoneTokenHelp("messaging").map(row => row.token)).toContain("{{recipient.countryCodeDigits}}");
  });
});
```

- [ ] **Step 2: run, expected failure.** Modules not found.

- [ ] **Step 3: implementation.**

  1. `src/lib/phone-token-names.ts`:
```ts
// Phase A, A9-9: the one naming scheme for phone merge tokens (owner decision 3). Client-safe:
// no phone metadata here; values are built on the server (src/lib/server/phone-tokens.ts).
import type { PhoneFormat } from "@/lib/phone-formats";

export const PHONE_TOKEN_VARIANTS = {
  e164: "E164", dashed: "DASHED", digits: "DIGITS", national: "NATIONAL",
  countryCode: "COUNTRY_CODE", countryCodeDigits: "COUNTRY_CODE_DIGITS", nationalDial: "NATIONAL_DIAL",
} as const satisfies Record<string, PhoneFormat>;
export type PhoneTokenVariant = keyof typeof PHONE_TOKEN_VARIANTS;

export type TokenEscape = "none" | "url" | "json" | "header" | "form" | "html";
export function escapeToken(value: string, escape: TokenEscape): string {
  switch (escape) {
    case "url": case "form": return encodeURIComponent(value);
    case "json": return JSON.stringify(value).slice(1, -1);
    case "header": return value.replace(/[\u0000-\u001f\u007f]/g, "");
    case "html": return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    default: return value;
  }
}

const TOKEN = /\{\{\s*([A-Za-z0-9_.-]+)\s*(?:\|([^{}]*))?\}\}/g;
export function renderTokens(text: string, tokens: Record<string, unknown>, options: { escape?: TokenEscape; unresolved?: Set<string> } = {}) {
  return String(text ?? "").replace(TOKEN, (_match, key: string, fallback?: string) => {
    const value = tokens[key];
    if (value === undefined) options.unresolved?.add(key);
    const text = value === undefined || value === null || value === "" ? (fallback ?? "").trim() : String(value);
    return escapeToken(text, options.escape ?? "none");
  });
}

const variantAliases = (from: string, to: string) => ({
  [`${from}E164`]: `${to}.e164`, [`${from}Digits`]: `${to}.digits`, [`${from}National`]: `${to}.national`,
  [`${from}CountryCode`]: `${to}.countryCode`, [`${from}CountryCodeDigits`]: `${to}.countryCodeDigits`, [`${from}NationalDial`]: `${to}.nationalDial`,
});

// alias → canonical token key. Kept for templates written before A9 (see the section summary table).
export const PHONE_TOKEN_ALIASES = {
  externalPush: variantAliases("lead.phone", "lead.phone"),
  messaging: { ...variantAliases("recipient", "recipient"), phone: "recipient.dashed", ...variantAliases("phone", "recipient") },
  clickToCall: {
    "@leadPhone": "lead.phone", "@LeadPhone": "lead.phone", "@phoneNumber": "lead.phone",
    "@agentPhone": "agent.phone", "@AgentNumberWithoutCC": "agent.phone.national",
    "@phone": "lead.phone.dashed", ...Object.fromEntries(Object.entries(variantAliases("@phone", "lead.phone"))),
  },
  templates: { phone: "lead.phone" },
} as const;

export function withAliases(tokens: Record<string, string>, aliases: Record<string, string>) {
  const result = { ...tokens };
  for (const [alias, canonical] of Object.entries(aliases)) if (canonical in tokens && !(alias in result)) result[alias] = tokens[canonical];
  return result;
}
```
     `variantAliases("lead.phone", "lead.phone")` yields `lead.phoneE164 → lead.phone.e164` etc. (the push aliases); `variantAliases("phone", "recipient")` yields `phoneE164 → recipient.e164` (messaging spread of `phoneVariants`). `phoneTokenHelp(context, customPhoneFields)` returns, per context, the rows for the bases available there (see the "Phone field" table in the summary), every variant with its example (from a static example map, `+919876543210`, not computed), and the aliases of that context flagged `alias: true`. Contexts: `externalPush` (lead, owner, custom; aliases externalPush), `webhook` (none: lists the `phoneFormats` keys instead), `marketplaceMapping` (CRM fields `phone`, `phone.e164` …), `automation` (lead, owner, custom), `clickToCall` (lead, agent, owner; aliases clickToCall, shown with `@`), `messaging` (recipient; aliases messaging), `messageTemplate` (lead, owner, custom; alias `{{phone}}`), `voiceBot` (lead, owner, custom).
     `src/lib/phone-formats.ts` holds `PHONE_FORMATS`/`PhoneFormat`/`isPhoneFormat` with no libphonenumber import; `src/lib/phone.ts` re-exports them (A9-16 does this split; if A9-9 runs first, create `phone-formats.ts` now and re-export from `phone.ts`).

  2. `src/lib/server/phone-tokens.ts`:
```ts
import "server-only";
import { query, queryOne, type Queryable } from "@/lib/db/query";
import { formatPhone, PHONE_FORMATS, type CountryCode, type PhoneFormat } from "@/lib/phone";
import { PHONE_TOKEN_VARIANTS } from "@/lib/phone-token-names";
import { getTenantPhoneSettings } from "@/lib/server/phone";

export function phoneTokenSet(base: string, value: unknown, options: { country: CountryCode; defaultFormat: PhoneFormat }) {
  const tokens: Record<string, string> = { [base]: "" };
  for (const variant of Object.keys(PHONE_TOKEN_VARIANTS)) tokens[`${base}.${variant}`] = "";
  if (value === null || value === undefined || value === "") return tokens;
  try {
    tokens[base] = formatPhone(value, options.defaultFormat, options.country);
    for (const [variant, format] of Object.entries(PHONE_TOKEN_VARIANTS)) tokens[`${base}.${variant}`] = formatPhone(value, format, options.country);
  } catch {
    tokens[base] = String(value); // historic invalid value: data, not a dialling target
  }
  return tokens;
}

async function customPhoneKeys(tenantId: string, client?: Queryable) {
  return query<{ key: string; object: "lead" | "opportunity" }>(
    `select fd.key, od.name as object from "FieldDefinition" fd join "ObjectDefinition" od on od.id = fd."objectId" and od."tenantId" = fd."tenantId"
      where fd."tenantId" = $1 and fd."isCustom" = true and fd."deletedAt" is null and upper(fd.type) = 'PHONE' and od.name in ('lead', 'opportunity')`,
    [tenantId], client,
  );
}

export async function recordPhoneTokens(tenantId: string, input: { lead?: Record<string, any> | null; opportunity?: Record<string, any> | null; ownerPhone?: string | null; agentPhone?: string | null; recipient?: string | null }, options: { defaultFormat?: PhoneFormat; agentFormat?: PhoneFormat; client?: Queryable } = {}) {
  const settings = await getTenantPhoneSettings(tenantId, options.client);
  const base = { country: settings.defaultPhoneCountry, defaultFormat: options.defaultFormat ?? settings.phoneDisplayFormat };
  const tokens: Record<string, string> = {};
  if (input.lead) Object.assign(tokens, phoneTokenSet("lead.phone", input.lead.phone, base));
  for (const field of input.lead || input.opportunity ? await customPhoneKeys(tenantId, options.client) : []) {
    const record = field.object === "lead" ? input.lead : input.opportunity;
    if (record) Object.assign(tokens, phoneTokenSet(`${field.object}.${field.key}`, record.customFields?.[field.key], base));
  }
  let ownerPhone = input.ownerPhone;
  const ownerId = input.lead?.ownerId ?? input.opportunity?.ownerId;
  if (ownerPhone === undefined && ownerId) ownerPhone = (await queryOne<{ phone: string | null }>('select phone from "User" where "tenantId" = $1 and id = $2', [tenantId, ownerId], options.client))?.phone ?? null;
  if (ownerPhone !== undefined) Object.assign(tokens, phoneTokenSet("owner.phone", ownerPhone, base));
  if (input.agentPhone !== undefined) Object.assign(tokens, phoneTokenSet("agent.phone", input.agentPhone, { ...base, defaultFormat: options.agentFormat ?? base.defaultFormat }));
  if (input.recipient !== undefined) Object.assign(tokens, phoneTokenSet("recipient", input.recipient, base));
  return tokens;
}
```
     `PHONE_FORMATS` import is only for type-checking `defaultFormat`; drop it if unused. `import "server-only"` makes a client import fail at build time (the package ships with Next; check `node_modules/server-only` exists, else skip the line and rely on A9-16's guard test).

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/phone-tokens.test.ts`.

- [ ] **Step 5: verify.** `npx tsc --noEmit -p .`. `/usr/bin/grep -n "libphonenumber\|@/lib/phone\"" src/lib/phone-token-names.ts` → nothing but `@/lib/phone-formats`.

---
### Task A9-10: Tokens in external push, outgoing webhooks, marketplace mappings and automation steps

**Why:** Owner decision 3: integrations and connectors must offer every phone format. Push has six ad-hoc tokens for the lead phone only; webhooks and marketplace mappings offer one format per subscription/mapping; automation app-action inputs reformat only fields ending in `phone`.

**Files:**
- `src/lib/repositories/external-integrations-postgres.ts` (`resolveExternalPushRequest` `:268-288`, `resolvePushTokens` `:208-221`)
- `src/lib/server/webhook-outbox.ts:141`; `src/lib/phone.ts` (`formatPhonePayload` `:89-99`)
- `src/lib/server/marketplace-sync.ts` (`MAPPABLE_FIELDS` `:19`, `setFieldMappings` `:92-113`, `applyFieldMapping` `:116-128`)
- `src/lib/repositories/automations-postgres.ts` (webhook step `:866-872`; `call_app_action` `:881-887`)
- Test: extend `tests/external-integrations*.test.ts`, `tests/webhook-outbox.test.ts`, `tests/marketplace-sync*.test.ts`; create `tests/automation-phone-tokens.test.ts`

**Interfaces:**
- Push: tokens = `resolvePushTokens(...)` (unchanged; it already exposes every `Lead` column as `lead.<column>`, **including** the new `lead.phoneCountryCode` = `"91"` and `lead.phoneNational`) **overlaid** with `withAliases(await recordPhoneTokens(tenantId, { lead, opportunity }, { defaultFormat: integration.config.phoneFormat ?? "DASHED" }), PHONE_TOKEN_ALIASES.externalPush)`. The overlay wins, so `{{lead.phoneCountryCode}}` keeps today's meaning `+91` (owner A9 decision 2) and `{{lead.phoneNational}}` is the same value either way.
- `formatPhonePayload(value, format, country, options?: { withFormats?: boolean })` — with `withFormats`, each known phone key `k` that parses gets a sibling `` `${k}Formats` `` = `{ e164, dashed, digits, national, countryCode, countryCodeDigits, nationalDial }`. Webhooks pass `withFormats: true`; the automation webhook step too.
- Marketplace: `MAPPABLE_FIELDS.leads` gains `phone.e164`, `phone.dashed`, `phone.digits`, `phone.national`, `phone.countryCode`, `phone.countryCodeDigits`, `phone.nationalDial`. These are **outbound only**: `setFieldMappings` refuses them for nothing else, but `applyFieldMapping(…, "toCrm")` ignores a mapping whose `crmField` contains a dot (the CRM never writes a variant).
- Automation app-action input: a full-string `{{lead.phone.e164}}` (or any phone token) resolves from `recordPhoneTokens(…, { defaultFormat: nodeData.phoneFormat })` before falling back to `valueAtPath`. The step's `phoneFormat` still drives the bare `{{phone}}`/`{{lead.phone}}` as today.

- [ ] **Step 1: failing tests.**
  1. Push (`previewExternalIntegrationPush` test, with the lead row mocked as `{ id: "l", phone: "+919876543210", phoneCountryCode: "91", phoneNational: "9876543210", ownerId: "u-2" }` and owner phone `+919000000001`), template:
```json
{"a":"{{lead.phone}}","b":"{{lead.phone.e164}}","c":"{{lead.phone.countryCodeDigits}}","d":"{{lead.phoneE164}}","e":"{{lead.phoneCountryCode}}","f":"{{owner.phone.national}}","g":"{{lead.phone.nationalDial}}"}
```
     with `config.phoneFormat: "DIGITS"` → body `{ a: "919876543210", b: "+919876543210", c: "91", d: "+919876543210", e: "+91", f: "9000000001", g: "09876543210" }`, `unresolvedTokens: []`.
  2. `tests/webhook-outbox.test.ts`: a `LEAD_CREATED` payload `{ phone: "+919876543210", notes: "+91…" }` with subscription `phoneFormat: "E164"` signs a body whose `data` is `{ phone: "+919876543210", phoneFormats: { e164: "+919876543210", dashed: "+91-9876543210", digits: "919876543210", national: "9876543210", countryCode: "+91", countryCodeDigits: "91", nationalDial: "09876543210" }, notes: "+91…" }`, and the HMAC is over that exact body. A payload with a legacy invalid phone gets no `phoneFormats` sibling.
  3. Marketplace: `applyFieldMapping({ phone: "+919876543210" }, [{ crmField: "phone.countryCodeDigits", appField: "cc" }, { crmField: "phone.national", appField: "mobile" }, { crmField: "phone", appField: "full", phoneFormat: "DASHED" }], "toApp")` → `{ cc: "91", mobile: "9876543210", full: "+91-9876543210" }`; the same mappings `"toCrm"` with `{ cc: "1", mobile: "x", full: "+12025550123" }` → `{ phone: "+12025550123" }` only. `setFieldMappings` accepts `phone.e164` for `leads` and refuses `phone.fax` (`INVALID_CRM_FIELD:phone.fax`).
  4. `tests/automation-phone-tokens.test.ts`: a `call_app_action` node with `input: { to: "{{lead.phone.e164}}", cc: "{{lead.phone.countryCodeDigits}}", name: "{{name}}", bare: "{{phone}}" }`, `phoneFormat: "DIGITS"`, record `{ name: "Asha", phone: "+919876543210" }` → `invokeAppAction` receives `{ to: "+919876543210", cc: "91", name: "Asha", bare: "919876543210" }`.

- [ ] **Step 2: run, expected failure.** New tokens unresolved; no `phoneFormats`; `phone.*` mapping fields refused.

- [ ] **Step 3: implementation.**
  - Push (`:274-279`), replace the `if (tokens["lead.phone"]) { … }` block:
```ts
  const lead = leadId ? { ...Object.fromEntries(Object.entries(tokens).filter(([key]) => key.startsWith("lead.")).map(([key, value]) => [key.slice(5), value])), customFields: await leadCustomFields(tenantId, leadId) } : null;
  const opportunity = opportunityId ? { ownerId: tokens["opportunity.ownerId"], customFields: await opportunityCustomFields(tenantId, opportunityId) } : null;
  const format = isPhoneFormat(integration.config?.phoneFormat) ? integration.config.phoneFormat : "DASHED";
  Object.assign(tokens, withAliases(await recordPhoneTokens(tenantId, { lead, opportunity }, { defaultFormat: format }), PHONE_TOKEN_ALIASES.externalPush));
```
    `leadCustomFields`/`opportunityCustomFields`: one `loadCustomFieldValues(tenantId, "LEAD", [leadId])` call (`custom-field-values-postgres.ts:116`) returning `.get(leadId) ?? {}`. Push's existing default stays `DASHED` (the integration form already shows the selector with DASHED as the default; changing it would silently change live pushes).
  - `formatPhonePayload` gains `options.withFormats`; inside the phone-key branch:
```ts
      try {
        const formatted = formatPhone(item, format, country);
        if (!options.withFormats) return [[key, formatted]];
        return [[key, formatted], [`${key}Formats`, Object.fromEntries(Object.entries(PHONE_TOKEN_VARIANTS).map(([variant, f]) => [variant, formatPhone(item, f, country)]))]];
      } catch { return [[key, item]]; }
```
    and switch the `Object.fromEntries(Object.entries(value).map(...))` to `flatMap` so one key can produce two entries. Don't add a sibling if the payload already has a key with that name.
  - `webhook-outbox.ts:141`: pass `{ withFormats: true }` and change the fallback `"DASHED"` to `"E164"` (decision 1; the column default is E164 after A9-2).
  - Marketplace:
```ts
const PHONE_VARIANT_FIELDS = Object.keys(PHONE_TOKEN_VARIANTS).map(variant => `phone.${variant}`);
// MAPPABLE_FIELDS.leads: [...existing, ...PHONE_VARIANT_FIELDS]
// applyFieldMapping, inside the loop:
    if (direction === "toCrm" && crmField.includes(".")) continue; // variants are outbound only
    const variant = crmField.startsWith("phone.") ? PHONE_TOKEN_VARIANTS[crmField.slice(6) as PhoneTokenVariant] : null;
    const sourceKey = direction === "toApp" ? (variant ? "phone" : crmField) : appField;
    …
      result[targetKey] = direction === "toApp" && variant ? safeFormat(record.phone, variant)
        : direction === "toApp" && crmField === "phone" && isPhoneFormat(phoneFormat) ? safeFormat(record.phone, phoneFormat) : record[sourceKey];
```
    `safeFormat` = `formatPhone` in a try/catch returning the stored text for a legacy invalid value (today a bad legacy value throws inside the sync). `mapped.add("phone")` for variant rows so the unmapped pass-through doesn't add `phone` twice — read `:116-135` first and keep its pass-through rule.
  - Automation webhook step (`:866-872`): `formatPhonePayload(record, format, country, { withFormats: true })`; fallback `"DASHED"` stays for the step (the step dialog defaults to DASHED, `step-settings-dialog.tsx:770`).
  - `call_app_action` (`:881-887`):
```ts
    const phoneTokens = await recordPhoneTokens(user.tenantId, { lead: entityType === "LEAD" ? record : (record.lead ?? null), opportunity: entityType === "OPPORTUNITY" ? record : null }, { defaultFormat: isPhoneFormat(nodeData.phoneFormat) ? nodeData.phoneFormat : "DASHED", client });
    for (const [key, value] of Object.entries(rawInput)) {
      const match = typeof value === "string" ? value.match(/^\{\{\s*(.+?)\s*\}\}$/) : null;
      const path = match?.[1];
      if (path && path in phoneTokens) { resolvedInput[key] = phoneTokens[path]; continue; }
      resolvedInput[key] = path ? valueAtPath(record, path) : value;
      if (path && /(^|\.)phone$/.test(path) && isPhoneFormat(nodeData.phoneFormat)) resolvedInput[key] = formatPhone(resolvedInput[key], nodeData.phoneFormat);
    }
```
    (A bare `{{phone}}` isn't a key of `phoneTokens`, so it keeps the old behaviour; `{{lead.phone}}` is a key and uses the step's format — same result as today.)

- [ ] **Step 4: run, expected pass.** The four test files.

- [ ] **Step 5: verify.** Locally: Integrations → External System Push → template `{"cc":"{{lead.phone.countryCodeDigits}}","n":"{{lead.phone.national}}"}` → Preview shows `91` / `9876543210`. Webhooks → subscription to `https://webhook.site/...` is not allowed locally (no outbound); instead run `npx vitest run tests/webhook-outbox.test.ts` and inspect a queued row with `select payload from "WebhookOutbox" order by "createdAt" desc limit 1` (payload is stored unformatted; the format is applied at delivery).

---

### Task A9-11: Click-to-call custom provider — `{{…}}` tokens, correct escaping, `@` aliases

**Why:** Click-to-call merges `@Tokens` by split/join; it URL-encodes only the URL (`crm.ts:2341`), puts raw values in headers and in the JSON body template (a lead name with `"` breaks the JSON). Owner decision 3 asks for the shared scheme with proper escaping.

**Files:** `src/lib/server/crm.ts` `buildClickToCallPayloadForTenant` (`:2303-2360`, current code: plain `fetch`, header values returned in `request.headers`). Test: extend `tests/click-to-call.test.ts`.

**Interfaces:** Consumes `recordPhoneTokens`, `withAliases`, `PHONE_TOKEN_ALIASES.clickToCall`, `renderTokens`, `escapeToken`. Produces: URL, header values and body rendered with `{{…}}` **and** the `@` aliases; escape = `url` for the URL, `header` for header values, `json` for the body when `clickToCallRequestType` is `JSON`, `form` when it is `FORM`/`URLENCODED` (check the accepted values in `section-phone-system.tsx`), else `none`. Non-phone tokens join the same map: `{{lead.name}}`, `{{lead.id}}`, `{{agent.email}}` (aliases `@LeadName`/`@leadName`, `@LeadId`/`@leadId`, `@AgentEmail`/`@agentEmail`). The customer number used for compliance and logging stays `phoneNumber` (now E.164).

- [ ] **Step 1: failing test** (in `tests/click-to-call.test.ts`, reusing its settings mock):
```ts
  it("renders {{…}} and @ tokens with per-part escaping (A9-11)", async () => {
    mockTelephonyConfig({
      provider: "custom", phoneFormat: "DIGITS", agentPhoneFormat: "E164", clickToCallRequestType: "JSON",
      clickToCallUrl: "https://dial.example/call?to={{lead.phone.e164}}&agent=@agentPhone&name={{lead.name}}",
      clickToCallHeaders: [{ key: "X-Agent", value: "{{agent.phone.national}}\r\nX-Evil: 1" }],
      clickToCallTemplate: '{"to":"@leadPhone","cc":"{{lead.phone.countryCodeDigits}}","name":"{{lead.name}}"}',
    });
    mockLead({ id: "lead-1", name: 'Asha "A" & Co', phone: "+919876543210" });
    const result = await buildClickToCallPayloadForTenant({ ...user, phone: "+919000000001" }, { phoneNumber: "9876543210", leadId: "lead-1", execute: false });
    expect(result.request.url).toBe("https://dial.example/call?to=%2B919876543210&agent=%2B919000000001&name=Asha%20%22A%22%20%26%20Co");
    expect(JSON.parse(result.request.body)).toEqual({ to: "919876543210", cc: "91", name: 'Asha "A" & Co' });
    expect(result.request.headers["X-Agent"]).toBe("9000000001X-Evil: 1"); // CR/LF stripped: the value can't add a header
  });
```
  (A6-3a later stops returning header values to the browser; it will change this assertion to check the outgoing request instead. See "What later sections must do".)

- [ ] **Step 2: run, expected failure.** `{{…}}` stays literal; the body name breaks `JSON.parse`.

- [ ] **Step 3: implementation.** Replace `customerOutput`, `agentOutput`, `variants`, `replacements` and `merge` (`:2323-2348`):
```ts
  const customerFormat = isPhoneFormat(config.phoneFormat) ? config.phoneFormat : "DASHED";
  const agentFormat = isPhoneFormat(config.agentPhoneFormat) ? config.agentPhoneFormat : "E164";
  const agentPhone = String((user as any).phone ?? config.defaultAgentNumber ?? config.outboundCallerId ?? "");
  const phoneTokens = await recordPhoneTokens(user.tenantId!, { lead: { ...(lead ?? {}), phone: phoneNumber }, agentPhone }, { defaultFormat: customerFormat, agentFormat });
  const tokens = withAliases({
    ...phoneTokens,
    "lead.name": lead?.name ?? "", "lead.id": leadId ?? "", "agent.email": user.email ?? "",
  }, { ...PHONE_TOKEN_ALIASES.clickToCall, "@LeadName": "lead.name", "@leadName": "lead.name", "@LeadId": "lead.id", "@leadId": "lead.id", "@AgentEmail": "agent.email", "@agentEmail": "agent.email" });
  const atTokens = Object.keys(tokens).filter(key => key.startsWith("@")).sort((a, b) => b.length - a.length);
  const merge = (value: unknown, escape: TokenEscape) => {
    let text = renderTokens(String(value ?? ""), tokens, { escape });
    for (const token of atTokens) text = text.split(token).join(escapeToken(tokens[token], escape));
    return text;
  };
  const customerOutput = tokens["lead.phone"];
  const bodyEscape: TokenEscape = requestType === "JSON" ? "json" : requestType === "FORM" ? "form" : "none";
```
  then `url = merge(config.clickToCallUrl ?? "", "url")`, header values `merge(header.value, "header")`, body `merge(config.clickToCallTemplate, bodyEscape)`. Move `requestType` above `merge`. Keep `phoneNumber` (used for compliance and logging) as `formatPhone(input.phoneNumber ?? input.toNumber ?? "", "E164", phoneCountry)`. The lead passed to `recordPhoneTokens` carries the **dialled** number, not the lead's stored phone (a rep may dial another number from the lead page).

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/click-to-call.test.ts` (A6's existing cases still pass: `@leadPhone` etc. render as before; only escaping in headers/body is new).

- [ ] **Step 5: verify.** Settings → Integrations → Phone system → custom provider; URL `http://127.0.0.1:3000/api/health?to={{lead.phone.e164}}` (local only); "Generate payload" with execute off shows `to=%2B91…`.

---

### Task A9-12: Messaging — connector templates, message templates, automation message steps

**Why:** The SMS/WhatsApp HTTP connector has its own `recipient*` token names (`communications.ts:1050`); message templates and campaigns expose `{{phone}}` as the raw stored value (`marketing-communications.ts:90`), which becomes E.164 after this section; automation message steps send the builder text with no merge at all (`automations-postgres.ts:650-705`).

**Files:** `src/lib/server/communications.ts` (`replacePayloadTokens` `:1028-1043`, `sendGenericHttp` `:1046-1051`, template render `:850-854`); `src/lib/server/marketing-communications.ts` (`leadTokens` `:84-97`, call sites `:392-393,506-507`); `src/lib/repositories/automations-postgres.ts` (`send_email` step `:650-705`). Test: extend `tests/communications*.test.ts`, `tests/marketing-communications*.test.ts`; add to `tests/automation-phone-tokens.test.ts`.

**Interfaces:**
- Connector: tokens = `withAliases(phoneTokenSet("recipient", message.recipient, { country, defaultFormat: provider.config.phoneFormat ?? "E164" }), PHONE_TOKEN_ALIASES.messaging)` plus the existing `subject`, `body`, `sender` (A4-1 and A4-4 later add `outboxId` and `unsubscribeUrl` to the same map). Header templates are rendered with `escape: "header"` (body templates are rendered on parsed JSON leaves and then `JSON.stringify`'d, so `none`).
- Templates and campaigns: `leadTokens(lead, extra)` becomes `async leadTokens(tenantId, lead, extra, client?)` adding `recordPhoneTokens(tenantId, { lead }, { client })` (workspace display format) and the alias `phone → lead.phone`. `queueCommunicationForTenant`'s `input.tokens` callers that pass a lead (`/usr/bin/grep -n "tokens:" src/lib/server/*.ts`) get the same map.
- Automation message steps (`send_email` with channel EMAIL/SMS/WHATSAPP and its fallback): `body`/`subject`/`fallbackMessage` are rendered with `renderTokens(text, tokens, { escape: channel === "EMAIL" ? "html" : "none" })`, where `tokens = { ...await recordPhoneTokens(user.tenantId, { lead: leadOf(record), opportunity: opportunityOf(record) }, { client }), ...recordTextTokens(record) }` and `recordTextTokens` gives `lead.name`, `lead.email`, `lead.company`, `owner.name` (the minimum a message needs; everything else stays literal and unresolved). **This adds merging where there was none** — a step text that already contains `{{…}}` would now change. Step 5 checks production for such steps first.

- [ ] **Step 1: failing tests.**
  - Connector: provider `config.phoneFormat: "NATIONAL"`, `bodyTemplate: { to: "{{recipient}}", full: "{{recipient.e164}}", cc: "{{recipient.countryCodeDigits}}", old: "{{recipientE164}}", older: "{{phoneDigits}}" }`, recipient `+919876543210` → fetch body `{ to: "9876543210", full: "+919876543210", cc: "91", old: "+919876543210", older: "919876543210" }`; a header template `"X-To": "{{recipient.e164}}\n"` → `"+919876543210"`.
  - Campaign: a campaign body `Call {{owner.phone.national}} or reply to {{phone}}` for a lead `+919876543210` owned by a user `+919000000001` with workspace display `DASHED` → `Call 9000000001 or reply to +91-9876543210`.
  - Automation: a `send_email` step, channel SMS, message `Hi {{lead.name}}, your counsellor is on {{owner.phone}}` → queued body `Hi Asha, your counsellor is on +91-9000000001`; channel EMAIL with a lead name `<b>` → `&lt;b&gt;`.

- [ ] **Step 2: run, expected failure.**

- [ ] **Step 3: implementation.**
  - `sendGenericHttp` (`:1047-1051`):
```ts
  if (message.channel !== "EMAIL") {
    const country = await getPhoneInputCountry(message.tenantId, message.recipient);
    const format = isPhoneFormat(provider.config?.phoneFormat) ? provider.config.phoneFormat : "E164";
    const phoneTokens = withAliases(phoneTokenSet("recipient", message.recipient, { country, defaultFormat: format }), PHONE_TOKEN_ALIASES.messaging);
    message = { ...message, phoneTokens, recipient: phoneTokens.recipient };
  }
```
    `replacePayloadTokens` keeps `...message.phoneTokens` first and `recipient: message.recipient` (same value). For headers, call `replacePayloadTokens(provider.config?.headers ?? {}, message, sender, "header")` and thread an `escape` parameter into `renderTemplate` → switch `renderTemplate` to `renderTokens` from `phone-token-names` (same `{{key}}` syntax; `tokenDefaults` become the fallback: `renderTokens(text, { ...tokenDefaults, ...tokens })` with empty-string tokens falling back — keep `renderTemplate`'s signature as a thin wrapper so the AI-assistant and case-macro callers don't change).
  - `marketing-communications.ts`: make `leadTokens` async as above and `await` it at `:506`; the test send at `:392-393` uses a sample lead `{ name: "Test Recipient", phone: "+919876543210" }` so the preview shows real-looking values.
  - Automation step: build `tokens` once at the top of the `send_email` branch and render `body`, `nodeData.subject`, `nodeData.fallbackMessage`, `nodeData.fallbackSubject`.

- [ ] **Step 4: run, expected pass.**

- [ ] **Step 5: verify.** Before deploy, on production (read-only): `select id, name from "AutomationV2" where definition::text ~ '\{\{' and definition::text ~ '"send_email"'` (check the real column name with `\d "AutomationV2"`) — list them for the owner; their literal `{{…}}` text will start merging. Locally: Settings → Messaging → HTTP SMS connector with `{"to":"{{recipient.digits}}"}` → "Send test" to a sandbox endpoint is not possible offline; use the unit test.

---

### Task A9-13: Voice-bot placeholders — variants and the owner's phone

**Why:** Voice-bot placeholders allow one dot level (`(lead|opportunity|owner)\.([A-Za-z0-9_]+)`, `src/lib/voice-bot-placeholders.ts:6`), so `{{lead.phone.national}}` is "not a valid placeholder" today; `{{lead.phone}}` reads the raw stored value (E.164 after this section, which a TTS voice reads digit by digit with "plus").

**Files:** `src/lib/voice-bot-placeholders.ts`; `src/lib/voice-bot-config.ts` (`callerDetails` schema `:90`, `STANDARD_CALLER_DETAILS` `:127-142`); `src/lib/server/voice-bots.ts` (`resolveCallerDetails` `:320-352`). Test: extend `tests/voice-bot-placeholders*.test.ts` (`/usr/bin/grep -ln renderPlaceholders tests`).

**Interfaces:**
- Placeholder grammar: `{{(lead|opportunity|owner).<field>[.<variant>][|fallback]}}` where `<variant>` ∈ `Object.keys(PHONE_TOKEN_VARIANTS)`. `findPlaceholders` returns `key` = full key (`lead.phone.national`) and a new `field` = `lead.phone`.
- `placeholdersOutsideDetails` checks `field` (a variant is allowed when its phone field is a caller detail).
- `STANDARD_CALLER_DETAILS` adds `{ key: "owner.phone", label: "Owner phone", group: "Owner" }` (opt-in; the default `callerDetails` stays `["lead.name", "owner.name"]`).
- `resolveCallerDetails` merges `recordPhoneTokens(tenantId, { lead, opportunity })` (workspace display format) into `all` for allowed fields: a variant key is included when its base field is allowed.

- [ ] **Step 1: failing test.**
```ts
import { describe, expect, it } from "vitest";
import { findMalformedPlaceholders, placeholdersOutsideDetails, renderPlaceholders } from "@/lib/voice-bot-placeholders";

describe("voice-bot phone placeholders (A9-13)", () => {
  const text = "I'll text {{lead.phone.national|your number}}; your counsellor is on {{owner.phone}}.";
  it("accepts phone variants", () => {
    expect(findMalformedPlaceholders(text)).toEqual([]);
    expect(findMalformedPlaceholders("{{lead.phone.fax}}")).toEqual(["{{lead.phone.fax}}"]);
  });
  it("a variant is allowed when its phone field is a caller detail", () => {
    expect(placeholdersOutsideDetails(text, ["lead.phone"])).toEqual(["owner.phone"]);
    expect(placeholdersOutsideDetails(text, ["lead.phone", "owner.phone"])).toEqual([]);
  });
  it("renders variant values", () => {
    expect(renderPlaceholders(text, { "lead.phone.national": "9876543210", "owner.phone": "+91-9000000001" }))
      .toBe("I'll text 9876543210; your counsellor is on +91-9000000001.");
  });
});
```
- [ ] **Step 2: run, expected failure.** `{{lead.phone.national|…}}` is malformed.
- [ ] **Step 3: implementation.**
```ts
import { PHONE_TOKEN_VARIANTS } from "@/lib/phone-token-names";
const VARIANTS = Object.keys(PHONE_TOKEN_VARIANTS).join("|");
const PLACEHOLDER = new RegExp(`\\{\\{\\s*(lead|opportunity|owner)\\.([A-Za-z0-9_]+)(?:\\.(${VARIANTS}))?\\s*(?:\\|([^{}]*))?\\}\\}`, "g");
export type Placeholder = { token: string; key: string; field: string; fallback: string | null };
// findPlaceholders: key = variant ? `${entity}.${name}.${variant}` : `${entity}.${name}`, field = `${entity}.${name}`
// placeholdersOutsideDetails: filter on placeholder.field
// renderPlaceholders: (_t, entity, name, variant, fallback) => display(values[variant ? `${entity}.${name}.${variant}` : `${entity}.${name}`]) || fallback
```
  In `resolveCallerDetails`, after building `all`: `Object.assign(all, await recordPhoneTokens(requireTenantId(user), { lead, opportunity }))` **before** the custom-field loop (so phone fields keep their formatted values), then filter with `allowed.has(key) || allowed.has(key.split(".").slice(0, 2).join("."))`. `owner.phone` comes from `recordPhoneTokens` (owner lookup by `ownerId`). The bot service receives only allowed keys (decision 31 unchanged).
- [ ] **Step 4: run, expected pass.**
- [ ] **Step 5: verify.** Voice bot builder → add caller detail "Lead phone" → opening line `Is {{lead.phone.national}} still your number?` → preview with a real lead says `Is 9876543210 still your number?`; the warning list is empty.

---
### Task A9-14: Show the available tokens in every builder

**Why:** Owner decision 3: tokens must be discoverable where templates are written. Today only `docs/PHONE_NUMBER_STANDARD.md` lists them.

**Files:**
- Create `src/components/common/phone-token-help.tsx`
- Add it to: `src/app/dashboard/settings/integrations/section-external-push.tsx` (next to the payload template, `:45`), `section-messaging.tsx` (next to the body/header templates, `:54`), `section-phone-system.tsx` (click-to-call URL/headers/template), `section-webhooks.tsx` (under the format select: explains `phoneFormats`), `marketplace/page.tsx` (mapping rows, `:1743`: the CRM-field select gains the `phone.*` options with labels "Phone — country code (digits)" etc.), `src/app/dashboard/automations-v2/[id]/step-settings-dialog.tsx` (webhook `:770`, app action `:926`, send message step), the message-template editor and campaign editor (`/usr/bin/grep -rln "{{" src/app/dashboard/marketing src/app/dashboard/settings/messaging`), the voice-bot builder's placeholder list (`/usr/bin/grep -rln "callerDetails" src/components/voice-bots`).
- Test: create `tests/phone-token-help.test.tsx` (React Testing Library, as other component tests do: `/usr/bin/grep -ln "@testing-library/react" tests | head -1`).

**Interfaces:** `<PhoneTokenHelp context={PhoneTokenContext} customPhoneFields?={…} onInsert?={(token) => void} />` — a collapsible "Phone tokens" disclosure (closed by default) listing token, meaning and example (`+919876543210`), aliases under "Older names (still work)". Each token has a copy button (`aria-label="Copy {{lead.phone.e164}}"`); with `onInsert`, an "Insert" button instead. Uses `phoneTokenHelp()` (client-safe, A9-9). Follows `27_UI_DESIGN_STANDARD.md` (text sizes, muted help text, 44 px touch targets on mobile).

- [ ] **Step 1: failing test.**
```tsx
import { render, screen, fireEvent } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PhoneTokenHelp } from "@/components/common/phone-token-help";

describe("PhoneTokenHelp", () => {
  it("lists the context's tokens and older names, and inserts on click", () => {
    const onInsert = vi.fn();
    render(<PhoneTokenHelp context="clickToCall" onInsert={onInsert} />);
    fireEvent.click(screen.getByRole("button", { name: /phone tokens/i }));
    expect(screen.getByText("{{lead.phone.e164}}")).toBeTruthy();
    expect(screen.getByText("{{agent.phone.national}}")).toBeTruthy();
    expect(screen.getByText("@leadPhone")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Insert {{lead.phone.e164}}" }));
    expect(onInsert).toHaveBeenCalledWith("{{lead.phone.e164}}");
  });
  it("shows custom Phone fields", () => {
    render(<PhoneTokenHelp context="externalPush" customPhoneFields={[{ object: "lead", key: "parentPhone", label: "Parent phone" }]} />);
    fireEvent.click(screen.getByRole("button", { name: /phone tokens/i }));
    expect(screen.getByText("{{lead.parentPhone.countryCodeDigits}}")).toBeTruthy();
  });
});
```
- [ ] **Step 2: run, expected failure.** Module not found.
- [ ] **Step 3: implementation.** Build the component with the existing `Collapsible` (or a `<details>` styled like other help blocks; check `src/components/ui`), a `Table` of rows from `phoneTokenHelp(context, customPhoneFields)`. Custom Phone fields come from `GET /api/custom-fields?object=lead` (filter `type === "PHONE"`) in each host page that already loads fields; otherwise omit. In the marketplace mapping select, add the seven `phone.*` CRM fields with readable labels; hide the per-row `PhoneFormatSelect` for them (their format is fixed).
- [ ] **Step 4: run, expected pass.**
- [ ] **Step 5: verify.** Dev server, as an admin, at 375 px and desktop width: each listed screen shows "Phone tokens"; copy/insert works; no horizontal scroll on mobile (the table scrolls inside its own container). Keyboard: the disclosure and every button are reachable and labelled.

---

### Task A9-15: On-screen display format and the display sweep

**Why:** Owner decision 1: storage is E.164 and the display format is applied only on screen. Today the screens print the stored value (DASHED); after A9-3/A9-7 they would print `+919876543210`.

**Files:**
- Create `src/components/common/phone-text.tsx`; modify `src/lib/phone-client.ts` (A9-16) with `displayPhone`
- Modify `src/lib/date-format.ts` (`GeneralDisplaySettings` + `saveDisplaySettings` `:24-40`) and `src/providers/general-settings-provider.tsx` (pass `phoneDisplayFormat`)
- Modify `src/app/dashboard/settings/workspace/page.tsx` (new select "Phone display format" next to the default phone country, `:125`)
- Sweep (replace `{x.phone}` text with `<PhoneText value={x.phone} />`, and `tel:`/`wa.me` hrefs with `telHref(x.phone)` / `whatsAppHref(x.phone)`):
  - `src/app/dashboard/leads/columns.tsx:131-139`, `leads/page.tsx:454,466`, `leads/[id]/page.tsx:231,269-273,331,395`, `leads/lead-quick-view.tsx:96-99`
  - `src/app/dashboard/opportunities/[id]/page.tsx:197,279-281,369`
  - `src/app/dashboard/lists/[id]/page.tsx:203`, `settings/access/users/page.tsx:190`
  - `src/app/dashboard/call-center/page.tsx:130,440`, `call-center/campaigns/[id]/page.tsx:114`
  - `src/app/dashboard/settings/integrations/section-phone-system.tsx:576-577` (call log), the phone suppression list in the same file
  - `src/components/leads/lead-contact-card.tsx:117-150` (copy-to-clipboard copies the **displayed** text)
  - `src/components/search/global-search.tsx:360`, `src/components/voice-bots/builder/calls-panel.tsx:135,170,205`
  - the phone review page `src/app/dashboard/settings/workspace/phone-review/page.tsx` (shows invalid values as stored; leave raw)
  - then `/usr/bin/grep -rnE "\.(phone|fromNumber|toNumber|requesterPhone)\b" src/app/dashboard src/components | /usr/bin/grep -v "PhoneText\|PhoneInput\|value=\|body\|payload"` and handle any new hit the same way (custom Phone field values on record pages: `dynamic-field.tsx` display mode and the record detail custom-field list → `PhoneText` when `field.type === "PHONE"`).
- Test: create `tests/phone-display.test.tsx`

**Interfaces:**
- `displayPhone(value: unknown, format: PhoneDisplayFormat): string` — `+919876543210` → `+91-9876543210` (DASHED) / `+919876543210` (E164) / `919876543210` (DIGITS); accepts a DASHED input too; anything that isn't `+` and 7–15 digits is returned unchanged (legacy values flagged for review stay visible as stored).
- `telHref(value): string | null` → `tel:+919876543210`; `whatsAppHref(value)` → `https://wa.me/919876543210`; null for non-E.164.
- `<PhoneText value className? />` renders `displayPhone(value, usePhoneDisplayFormat())` with `className="tabular-nums"` and `dir="ltr"`.
- `usePhoneDisplayFormat()` reads `getDisplaySettingsSnapshot().phoneDisplayFormat` via `useSyncExternalStore(subscribeDisplaySettings, …)` (same pattern the date helpers use), default `DASHED`.

- [ ] **Step 1: failing test.**
```tsx
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { displayPhone, telHref, whatsAppHref } from "@/lib/phone-client";
import { saveDisplaySettings } from "@/lib/date-format";
import { PhoneText } from "@/components/common/phone-text";

describe("phone display (A9-15)", () => {
  it.each([
    ["+919876543210", "DASHED", "+91-9876543210"], ["+919876543210", "E164", "+919876543210"], ["+919876543210", "DIGITS", "919876543210"],
    ["+12025550123", "DASHED", "+1-2025550123"], ["+442079460958", "DASHED", "+44-2079460958"], ["+91-9876543210", "E164", "+919876543210"],
    ["12", "DASHED", "12"], ["", "DASHED", ""],
  ] as const)("%s as %s → %s", (value, format, expected) => expect(displayPhone(value, format)).toBe(expected));
  it("links use E.164", () => {
    expect(telHref("+919876543210")).toBe("tel:+919876543210");
    expect(whatsAppHref("+919876543210")).toBe("https://wa.me/919876543210");
    expect(telHref("12")).toBeNull();
  });
  it("follows the workspace setting", () => {
    saveDisplaySettings({ phoneDisplayFormat: "E164" });
    render(<PhoneText value="+919876543210" />);
    expect(screen.getByText("+919876543210")).toBeTruthy();
  });
});
```
- [ ] **Step 2: run, expected failure.** Modules/exports missing.
- [ ] **Step 3: implementation.**
```ts
// src/lib/phone-client.ts (part; A9-16 has the rest)
export function splitE164(value: unknown): { countryCallingCode: string; nationalNumber: string } | null {
  const text = typeof value === "string" ? value.trim().replace(/^(\+\d{1,3})-/, "$1") : "";
  if (!/^\+[1-9]\d{6,14}$/.test(text)) return null;
  const digits = text.slice(1);
  for (const length of [1, 2, 3]) {
    const code = digits.slice(0, length);
    if (CALLING_CODES.has(code)) return { countryCallingCode: code, nationalNumber: digits.slice(length) };
  }
  return null;
}
export function displayPhone(value: unknown, format: PhoneDisplayFormat = "DASHED") {
  if (value === null || value === undefined) return "";
  const split = splitE164(value);
  if (!split) return String(value);
  if (format === "E164") return `+${split.countryCallingCode}${split.nationalNumber}`;
  if (format === "DIGITS") return `${split.countryCallingCode}${split.nationalNumber}`;
  return `+${split.countryCallingCode}-${split.nationalNumber}`;
}
export const telHref = (value: unknown) => { const s = splitE164(value); return s ? `tel:+${s.countryCallingCode}${s.nationalNumber}` : null; };
export const whatsAppHref = (value: unknown) => { const s = splitE164(value); return s ? `https://wa.me/${s.countryCallingCode}${s.nationalNumber}` : null; };
```
  Calling codes are prefix-free (ITU E.164), so the first match is the only match; A9-16's generated table test pins that property. Add `phoneDisplayFormat` to `GeneralDisplaySettings` (default `"DASHED"`), pass `tenantSettings.phoneDisplayFormat` in `GeneralSettingsProvider`, add the workspace select (choices `DASHED` "Country code - number (+91-9876543210)", `E164` "International (+919876543210)", `DIGITS` "Digits only (919876543210)"; saved via the existing PATCH, which A9-1 taught to accept it). Then do the sweep.
- [ ] **Step 4: run, expected pass.** `npx vitest run tests/phone-display.test.tsx` and the existing component tests touched by the sweep.
- [ ] **Step 5: verify.** Dev server: leads list, lead page, quick view, opportunity page, call centre, users list, global search, voice-bot calls panel all show `+91-9876543210`; switch the workspace to "International" → they show `+919876543210` without a reload of the data (the provider re-saves settings on navigation; a full reload is acceptable). `tel:` links dial `+919876543210`. A flagged invalid value still shows as stored with "Needs review".

---

### Task A9-16: Keep phone metadata out of the browser; the server stays the authority

**Why:** Owner decision 5. `PhoneInput`, `PhoneFormatSelect`, the workspace page and both form renderers import `@/lib/phone`, which pulls `libphonenumber-js/max` (≈ 157 KB metadata) into every page with a phone input, including the public form.

**Design:**
- `src/lib/phone-formats.ts`: `PHONE_FORMATS`, `PhoneFormat`, `isPhoneFormat`, `PHONE_DISPLAY_FORMATS`, `PhoneDisplayFormat`, `isPhoneDisplayFormat`, `PHONE_FORMAT_EXAMPLES` (static examples per format). No library import. `src/lib/phone.ts` re-exports them (server callers unchanged).
- `src/lib/phone-countries.generated.ts`: `export const PHONE_COUNTRY_CODES: ReadonlyArray<readonly [CountryCode, string]>` (≈ 245 entries, ≈ 4 KB) and `MAIN_COUNTRY_FOR_CALLING_CODE: Record<string, string>`, written by `scripts/generate-phone-countries.ts` from `libphonenumber-js/max` metadata (`country_calling_codes`; the first country listed is the main one). A unit test regenerates in memory and compares, so a library upgrade that changes the list fails the test until the file is regenerated.
- `src/lib/phone-client.ts` (client-safe): `PHONE_COUNTRIES` (same shape as today, names from `Intl.DisplayNames`), `phoneCountry`, `isPhoneCountry`, `splitE164`, `displayPhone`, `telHref`, `whatsAppHref`, and `loadPhoneParser(): Promise<typeof import("libphonenumber-js/min")>` (cached dynamic import — a separate chunk, fetched after the page renders).
- `PhoneInput`: imports only `@/lib/phone-client`. Starts loading the parser on mount. Until it has loaded, typing works and the emitted value is `${dial}-${digits}` (the server parses it). After loading, it emits `parsed.number` (**E.164**) when `/min` can parse it, else the raw `${dial}-${digits}`. **It never blocks or marks a value invalid on its own** — `/min` validates less strictly than `/max`, so it could pass a number the server refuses (the server's error is shown, as today), and it must never refuse a number the server would accept. Form validation for phone (zod schemas in the user dialogs and `DynamicFormRenderer`) stays "non-empty when required"; the server's `PhoneValidationError` message is shown under the field (it already is: `http.ts` maps it).
- `PhoneFormatSelect`: example from `PHONE_FORMAT_EXAMPLES[value]`.
- Guard test: no client module reaches `src/lib/phone.ts`, `src/lib/server/**` or `libphonenumber-js` other than `libphonenumber-js/min` by dynamic import.
- > **Amended after owner A9 decision 3 and "A9 runs first" (+1 h):** A8-1's shared form validator (`src/lib/forms/form-schema.ts`, written later) runs in the browser **and** on the server; as A8-1 is written it would import `phoneForStorage` from `@/lib/phone`, putting `/max` back into the public form (and failing this task's guard test). A9-16 therefore provides the two phone checks A8-1 must take by injection:
  ```ts
  // src/lib/phone-formats.ts (client-safe; PHONE_ERROR and CountryCode move here and are re-exported by @/lib/phone and @/lib/phone-client)
  export type PhoneAnswerCheck = (value: string, country: CountryCode) => { value: string } | { error: string };
  // The browser's check: any non-blank answer with 4+ digits passes as typed; the server decides.
  export const lenientPhoneCheck: PhoneAnswerCheck = (value) => (value.replace(/\D/g, "").length >= 4 ? { value } : { error: PHONE_ERROR });

  // src/lib/server/phone.ts (server only)
  export const strictPhoneCheck: PhoneAnswerCheck = (value, country) => {
    try { return { value: phoneForStorage(value, country) ?? "" }; } catch { return { error: PHONE_ERROR }; }
  };
  ```
  A8-1/A8-2 use them as listed in "What later sections must do". The browser shows only "required"/"too short" before submit; every real phone error comes back from the server by the question. The browser never refuses a number the server would accept.

**Files:** create `src/lib/phone-formats.ts`, `src/lib/phone-countries.generated.ts`, `scripts/generate-phone-countries.ts`, `src/lib/phone-client.ts`; modify `src/lib/server/phone.ts` (`strictPhoneCheck`); modify `src/lib/phone.ts` (re-export, `PHONE_COUNTRIES` from the generated table), `src/components/common/phone-input.tsx`, `src/components/common/phone-format-select.tsx`, `src/app/dashboard/settings/workspace/page.tsx:4`, `src/components/forms/contextual-forms-panel.tsx:15`, `src/components/forms/public-form-renderer.tsx:5`, `src/components/filters/filter-builder.tsx` (no change of import, but its emitted value becomes E.164). Tests: create `tests/client-phone-bundle.test.ts`, `tests/phone-countries-generated.test.ts`, extend `tests/phone-input*.test.tsx` if present.

- [ ] **Step 1: failing tests.**
  1. `tests/client-phone-bundle.test.ts`:
```ts
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Phase A, A9-16 (owner decision 5): phone metadata (libphonenumber-js/max, ~157 KB) stays on the
// server. Client code may load libphonenumber-js/min, and only lazily.
const SRC = path.resolve("src");
const files = (dir: string): string[] => readdirSync(dir).flatMap(name => {
  const full = path.join(dir, name);
  return statSync(full).isDirectory() ? files(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
});
const resolveImport = (from: string, spec: string) => {
  const base = spec.startsWith("@/") ? path.join(SRC, spec.slice(2)) : spec.startsWith(".") ? path.resolve(path.dirname(from), spec) : null;
  if (!base) return null;
  for (const candidate of [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts"), path.join(base, "index.tsx")]) if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  return null;
};
const STATIC_IMPORT = /^\s*(?:import|export)\s+(?!type\b)[^;]*?from\s+["']([^"']+)["']/gm;

function reachable(entry: string) {
  const seen = new Set<string>(); const packages = new Set<string>(); const stack = [entry];
  while (stack.length) {
    const file = stack.pop()!;
    if (seen.has(file)) continue; seen.add(file);
    for (const [, spec] of readFileSync(file, "utf8").matchAll(STATIC_IMPORT)) {
      const local = resolveImport(file, spec);
      if (local) stack.push(local); else packages.add(spec);
    }
  }
  return { files: seen, packages };
}

describe("client bundle has no phone metadata", () => {
  const clientEntries = files(SRC).filter(file => /^\s*["']use client["']/.test(readFileSync(file, "utf8")));
  it.each(clientEntries.map(file => [path.relative(SRC, file), file]))("%s", (_name, file) => {
    const { files: reached, packages } = reachable(file);
    expect([...reached].map(f => path.relative(SRC, f)).filter(f => f === "lib/phone.ts" || f.startsWith("lib/server/"))).toEqual([]);
    expect([...packages].filter(p => p.startsWith("libphonenumber-js"))).toEqual([]);
  });
});
```
     (Static imports only: `import("libphonenumber-js/min")` inside `loadPhoneParser` is a dynamic import and is allowed. `import type` lines are skipped.) Expect many entries; if some unrelated client file already reaches `lib/server/*` today, list it in an explicit `KNOWN` set with a comment rather than weakening the rule — and tell the owner.
  2. `tests/phone-countries-generated.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { getCountries, getCountryCallingCode } from "libphonenumber-js/max";
import { PHONE_COUNTRY_CODES } from "@/lib/phone-countries.generated";

describe("generated country table", () => {
  it("matches the installed libphonenumber-js metadata (run scripts/generate-phone-countries.ts after an upgrade)", () => {
    expect(new Map(PHONE_COUNTRY_CODES)).toEqual(new Map(getCountries().map(code => [code, getCountryCallingCode(code)])));
  });
  it("calling codes are prefix-free, so splitting E.164 is unambiguous", () => {
    const codes = [...new Set(PHONE_COUNTRY_CODES.map(([, code]) => code))];
    expect(codes.filter(a => codes.some(b => b !== a && b.startsWith(a)))).toEqual([]);
  });
});
```
  3. Create `tests/phone-answer-checks.test.ts`:
```ts
import { describe, expect, it } from "vitest";
import { lenientPhoneCheck, PHONE_ERROR } from "@/lib/phone-formats";
import { strictPhoneCheck } from "@/lib/server/phone";

// Phase A, A9-16: the two phone checks A8-1's shared form validator takes (browser lenient, server strict).
describe("phone answer checks", () => {
  it("the browser check passes a plausible answer as typed", () => {
    expect(lenientPhoneCheck("+91 98765 43210", "IN")).toEqual({ value: "+91 98765 43210" });
    expect(lenientPhoneCheck("12", "IN")).toEqual({ error: PHONE_ERROR });
  });
  it("the server check returns E.164 or the phone message", () => {
    expect(strictPhoneCheck("098765 43210", "IN")).toEqual({ value: "+919876543210" });
    expect(strictPhoneCheck("123456789012345", "IN")).toEqual({ error: PHONE_ERROR });
  });
});
```
  4. In a `PhoneInput` test (create `tests/phone-input.test.tsx` if none): with `vi.mock("libphonenumber-js/min", …)` delayed, typing `9876543210` with default country IN first emits `+91-9876543210`; after the parser resolves, the next keystroke emits E.164 `+919876543210`; typing `abc` emits `+91-abc` (no client-side refusal; the server decides).

- [ ] **Step 2: run, expected failure.** The bundle test fails for `components/common/phone-input.tsx`, `phone-format-select.tsx`, `settings/workspace/page.tsx`, `contextual-forms-panel.tsx`, `public-form-renderer.tsx` (and everything importing them); the generated-table test fails to import; `tests/phone-answer-checks.test.ts` can't import `lenientPhoneCheck`/`strictPhoneCheck`.

- [ ] **Step 3: implementation.**
  - `scripts/generate-phone-countries.ts`:
```ts
import { writeFileSync } from "node:fs";
import { getCountries, getCountryCallingCode } from "libphonenumber-js/max";
import metadata from "libphonenumber-js/metadata.max.json";
const rows = getCountries().map(code => `  ["${code}", "${getCountryCallingCode(code)}"],`).join("\n");
const main = Object.entries((metadata as any).country_calling_codes as Record<string, string[]>).map(([code, countries]) => `  "${code}": "${countries[0]}",`).join("\n");
writeFileSync("src/lib/phone-countries.generated.ts", `// Generated by scripts/generate-phone-countries.ts from libphonenumber-js. Do not edit.\nimport type { CountryCode } from "libphonenumber-js/core";\nexport const PHONE_COUNTRY_CODES: ReadonlyArray<readonly [CountryCode, string]> = [\n${rows}\n];\nexport const MAIN_COUNTRY_FOR_CALLING_CODE: Record<string, CountryCode> = {\n${main}\n} as Record<string, CountryCode>;\n`);
```
    (`import type` from `libphonenumber-js/core` is erased at build; the bundle test skips type-only imports. If the JSON import needs `resolveJsonModule`, check `tsconfig.json`; `tsx` handles it.)
  - `src/lib/phone-client.ts` (in addition to A9-15's functions):
```ts
import { PHONE_COUNTRY_CODES } from "@/lib/phone-countries.generated";
import type { CountryCode } from "libphonenumber-js/core";
export { type CountryCode };
export * from "@/lib/phone-formats";
const COUNTRY_SET = new Set(PHONE_COUNTRY_CODES.map(([code]) => code));
const CALLING_CODES = new Set(PHONE_COUNTRY_CODES.map(([, code]) => code));
export const isPhoneCountry = (value: unknown): value is CountryCode => typeof value === "string" && COUNTRY_SET.has(value as CountryCode);
export const phoneCountry = (value: unknown): CountryCode => isPhoneCountry(value) ? value : "IN";
export const PHONE_COUNTRIES = (() => {
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  return PHONE_COUNTRY_CODES.map(([code, calling]) => ({ code, dialCode: `+${calling}`, name: names.of(code) || code }))
    .sort((a, b) => a.code === "IN" ? -1 : b.code === "IN" ? 1 : a.name.localeCompare(b.name));
})();
let parser: Promise<typeof import("libphonenumber-js/min")> | null = null;
export function loadPhoneParser() { return (parser ??= import("libphonenumber-js/min")); }
```
  - `src/lib/phone.ts`: `export * from "@/lib/phone-formats";` (delete the local `PHONE_FORMATS`/`PhoneFormat`/`isPhoneFormat` and A9-1's display-format definitions, now in `phone-formats.ts`); `PHONE_COUNTRIES` → `export { PHONE_COUNTRIES } from "@/lib/phone-client";` (same data; the server-side `plivo.ts:145` keeps working).
  - `phone-input.tsx`: replace the import with `import { loadPhoneParser, PHONE_COUNTRIES, phoneCountry, type CountryCode } from "@/lib/phone-client";`. Add `const [lib, setLib] = useState<Awaited<ReturnType<typeof loadPhoneParser>> | null>(null); useEffect(() => { loadPhoneParser().then(setLib).catch(() => undefined); }, []);`. Replace `parsePhone(x, country)` with a local `parse(x, country)` that returns `lib ? safe(lib.parsePhoneNumberWithError(x, { defaultCountry: country })) : null` (null on throw); replace `phoneForStorage(candidate, nextCountry)` with `parse(candidate, nextCountry)?.number ?? candidate`; the normalising effect (`:46-58`) emits `parsed.number` (E.164) instead of the DASHED string and only runs when `lib` is loaded (add `lib` to its dependency list). Keep every other behaviour (country dropdown, "Intl (+x)" label, retry on load error).
  - `phone-format-select.tsx`: `import { PHONE_FORMATS, PHONE_FORMAT_EXAMPLES, type PhoneFormat } from "@/lib/phone-formats";` and show `PHONE_FORMAT_EXAMPLES[…]`.
  - `workspace/page.tsx`, `contextual-forms-panel.tsx`, `public-form-renderer.tsx`: import `phoneCountry`/`CountryCode` from `@/lib/phone-client`.
  - Run `npx tsx scripts/generate-phone-countries.ts` once and keep the generated file.

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/client-phone-bundle.test.ts tests/phone-countries-generated.test.ts tests/phone-answer-checks.test.ts tests/phone-input.test.tsx tests/phone-standardization.test.ts`.

- [ ] **Step 5: verify.** `npm run build` (local), then `/usr/bin/grep -rl "country_calling_codes" .next/static/chunks | xargs ls -la` — the max metadata (look for a chunk ≥ 150 KB containing it) must not exist; a `/min` chunk (≈ 85 KB raw) may exist and must **not** be referenced by the public form page's initial `<script>` list (open `/f/<formId>` with the browser's network panel: the min chunk loads after first paint). Compare the public form route's "First Load JS" in the build output before and after (record both numbers in the task notes). Submit the public form with `+44 20 7946 0958`, `9876543210` (IN default), and `12` (server error shown under the field).

---

### Task A9-17: Smoke script, documentation, full gate

**Why:** The owner's smoke script pins DASHED; it must prove the E.164 + parts behaviour end to end against a real database.

**Files:** `scripts/phone-standardization-smoke.ts`; `docs/PHONE_NUMBER_STANDARD.md`.

- [ ] **Step 1: update the smoke expectations (they fail first).**
  - `:33` `equal(lead.phone, "+919876543210")`; `:34` `"+12025550123"`; `:37,56,60,63` → E.164 values (`+919876543210`, `+919000000099`, `+14155550100`, `+14155550100`).
  - After `:33` add: `equal((await q('select "phoneCountryCode", "phoneNational" from "Lead" where id = $1', [lead.id])).rows[0], { phoneCountryCode: "91", phoneNational: "9876543210" });`
  - After the refused update (`:36`) add a valid update: `await updateLeadForTenant(actors[0], lead.id, { phone: "+44 20 7946 0958" })` → row `+442079460958 | 44 | 2079460958`; then back to `9876543210`.
  - The external-push check (`:65-66`) keeps passing unchanged (aliases) and gains a second integration with the A9-10 template and expected body (`{{lead.phone.e164}}`, `{{owner.phone.national}}`, `{{lead.phone.countryCodeDigits}}`).
  - Add: a user created with `createTenantScopedUser(tenant, { …, phone: "9000000001" })` → `+919000000001 | 91 | 9000000001`.
  - Add: a lead custom field of type PHONE saved with `09876543212` → `CustomFieldValue.valueString` `+919876543212`; `abc` rejected with `/valid phone/`.
  - Add: `fetchExportRows(actor, "LEADS", {})` → the first row has `Phone`, `Phone Country Code`, `Phone National Number` = `+919876543210`, `91`, `9876543210`.
  - Add: the CHECK constraint refuses a manual inconsistent update: `await assert.rejects(() => q('update "Lead" set "phoneNational" = $1 where id = $2', ["1", lead.id]), /Lead_phone_parts_consistent/)`.
  - Add the completeness query for both temporary tenants → `0`.
- [ ] **Step 2: run, expected failure before A9-1…A9-10 are in; pass after.** `npx tsx scripts/phone-standardization-smoke.ts` and `npx tsx scripts/phone-normalization-v2-smoke.ts`.
- [ ] **Step 3: documentation.** In `docs/PHONE_NUMBER_STANDARD.md`: storage is E.164; the two export-only parts; the display format setting; the token reference table from this section's summary (copy it); `0149-phone-v2` replaces `0148-phone-v1`; the batching threshold and `PHONE_NORMALIZE_MODE`; API output E.164 (owner A9 decision 1).
- [ ] **Step 4: full gate.** `npx tsc --noEmit -p .`, `npm run lint:crm`, `npm run test`, every `scripts/*-smoke.ts` (as CI does).
- [ ] **Step 5: verify by hand (dev server, local DB).** Create/edit a lead (UI and `POST /api/v1/leads` with an API key) → stored E.164, parts filled, screen shows the display format, API returns E.164 without parts. Import a CSV with `9876543210`, `+1 202 555 0123`, `broken` → two created, one row error. Export leads → three phone columns. Click-to-call preview, push preview, messaging connector test, voice-bot preview each show the new tokens resolved.

---
### Task A9-18: Users export for workspace admins

> **Amended after owner A9 decision 4 (2026-12-04):** new task. The owner chose a real Users export instead of adding phones to the partner export.
> **Amended after "A9 runs first":** A5-1 (export access rules), A5-2 (per-module field keys) and A2-11 (CSV formula neutraliser) don't exist yet when this runs. The task therefore carries its own admin-only check and creates `src/lib/csv-safe.ts` with exactly A2-11's interface; A5-1, A5-2 and A2-11 later absorb these (see "What later sections must do").

**Why:** Owner A9 decision 2 shows the phone parts only in exports, and decision 4 asks for a user export carrying them. No export lists users today (`ExportModuleName`, `exports.ts:59-68`). It is for workspace admins only. Today **any** signed-in user can request any export module (`createExportRequestForUser`, `exports.ts:783-786`, checks only that the module name is known; A5-1 fixes that for the other modules later), so this task adds the admin check for `USERS` itself, at request time and again when the worker builds the file.

**Files:**
- Create `src/lib/csv-safe.ts` (A2-11's interface: `neutralizeSpreadsheetFormula`, `csvQuotedCell`).
- Modify `src/lib/server/exports.ts`:
  - `ExportModuleName` (`:59-68`) and `EXPORT_MODULES` (`:97-107`): add `"USERS"`;
  - add `ADMIN_ONLY_EXPORT_MODULES` and `exportNeedsAdmin(user, moduleName)`; call it in `createExportRequestForUser` (`:783-786`, right after the module check) and in `processExportRequest` (`:997-999`, right after `requester` is loaded);
  - `csvValue` (`:114-119`): neutralise formula-looking text through `neutralizeSpreadsheetFormula`; export `toCsv` (`:121`) for the test;
  - new `USERS` branch in `fetchExportRows` (after `PARTNERS`, `:575-591`).
- Modify `src/app/api/exports/route.ts:20-26`: `EXPORT_NOT_ALLOWED` → 403 `"Your role can't export this data. Ask an admin if you need it."` (A5-1's wording, so A5-1 changes nothing there).
- Modify `migrations/0149_phone_e164_parts.sql` (A9-2): widen the `ExportRequest."moduleName"` CHECK.
- Modify `src/components/exports/queue-export-button.tsx:26` (module union).
- Modify `src/app/dashboard/exports/page.tsx`:
  - `:76`: `EXPORT_MODULE_OPTIONS` gains `"USERS"`, plus a `MODULE_LABELS` map so the history shows "Users";
  - `:220-222`: an "Export users" button in `secondaryActions`, admins only (`isAdmin`, `:132`).
- Modify `src/app/dashboard/settings/access/users/page.tsx:276`: an "Export" button (`QueueExportButton moduleName="USERS"`) in the page actions. The page is already admin-only.
- Modify `src/app/dashboard/settings/security/export-rules/page.tsx:18`: `MODULES` gains `"USERS"`, so an admin can make the user phone need approval (today's `sensitiveColumnsForExport` reads the `columns` the request names).
- Tests:
  - create `tests/export-users.test.ts` and `tests/csv-safe.test.ts`;
  - extend `tests/migration-0149-phone.test.ts` (A9-2);
  - extend `scripts/phone-standardization-smoke.ts` (A9-17): one real-database run of the USERS export.

**Interfaces:**
- Consumes:
  - `user.isTenantAdmin` / `user.isPlatformAdmin`, as `getCurrentUserById` returns them today (A1-1/A1-2 later change how `isTenantAdmin` is worked out; this check follows automatically);
  - the 25,000-row cap every export module uses (`const limit = 25_000`, `exports.ts:372`).
- Produces:
  - `src/lib/csv-safe.ts`: `neutralizeSpreadsheetFormula(text: string): string` (prefix `'` when the text starts with `=`, `+`, `-`, `@`, tab or CR, **unless** it is a plain number such as `-5`, `3.14`, `1e5` or a phone such as `+919876543210`) and `csvQuotedCell(value: unknown): string` (always quoted, quotes doubled, neutralised) — copy A2-11 Step 1's test cases (`a2-forms.md:2594-2620`) into `tests/csv-safe.test.ts` verbatim, so A2-11 later finds the helper done and only switches the other CSV writers to it.
  - `exportNeedsAdmin(user, moduleName): boolean` (exported from `exports.ts`): true for `USERS` when the user is neither a workspace admin nor a platform admin. Partners are never admins, so they are refused too.
  - Export module `USERS`. Columns, in this order:
    - `Name`, `Email`, `Role`, `Team`, `Manager`;
    - `Status`: `Active` / `Deactivated`;
    - `Last Sign-in`: the newest non-impersonation `UserSession."createdAt"`. There is no last-login column; the users list returns `lastLoginAt: null`, `auth-admin-postgres.ts:385`;
    - `Created At`;
    - `Phone`, `Phone Country Code`, `Phone National Number`;
    - `Partner`: `Yes` / `No`. A partner role (`permissions.isPartnerRole`, as `auth-admin-postgres.ts:344`) or a `PartnerProfile` row.
  - Scope: the workspace's users with `deletedAt is null` (deleted users aren't on the Users screen either). Selected-rows export works through `applySelectedExportIds`.

- [ ] **Step 1: failing tests.**

  1. Create `tests/export-users.test.ts`. Copy the mock block of `tests/exports-audit-logging.test.ts` (its `dbMocks`, `storageMocks`, `jobQueueMocks`, `crmMocks` and every `vi.mock` line, including the rate-limit mock if it has one) to the top, and make the `auth-admin-postgres` mock a hoisted `authMocks = { getCurrentUserById: vi.fn() }`. Then:
```ts
import { createExportRequestForUser, exportNeedsAdmin, fetchExportRows, processExportRequest, toCsv } from "@/lib/server/exports";

const admin = { id: "admin-1", tenantId: "tenant-a", isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } };
const rep = { id: "rep-1", tenantId: "tenant-a", isTenantAdmin: false, role: { permissions: { recordAccess: "ALL" } } };
const partner = { id: "partner-1", tenantId: "tenant-a", isTenantAdmin: false, isPartner: true, role: { permissions: { isPartnerRole: true } } };

// Phase A, A9-18 (owner A9 decision 4): a user list export for workspace admins, carrying the
// phone and its two export-only parts.
describe("Users export", () => {
  beforeEach(() => {
    Object.entries(dbMocks).forEach(([key, mock]) => { if (key !== "jsonbParam") (mock as ReturnType<typeof vi.fn>).mockReset(); });
    jobQueueMocks.enqueueExportJob.mockReset().mockResolvedValue(undefined);
    authMocks.getCurrentUserById.mockReset();
  });

  it("is for workspace admins only", () => {
    expect(exportNeedsAdmin(admin, "USERS")).toBe(false);
    expect(exportNeedsAdmin({ ...rep, isPlatformAdmin: true }, "USERS")).toBe(false);
    expect(exportNeedsAdmin(rep, "USERS")).toBe(true);
    expect(exportNeedsAdmin(partner, "USERS")).toBe(true);
    expect(exportNeedsAdmin(rep, "LEADS")).toBe(false); // other modules: A5-1's rules, later
  });

  it("refuses a rep's or a partner's request and stores nothing", async () => {
    for (const who of [rep, partner]) await expect(createExportRequestForUser(who, { moduleName: "USERS" })).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(dbMocks.execute).not.toHaveBeenCalled();
    expect(jobQueueMocks.enqueueExportJob).not.toHaveBeenCalled();
  });

  it("queues an admin's request", async () => {
    dbMocks.query.mockResolvedValue([]);
    dbMocks.queryOne.mockResolvedValue({ id: "export-1", moduleName: "USERS", status: "QUEUED" });
    await createExportRequestForUser(admin, { moduleName: "USERS" });
    expect(jobQueueMocks.enqueueExportJob).toHaveBeenCalled();
  });

  it("the worker refuses it if the requester stopped being an admin", async () => {
    dbMocks.queryOne.mockResolvedValueOnce({ id: "export-1", tenantId: "tenant-a", userId: "admin-1", moduleName: "USERS", status: "QUEUED", filters: {}, columns: [], metadata: {} });
    authMocks.getCurrentUserById.mockResolvedValue({ ...admin, isTenantAdmin: false });
    await expect(processExportRequest("export-1")).rejects.toThrow("EXPORT_NOT_ALLOWED");
    expect(dbMocks.query.mock.calls.some(([sql]) => String(sql).includes('from "User" u'))).toBe(false);
  });

  it("selects the agreed columns, in order, for this workspace, capped at 25,000", async () => {
    dbMocks.query.mockResolvedValue([]);
    await fetchExportRows(admin, "USERS", {});
    const [sql, values] = dbMocks.query.mock.calls.at(-1)!;
    const headers = [...String(sql).matchAll(/ as "([^"]+)"/g)].map(match => match[1]);
    expect(headers).toEqual(["Name", "Email", "Role", "Team", "Manager", "Status", "Last Sign-in", "Created At", "Phone", "Phone Country Code", "Phone National Number", "Partner"]);
    expect(String(sql)).toMatch(/u\."tenantId"::text = \$1/);
    expect(String(sql)).toMatch(/u\."deletedAt" is null/);
    expect(String(sql)).toMatch(/"isImpersonation" = false/);
    expect(values).toEqual(["tenant-a", 25_000]);
  });

  it("exports only the selected users when the request says so", async () => {
    dbMocks.query.mockResolvedValue([]);
    await fetchExportRows(admin, "USERS", { selectedIds: ["u-1", "u-2"] });
    expect(dbMocks.query.mock.calls.at(-1)![1]).toEqual(["tenant-a", ["u-1", "u-2"], 25_000]);
  });

  it("writes a formula-looking name as text and keeps the phone as is", () => {
    const csv = toCsv([{ Name: '=HYPERLINK("https://evil/","x")', Phone: "+919876543210", "Phone Country Code": "91", "Phone National Number": "9876543210" }], "UTC");
    expect(csv.split("\n")[1]).toBe(`"'=HYPERLINK(""https://evil/"",""x"")",+919876543210,91,9876543210`);
  });
});
```
     Check `processExportRequest`'s first two queries (`exports.ts:989-999`) and shape the `queryOne` mock to what it reads. Check `selectedExportIds` (`exports.ts:316-320`) for the exact filter key it reads (`selectedIds` or `ids`) and use that key in the test. The "the worker refuses" case may mark the request FAILED instead of throwing: if `processExportRequest` catches errors into the row, assert the row update to `FAILED` with `error = 'EXPORT_NOT_ALLOWED'` instead.
  2. Append to `tests/migration-0149-phone.test.ts`:
```ts
  it("allows the Users (and audit-log) export module", () => {
    expect(sql).toMatch(/drop constraint if exists "ExportRequest_moduleName_check"/);
    expect(sql).toMatch(/"ExportRequest_moduleName_check" check \("moduleName" in \([^)]*'AUDIT_LOGS'[^)]*'USERS'[^)]*\)\)/);
  });
```

- [ ] **Step 2: run, expected failure.** `npx vitest run tests/export-users.test.ts tests/csv-safe.test.ts tests/migration-0149-phone.test.ts`:
  - `exportNeedsAdmin` and `toCsv` are not exported; `@/lib/csv-safe` doesn't exist;
  - `createExportRequestForUser(admin, { moduleName: "USERS" })` throws `INVALID_EXPORT_MODULE`;
  - the SQL assertions fail (no `USERS` branch);
  - the migration has no module check.

- [ ] **Step 3: implementation.**

  1. `src/lib/csv-safe.ts`: implement A2-11's two functions exactly as A2-11 Step 3 specifies (`a2-forms.md`, Task A2-11), so its tests pass unchanged. In `exports.ts`:
```ts
import { neutralizeSpreadsheetFormula } from "@/lib/csv-safe";

function csvValue(value: unknown, timeZone: string) {
  if (value === null || value === undefined) return "";
  const formattedValue = formatExportDateValue(value, timeZone);
  const raw = typeof formattedValue === "object" ? JSON.stringify(formattedValue) : String(formattedValue);
  // Text that a spreadsheet would run as a formula is written as text (A2-11's helper).
  const text = typeof value === "string" ? neutralizeSpreadsheetFormula(raw) : raw;
  return text !== raw || /[",\n\r]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
}
export function toCsv(rows: Record<string, unknown>[], timeZone: string) { /* unchanged body, now exported */ }
```
     Numbers and phones stay unquoted (`-5`, `+919876543210`).
     Then add `| "USERS"` to `ExportModuleName`, `"USERS"` to `EXPORT_MODULES`, and:
```ts
// Phase A, A9-18: exports only workspace admins may request (A5-1 later folds this into
// exportAccessDenial with the other admin-only modules).
const ADMIN_ONLY_EXPORT_MODULES = new Set<ExportModuleName>(["USERS"]);
export function exportNeedsAdmin(user: TenantUser & { isTenantAdmin?: boolean; isPlatformAdmin?: boolean }, moduleName: ExportModuleName) {
  return ADMIN_ONLY_EXPORT_MODULES.has(moduleName) && !user.isTenantAdmin && !user.isPlatformAdmin;
}
```
     In `createExportRequestForUser`, after `if (!EXPORT_MODULES.has(moduleName)) …`: `if (exportNeedsAdmin(user, moduleName)) throw new Error("EXPORT_NOT_ALLOWED");`. In `processExportRequest`, after `const user = requester as TenantUser;`: `if (exportNeedsAdmin(user, request.moduleName)) throw new Error("EXPORT_NOT_ALLOWED");` (before the claim, so nothing is built). Add `isTenantAdmin?`/`isPlatformAdmin?` to the local `TenantUser` type (`:52-57`). `src/app/api/exports/route.ts`: `if (error instanceof Error && error.message === "EXPORT_NOT_ALLOWED") return forbidden("Your role can't export this data. Ask an admin if you need it.");` (use the helper `src/lib/server/http.ts` offers for a 403 with a message; read it).
  2. New branch in `fetchExportRows`, after `PARTNERS`:
```ts
  if (moduleName === "USERS") {
    // Phase A, A9-18 (owner A9 decision 4): workspace admins only (exportNeedsAdmin refuses everyone
    // else when the request is made and again in the worker). The two phone parts appear in exports only.
    const clauses = [tenantClause(user, values, "u"), 'u."deletedAt" is null'];
    applySelectedExportIds(clauses, values, filters, "u");
    values.push(limit);
    return query<Record<string, unknown>>(
      `select u.name as "Name", u.email as "Email", r.name as "Role", t.name as "Team", m.name as "Manager",
              case when u.status = 'ACTIVE' then 'Active' else 'Deactivated' end as "Status",
              (select max(s."createdAt") from "UserSession" s where s."userId" = u.id and s."isImpersonation" = false) as "Last Sign-in",
              u."createdAt" as "Created At",
              u.phone as "Phone", u."phoneCountryCode" as "Phone Country Code", u."phoneNational" as "Phone National Number",
              case when coalesce((r.permissions->>'isPartnerRole')::boolean, false)
                     or exists (select 1 from "PartnerProfile" pp where pp."userId" = u.id) then 'Yes' else 'No' end as "Partner"
       from "User" u
       left join "Role" r on r.id = u."roleId"
       left join "Team" t on t.id::text = u."teamId"::text
       left join "User" m on m.id = u."managerId" and m."tenantId" = u."tenantId"
       where ${clauses.join(" and ")}
       order by u."createdAt" desc
       limit $${values.length}`,
      values,
    );
  }
```
     Things to confirm while writing it:
     - User status values: `ACTIVE` is the default (`base-schema.sql:204`) and SCIM sets `INACTIVE` (`scim.ts:271`). Anything other than `ACTIVE` counts as "Deactivated". Check `/usr/bin/grep -rn "status = '" src/lib/repositories/auth-admin-postgres.ts` for other values.
     - `"Team".id` is uuid while `"User"."teamId"` is uuid too; the `::text` casts make the join safe either way.
     - "Last Sign-in" is a timestamp, so `csvValue`'s date formatting renders it in the workspace time zone like "Created At". A user who never signed in gets an empty cell.
     - Platform admins (`"tenantId" is null`) never appear: `tenantClause` filters by the workspace.
  3. `migrations/0149_phone_e164_parts.sql`, appended:
```sql
-- A9-18 (owner A9 decision 4): the Users export. AUDIT_LOGS was accepted by the app since 0081
-- but never added to this check, so an audit-log export failed at insert on a real database.
alter table "ExportRequest" drop constraint if exists "ExportRequest_moduleName_check";
alter table "ExportRequest" add constraint "ExportRequest_moduleName_check" check ("moduleName" in ('LEADS', 'OPPORTUNITIES', 'ACTIVITIES', 'TASKS', 'PARTNERS', 'PAYOUTS', 'REPORTS', 'FORMS', 'AUDIT_LOGS', 'USERS'));
```
     Also check `ExportTemplate."moduleName"` and `ExportSensitiveFieldRule."moduleName"` for a similar CHECK: `/usr/bin/grep -n "ExportTemplate\|ExportSensitiveField" db-bootstrap/base-schema.sql migrations/*.sql`. Widen any you find in the same way.
  4. `queue-export-button.tsx:26`: add `| "USERS"` to the union.
  5. `exports/page.tsx`:
     - `EXPORT_MODULE_OPTIONS` gains `"USERS"`;
     - add `const MODULE_LABELS: Record<string, string> = { LEADS: "Leads", OPPORTUNITIES: "Opportunities", ACTIVITIES: "Activities", TASKS: "Tasks", PARTNERS: "Partners", PAYOUTS: "Payouts", REPORTS: "Reports", FORMS: "Form submissions", AUDIT_LOGS: "Audit log", USERS: "Users" };` and show `MODULE_LABELS[request.moduleName] ?? request.moduleName` in the history (`:262`);
     - in `secondaryActions` (`:220-222`) render `{isAdmin ? <QueueExportButton moduleName="USERS" label="Export users" variant="outline" /> : null}` before Refresh.
  6. `settings/access/users/page.tsx:276`: add `<QueueExportButton moduleName="USERS" label="Export" variant="outline" selectedIds={selectedUserIds} totalItems={users.length} />` to the page actions. Use the page's existing selection state, read it first; if there is none, omit `selectedIds`.
  7. `settings/security/export-rules/page.tsx:18`: add `"USERS"` to `MODULES`.

- [ ] **Step 4: run, expected pass.** `npx vitest run tests/export-users.test.ts tests/migration-0149-phone.test.ts tests/export-access.test.ts tests/export-formats.test.ts`. Then `npm run db:migrate:local`; the constraint is replaced.

- [ ] **Step 5: verify.**
  - **Real database.** In `scripts/phone-standardization-smoke.ts`, after the user created in A9-17's added step:
```ts
    const userRows = await fetchExportRows({ ...actors[0], isTenantAdmin: true, role: { permissions: { recordAccess: "ALL" } } } as any, "USERS", {});
    const exported = userRows.find(row => row.Email === smokeUserEmail)!;
    equal([exported.Phone, exported["Phone Country Code"], exported["Phone National Number"], exported.Status, exported.Partner], ["+919000000001", "91", "9000000001", "Active", "No"]);
    await q('insert into "ExportRequest" (id, "tenantId", "userId", "moduleName", "exportType", status, filters, columns, metadata, "queuedAt", "updatedAt") values ($1,$2,$3,$4,$5,$6,$7,$8,$9,now(),now())',
      [randomUUID(), actors[0].tenantId, actors[0].id, "USERS", "CSV", "QUEUED", {}, [], {}]); checks++;
```
     The insert proves the widened CHECK. The `ExportRequest` columns are those `createExportRequestForUser` inserts (`exports.ts:816`); copy that list.
  - **In the browser** (dev server):
    - As an admin: Exports shows "Export users". Queue it and download the CSV. It has 12 columns and the admin's own row; the phone is `+91…` with `91` and the national number.
    - Settings → Users → Export gives the same file.
    - As a rep: Exports has no "Export users". `POST /api/exports {"moduleName":"USERS"}` returns 403 "Your role can't export this data. Ask an admin if you need it."
    - Settings → Export rules lists "Users". Flag `phone` as sensitive for Users, then queue a Users export from the Users screen with the phone column: it waits for approval.
    - A user named `=1+1` appears as `'=1+1` in the CSV.
  - **Not shown elsewhere:** the users list API and screen still have no `phoneCountryCode`/`phoneNational` (`/usr/bin/grep -rn "phoneCountryCode" src/app src/components` → nothing).

---

## Owner decisions (answered 2026-12-04)

| # | Question | Answer | Effect on the plan |
|---|---|---|---|
| 1 | **Machine-facing default format** (API v1 and record-create responses, marketplace events, webhooks without an explicit choice) | **E.164**, as planned. External push and automation webhook steps keep their visible DASHED default. | as planned (A9-2, A9-3, A9-10) |
| 2 | **`{{lead.phoneCountryCode}}` alias** (`+91`) vs the stored/exported `phoneCountryCode` (`91`) | Keep the alias as `+91`, as planned. | as planned (A9-9, A9-10) |
| 3 | **Custom Phone fields refuse invalid values** | Refuse, in the UI, API, imports and automations. On forms, A8's shared validator (A8-1/A8-2) shows the error **by the question**, so the applicant fixes it. | **wording changed** → A9-5 amendment, A9-16 phone-check helpers, A8-1/A8-2 rows in "What later sections must do". Until A8-2 lands, a public form skips a bad custom Phone answer (today's behaviour). |
| 4 | **User export** | **Add an admin-only Users export** (name, email, role, team, manager, status, last sign-in, created, phone and both parts, partner flag). The partner export stays as it is. | **changed** → new Task A9-18 (+4 h, +1 h for its own admin check and `csv-safe` because A9 runs first); A9-8 step 4 struck. |
| 5 | **Automation message steps merge tokens** | Yes, as planned (phone tokens plus `lead.name`, `lead.email`, `lead.company`, `owner.name`; HTML-escaped for email). | as planned (A9-12) |
| 6 | **Order** | **A9 runs first** in phase A, right after A3-1/A3-2, and ships in deploy 1 with the owner's 0148 phone work. | **changed** → every task written against the current code; new section "What later sections must do because A9 ran first"; deploy notes below. |

No open decisions remain in this section.

## Risks / notes

- **Deploy order (amended, owner decisions 2026-12-04).** A9 is the second thing built in phase A (after A3-1/A3-2), and it ships in **deploy 1** together with the owner's phone work (migration 0148 and the `0148-phone-v1` normaliser) and the rest of deploy 1. The migration run applies 0148 and 0149, then calls the normaliser once. On production v1 has never run, so v2 records v1 as superseded and converts every raw value **straight to E.164 in one pass** (one backup row per value, version `0149-phone-v2`). The 0149 statement that moves webhook subscriptions from `DASHED` to `E164` is safe for the same reason: the `phoneFormat` column only appears in this deploy (0148), so no admin can have chosen DASHED yet. On local and staging databases where v1 already ran, v2 converts DASHED → E.164; that path is tested too (A9-7 smoke).
- **Deploy 1's contents grow.** `docs/PHASE_A_STOP_SHIP_PLAN.md` (sections 2 and 3, owned by the coordinator) must list A9 in step 1 of the order of work and in deploy 1, with these extra items:
  - *Before:* the production row count and a timed dry run of the migration on a restored backup (next bullet).
  - *After:* create, edit, import and export a lead; check the phone shows as before; check an API response returns E.164; send a webhook test; open the Users export as an admin.
- **Production backup first.** Before the deploy that runs `0149-phone-v2`, take and check a full backup with `deploy/vps/scripts/backup-postgres.sh` (phase-A deploy rule). `PhoneNormalizationBackup` is for investigating single values, not a rollback.
- **Locking and time.** Under 200,000 phone rows the normaliser runs in one transaction holding `ACCESS EXCLUSIVE` on `Lead, User, CustomFieldValue, Case, CommunicationSuppression, TelephonyCallLog, VoiceBotStopList` — run it with web and worker stopped (the existing deploy steps already stop them). Launch customers are far below the threshold. Before the deploy, restore the latest backup into a local database and run `node scripts/db-migrate-local.js` against it to time the run; if it takes more than ~5 minutes, set `PHONE_NORMALIZE_MODE=batch`. Count on production (read-only): `select (select count(*) from "Lead" where phone is not null) + (select count(*) from "User" where phone is not null) + (select count(*) from "CustomFieldValue" v join "FieldDefinition" f on f.id = v."fieldDefinitionId" where upper(f.type) = 'PHONE') + (select count(*) from "Case" where "requesterPhone" is not null) + (select count(*) from "TelephonyCallLog")*2 as rows;`.
- **No rollback to older code after v2.** Older code writes `phone` without the parts; on a row whose parts are set the CHECK refuses it, so phone edits would fail. Roll forward. Emergency only: `alter table "Lead" drop constraint "Lead_phone_parts_consistent"` (and the User one) lets old code run, at the cost of stale export parts until the next v2-style backfill.
- **What changes for API and webhook consumers (owner A9 decision 1).** `phone` becomes `+919876543210`; webhook payloads also gain `phoneFormats` siblings (additive). Tell launch customers with API or webhook integrations; a subscriber that needs DASHED picks it per subscription.
- **Duplicates.** DASHED → E.164 keeps the digits, so duplicate rules (`regexp_replace(phone,'[^0-9]','','g')`, index `Lead_dup_phone_idx`), digit search and suppression matching are unaffected. Raw → E.164 on production can make two leads equal for the first time (as v1 would have); both are kept and appear in the duplicate review, never merged automatically.
- **Later sections build on A9 (A9 runs first).** A2-3, A2-5/A2-6, A2-9, A2-11, A3-3, A3-10a/b/c, A4-1, A4-3, A4-4, A4-5, A4-7, A4-9/A4-10, A5-1, A5-2, A5-3, A5-4, A5-5, A6-2b, A6-3a, A7-3/6/7/9/10/11/12 and A8-1–A8-4 edit code A9 changed. The section "What later sections must do because A9 ran first" lists, per task, the helper to call and what to keep. Two guards catch a regression automatically: the 0149 parts CHECK (a phone write without its parts fails) and the client-bundle test (a client import of `@/lib/phone` fails). Each of those plans was written before A9; their implementers must read that section first.
- **Interim behaviour until A8-2 ships:** a public form keeps skipping a bad custom Phone answer (it saves the rest). The main lead phone is refused, as today.
- **A9-18 and A5-1 overlap on purpose.** A9-18 adds an admin-only check for `USERS` only. Until A5-1 lands, the other export modules keep today's "any signed-in user" behaviour (the audit's SEC-5, fixed by A5-1).
- **Audit history and old messages are not rewritten.** Audit snapshots, `MergeAudit` snapshots, outbox/campaign recipients and notes keep the format they were written in. Unmerge recomputes the parts from the restored phone (A9-3).
- **Invalid user phones** are left as stored (as v1); the review page lists leads only. Follow-up: a user section on the review page.
- **Library upgrades.** A `libphonenumber-js` upgrade that changes countries or calling codes fails `tests/phone-countries-generated.test.ts`; run `npx tsx scripts/generate-phone-countries.ts`. The client's `/min` and the server's `/max` come from the same installed version, so they never disagree on country lists; they can disagree on validity (min is looser), which is why the browser never refuses a number.
- **Not changed:** telephony configuration numbers (`inboundNumber`, `defaultAgentNumber`, `outboundCallerId`, agent mappings) stay as typed in `IntegrationSetting.config` and are normalised on use; `VoiceBotNumber.number` is already E.164; SCIM carries no phone.
- **Check while implementing:** `auth-admin-postgres.ts:229` and `:707` (other `User` inserts) — whether they pass a phone (A9-4 Step 3).
- **Searching:** `/usr/bin/grep`, never the shell `grep` (it skips files here). No `timeout` on macOS.

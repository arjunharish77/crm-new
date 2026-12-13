# Phase B: Section B4, legal documents, DPDP notice and consent, recording disclosure, erasure, website tracker

> **Plan only.** Nothing in this file has been built. Index: [../PHASE_B_PLAN.md](../PHASE_B_PLAN.md). "Amended after owner decision" blocks override the text below them. Several tasks depend on decisions D6–D11. They're written for the **recommended** option; the alternative is noted where it changes the work.

## Section summary

This section covers:
- the platform's legal documents: terms, privacy policy, DPA, sub-processors and a security summary;
- a **privacy notice and per-channel consent on public forms**, with stored proof (DPDP s.5–6);
- an optional age gate (D9);
- a spoken **recording notice** before Plivo records a call, with a default retention;
- a **complete, confirmed, atomic erasure**;
- retiring (or rebuilding) the unsafe **website-visit tracker**;
- "unsubscribe from all" also stopping calls.

It doesn't build the full consent and preference registry, double opt-in or the "opt-in required before marketing" gate. Those are **Communications spec §11, phase P2**, which go-live already waits for. B4 writes its proof into the **existing** consent tables, so P2 extends them instead of replacing them.

**This is not legal advice.** Wording and obligations must be confirmed by whoever writes the legal text (D6). Engineering supplies the facts sheet and the mechanisms.

**Findings re-checked against the current code (2026-12-13):**

| Finding | Still true? | Evidence |
|---|---|---|
| SAAS-2 / SAAS-7 / LEGAL-12: no terms, privacy policy, DPA, sub-processor list or acceptance record | **Yes.** No `/legal`, `/terms` or `/privacy` route exists (`ls src/app`). The login footer is only "Need help? Contact your administrator". | `src/app/login/page.tsx:345`; `ls src/app` |
| LEGAL-1: no notice or consent on public forms, and no consent record from a submission | **Yes.** No `consent` or `privacy` text in the public form code. `submitPublicForm` → `writeFormSubmission` never writes `CommunicationConsent` / `CommunicationConsentHistory`. `publicFormView` sends no notice. | `/usr/bin/grep -rli "consent\|privacy" src/app/f src/app/public-form src/app/api/public/forms src/components/forms src/components/common/DynamicFormRenderer.tsx` → nothing; `src/lib/repositories/forms-postgres.ts` (`publicFormView`, `submitPublicForm`, `writeFormSubmission`) |
| Consent tables exist, but the writer isn't transactional | **Partly.** `CommunicationConsent` (channel, status, source, `lawfulBasis`) and the append-only `CommunicationConsentHistory` exist. The PHONE channel was added later. `upsertCommunicationConsentForTenant` runs on the pool, not on a caller's transaction, and needs a signed-in user. | `migrations/0016_communication_connectors.sql`, `migrations/0058_consent_privacy_governance.sql`; `src/lib/server/communications.ts` (`upsertCommunicationConsentForTenant`) |
| Sends are allowed unless the person opted out | **Yes** (LEGAL-11). So an **opt-out** record is what blocks marketing today; an opt-in record doesn't gate anything. Owned by Communications P2 (§11 "all sends checked before queue and again at dispatch"). B4-6 relies on this for minors. | `src/lib/server/communications.ts` (consent checks) |
| LEGAL-2: no age or guardian handling | **Yes.** No DOB, age or guardian fields anywhere. Phase D owns the "student lead model (guardian, course of interest)". | audit 07 LEGAL-2; phase A HANDOFF §6a phase D |
| LEGAL-7: recording starts with no announcement; recordings kept forever by default | **Yes.** `plivoDialXml` puts `<Record startOnDialAnswer="true" …/>` before `<Dial>`, with no `<Speak>`/`<Play>`. Recording is opt-in per workspace (`plivoRecordingEnabled`). `computeRecordingExpiresAt` and `savePlivoRecording` treat a missing `recordingRetentionDays` as "keep indefinitely". The settings field placeholder says "Keep indefinitely". | `src/lib/server/plivo.ts` (`plivoDialXml`, `savePlivoRecording`); `src/lib/server/telephony-webhook.ts` (`computeRecordingExpiresAt`); `src/app/api/integrations/telephony/plivo/[tenantId]/[action]/route.ts` (`answerXml`); `src/app/dashboard/settings/integrations/phone-system/compliance-queues-tab.tsx:66` |
| VB-7: the voice bot speaks with no AI/recording disclosure; `keepAudio` defaults to true | **Yes, but not a launch item.** The voice bot is off for every workspace and isn't offered at launch (audit §10 Q8). Deferred to when the voice bot resumes; recorded in the index §7. | `src/lib/voice-bot-config.ts:115` |
| LEGAL-6 / BE-25: erasure isn't atomic, misses tables, deletes files first, and deletes the person's opt-out proof | **Yes.** About 25 separate `execute` calls with no transaction. Files are deleted before their rows. Not touched: `TelephonyCallLog` (and recording files), `VoiceBotCall`, `VoiceBotSession`, `Application`/`ApplicationDocument`, `Case` (+`CaseComment`, `CaseAttachment`, `CaseInboundMessage`), `MarketingCampaignRecipient`, `CommunicationDeliveryEvent`, `MarketingJourneyEnrollment`, `MarketingAttributionTouch`, `AssignmentLog`, `ScoringFeatureSnapshot`, `ImportJob` rows, `InboundWebhookEvent` and **`AuditLog.before/after`**. `CommunicationSuppression` rows for the person's email and phone **are deleted**. | `src/lib/repositories/privacy-postgres.ts` (`runPrivacyDeleteForLead`); tables verified in `db-bootstrap/base-schema.sql` and migrations 0014, 0016, 0021, 0036, 0038, 0042, 0101, 0143, 0145 |
| ADM-15: deletion runs at once, with no confirmation, on the oldest lead with that email only; "GDPR" wording | **Yes.** `createPrivacyRequestForContact` takes the oldest non-merged lead by email (`limit 1`) and runs synchronously. The page calls it straight from "Initiate Request" and toasts "GDPR request completed". Phone-only leads, which are common in India, can't be found. | `src/lib/repositories/privacy-postgres.ts` (`createPrivacyRequestForContact`); `src/app/dashboard/settings/security/privacy-requests/page.tsx:85-99,217`; `src/app/api/governance/gdpr/request/route.ts` (`requireTenantAdmin`) |
| LEGAL-8 / SEC-14 / prior S8: public website-visit endpoint | **Yes.** It is unauthenticated, has no rate limit, takes a raw `tenantId` plus `email` or `leadId`, answers `NO_MATCHING_LEAD` vs `tracked:true` (an email-to-lead oracle) and writes activities with unbounded caller text. **New finding:** `/api/tracking` isn't exempt in the CSRF proxy, so **real browsers' cross-site POSTs are refused**. The feature works only for scripts, meaning attackers. **No settings screen offers the snippet** (only the route and `crm.ts` reference it). | `src/app/api/tracking/page-visit/route.ts`, `src/app/api/tracking/script/route.ts`, `src/lib/server/crm.ts` (`ingestWebsiteVisitForTenant`), `src/proxy.ts` (`EXEMPT_PREFIXES`), `tests/no-bare-fetch.test.ts:28` |
| LEGAL-10: unsubscribe "ALL" skips phone calls | **Yes.** `for (const channel of ["EMAIL", "WHATSAPP", "SMS"])`. | `src/app/api/public/unsubscribe/[outboxId]/route.ts:73-74` |
| **Already done (phase A, A9):** phone suppression matching is normalised | `isPhoneSuppressed` compares normalised digits; `suppressPhoneNumberForTenant` stores E.164. Emails are lower-cased (`communications.ts:147`). | `src/lib/server/communications.ts` (`isPhoneSuppressed`) |
| **Already done (phase A, A4-3/A4-4):** nodemailer with TLS; `List-Unsubscribe` + one-click | Done. Not phase B work. | `src/lib/server/communications.ts:1098-1099` |
| **Already done (phase A, A4-8):** quiet hours in the workspace time zone, on by default | Done (LEGAL-3). | `src/lib/server/telephony-webhook.ts` (`isWithinQuietHours`, `DEFAULT_CALLING_QUIET_HOURS_ENABLED`) |
| **Already done:** the privacy export includes consent history and suppressions | It selects every column of `CommunicationConsentHistory`, so B4-3's evidence column appears automatically. | `src/lib/repositories/privacy-postgres.ts` (`runPrivacyExportForLead`) |

**Migrations:** B4-3 adds **one additive migration**: `alter table "CommunicationConsentHistory" add column if not exists "evidence" jsonb;`. Use the 5 s / 30 s lock and statement timeouts at the top of the file, as 0166 and 0167 do. If D7 picks click-through acceptance, B4-2 adds a second one (`LegalAcceptance`). **Take the next number after `ls migrations | tail -3` at implementation time** (today's latest is `0168_telephony_disposition_push.sql`). Only one migration task may be in flight at a time.

**Effort:** about 7 developer-days, plus the legal drafting (owner or lawyer; not engineering time):

| Task | Days |
|---|---|
| B4-1 | 0.5 |
| B4-2 | 0.5 |
| B4-3 | 2 |
| B4-4 | 0.5 |
| B4-5 | 1 |
| B4-6 | 0.75 (if D9 = A) |
| B4-7 | 1 |
| B4-8 | 1.5 |
| B4-9 | 0.25 (retire) / 1.5 (rebuild) |
| B4-10 | 0.25 |

**Order:**
- B4-1 starts first. Legal drafting is the long pole; engineering's facts sheet unblocks it.
- B4-3 → B4-4 → B4-5 → B4-6 (privacy settings, then form notice and consent, then the consent card, then the age gate).
- B4-7, B4-8 → B4-9, B4-10 and B4-11 are independent of each other and of B4-3…B4-6 (disjoint files).
- B4-2 lands when the documents exist.

**Task list**
- B4-1 Facts sheet for the legal writer, and the document set: terms/MSA, privacy policy, DPA + sub-processors, security summary, customer-notice templates (SAAS-2, SAAS-7, LEGAL-12)
- B4-2 Publish the legal pages (unbranded) and record acceptance per D7 (SAAS-2)
- B4-3 Workspace privacy settings: notice URL, grievance contact, notice text (en/hi), notice version (LEGAL-1)
- B4-4 Public forms: the notice above Submit, optional per-channel consent, proof stored in the same transaction (migration) (LEGAL-1)
- B4-5 The lead's consent card shows the proof; publishing a form needs a notice (LEGAL-1)
- B4-6 Age gate on forms, per D9 (LEGAL-2 minimum)
- B4-7 Recording notice before Plivo records, plus a default retention (LEGAL-7)
- B4-8 Erasure, step 1: find every match by email **or** phone, preview, typed confirmation, DPDP wording (ADM-15)
- B4-9 Erasure, step 2: one transaction, a personal-data table registry, files after commit, audit redaction, opt-outs kept (LEGAL-6, BE-25)
- B4-10 Website tracker: retire, per D11 (LEGAL-8, SEC-14)
- B4-11 "Unsubscribe from all" also stops calls (LEGAL-10 remainder)

---

### Task B4-1: Facts sheet and the legal document set (fixes: SAAS-2, SAAS-7, LEGAL-12)

**Why:** Indian education buyers ask for the terms, DPA, sub-processor list, data location, backups and RPO/RTO in procurement. Whoever writes the text (D6) needs accurate technical facts, and only engineering has them.

**Files:**
- Create: `docs/legal/FACTS_FOR_LEGAL.md`, written by engineering. Every item cites where it is in the code or config:
  1. **Data map:**
     - what personal data the CRM holds, by module: leads, contacts and applications, call recordings and transcripts, messages, form submissions and IP addresses, audit logs;
     - whose data it is: customer staff (Unnatify is the fiduciary for platform accounts) and customers' leads (**the customer is the fiduciary; Unnatify is the processor**).
  2. **Where it lives:**
     - the VPS: the provider and city, **which the owner fills in**;
     - backups and logs in AWS S3 Mumbai;
     - app files in S3 Mumbai once Communications group 5 moves them.
  3. **Sub-processors, from the code:**
     - hosting provider; AWS (S3 Mumbai, SES as Communications P1 lands);
     - Sentry, if DSNs are set (US): `src/lib/server/error-reporting.ts`;
     - AI providers configured per workspace (Groq, Anthropic, OpenAI-compatible): `src/lib/server/ai-assistant.ts`;
     - voice providers (Google, Azure), voice bot only: `src/lib/server/voice-providers.ts`;
     - Plivo: `src/lib/server/plivo.ts`;
     - customer-configured SMTP, SMS and WhatsApp connectors (the customer's own sub-processors);
     - the uptime monitor (D3). It processes no personal data; list it for completeness.
  4. **Security measures:**
     - TLS; secrets encrypted at rest (A1);
     - MFA, with platform admins required to use it;
     - IP allowlist; audit log;
     - encrypted off-server backups with a weekly restore test (B1);
     - restricted DB login (B2-6);
     - access logs kept 180 days (B3-4).
  5. **Retention defaults:**
     - recordings: D10's choice;
     - exports: `EXPORT_FILE_RETENTION_DAYS`, default 7;
     - backups: 30 days; logs: 180 days;
     - the tenant retention policies (`src/lib/repositories/retention-postgres.ts`).
  6. **RPO/RTO:** RPO ≤ 24 h and RTO 4 h target (B1); uptime target, owner's choice (99.5% suggested in SAAS-7).
  7. **Data-principal rights supported:** access/export, erasure (B4-8/9) and consent withdrawal (unsubscribe links). Correction: edit the record. Grievance: the workspace grievance contact (B4-3).
- The **document set**, drafted per D6 and kept as drafts in `docs/legal/` until approved:
  1. Terms of Service / MSA;
  2. Privacy Policy (platform);
  3. DPA, with annexes: sub-processors, security measures, breach notice duty (ties to B3-5);
  4. Security and data-residency summary (the "trust page");
  5. **Templates for customers:**
     - a workspace privacy notice (English and Hindi; B4-3's defaults come from it);
     - the call-recording notice wording (B4-7);
     - the breach notice to customers (B3-5).

- [ ] **Step 1:** write the facts sheet. **Step 2:** the owner fills in the hosting provider, the legal entity name and the uptime target. **Step 3:** hand it to the writer chosen in D6.

**Verify:** every sub-processor in §3 cites a file or setting; `/usr/bin/grep -c "src/" docs/legal/FACTS_FOR_LEGAL.md` is at least 8.

**Manual check:** the owner confirms §2 and §6 are true for the real server.

---

### Task B4-2: Publish the legal pages (unbranded); record acceptance per D7 (fixes: SAAS-2)

**Why:** The documents must have a stable URL and version that the contract can cite. The owner also decided on **full white-label** (no Unnatify mention in customer workspaces, phase C). So the platform's own legal pages **must not** be linked from a customer's branded login page. They are linked from the contract and from the signed-in user menu under a neutral "Legal" label. The login footer instead links to the **workspace's** privacy notice from B4-3, when one is set.

**Files (recommended D7 = signed order form; no migration):**
- Create: `src/lib/legal/documents.ts`, typed constants: `{ slug: "terms" | "privacy" | "dpa" | "subprocessors" | "security", title, version, effectiveDate, sections: { heading, body }[] }`. The text comes from the approved B4-1 drafts.
- Create: `src/app/legal/[document]/page.tsx`: a server component, statically generated with `generateStaticParams`, with no sign-in. The page title is the document title only; there's no product logo. A 404 for an unknown slug. **Read `node_modules/next/dist/docs/` for Next 16.4's dynamic-params API before writing it** (AGENTS.md).
- Modify: the signed-in user menu (find it with `/usr/bin/grep -rln "Sign out\|Log out" src/components | head`): add a "Legal" link to `/legal/terms`.
- Modify: `src/app/login/page.tsx`. **No** platform links. When the sign-in page knows the workspace (it doesn't today; white-label adds this in phase C), it shows that workspace's privacy-notice link. In phase B it shows nothing new. This is noted for phase C.
- Create: `tests/legal-documents.test.ts`: every slug has a version, an ISO effective date and at least one section, and no document body contains placeholder text (`TODO`, `[COMPANY]`, `lorem`).

**If D7 = click-through acceptance (alternative):**
- add a migration with `LegalAcceptance (id, "tenantId", "userId", document, version, "acceptedAt", "ipHash")`;
- a blocking acceptance step for tenant admins whenever a new version exists;
- a route `POST /api/legal/accept`;
- about 1.5 extra days.

- [ ] **Step 1: failing test** (`tests/legal-documents.test.ts`). It fails: the module doesn't exist.
- [ ] **Step 2: implement** once the B4-1 texts are approved. Until then, ship nothing; **don't publish placeholder legal text.**

**Verify:**
```zsh
npx vitest run tests/legal-documents.test.ts
npx tsc --noEmit -p . --incremental false
npm run build   # static generation of /legal/*; may need NODE_OPTIONS=--max-old-space-size=8192 (phase A HANDOFF §6)
```

**Manual check:** the owner opens `/legal/terms`, `/legal/dpa` and `/legal/subprocessors` while signed out. They check that no workspace branding or Unnatify logo appears beyond the legal entity name the documents need, and that the user-menu link works.

---

### Task B4-3: Workspace privacy settings (fixes: LEGAL-1, part 1)

**Why:** Each customer is the data fiduciary for its leads. Its forms must show **its** privacy notice, grievance contact and purpose text, in English and Hindi (DPDP s.5(3) language choice). Storing these per workspace is the base for B4-4 and B4-5.

**Files:**
- Create: `src/lib/server/privacy-settings.ts`:
  - `getPrivacySettings(tenantId, client?)`, which reads `TenantConfig."featureFlags".privacySettings`, following the pattern of `getTenantTimeZone` in `src/lib/server/date-format.ts`;
  - `updatePrivacySettingsForTenant(user, input)`, which validates input, bumps `noticeVersion` whenever `noticeText.en` or `noticeText.hi` changes, and writes an audit log `UPDATE PRIVACY_SETTINGS`;
  - `noticeTextHash(text)`, a SHA-256 hex string.

  **No migration:** `featureFlags` is already JSON.
- Create: `src/app/api/settings/privacy/route.ts`, GET and PATCH, `requireTenantAdmin`, the same as `src/app/api/settings/general/route.ts`.
- Create: `src/app/dashboard/settings/security/privacy/page.tsx`, the screen. Add its entry wherever the Security settings sub-pages are listed (find the list with `/usr/bin/grep -rn "privacy-requests" src/app/dashboard/settings src/components | head`). Follow `27_UI_DESIGN_STANDARD.md`, and check the page at 1440 px and 390 px, in light and dark.
- Create: `tests/privacy-settings.test.ts`.

**Interfaces:**

```ts
export type PrivacySettings = {
  privacyNoticeUrl: string | null;          // https only (reuse safeFormRedirectUrl-style https check)
  grievanceContact: { name: string; email: string } | null;
  noticeText: { en: string; hi: string };   // defaults: the D8-approved template from B4-1
  noticeVersion: number;                    // starts at 1, +1 on any noticeText change
  updatedAt: string | null;
};
export const DEFAULT_PRIVACY_SETTINGS: PrivacySettings;
```

Validation:
- the URL must be `https:`, under 500 characters;
- the email must be valid;
- each notice text must be 1–1,500 characters, plain text only (no HTML), with control characters stripped;
- `{organisation}` and `{privacyNoticeUrl}` are the only placeholders allowed.

- [ ] **Step 1: failing test.** `tests/privacy-settings.test.ts`, with `@/lib/db/query` mocked as in `tests/privacy.test.ts`:
  - defaults are returned when nothing is saved;
  - an `http:` URL is refused with `PRIVACY_NOTICE_URL_HTTPS_REQUIRED`;
  - changing `noticeText.hi` bumps `noticeVersion` 3 → 4; changing only the grievance email doesn't;
  - HTML tags are refused with `PRIVACY_NOTICE_PLAIN_TEXT_ONLY`;
  - a non-admin gets 403. Test this at the route, with `requireTenantAdmin` throwing the usual error.

  Run it. It fails.
- [ ] **Step 2: implement** the module, the route and the page. The page shows a live preview of the notice exactly as B4-4 renders it, in both languages.

**Verify:**
```zsh
npx vitest run tests/privacy-settings.test.ts
npx tsc --noEmit -p . --incremental false
npx eslint src/lib/server/privacy-settings.ts src/app/api/settings/privacy/route.ts src/app/dashboard/settings/security/privacy/page.tsx tests/privacy-settings.test.ts
```

**Manual check (owner, browser):**
- Settings › Security › Privacy: set a URL and edit the Hindi text; the version goes up by 1;
- a non-admin role can't open it.

---

### Task B4-4: Public forms: notice above Submit, optional per-channel consent, proof in the same transaction (fixes: LEGAL-1, part 2) (migration)

**Why:** DPDP requires an itemised notice at collection, and consent that is free, specific, informed and unambiguous, with **proof the fiduciary can produce** (s.6(10)). The proof must be written in the **same transaction** as the lead, so a lead never exists without its consent record, nor the other way round.

**Recommended D8 design** (an amendment block replaces it if the owner chooses otherwise):
- **Every public form** shows the workspace's notice text in the visitor's chosen language (English/Hindi switch, default English), with a link to the privacy notice URL, just above Submit. **It can't be removed.** Submitting the enquiry is the visitor's voluntary provision of data for that enquiry (s.7(a)), so no checkbox is needed for the enquiry itself. The legal writer confirms this (D6).
- **Marketing consent** is optional: one **unticked** checkbox per channel the form's author enables (Email, WhatsApp, SMS, Phone calls), each with its own label. Nothing is pre-ticked, and none is required to submit.
- Signed-in contextual form fills (`submitContextualForm`) are staff entering data: no notice, no consent capture.

**Files:**
- Create migration `migrations/<next>_consent_evidence.sql`, with the number taken at implementation time:

  ```sql
  set local lock_timeout = '5s';
  set local statement_timeout = '30s';
  alter table "CommunicationConsentHistory" add column if not exists "evidence" jsonb;
  comment on column "CommunicationConsentHistory"."evidence" is 'Proof of how consent was given (form id, submission id, notice version and hash, language, hashed IP/user agent). Never raw IP.';
  ```

- Create: `src/lib/server/form-consent.ts`, exporting `recordFormConsent(tx: Queryable, input)`. **A new module, so `communications.ts` isn't edited**; it is shared with Communications. It upserts `CommunicationConsent` (`OPTED_IN`, `lawfulBasis = 'CONSENT'`, `source = 'FORM'`) and inserts `CommunicationConsentHistory` with `"changedBy" = null` and `evidence`, all on the given `tx`.
- Modify: `src/lib/repositories/forms-postgres.ts`:
  - `publicFormView`: add `privacy: { noticeText: {en, hi}, noticeUrl, noticeVersion, consentChannels: ("EMAIL"|"WHATSAPP"|"SMS"|"PHONE")[] }`. The notice data comes from `getPrivacySettings(form.tenantId)`, read **before** any transaction, following the comment in `submitPublicForm`. The channels come from `form.config.privacy?.consentChannels ?? []`.
  - `submitPublicForm`: read `payload._consent` (`{ channels: string[], noticeVersion: number, language: "en"|"hi" }`). Validate the channels against the form's enabled list. A `noticeVersion` that isn't current is refused with `PRIVACY_NOTICE_CHANGED`; the renderer reloads. Pass the result into `writeFormSubmission`.
  - `writeFormSubmission`: after the lead is created or matched (in the same `unit.tx`), call `recordFormConsent` for each consented channel, with `evidence = { formId, submissionId, noticeVersion, noticeHash, language, ipHash: sha256(ip + tenantId), userAgentHash }`. **Never store the raw IP in evidence.** `FormSubmission` already keeps `ipAddress`, under its own retention.
  - `validatedFormAnswers` must ignore `_consent`; it isn't a field.
- Modify: `src/components/forms/public-form-renderer.tsx`:
  - render the notice block (text with the link, and the language switch) above the submit button;
  - render the consent checkboxes;
  - send `_consent`;
  - accessible labels; checkboxes keyboard-reachable;
  - check at 390 px.
- Modify: `src/components/forms/form-editor.tsx`, the form settings: "Ask for marketing consent", a checkbox per channel, saved in `config.privacy.consentChannels`, plus a read-only preview of the workspace notice with a link to Settings › Security › Privacy.
- Modify: `src/lib/forms/form-schema.ts`, only if the form config type is declared there; add the `privacy` shape.
- Create: `tests/form-consent.test.ts`, unit tests.
- Create: `scripts/form-consent-smoke.ts`, real DB (disposable database).
- Modify: `tests/forms-public-submit.test.ts` / `tests/forms-postgres.test.ts`, where their mocks break because of the extra read and writes.

- [ ] **Step 1: failing tests.**
  - `tests/form-consent.test.ts`, with mocked `tx.query`:
    - `recordFormConsent` writes one upsert and one history insert per channel, both on the passed `tx`, never on the pool;
    - `evidence` contains `noticeHash` and `ipHash`, and no key named `ip`;
    - an unknown channel throws `CONSENT_CHANNEL_INVALID`.
  - `scripts/form-consent-smoke.ts`, on a disposable migrated database:
    - create a tenant, privacy settings and a published form with `consentChannels: ["EMAIL","WHATSAPP"]`;
    - `submitPublicForm` with `_consent.channels = ["EMAIL"]` → one `CommunicationConsent` row (EMAIL, `OPTED_IN`, `source` FORM), one history row whose evidence has the current version, and no WHATSAPP row;
    - submit with `channels: ["SMS"]` (not enabled) → refused, and **no lead is created**;
    - force an error after the consent insert (a test hook, or a check constraint on a temporary trigger in the disposable DB) → neither the lead nor the consent rows exist, which proves atomicity;
    - a stale `noticeVersion` → `PRIVACY_NOTICE_CHANGED`, nothing written.

  Run them. They fail.
- [ ] **Step 2: write the migration.** Apply it to the disposable DB only (index recipe). **Never to the normal dev DB in tests.**
- [ ] **Step 3: implement** the server parts, then the renderer and the editor.

**Verify:**
```zsh
npx vitest run tests/form-consent.test.ts tests/forms-public-submit.test.ts tests/forms-postgres.test.ts
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test \
  npx tsx scripts/form-consent-smoke.ts
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test \
  npx tsx scripts/form-submit-side-effects-smoke.ts   # known stale-fixture carry from phase A; see HANDOFF §2
npx tsc --noEmit -p . --incremental false
```

**Manual check (owner, browser):**
- open a public form: the notice shows above Submit in English; switch to Hindi;
- with both boxes unticked, submit: the lead exists with no consent rows;
- tick Email and submit again: the lead's consent card (B4-5) shows Email opted in "via form", with the notice version;
- the form embedded in an iframe on another site still submits.

---

### Task B4-5: Consent card shows the proof; publishing a form needs a notice (fixes: LEGAL-1, part 3)

**Why:**
- Proof is useless if nobody can see it when a regulator or the person asks.
- A form published without a notice URL would collect data without the fiduciary's notice.

**Files:**
- Modify: `src/app/api/communications/consent/history/route.ts` (and its server function). Return `evidence` with `formId` and `noticeVersion`, never the hashes; the hashes stay server-side.
- Modify: `src/components/communications/consent-card.tsx`. Show "Opted in via form <form name>, notice v<n>, <date>" for `source = FORM` rows.
- Modify: `src/lib/repositories/forms-postgres.ts`, `publishFormForTenant`. Refuse with `PRIVACY_NOTICE_REQUIRED` ("Set your privacy notice in Settings › Security › Privacy before publishing a public form") when `getPrivacySettings(tenantId).privacyNoticeUrl` is null. Already-published forms keep working, but show a warning banner in the editor (B4-4 editor change).
- Create: `tests/form-publish-notice.test.ts`.

- [ ] **Step 1: failing test:**
  - publishing without a notice URL throws `PRIVACY_NOTICE_REQUIRED`;
  - publishing with one succeeds;
  - the consent history API strips `ipHash` and `userAgentHash`.

  Run it. It fails.
- [ ] **Step 2: implement.**

**Verify:**
```zsh
npx vitest run tests/form-publish-notice.test.ts
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test npx tsx scripts/form-save-smoke.ts
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test npx tsx scripts/form-drafts-smoke.ts
```
The two existing form smokes must still pass. If they publish forms, give their fixture tenant a notice URL.

**Manual check (owner):**
- in a workspace with no notice URL, Publish shows the message and a link to the settings page;
- the lead consent card shows the form proof line.

**Coordinator note:** the demo seed (`npm run demo:seed`) publishes forms. Set a demo privacy notice URL in the seed, or demo-seed-smoke will fail; it is run alone, last.

---

### Task B4-6: Age gate on forms, per D9 (fixes: LEGAL-2 minimum)

**Why:** DPDP s.9 needs verifiable parental consent before processing a child's data, and forbids targeted advertising at children. School leavers enquiring about courses are often under 18. Phase D builds the full student model (guardian fields). Phase B adds the smallest safe gate.

**Recommended D9 = A:**
- a per-form switch, "Ask whether the person is 18 or older". **On by default for new forms**; the owner may choose otherwise in D9.
- The renderer asks "Are you 18 or older?" (Yes / No).
- On **No**, a required checkbox appears: "My parent or guardian has agreed to this enquiry". The marketing consent boxes are hidden.
- **Server:**
  - when the answer is No and the guardian box is unticked → `GUARDIAN_CONSENT_REQUIRED`, with nothing written;
  - when the answer is No with the guardian box ticked → the lead is created, and `recordFormConsent` writes **`OPTED_OUT`** rows for EMAIL, WHATSAPP, SMS and PHONE with `source = 'FORM_UNDER_18'` and `evidence.ageConfirmed = false, guardianConfirmed = true`. Today's send checks block opted-out channels, so no marketing message or call reaches the child, while counsellors can still handle the enquiry by hand. Phase D replaces this with a proper minor flag and guardian record.
  - The answer is also stored in the submission data (`FormSubmission.data._age`).

**Files:**
- Modify: `src/components/forms/public-form-renderer.tsx`, `src/components/forms/form-editor.tsx` and `src/lib/repositories/forms-postgres.ts` (`publicFormView` exposes `ageGate`; `submitPublicForm` validates); `src/lib/server/form-consent.ts` (opt-out mode).
- Modify: `scripts/form-consent-smoke.ts`, adding the cases:
  - under 18 without the guardian box → refused, nothing written;
  - under 18 with it → the lead plus 4 `OPTED_OUT` rows;
  - a later automation email to that lead is blocked. Queue one through `queueCommunicationForTenant` in the smoke and assert it is suppressed or opted out.
- Modify: `tests/form-consent.test.ts`: the opt-out mode writes `OPTED_OUT` with `FORM_UNDER_18`.

**If D9 = B (defer to phase D):** skip this task. Add to the phase D plan: "Age gate + guardian consent before any outreach (LEGAL-2)".

- [ ] **Step 1: failing tests** as above. **Step 2: implement.**

**Verify:** the same commands as B4-4.

**Manual check (owner):** answer "No" on a form; the guardian box appears and the marketing boxes disappear. Submitting without the box shows a clear message.

---

### Task B4-7: Recording notice before Plivo records; default retention (fixes: LEGAL-7)

**Why:** Recording a conversation without telling the person is a notice and consent gap. Keeping recordings forever breaches DPDP s.8(7) (erase when the purpose is served).

**Recommended D10:**
- When recording is on, a spoken notice is **mandatory**. Admins can reword it (English/Hindi) but not remove it.
- New recordings expire after **90 days** unless the workspace sets another value. `0` means "keep until deleted", an explicit choice shown with a warning.

**Files:**
- Modify: `src/lib/server/plivo.ts`:
  - `PlivoConfig`: add `recordingDisclosureText?: string`, `recordingDisclosureLanguage?: "en-IN" | "hi-IN"`;
  - `PLIVO_CALLBACK_ACTIONS`: add `"disclosure"`;
  - `plivoDialXml`, when `recordingEnabled`:
    - **outbound** (the customer is the dialled party): add `confirmSound="<plivoCallbackUrl(tenantId,'disclosure',{callId})>"` and `confirmKey=""`, so Plivo plays the returned `<Speak>` to the **called** party when they answer, before bridging;
    - **inbound** (the caller is the customer): `answerXml` puts `<Speak>` with the notice **before** `<Dial>`.
  - **The implementer confirms the semantics of `confirmSound` and `confirmKey` in Plivo's `<Dial>` XML docs before coding.** If `confirmSound` requires a key press, use the documented alternative for announcing to the callee, and record a `Ruling:`. The B4-7 test fixes the observable result: the customer hears the notice before `<Record>` captures them.
  - A new `plivoDisclosureXml(text, language)` returns `<Response><Speak language="…">text</Speak></Response>`.
  - `savePlivoRecording`: use `recordingRetentionDays ?? DEFAULT_RECORDING_RETENTION_DAYS` (90). `0` means none.
- Modify: `src/lib/server/telephony-webhook.ts`, `computeRecordingExpiresAt`: the same default (shared constant exported from `plivo.ts` or a new `src/lib/server/recording-retention.ts`).
- Modify: `src/app/api/integrations/telephony/plivo/[tenantId]/[action]/route.ts`. Handle `action === "disclosure"` by returning `plivoDisclosureXml` for that tenant's config. It goes through the same signature check as the other Plivo callbacks; read the route's existing verification first.
- Modify: `src/lib/server/telephony-settings.ts` (and `telephony-setting-errors.ts`). Validation: when `plivoRecordingEnabled` is true, the disclosure text must be 10–400 characters → `RECORDING_DISCLOSURE_REQUIRED`. Retention must be an integer 0–3650.
- Modify: `src/app/dashboard/settings/integrations/phone-system/telephony-draft.ts`, `provider-card.tsx` (the notice text next to the Recording switch, with the default from B4-1) and `compliance-queues-tab.tsx:66`:
  - the placeholder "Keep indefinitely" becomes "90 days (default)";
  - helper text: "0 keeps recordings until deleted";
  - a custom-connector note: "Recording is done by your provider. Make sure it plays a recording notice to the customer."
- Modify: `tests/plivo-connector.test.ts`, `tests/plivo-webhook-route.test.ts`, `tests/telephony-settings-validation.test.ts` and `tests/telephony-draft.test.ts`.
- Modify: `scripts/plivo-smoke.ts`, adding a check that the answer XML for a recording-enabled config contains the notice before the recording takes effect.
- Voice bot (VB-7): **no change**; it's off at launch. Index §7 records it.

- [ ] **Step 1: failing tests:**
  - `plivoDialXml` with `recordingEnabled` contains a `confirmSound` URL whose action is `disclosure`; without recording it doesn't;
  - inbound `answerXml` with recording puts `<Speak>` before `<Dial>`;
  - the `disclosure` route returns `<Speak language="hi-IN">…` for a Hindi config;
  - `computeRecordingExpiresAt(config without retention)` is `startedAt` + 90 days; `0` → `null`;
  - settings validation refuses recording on with empty text.

  Run them. They fail.
- [ ] **Step 2: implement.**

**Verify:**
```zsh
npx vitest run tests/plivo-connector.test.ts tests/plivo-webhook-route.test.ts tests/telephony-settings-validation.test.ts tests/telephony-draft.test.ts tests/telephony-webhook.test.ts
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test npx tsx scripts/plivo-smoke.ts
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test npx tsx scripts/telephony-custom-connector-smoke.ts
```

**Manual check (owner, real Plivo account, one test call to their own phone):**
- with recording on, the phone hears the notice before the conversation starts;
- the recording appears in the CRM with "expires in 90 days";
- with recording off, there is no notice and no recording.

---

### Task B4-8: Erasure step 1: find all matches, preview, typed confirmation, DPDP wording (fixes: ADM-15)

**Why:** Today one mistyped email irreversibly erases a student, while their duplicates survive, and phone-only leads can't be found at all.

**Files:**
- Modify: `src/lib/repositories/privacy-postgres.ts`:
  - new `findPrivacySubjectMatches(user, { email?, phone? })`. It returns every lead in the tenant matching the lower-cased email **or** the normalised phone (reuse `phoneKey` from the A9 phone module; find it where `isPhoneSuppressed` imports it), **including merged duplicates** (`mergedIntoId` not null). For each lead it returns counts of opportunities, applications, cases, calls (`TelephonyCallLog`), activities and files: names and counts only, no other fields.
  - `createPrivacyRequestForContact` becomes `createPrivacyRequest(user, { type, leadIds, confirmation })`:
    - `leadIds` must all come from a fresh `findPrivacySubjectMatches` result for the same email/phone;
    - for `DELETE`, `confirmation` must equal `"ERASE"`;
    - an **EXPORT** covers all the listed leads;
    - a **DELETE** runs B4-9 for each lead, inside B4-9's transaction per lead.
- Create: `src/app/api/governance/gdpr/matches/route.ts`, GET, `requireTenantAdmin`.
- Modify: `src/app/api/governance/gdpr/request/route.ts`, for the new body.
- Modify: `src/lib/server/privacy.ts`, the wrappers.
- Modify: `src/app/dashboard/settings/security/privacy-requests/page.tsx`:
  - **Step 1, "Find records":** email and/or phone, then a list of matches with counts and checkboxes (all ticked by default).
  - **Step 2:** choose "Access (export)" or "Erasure". Erasure shows exactly what will be removed and what is kept (settled commissions, the opt-out entry), plus a text box where the admin must type **ERASE**.
  - Wording: "Data principal request", "Access", "Erasure". Toasts say "Export ready" or "Erasure complete" ("partly complete: <reason>"). Remove every "GDPR" label from the UI. API paths stay as they are (internal).
  - When the workspace's `privilegedActionApprovalRequired` security policy is on (`src/lib/server/security-policy.ts`), the erasure goes through the existing approval inbox (`src/lib/server/approval-inbox.ts`) instead of running at once. Reuse it; don't build a new approval flow. If wiring the approval inbox turns out to be more than half a day, ship the typed confirmation alone and record a `Ruling:`.
- Modify: `tests/privacy.test.ts`, the existing mocked tests.

- [ ] **Step 1: failing tests** (`tests/privacy.test.ts` additions):
  - two leads with the same email (one merged) are both returned;
  - a phone-only lead is found by `+91 98765 43210` and by `09876543210`;
  - `DELETE` without `confirmation: "ERASE"` throws `ERASURE_CONFIRMATION_REQUIRED`;
  - a `leadId` not in the match set throws `PRIVACY_SUBJECT_MISMATCH`.

  Run them. They fail.
- [ ] **Step 2: implement.**

**Verify:**
```zsh
npx vitest run tests/privacy.test.ts
npx tsc --noEmit -p . --incremental false
```

**Manual check (owner, browser, demo workspace):**
- search by a phone number: all duplicates are listed;
- Erasure without typing ERASE: the button stays disabled;
- no "GDPR" text anywhere on the page.

---

### Task B4-9: Erasure step 2: one transaction, a table registry, files after commit, audit redaction, opt-outs kept (fixes: LEGAL-6, BE-25)

**Why:** A half-finished erasure loses tasks while keeping the lead, and breaks file downloads. A "successful" one leaves the person's name, phone and voice in audit snapshots, call logs and recordings. Deleting their suppression entry means a later re-import can contact them again.

**Files:**
- Create: `src/lib/server/personal-data-registry.ts`. This is the single list of every table holding a lead's personal data, and how to erase it: `delete`, `redact` (set listed columns to null or a marker) or `keep` (with the reason recorded). Each entry: `{ table, match: "leadId" | "opportunityIds" | "entity" | "phone" | "custom", action, columns?, reason? }`. The list, at least:
  - **already handled today** (`runPrivacyDeleteForLead`): `Task`, `CustomFieldValue`, `Activity`, `Note`, `OpportunityStageHistory`, `FormSubmission`, `LeadListMember`, `RecordScore`, `RecordScoreHistory`, `FileObject`, `EmailLog`, `CommunicationOutbox`, `CommunicationConsent`, `CommunicationConsentHistory`, `Opportunity`, `Lead`;
  - **new:**
    - `TelephonyCallLog`: delete rows for the lead or its opportunities, plus their recording files (`recordingUrl` `vps://` keys, or S3 keys);
    - `VoiceBotCall`: by phone, no foreign key;
    - `VoiceBotSession`: transcripts linked to those calls;
    - `Application` + `ApplicationDocument`: delete, plus their `FileObject` files;
    - `Case` + `CaseComment` + `CaseAttachment` + `CaseInboundMessage`: cases linked to the lead or their contact email;
    - `MarketingCampaignRecipient`;
    - `CommunicationDeliveryEvent`: via the deleted outbox ids;
    - `MarketingJourneyEnrollment`;
    - `MarketingAttributionTouch`;
    - `AssignmentLog`;
    - `ScoringFeatureSnapshot`;
    - `ImportJob`: redact matching rows inside its `rows` JSON, if it holds raw rows; **the implementer checks the current shape**;
    - `InboundWebhookEvent`: redact the payload for events linked to the lead;
    - **`AuditLog`**: `redact`, setting `before`, `after` and `diff` to null and `metadata` to `{"redacted": true, "privacyRequestId": …}` for `entityType in ('LEAD','OPPORTUNITY', …)` and `entityId` in the subject ids. The audit row itself stays, as proof that an action happened.
  - **The implementer re-checks every table and column name** against `db-bootstrap/base-schema.sql` and migrations 0014, 0016, 0021, 0036, 0038, 0042, 0101, 0143 and 0145, and adds any personal-data table it finds that is missing here (search `migrations/` for `"leadId"` and `phone`).
- Modify: `src/lib/repositories/privacy-postgres.ts`, `runPrivacyDeleteForLead`:
  1. **One transaction**: `withTransaction({ id: "privacy-erasure", tenantId }, async (tx) => …)`, the same helper `submitPublicForm` uses. Iterate the registry in dependency order.
  2. **Opt-outs kept:**
     - **don't** delete `CommunicationSuppression` rows;
     - **before** deleting consent rows, for every channel where the person was `OPTED_OUT`, insert a suppression row for their email (EMAIL) or E.164 phone (SMS/WHATSAPP/PHONE) with `reason = 'ERASED_PERSON_OPT_OUT'`, `on conflict do nothing`.
     - **Ruling to record:** suppression rows keep the plain normalised address, the minimum needed to honour the opt-out (legal-obligation basis). Hashing them is handed to Communications P2's suppression registry, because it changes `communications.ts` send checks, which Communications owns.
  3. **Files after commit:** collect every storage key inside the transaction. After commit, call `deletePrivateFile` for each. Keys that fail go into `PrivacyRequest."resultSummary".filesPendingDeletion`, and a retry runs in the existing housekeeping job (find the job that runs `processExpiredExportFiles` and add a sibling `processPendingPrivacyFileDeletes`, bounded to 100 per tick).
  4. **Partial results:** the existing `CommissionLedger` append-only trigger blocking an opportunity delete stays a reported `PARTIAL`, with the reason. Implement it as a **savepoint** around that opportunity's delete, using phase A's `bestEffort` helper (`src/lib/db/transaction-safety.ts`, A3-1), so the rest of the transaction commits. The transaction itself uses `withTransaction` from `src/lib/db/transaction.ts`.
  5. The final audit log keeps counts only, as today, now including every registry table.
- Create: `scripts/privacy-erasure-smoke.ts`, a real disposable database:
  - seed one lead with an opportunity, a task, an activity, a note, a call log with a recording file (written through `writePrivateFile` to a temporary `FILE_STORAGE_ROOT`), a voice-bot call by phone, an application with a document, a case with a comment, a campaign recipient, an outbox message plus a delivery event, a journey enrolment, an attribution touch, audit rows with before/after, an `OPTED_OUT` WhatsApp consent, and an existing email suppression;
  - run the erasure;
  - assert:
    - **no row in any registry table** references the lead, its opportunities or its phone;
    - audit rows exist with `before`/`after` null;
    - the recording file is gone from disk;
    - the WhatsApp opt-out became a suppression row, and the email suppression still exists;
    - re-importing the same phone and queueing a WhatsApp message is blocked;
  - **atomicity:** make one registry delete fail (a temporary trigger in the disposable DB raising an exception on `Activity` delete) → **nothing** was deleted and no file was removed;
  - a `CommissionLedger` row on the opportunity → the result is `PARTIAL`, everything else erased, and the reason recorded.
- Modify: `tests/privacy.test.ts`: the registry iteration order and the files-after-commit behaviour, with mocks.

- [ ] **Step 1: failing smoke and tests**, as above. Run them; they fail on the first missing table.
- [ ] **Step 2: implement** the registry, then the transaction, then the files and the housekeeping retry.

**Verify:**
```zsh
npx vitest run tests/privacy.test.ts
STORAGE_TMP="$(mktemp -d)"
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test \
  FILE_STORAGE_DRIVER=local FILE_STORAGE_ROOT="$STORAGE_TMP" npx tsx scripts/privacy-erasure-smoke.ts
rm -rf "$STORAGE_TMP"
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test npx tsx scripts/retention-smoke.ts
```

**Manual check (owner, demo workspace):** erase a demo lead that has a call recording and an application. Then:
- the lead, its calls and its application are gone;
- the History tab of a surviving record shows no deleted names (phase A behaviour);
- the privacy request shows "Erasure complete".

**Reviewer:** security-critical and data-destroying. Use an independent (opus) reviewer.

---

### Task B4-10: Website tracker: retire, per D11 (fixes: LEGAL-8, SEC-14)

**Why:**
- The endpoint lets anyone test whether an email is a lead of a given workspace, and lets anyone write fake activities.
- Real browsers can't even use it, because the CSRF proxy blocks cross-site POSTs.
- No screen offers the snippet.

Retiring it removes the risk at almost no cost. A safe rebuild (signed per-lead tokens) can come with phase D/G marketing work if anyone asks for it.

**Files (D11 = A, retire):**
- Delete: `src/app/api/tracking/page-visit/route.ts` and `src/app/api/tracking/script/route.ts`, with plain `rm` (no git commands).
- Modify: `src/lib/server/crm.ts`: remove `ingestWebsiteVisitForTenant`. Keep `ensureSystemActivityType("PAGE_VISIT")` callers if anything else uses them; check with `/usr/bin/grep -rn "PAGE_VISIT\|WEBSITE_TRACKING" src`. Keep the `WEBSITE_TRACKING` change source, so existing history entries still render.
- Modify: `tests/no-bare-fetch.test.ts:28`: remove the allow-list entry for the deleted script route.
- Create: `tests/tracking-retired.test.ts`:
  - neither route file exists;
  - `crm.ts` has no `ingestWebsiteVisitForTenant` export;
  - a request to `/api/tracking/page-visit` isn't routed. Assert through the file check; Next routing isn't unit-testable here.

**If D11 = B (rebuild instead):** the route stays and becomes:
- a constant `{ ok: true }` reply whether or not a lead matched;
- a per-workspace public site key instead of `tenantId`;
- a signed per-lead token in marketing links (an HMAC of the lead id with a workspace secret) instead of `?email=`;
- an IP + tenant rate limit through `checkRateLimit`;
- length caps of 500 characters for the URL and title;
- a deliberate `src/proxy.ts` exemption;
- a module flag, off by default;
- a doc line saying customers must load the script only after their own consent banner.

That is about 1.5 days, with tests for each point.

- [ ] **Step 1: failing test** (`tests/tracking-retired.test.ts`). **Step 2: delete and clean up.**

**Verify:**
```zsh
npx vitest run tests/tracking-retired.test.ts tests/no-bare-fetch.test.ts
npx tsc --noEmit -p . --incremental false
/usr/bin/grep -rn "tracking/page-visit\|tracking/script\|ingestWebsiteVisitForTenant" src tests   # expect no output
```

**Manual check:** none (no UI ever offered it). `curl -X POST https://app…/api/tracking/page-visit` after deploy → 404.

---

### Task B4-11: "Unsubscribe from all" also stops calls (fixes: LEGAL-10 remainder)

**Why:** Withdrawing consent must be as easy as giving it (DPDP s.6(4)). A person who clicks "unsubscribe from all" expects no more sales calls either.

**Files:**
- Modify: `src/app/api/public/unsubscribe/[outboxId]/route.ts`. Change the `scope === "ALL"` loop to `["EMAIL", "WHATSAPP", "SMS", "PHONE"]`. For PHONE, write the consent opt-out for the record **and** a PHONE suppression for the record's phone (E.164), using the same `optOut` helper path. Read the route first: its `optOut` writes consent plus suppression per channel. Confirm the `CommunicationSuppression` channel check allows PHONE; it was widened for telephony, per the comment above `isPhoneSuppressed`.
- Modify: `src/app/unsubscribe/[outboxId]/page.tsx:68`. Change "Unsubscribe from all marketing" to "Unsubscribe from all marketing messages and calls".
- Modify: `tests/communications-unsubscribe.test.ts` / `tests/unsubscribe-one-click.test.ts`.
- Modify: `scripts/unsubscribe-smoke.ts`, adding a check: after "ALL", `isPhoneSuppressed(tenant, phone)` is true.

**Coordination:** Communications spec §11 (P2) will rebuild the preference centre. This one-line change is compatible: it only adds PHONE to an existing loop. Tell the Communications stream in its handoff when it lands.

- [ ] **Step 1: failing test**: an "ALL" unsubscribe calls `optOut` for PHONE. **Step 2: implement.**

**Verify:**
```zsh
npx vitest run tests/communications-unsubscribe.test.ts tests/unsubscribe-one-click.test.ts
DATABASE_URL="$DB_URL" DIRECT_DATABASE_URL="$DB_URL" TENANT_DATABASE_URL= ENFORCE_TENANT_RLS=false REDIS_URL= NODE_ENV=test npx tsx scripts/unsubscribe-smoke.ts
```

**Manual check (owner):** click a test email's unsubscribe link and choose "all". Click-to-call to that lead is then blocked with "Suppressed".

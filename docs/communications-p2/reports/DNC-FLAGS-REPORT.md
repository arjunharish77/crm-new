# Do-not-contact flags: report

**Date:** 14 December 2026. **Spec:** P2 LEDGER, last entry, "Owner decision: simple do-not-contact flags replace per-purpose consent for sending" (Q1–Q6), plus the coordinator brief (items 1–10).

**State:**
- Implemented on this machine and tested here. The tests were unit and route tests, plus a native check on a disposable PostgreSQL 16.14 cluster and a throwaway Redis, run in both `ENFORCE_TENANT_RLS` modes. The cluster and both Redis instances were removed afterwards, and the generated database/role count was 0:0.
- **Not** reviewed, committed, applied to the normal dev database, deployed or production-activated.
- No git write, no `npm install`, no AWS, VPS or Docker. Nothing was sent.
- These were not touched: `apps/unnatividya`, `communication-campaigns.ts`, `communication-campaign-execution.ts`, `communication-audience-expansion.ts`, `job-registry.ts`, `scripts/worker.ts`, the LEDGER files and the HANDOFF files.

## 1. What was built

### 1.1 The four flags (spec 1)

- **Columns:** `"Lead"."doNotEmail"`, `"doNotCall"`, `"doNotSms"` and `"doNotWhatsapp"`. Each is boolean, NOT NULL, default false (migration 0197).
- **Field-level permissions:** the keys are the column names. They are added to the Lead fields in Settings › Access › Permission templates (`templates-panel.tsx`, type "Checkbox"). The existing permission code applies to them:
  - `LEAD_COLUMNS` now reads the flags, so `maskFieldsForUser` hides a flag that is set to "hidden" in every lead response;
  - `fieldPermissionMap(user, "leads")` decides whether each flag can be edited.
- **Lead detail page:** a "Do not contact" section in the summary sidebar, under Contact (`src/components/leads/contact-flags-card.tsx`).
  - It has four switches. A hidden flag is not shown. A read-only flag is shown but disabled.
  - It shows a note when the email address is on the suppression list, and when the person has unsubscribed.
  - It lists the recent changes, taken from the history table.
- **Opportunity detail page:** the same section. It reads and changes the linked lead's flags through the opportunity. No copy is stored on the opportunity.
- **Generic lead update:** the generic `PATCH /api/leads/{id}` ignores the flags. They change only through the do-not-contact service, or when the CRM sets them itself. Both paths write history.

### 1.2 Do not Email blocks all email (spec 2)

**The rule** (`src/lib/communication-preferences/eligibility.ts`, `checkRecipientEligibility`) applies to tenant scope and to every category:

| Order | Check | Code |
|---|---|---|
| 1 | The address doesn't normalise | `RECIPIENT_INVALID` |
| 2 | Active suppression of any reason (hard bounce, complaint, manual, legacy unsubscribe) | `SUPPRESSED` |
| 3 | The Do not Email fact holds | `DO_NOT_EMAIL` |
| – | Anything else | allowed, basis `OPT_OUT_BASIS` |

- **Q8 is superseded:**
  - a purpose no longer needs recorded consent;
  - consent decisions are no longer read when deciding;
  - an unknown or inactive purpose no longer refuses a send. Purposes are now labels on messages, links and reports.
- **What is kept:** the old refusal codes stay in the type union, so stored codes and existing callers still compile. The WP-H suppression list and the history tables are kept.

**The Do not Email fact** (`src/lib/server/contact-flags.ts` `doNotEmailFact`) is true when any of these holds:
1. the record's lead has the flag (an opportunity reads its linked lead);
2. the message has no record, or its lead no longer exists, and any lead of the workspace with this normalised address has the flag;
3. the person unsubscribed the address through a preference link. This is a current recipient-level `OPTED_OUT`. It also covers an address that has no lead.

**Where the rule is enforced:**

| Send path | Where | Result |
|---|---|---|
| WP-J intent (individual, bulk, workflow, API, campaign) | `loadRecipientEligibilityFacts` → `checkRecipientEligibility` in `comm-send-intent.ts` (pre-flight and the write transaction) | `DO_NOT_EMAIL`, HTTP 422 (new `SEND_INTENT_STATUS` code, message in `comm-send-intent-http.ts`) |
| WP-J claim recheck | `comm-rows.ts tenantEligibility` | `SUPPRESSED` / action SUPPRESSED; credits released |
| Legacy B10 enqueue | `communications.ts legacyRecipientBlock` → `legacyPreferenceBlock` | SUPPRESSED row, event reason `DO_NOT_EMAIL` |
| Legacy B10 claim | `legacyClaimRefusal` | SUPPRESSED, reason `DO_NOT_EMAIL` |
| Routed legacy email (WP-N) | `RECIPIENT_LEVEL_REFUSALS` includes `DO_NOT_EMAIL` | SUPPRESSED result, never thrown |
| P3 audiences and expansion (WP-3D) | `communication-audience-records.ts loadAddressEligibility` (bulk read: the leads behind every record of the chunk + the recipient opt-out) | the address is excluded; recorded under the existing `OPTED_OUT` reason (`definition.ts reasonForRefusal`) |
| Automations, journeys, legacy campaign steps, report mail | all go through `queueCommunicationOnClient` (B10 or routed to WP-J) | as above |

A WP-J claim maps `DO_NOT_EMAIL` to the existing contract code `SUPPRESSED`. The `communication-contracts` package is not changed.

### 1.3 Do not Email set automatically (spec 3)

`setDoNotEmailForAddress` sets the flag on **every lead of the workspace with the same normalised address** that doesn't have it yet:
- candidates are found with the existing index `Lead_dup_email_idx (tenantId, lower(btrim(email)))`;
- each candidate is then confirmed with P1's `normalizeRecipientForHash`;
- an IDN domain is also matched in its Unicode spelling.

Each change writes one `LeadContactFlagChange` row. The actor is SYSTEM, or RECIPIENT for the person's own unsubscribe.

| Trigger | Where | History source |
|---|---|---|
| Tenant hard bounce / complaint (SES events) | `comm-projection.ts suppressTenantRecipient`, in a savepoint (the suppression itself already refuses every send) | `HARD_BOUNCE` / `COMPLAINT` |
| Soft bounce | never: `suppressionForEvent` returns null for TRANSIENT / UNDETERMINED | – |
| Legacy provider webhook: permanent bounce, complaint, STOP/unsubscribe | `mirrorLegacySuppression` | `HARD_BOUNCE` / `COMPLAINT` / `UNSUBSCRIBE` |
| One-click / preference page unsubscribe | `comm-preferences.ts unsubscribeRecipient` | `UNSUBSCRIBE` (reference `consent:<event>`) |
| Old outbox-id unsubscribe link | `mirrorLegacySuppression` / `mirrorLegacyConsent` (LEGACY_LINK) | `LEGACY_LINK` |
| Lead created or imported with a suppressed address, or given one by an edit | `leads-postgres.ts createLeadForTenant` / `updateLeadForTenant` → `applySuppressedAddressToLead`, in the same transaction; this lead only | `SUPPRESSED_ADDRESS` |

"Suppressed address" here means an active suppression entry of any reason, or a recipient-level opt-out.

A manual admin suppression does **not** flag existing leads. It still refuses every send (`SUPPRESSED`), and it does flag a lead that is created later with that address.

### 1.4 Unsubscribe and preference page (spec 4)

**One-click** (RFC 8058, `POST /api/public/comm/unsubscribe/{token}`):
- It records one channel-wide `OPTED_OUT` event, unless one is already current. This keeps the history and blocks addresses that have no lead.
- It sets Do not Email on every matching lead.
- It is idempotent: concurrent POSTs record exactly one event, and a repeat changes nothing.
- An expired but genuine token still unsubscribes.
- GET still only redirects.
- Unsubscribing now means all email, whatever purpose the token names.

**Preference page** (`/preferences/{token}`): plain HTML with no JavaScript, and post/redirect/get as before.
- The page has one button: "Unsubscribe from all emails from {sender}".
- After unsubscribing, it shows a confirmation and **"I unsubscribed by mistake"**.
- The undo is offered only for the person's own opt-outs (actor RECIPIENT, link not expired). An opt-out recorded by a team member or by the migration is never undone here.
- The undo does four things:
  - writes a RESET for each of the person's opt-outs;
  - lifts only `UNSUBSCRIBE` suppressions (never a bounce, complaint or manual one);
  - clears Do not Email only on the leads whose latest flag change was that unsubscribe (history source `UNSUBSCRIBE` / `LEGACY_LINK` with that reference);
  - leaves alone any flag that was set by a bounce or a team member, or changed after the unsubscribe.
- The old per-purpose form (`action=save`) is refused.

Token security, rate limits, `no-store`, `noindex` and `no-referrer` are unchanged.

### 1.5 Do not Call / SMS / WhatsApp (spec 5, manual only)

**Do not Call:**
- Checked in `telephony-webhook.ts checkTelephonyComplianceForCall`, after the phone do-not-call list and the PHONE opt-out, which both still work. It returns reason `DO_NOT_CALL`.
- That one check covers click-to-call, call campaigns (the member is marked DO_NOT_CALL) and voice-bot calls (blocked when dialling, with its own message).
- The reason is shown in `use-click-to-call.ts` and in the Phone system test tab.
- The voice-bot stop list is unchanged.

**Do not SMS / Do not WhatsApp:**
- Checked on the legacy B10 path at enqueue and at claim, with codes `DO_NOT_SMS` / `DO_NOT_WHATSAPP`.
- The lead behind the record decides. For a message with no record, any lead with the same phone digits decides.
- This covers legacy campaign steps, journeys, automation nodes and the composer.
- The legacy STOP suppression list for SMS/WhatsApp still applies.

**Legacy per-record consent rows:** for LEAD and OPPORTUNITY records, the old rows (`CommunicationConsent`) are no longer read on the legacy path, because the migration turned them into the flags. Other record types keep the old check.

### 1.6 Bulk update (spec 6)

- **Screens:** Manage Leads and Manage Opportunities each have a new selection action, "Do not contact". For each flag the dialog offers "No change", "Turn on" or "Turn off" (`src/components/leads/bulk-contact-flags-dialog.tsx`). It uses the existing selection bar and select-all-matching.
- **API:** `POST /api/leads/bulk/contact-flags` and `POST /api/opportunities/bulk/contact-flags`, body `{ ids, changes }`.
- **Single change:** `GET`/`PUT /api/{leads|opportunities}/{id}/contact-flags`.
- **Service:** `src/lib/server/contact-flags-service.ts` `updateContactFlags`, one service for single and bulk. The existing bulk status route updates one record at a time through `updateLeadForTenant`, which doesn't touch flags, so a dedicated batched service was needed.

**How a request is handled:**
- **Limit:** at most 5,000 records per request.
- **Field permission:** a requested flag that is hidden or read-only for the user skips every record, each reported as `FIELD_NOT_EDITABLE`. A single change gets a 403 instead.
- **Record access:** records are checked with the lists' own conditions (workspace, not merged away, OWN/TEAM/ALL scope with shares). An invisible record is skipped as `NOT_FOUND`. An opportunity without a lead is skipped as `NO_LINKED_LEAD`.
- **Opportunities:** they update their linked leads, deduped. The history row records the first opportunity the change came through.
- **Batches:** 200 leads per transaction, with the rows locked.
- **Audit:** one history row per lead and flag (source `BULK` or `USER`), plus one `AuditLog` row per batch (`BULK_UPDATE` / `LEAD_CONTACT_FLAGS`). A single change instead writes a per-lead `AuditLog` UPDATE row, so it appears in the lead's History tab.
- **Clearing Do not Email:** this resets the person's own unsubscribe of that lead's address (a RESET event, actor the user), so the lead can be emailed again. Suppressions are **not** lifted; the card says an admin lifts them in Settings › Messaging › Email preferences.
- **Not done:** the bulk path doesn't fire LEAD_UPDATED automations or webhooks.

### 1.7 Migration of today's data (spec 7): `migrations/0197_lead_do_not_contact_flags.sql`

| Source | Becomes | Kept elsewhere |
|---|---|---|
| WP-H consent state `OPTED_OUT` (any scope, EMAIL) for a lead or opportunity record | the lead's Do not Email | events stay |
| WP-H recipient opt-out (one-click / page), matched by the P1 hash of the lead's email or by recipient links | Do not Email on those leads | still blocks the address at send time |
| Legacy `CommunicationConsent` EMAIL / SMS / WHATSAPP `OPTED_OUT` (consent card, old link) on LEAD or OPPORTUNITY | Do not Email / SMS / WhatsApp | table unchanged |
| Legacy `MarketingPreference` opted out (old link, topic GENERAL) | Do not Email (and SMS/WhatsApp through 0181's consent events) | table unchanged |
| Active `CommunicationSuppressionEntry` (any reason) for the lead's address | Do not Email | suppression stays |
| Legacy SMS/WhatsApp suppression (STOP) for the lead's phone digits | Do not SMS / WhatsApp | row stays |
| PHONE consent / suppression | **not migrated** | the do-not-call list keeps working |

- **Lossless and conservative:**
  - every source becomes a flag;
  - a marketing-only opt-out becomes Do not Email for all email, because the flag has no categories;
  - lead emails that are not plain ASCII can't be matched in SQL, but those addresses stay blocked at send time by the suppression list or the recipient opt-out.
- **Reported:** each flag set writes one history row with source/actor `MIGRATION`, batch `migration-0197` and `sourceRef` naming the first source (`CommunicationConsent:<id>`, `MarketingPreference:<id>`, `consent-state:<event>`, `suppression:<id>`, `CommunicationSuppression:<id>`). This query produces the report:

  ```sql
  select split_part("sourceRef", ':', 1) as source, flag, count(*)
  from "LeadContactFlagChange"
  where source = 'MIGRATION'
  group by 1, 2;
  ```

- **Idempotent:** a lead that already has a MIGRATION row for a flag is never touched again. Running the file a second time changes nothing, even after a user cleared a migrated flag (proved natively).
- **Other contents of 0197:**
  - the four columns (constant default, so no table rewrite);
  - `CommunicationPreferenceSettings."postalAddress"` with a check constraint (5–500 characters, no control characters, no `<` or `>`);
  - `LeadContactFlagChange`:
    - append-only, through 0181's `comm_preference_append_only`; the database clock stamps each row;
    - row security is the Lead / 0181 tenant policy shape, enabled but not forced;
    - grants: PUBLIC none, crm_app SELECT/INSERT, comm_service none;
    - two indexes.
- **No new address index:** the existing `Lead_dup_email_idx` serves the address match.
- **Runs as:** the non-superuser owner, in one transaction; `lock_timeout` 5 s, `statement_timeout` 300 s.
- **Hardening lists:** `LeadContactFlagChange` is added to `scripts/db-migrate-local.js` APPEND_ONLY_TABLES, `deploy/vps/sql/harden-db-roles.sql`, `check-db-roles.sql` and `scripts/db-restricted-login-smoke.ts`.

### 1.8 Postal address (spec 8)

- **Setting:** Settings › Messaging › Email preferences has a new "Postal address" section (textarea).
- **Saving:** `updatePreferenceSettingsForTenant` stores it and audits the change (`cleanPostalAddress` validates it). A client that doesn't send the field keeps the stored value.
- **Reading:** `getWorkspacePostalAddress` reads it. The default `SendIntentDeps.postalAddress` in `comm-send-intent.ts` now calls it.
- **Effect:** block templates are refused `POSTAL_ADDRESS_REQUIRED` until the address is set. The WP-J e2e now proves that the address is read from the setting.

### 1.9 WP-3K PAUSED holds email only on B10 (spec 9)

- `legacyReputationHoldFor(state, sourceType, channel = "EMAIL")` and `legacyReputationHold(..., channel)` return nothing for a channel other than EMAIL. PAUSED holds all email; RESTRICTED holds marketing email (previously RESTRICTED also held marketing SMS/WhatsApp).
- **Discovery:** the query now skips only EMAIL rows of a paused workspace: `not (o.channel = 'EMAIL' and paused)`.
- **Claim and pre-dispatch recheck:** `activeCommunicationTenant(tenantId, client, channel)` applies the paused clause only for EMAIL. The discovery query returns each row's channel for this.
- **Report delivery queue:** email, unchanged.

### 1.10 Consent card and purposes admin (spec 10)

- **Consent card:** `src/components/communications/consent-card.tsx` was deleted. The four flags replace it on both record pages.
- **Purposes admin:** the "Consent purposes" section was removed from Settings › Messaging › Email preferences. The settings entry's description and keywords now match the new contents.
- **Kept:** the purposes and basis APIs (`/api/communications/preferences/purposes*`) and every 0181 table. The legacy consent API (`/api/communications/consent`, admin-only, which the card used) is kept; an opt-out through it now also sets the flag, and a team member's opt-in clears it.

### 1.11 Also done

- **Merging leads** (`dedupe-postgres.ts mergeRecordsForTenant`): every flag of the merged-away lead is set on the survivor, with a history row (`merge:<loserId>`). Unmerge restores only the merge fields, so a carried flag stays on, which is the safe direction.
- **Labels:** the timeline label for `DO_NOT_EMAIL`, and the webhook sample record has the four keys.

## 2. Judgement calls (for review)

1. **Unsubscribe writes no new suppression.** Unsubscribing records a recipient-level opt-out event and sets the flags. The opt-out still blocks addresses that have no lead. Clearing Do not Email resets it, so a team member can re-enable a lead. Older `UNSUBSCRIBE` suppressions (legacy, migrated) stay suppressions; an admin lifts those, or the person's own undo does.
2. **Manual flags are per lead.** The address-wide rule applies to the CRM's automatic sets and to messages without a record. A manual flag on lead A doesn't block lead B with the same address. P3 audiences are stricter: any flagged record that shares the address blocks it, as WP-3D already treats opt-outs.
3. **Suppression is reported before Do not Email.** It is the more specific reason, and the existing hard-bounce tests keep `SUPPRESSED`.
4. **Exclusion reason.** `DO_NOT_EMAIL` is recorded under the existing `OPTED_OUT` audience exclusion reason, so the 0189 constraint is not changed.
5. **Claim code.** At claim, `DO_NOT_EMAIL` maps to the existing contract code `SUPPRESSED`.
6. **Old SMS/WhatsApp link.** An unsubscribe through the old outbox-id link on the SMS/WhatsApp channel (scope ALL) sets Do not SMS / WhatsApp. That is the person's own request, not an automatic setting from a provider event, and dropping it would lose the opt-out.
7. **Where flags are edited.** Bulk and single edits from an opportunity need the opportunity to be visible to the user, and check the **leads** field permission, because the flags are lead fields.

## 3. Coordination (sent through this report)

- **WP-3F (campaign execution):**
  - `execution.ts` already lists `DO_NOT_EMAIL` among the recipient codes;
  - no execution code was edited;
  - the Do not Email filter sits in WP-3D's loader (`loadAddressEligibility`), which the expansion module calls unchanged;
  - a chunk send to a lead flagged after expansion is refused per recipient by the WP-J intent (`DO_NOT_EMAIL`).
- **Restricted-login release (B2-6):** the tenant runtime role needs **SELECT and INSERT on `LeadContactFlagChange`**. The flags themselves are table-level `Lead` columns. The WP-H native check needed this grant because its runtime login was created before 0197.
- **Release order:**
  1. 0197 **before** the new CRM image, because `LEAD_COLUMNS`, the eligibility loader and the telephony check read the new columns;
  2. the old image ignores the columns.

  Rolling the image back after 0197 is safe for data, but the old image enforces the old Q8 rule.

## 4. Tests

### 4.1 New tests (45, all passing)

| File | Tests | Covers |
|---|---|---|
| `tests/dnc-contact-flags.test.ts` | 12 | pure rules; automatic set on duplicates (idempotent, SYSTEM history); IDN candidates; suppressed address on create; the Do not Email fact (record / opportunity / no record / recipient opt-out); Do not Call / SMS / WhatsApp; undo SQL guards; soft bounce never suppresses; merge carry |
| `tests/dnc-contact-flags-service.test.ts` | 10 | bulk leads (invisible skipped, unchanged counted, history + one audit per batch); read-only / hidden skips every record; batches of 200; clearing resets the unsubscribe; opportunities update linked leads, deduped (no-lead and invisible skipped); single-change audit and errors |
| `tests/dnc-contact-flags-routes.test.ts` | 6 | card, single change, bulk routes; stable codes (403, 404, 400, 401) |
| `tests/dnc-preferences-wiring.test.ts` | 14 | loader → `DO_NOT_EMAIL`; marketing without consent allowed; suppression first; legacy block; legacy mirrors (hard bounce, complaint, STOP, link set the flag; manual doesn't); legacy consent API sets / clears; postal address validation, storage, audit, keep-when-absent; the WP-J default dependency |
| `tests/dnc-audience-eligibility.test.ts` | 3 | WP-3D bulk loader: a flagged lead or opportunity's lead blocks the address; recipient opt-out; suppression first; exclusion reason mapping |

### 4.2 Existing tests whose old per-purpose consent expectations were updated

| File | What changed |
|---|---|
| `tests/comm-wph-eligibility.test.ts` | the Q8 describes were replaced by the do-not-contact rule. Purpose, category and recorded-consent decisions no longer decide; every category is allowed unless the flag is set or the address is suppressed; the legacy check is `SUPPRESSED` / `DO_NOT_EMAIL` only |
| `tests/comm-wph-service.test.ts` | one-click and the form: all email, flags on both duplicate leads, idempotent; the undo flow; `save` refused |
| `tests/comm-wph-routes.test.ts` | the page has no purpose checkboxes; unsubscribe and undo forms; the `resubscribed` notice |
| `tests/communications.test.ts` | two fatigue tests no longer mock a legacy `isOptedOut` query for a LEAD |
| `tests/comm-wpn-legacy-routing.test.ts` | PAUSED now holds email only (SMS queued); new tests for `legacyReputationHoldFor` by channel, Do not Email / SMS / WhatsApp at enqueue |
| `tests/comm-wpn-worker-claim.test.ts` | the harness passes the channel; new tests for Do not Email / SMS / WhatsApp at claim and PAUSED email-only discovery |
| `tests/telephony-webhook.test.ts` | the flag read is mocked; new Do not Call test |
| `tests/comm-wpj-send-intent.test.ts` | `DO_NOT_EMAIL` is a stable 422 code |
| `scripts/comm-wpj-send-intent-e2e.ts` | `PURPOSE_UNKNOWN` / `CONSENT_REQUIRED` at intent became `DO_NOT_EMAIL` (lead flag; person's opt-out); claim after a revoke became `SUPPRESSED/SUPPRESSED` (was `CANCELLED/CONSENT_REQUIRED`); `consentBasis` `RECORDED_CONSENT` became `OPT_OUT_BASIS`; new step: postal address read from the setting. Run with `WPJ_MIGRATIONS_BEFORE=0198` |
| `scripts/comm-wph-preferences-native-check.ts` | leads l1–l4 seeded; 0197 applied on top (0181's chain + 0197 only), HARDENED asserted, and the runtime login granted the history table; expectations moved to the new rule (legacy opt-outs → `DO_NOT_EMAIL`; consent not needed; one-click → `DO_NOT_EMAIL` for all categories; undo; basis no longer decides) |
| `scripts/comm-wpn-email-routing-native-check.ts` | the upgrade tree carries 0197; the journey step without consent became a Do not Email lead refused `DO_NOT_EMAIL`; PAUSED holds email only (SMS claimed) |
| `scripts/comm-audiences-smoke.ts` | the "all" tree carries 0197; the record-level opt-outs are set as the lead flag (expected `OPTED_OUT` exclusions unchanged); the preview expects `CONSENT_REQUIRED == 0` |

## 5. Evidence

Logs are in the session scratchpad, files `dnc-*.log`.

| Check | Result |
|---|---|
| **Native check** `scripts/dnc-flags-native-check.ts` | **PASS, 20 checks, twice** (`dnc-native-1.log`, final `dnc-native-2.log`). PG16.14 cluster under the scratchpad `dnc-pg` on 127.0.0.1:55731 (`unix_socket_directories=''`); Redis 6399. Generated DB/role count 0:0. No password in the log |
| `scripts/comm-wpj-send-intent-e2e.ts` | **PASS, 28 checks**, both RLS modes (`dnc-wpj-e2e.log`). Same data directory restarted on 55641 and a second throwaway Redis on 6397, because the script guards those ports |
| WP-H native check | **PASS** (`dnc-wph-native.log`), on 55551 (its guarded port) |
| WP-N native check | **PASS, 26 checks** (`dnc-wpn-native.log`), on 55711 (its guarded port) |
| WP-3D `scripts/comm-audiences-smoke.ts` | **PASS**, both modes. 10,000 leads; reasons equal to the independent computation; bulk eligibility equal to WP-H's loader (`dnc-audiences-smoke.log`) |
| `npx tsc --noEmit -p .` | No error in any file of this change. 2 errors remain in other agents' in-progress files: `src/lib/automation-split-test.ts` and `src/lib/server/comm-analytics-datasets.ts` (`dnc-tsc-final.log`). Earlier runs also showed transient errors in `branding/page.tsx` and `tests/proxy*.test.ts` from concurrent edits |
| eslint on the 60 changed / new files | exit 0 |
| `npm run lint:crm` | exit 0 (one warning, in another agent's `branding/page.tsx`) |
| `npm run env:check` | **exit 1**, on `COMM_CLICK_TRACKING`, read in another agent's new `src/lib/server/comm-tracking-token.ts`. This change adds no setting |
| `npm run test:comm` | 516 passed, 44 skipped without PG/Redis; with `COMM_TEST_PG_ADMIN_URL` + `COMM_TEST_REDIS_URL` (the disposable cluster): **552 passed**, 8 skipped |
| New tests + `tests/log-redaction-guard.test.ts` | 45 + 4 passed |
| Changed and related suites (final) | 19 files, 325/325 (`dnc-vitest-final.log`); a wider set: 1,420 passed / 2 failed, both in WP-3F's in-progress campaign execution files |
| Full vitest (mid-work) | 6,812 passed, 8 failed (`dnc-vitest-full.log`). None are caused by this change; see the list below |

**The 8 full-suite failures:**
- `comm-campaign-intent-links` and `comm-campaign-run-control`: WP-3F, in progress.
- `legacy-routes` (icon test): duplicate icons for "Appearance" and "Email setup", other agents' new settings entries.
- `module-gate-audit`: a REPORTS route.
- `provider-secrets-at-rest`: its mocked query sequence predates WP-N's route read.
- `public-link-status`: passes alone; it fails only under load.

**What the native check proves:**
- **Migration:**
  - the chain below 0197 was bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`, URLs explicit and asserted (0196 included);
  - legacy opt-outs were seeded in every shape, and the database was hardened: HARDENED;
  - 0197 was applied with `--upgrade` by the non-superuser owner; still HARDENED, check 20 ok; the rerun was skipped;
  - the file run again changed nothing, also after a user cleared a migrated flag.
- **Data migration:**
  - the consent card (lead and opportunity), the old link, SMS / WhatsApp consent, the STOP suppression, the hard-bounce suppression on two duplicates and the one-click opt-out each became their flag;
  - a lifted suppression, a recorded opt-in and PHONE stayed off;
  - workspace B was untouched;
  - the report: 9 rows by source.
- **Schema:** NOT NULL default false; history owned by the owner with row security on; app login SELECT/INSERT only; PUBLIC nothing; UPDATE/DELETE refused for the owner and the app login; postal address check; the runtime login sees only its own workspace, can't insert into another, and sees nothing without a workspace.
- **Per mode** (false: the hardened app login; true: the runtime login, asserted with `current_user`):
  - WP-J refused `DO_NOT_EMAIL` at intent for business and transactional, with nothing written;
  - a message accepted before the flag was set was refused at claim (SUPPRESSED, credits RELEASED);
  - a **hard bounce** through the real projection set the flag on **both duplicate leads**, as a SYSTEM change, and suppressed the address; a **soft bounce** set nothing;
  - the **one-click route** (through the throwaway Redis rate limiter) set the flag on every matching lead and was idempotent; **undo** cleared only what it set (a team member's flag stayed);
  - **bulk from opportunities**: three opportunities → two leads, another workspace's opportunity skipped `NOT_FOUND`, BULK history rows, one AuditLog row; a read-only field skipped every record;
  - Do not Call on the telephony check through an opportunity;
  - legacy SMS `DO_NOT_SMS` and legacy email `DO_NOT_EMAIL` at enqueue;
  - a lead created with a suppressed address was flagged (`SUPPRESSED_ADDRESS`) and another one wasn't;
  - the postal address was stored and read.

## 6. Not done, not run, and limits

- **Not run:** `next build`; a browser pass of the new card, the bulk dialog and the settings page. No jsdom tests exist for these components. The restricted-login release smoke (`db-restricted-login-smoke.ts`) was not run; its list was updated.
- **Not carried on bulk changes:** the bulk path fires no LEAD_UPDATED automations or webhooks. A single change from the card writes AuditLog but fires no webhook either.
- **Import mapping:** imports can't set the flags from a CSV column yet; the CRM sets Do not Email from the suppression list on create.
- **Non-ASCII lead emails:** the migration can't match them in SQL. At send time those addresses are still blocked by the suppression list or the recipient opt-out, but the lead shows the flag off.
- **Partial migration report:** the report counts only flags set. Sources whose record no longer exists (consent on a deleted lead) are not listed.
- **Purposes:** still chosen by WP-J callers and campaigns (as labels). Their admin API stays reachable for Tenant Admins without a UI.
- **LEDGER and HANDOFF:** not updated (off-limits). The coordinator should record this slice, the B2-6 grant, and the release order.

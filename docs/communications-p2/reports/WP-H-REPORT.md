# P2 WP-H report: recipients, consent, preferences, suppression and unsubscribe

**Date:** 14 December 2026. **State:** built and tested on this machine only. It has been run on a throwaway PostgreSQL 16. It is **not reviewed, not committed, not on the normal dev database, not deployed and not live**. Nothing sends email. No AWS, VPS, Docker, git write or `npm install` was used.

**Authority:** P2_PLAN §5 WP-H, §7.4, §8 (M2-4), §9, §10 and §12 (E10, E15); LEDGER 2026-12-13, owner decision **Q8**; spec §5, §6, §11, §14, §17 and §21 (T01, T12).

## 1. What was built

| Piece | Where |
|---|---|
| Migration **0181**: purposes, basis-change history, recipients and links, consent events and their current state, tenant suppression, page settings, migration report. Also moves today's opt-outs into the new tables | `migrations/0181_communication_recipient_consent.sql` |
| Purposes and the Q8 defaults (pure) | `src/lib/communication-preferences/purposes.ts` |
| **`checkRecipientEligibility(request, facts)`** (pure) and the legacy negative check | `src/lib/communication-preferences/eligibility.ts` |
| RFC 8058 header and link builder (pure, for WP-J) | `src/lib/communication-preferences/list-unsubscribe.ts` (`buildPreferenceLinks`) |
| Signed, encrypted, expiring tokens that survive key rotation (G5 keyring) | `src/lib/server/comm-preference-token.ts` |
| Service: data loader, token issue, public page, form and one-click, admin functions, legacy mirrors, jobs | `src/lib/server/comm-preferences.ts` |
| Public page: plain HTML with no JavaScript | `src/lib/server/comm-preference-page.ts`, `src/app/preferences/[token]/route.ts` (GET shows the page, POST saves and answers 303) |
| One-click endpoint | `src/app/api/public/comm/unsubscribe/[token]/route.ts` (POST is idempotent; GET only redirects with 303 and changes nothing) |
| Admin API (requires Tenant Admin) | `src/app/api/communications/preferences/{purposes, purposes/[id], purposes/[id]/basis, settings, suppressions, suppressions/search, suppressions/[id]/revoke, consent, consent/history}` |
| Admin UI | `src/app/dashboard/settings/messaging/email-preferences/page.tsx`, plus a Settings entry in `src/lib/settings-pages.ts` (its own `MailCheck` icon) |
| Shared HTTP helpers (error mapping, rate limits, safe logging) | `src/lib/server/comm-preference-http.ts` |

### Q8 as built (a product default, not a legal ruling)

Each send is checked in this order. The first refusal wins, and each refusal has a fixed code:

1. **`RECIPIENT_INVALID`**: the address does not normalize.
2. **`SUPPRESSED`**: there is an active tenant suppression for the address, whatever the reason or category. Hard bounces and complaints therefore block even transactional mail, and so do manual and unsubscribe suppressions.
3. **`PURPOSE_REQUIRED`**, **`PURPOSE_UNKNOWN`** or **`PURPOSE_INACTIVE`**: the send must name an active purpose.
4. **`OPTED_OUT`**: the newest matching decision is an opt-out.
   - A decision matches if it is for the purpose, its category or the whole channel.
   - Decisions are gathered from the recipient and the records linked to it.
   - On a tie, the narrower scope wins.
5. **`CONSENT_REQUIRED`**: the purpose is `OPT_IN` (marketing by default) and there is no recorded `OPTED_IN`.

Other rules:
- Transactional and business purposes are allowed by default (`OPT_OUT_BASIS`).
- A marketing purpose that has been moved to opt-out is allowed with basis `LAWFUL_BASIS`. An opt-out still wins over it.
- **Platform-scope sends** check only P1's `PlatformEmailSuppression`.
- **Revoking consent never deletes anything.** It adds a new event.
- **Re-consenting never clears a hard bounce or complaint.** On the preference page, subscribing again lifts only an `UNSUBSCRIBE` suppression.

**Lawful-basis override:**
- `changePurposeBasisForTenant` accepts only `isTenantAdmin`. A platform admin who is not the workspace's admin is refused.
- Moving marketing to opt-out needs a basis other than CONSENT and a statement of 20 to 2,000 characters. Every change needs a reason.
- The statement is stored in three places:
  - the append-only `CommunicationPurposeBasisChange` table;
  - the purpose row, where a database check enforces it;
  - `AuditLog` (before, after and the statement).

**Tokens** look like `pt1.<keyId>.<base64url>`:
- The payload (tenant, recipient, channel, purpose, times) is **encrypted** with AES-256-GCM, so no id or address can be read from the URL.
- The key is derived from the keyring key with the label `crm-derived-key.v1.comm_preference_token`.
- **G5 registration:** the G5 contract has no category for key-derivation-only labels, and every `SECRET_PURPOSES` entry must name a stored location that the rewrap job reads. So I added a separate list, `DERIVED_KEY_PURPOSES = ["comm_preference_token"]`, to `src/lib/server/secret-locations.ts` (WP-K's `object-store` shape and `comm_snapshot.content` are kept).
  - The token module refuses to load if its label isn't on that list.
  - A test checks that the label is registered as a derived key, and that it is not a sealing purpose.
  - The earlier dotted name `comm.preference_token` was renamed, because the registry scan read it as a stored-secret purpose.
  - The G5 contract may want a line about derived-key labels; that document was not edited.
- New tokens use the current key. Old tokens keep working while their key stays in the keyring file.
- A token is valid for 365 days. After that it can still opt out, but nothing else, until 730 days. After 730 days it is invalid.
- The page issues a fresh token once a token is 30 days old.

**Public page:**
- No sign-in and no `<script>`.
- Responses send `no-store`, `noindex` and `Referrer-Policy: no-referrer`, and outbound links have `rel=noreferrer`.
- Every failure gets the same generic page.
- Rate limits per IP and per token hash: page 120/30 per minute, form 60/10, one-click 600/10. The one-click per-IP limit is generous because mail providers post from shared servers.
- The page shows only the sender name, a masked address, the purposes and the links the workspace has set.

**No addresses in logs or audit rows:**
- Public routes log only a fixed message, the error class and the SQL state.
- Audit rows hold a masked address, the domain and a 12-character hash prefix.
- Searching by address uses POST, so addresses never appear in URLs or access logs.
- The admin list always shows addresses masked.

## 2. Starter purposes (input I5 is open; each workspace can rename, deactivate or add)

| Key | Label | Category | Default mode |
|---|---|---|---|
| `transactional` | Account and service messages | TRANSACTIONAL | opt-out |
| `business_updates` | Updates about your enquiry | BUSINESS | opt-out |
| `newsletter` | News and offers | MARKETING | opt-in (recorded consent) |
| `events` | Events and webinars | MARKETING | opt-in (recorded consent) |

0181 creates these for every existing workspace. A workspace created later gets them from `DEFAULT_PURPOSES`: the eligibility check reads them from code, and the admin list writes them on first visit.

## 3. Settings the owner must fill in

- **I5, the starter purposes:** confirm or change the four above. They can be changed per workspace in Settings › Messaging & AI › Email preferences.
- **I6, the preference page:** these are per-workspace settings, all empty by default:
  - privacy policy URL (https);
  - acceptable-use URL (https);
  - support email or help URL;
  - optional sender display name (defaults to the workspace name);
  - consent policy version (stored on every new consent event).

  When a link is empty it is not shown. When no support contact is set, the page asks people to reply to the sender's email.

## 4. How today's data was moved (lossless; the legacy tables are only read)

- **`CommunicationSuppression` email rows** become `CommunicationSuppressionEntry` rows:
  - The reason is mapped: complaint or spam → `COMPLAINT`, bounce → `HARD_BOUNCE`, unsubscribe, stop or opt-out → `UNSUBSCRIBE`, anything else → `MANUAL`.
  - The legacy reason and expiry are kept.
  - Plain-ASCII addresses are normalized in SQL by `public.comm_normalize_email_ascii_v1`, which applies the same rules as P1's normalizer.
  - Collisions (several legacy rows that normalize to the same address and reason) are merged and listed as `COLLISION`.
  - Rows that are not plain ASCII (IDN domains, non-ASCII display names) are listed as `UNNORMALIZED`. `resolveLegacyMigrationIssues` finishes them later with the JS normalizer.
  - WhatsApp, SMS and phone suppressions stay in the legacy table: telephony's do-not-call list now, P4 later.
- **`CommunicationConsent`** (email, WhatsApp and SMS):
  - `OPTED_OUT` becomes a channel-wide opt-out for that record.
  - `OPTED_IN` with basis `CONSENT` becomes a channel-wide recorded consent.
  - Any other `OPTED_IN` was the old default and carries no evidence, so nothing is written for it.
  - Timestamps stored without a time zone are read as UTC.
- **`MarketingPreference` rows with `isOptedIn=false`** become marketing-category opt-outs on email, WhatsApp and SMS.
- **`CommunicationConsentHistory`** stays in place. Nothing is copied out of it.

**Ongoing link between the old and new tables:**
- The new tables are the source of truth.
- The legacy writers copy into them in the same request:
  - the consent card;
  - the old outbox-id unsubscribe link, which keeps working;
  - the legacy suppression form;
  - provider webhooks.
- The legacy B10 queue now also checks the new tables (`legacyPreferenceBlock`). This check only blocks: a suppression, a channel-wide opt-out, or a marketing opt-out for marketing sources. It never requires consent, so legacy behaviour changes only for people who opted out.

## 5. Grants (restricted-login model)

- 0181 creates no roles and grants nothing. It runs `revoke all ... from public` on every new table.
- The app login's DML comes from the migration runner. `APPEND_ONLY_TABLES` in `scripts/db-migrate-local.js` now includes `CommunicationConsentEvent` and `CommunicationPurposeBasisChange`, so the runner takes back UPDATE, DELETE and TRUNCATE on them.
- The same two tables were added to the append-only lists in `deploy/vps/sql/check-db-roles.sql`, `deploy/vps/sql/harden-db-roles.sql` and `scripts/db-restricted-login-smoke.ts`. These were small edits, and the other agents' entries were kept.
- **The restricted tenant runtime login needs:**
  - SELECT, INSERT, UPDATE and DELETE on `CommunicationConsentPurpose`, `CommunicationRecipient`, `CommunicationRecipientLink`, `CommunicationConsentState`, `CommunicationSuppressionEntry`, `CommunicationPreferenceSettings` and `CommunicationPreferenceMigrationIssue`;
  - SELECT and INSERT on `CommunicationConsentEvent` and `CommunicationPurposeBasisChange`.
- Every new table uses the `tenant_scope` policy. RLS is enabled but not forced, the same as 0173 (accepted by the coordinator).
- Triggers refuse UPDATE, DELETE and TRUNCATE on the append-only tables for every role. Suppression rows can only be revoked, once, and are never deleted. A DELETE that cascades from removing a workspace is still allowed.

## 6. Worker job (not wired: `scripts/worker.ts` and `job-registry.ts` belong to another agent)

My temporary edit to `scripts/worker.ts` was reverted. The owner of that file should apply this exact change:

```ts
// scripts/worker.ts
import { processDueTenantSuppressionExpiry, resolveLegacyMigrationIssues } from "@/lib/server/comm-preferences";
// replace the existing entry:
"communications.processSuppressionExpiry": async () => ({ legacy: await processDueSuppressionExpiry(100), tenant: await processDueTenantSuppressionExpiry(100), migration: await resolveLegacyMigrationIssues(100) }),
```

`job-registry.ts` needs no new key, because this extends `communications.processSuppressionExpiry`. Suggested new description: *"Expires due communication suppressions across all tenants (legacy rows deleted; tenant suppression rows revoked, never deleted) and finishes the 0181 migration's non-ASCII legacy addresses."*

Until this is wired:
- tenant suppressions do not expire (they stay active, which is the safe direction);
- the IDN legacy rows stay open in the issue table.

## 7. Checks run (logs in the scratchpad, `wph-*`)

| Check | Result |
|---|---|
| `npx tsc --noEmit -p .` | No errors in WP-H files. **Two errors remain in `src/lib/server/communication-campaigns.ts`**, another agent's in-flight P3 file that I did not touch (`wph-tsc-final.log`). The `comm-preferences.ts:645` error WP-K reported is fixed |
| eslint on changed files, `npm run lint:crm`, `npm run env:check` | Pass |
| WP-H tests: `comm-wph-eligibility`, `-token`, `-routes`, `-service`, `-migration` | 67/67 |
| G5 tests: `secret-locations-registry`, `secret-encryption`, `secret-keyring`, `secret-key-check`, `secret-access`, `secret-at-rest-helpers`, `comm-sent-snapshot` | 128/128 together with the token, log-guard and settings tests (`wph-vitest-g5c.log`) |
| Related tests: legacy communications, webhook and unsubscribe (updated to mock and assert the mirrors), `log-redaction-guard`, `legacy-routes`, `secret-locations-registry`, `db-migrate-runner`, `harden-db-roles-script`, `restore-postgres-script` | All pass (`wph-vitest-final.log`, `wph-vitest-final2.log`) |
| Full vitest suite (mid-work) | 6,046 pass. The only failures in my scope were the icon test and the purpose-label scan, and both are now fixed. Other failures belonged to other agents' in-flight work (`comm-sent-snapshot`) or a timing-sensitive test (`sns-envelope`) |
| **Native PG16 check** `scripts/comm-wph-preferences-native-check.ts` | **PASS**, twice, each time on a fresh cluster under `.../scratchpad/wph-pg` (port 55551, `unix_socket_directories=''`, binaries from `/opt/homebrew/opt/postgresql@16/bin`). Each cluster was stopped and deleted afterwards. The dev database was never used |

What the native check proved:
- **Setup:** the base schema plus migrations below 0181 were bootstrapped with `BASE_SCHEMA_SQL_PATH=db-bootstrap/base-schema.sql node scripts/db-migrate-local.js`, with asserted URLs. Legacy opt-outs were written for two workspaces, and the database was hardened.
- **Hardening:** `check-db-roles.sql` reported **HARDENED before and after** the 0181 upgrade.
- **Applying 0181:** it was applied with `--upgrade` as the **non-superuser owner**. The runner skips it on a rerun, and running the file a second time changed no row counts.
- **Data migration:** every legacy opt-out arrived with the right mapping and the right UTC time, collisions and IDN rows were reported, and the legacy tables were unchanged.
- **Normalization:** SQL and JS give the same result on every address SQL normalizes, and the stored hashes are P1's.
- **Protections:** the append-only and revoke-only triggers held for both the owner and the app login, and the Q8 database check held. The app login has only SELECT and INSERT on consent events, and PUBLIC has nothing.
- **Row security through a non-bypass login:** each workspace sees only its own rows, a cross-workspace write is refused, a transaction with no workspace set sees nothing, and the consent-state trigger works under RLS.
- **The service in both `ENFORCE_TENANT_RLS` modes:**
  - false runs through the hardened app login; true runs through the non-bypass runtime login.
  - Q8 held on the migrated data, and neither workspace saw the other's data.
  - The token flow worked: page, form, then three concurrent one-click POSTs recorded **exactly one** opt-out, and a repeat was a no-op.
  - Revoking consent was enforced on the next check. A genuine token pointing at the wrong workspace was refused.
  - The override was refused for the wrong role and for a missing basis, then audited with its statement.
  - Suppressions: add (audited without the address), masked list, search, the other workspace denied, revoke once.
  - Consent recorded with import evidence; platform-scope suppression checked.
- **Jobs:** expiry revokes rather than deletes. The JS finish resolved the IDN row and marked the invalid row, and is idempotent.

## 8. Choices and deviations (for review)

1. **Normalization follows P1, not plan §7.4 or spec §14's "keep local-part case".** P1's one hash lower-cases the whole address, as the brief required. Two mailboxes that differ only in local-part case are treated as one, so the risk is suppressing too much, not too little.
2. **The token payload is encrypted as well as signed.** Plan E10 asked for an HMAC-signed token. The brief also bans raw ids in URLs, and AES-GCM authenticates and hides the ids at the same time.
3. **Expired tokens can still opt out** (up to 730 days). Spec §6 asks that opt-out keep working for old mail.
4. **Consent belongs to a recipient (address) or a record (lead or opportunity).** Legacy opt-outs stay attached to their records, so no address had to be guessed. The eligibility check looks at both.
5. **Each new admin suppression gets one reason, `MANUAL`.** Bounces and complaints come only from provider events or the legacy mirror.
6. **One-click with no purpose in the token opts out of the MARKETING category.** With a purpose in the token, it opts out of that purpose only.
7. **RLS is enabled but not forced** (the 0173 precedent). Migration report rows are kept in a tenant table.

## 9. Not done, and next steps

- **WP-J must use this work:**
  - call `loadRecipientEligibilityFacts` and `checkRecipientEligibility` (or `evaluateRecipientEligibility`) at enqueue **and again at claim**;
  - mint links with `issueRecipientToken` plus `buildPreferenceLinks`, and add the two headers to marketing mail;
  - use platform scope for auth and system mail.
- **No recheck at claim on the legacy B10 path** (audit F05 is still open for B10). The new check runs only at enqueue there.
- **The WP-A feature gate is not applied to the new admin routes.** They currently need only `requireTenantAdmin`.
- The worker wiring in §6.
- **Privacy erase:** the existing lead erase does not remove 0181 rows that refer to the lead. Keeping opt-out proof is normally justified, but the owner should confirm, and P0 TRACEABILITY may need a note.
- **Legacy expiry still deletes legacy rows.** The legacy table and its job were left as they were.
- **The HANDOFF and LEDGER were not updated** (off-limits). The coordinator should record this slice there.

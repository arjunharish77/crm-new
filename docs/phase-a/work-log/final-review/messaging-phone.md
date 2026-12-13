# Final review: messaging, AI, phone, exports, scoring

Reviewer: messaging-phone. **Counts:** Critical 0, Important 8, Minor 17.
Two sub-reviews ran as forks (exports, CSV and scoring; phone standardisation). I re-checked their Important findings in the code myself.
Repo: /Users/arjunh/Documents/crm/crm. Telephony rework files are out of scope.

## Important

### I-1. Merged values in email bodies are HTML-escaped, but every email goes out as text/plain, so recipients see `&amp;` and `&#39;`
- Confidence: high. This is a cross-task bug: A9-12 (Ruling 119) and A4-3 (nodemailer) each assume something the other doesn't do.
- **Where the values are escaped (A9-12):**
  - `src/lib/server/communications.ts:881`: template bodies render with `"html"`.
  - `src/lib/server/marketing-communications.ts:576`: campaign bodies render with `"html"`.
  - `src/lib/repositories/automations-postgres.ts:896-915`: the comment there says "Email is HTML, so values are escaped".
- **Where the email is sent (A4-3):** `src/lib/server/smtp-sender.ts` (`sendSmtpEmail`) sends `text: body` only. There is no `html` part. The old raw-socket sender also sent `Content-Type: text/plain`.
- **Effects:**
  - A lead named `Ravi & Sons`, `O'Brien` or `"Guru" Academy` arrives as `Ravi &amp; Sons`, `O&#39;Brien` or `&quot;Guru&quot; Academy`.
  - Authored markup such as `<p>…</p>` (which the tests use) is shown literally.
  - The stored outbox body and the record's message activity hold the escaped text, so history shows it too.
  - A campaign **test** send renders with `"none"` (`marketing-communications.ts:401-402`), so the test looks correct and the real send does not.
  - Tests lock in the wrong behaviour: `tests/communications.test.ts:204` and `tests/automation-phone-tokens.test.ts:83`.
- **Fix, either way:**
  - (a) Render email bodies with `"none"`, matching the plain-text transport and editor. Keep `"header"` for subjects. Update the two tests.
  - (b) Or make email truly HTML: send `html: body` plus a `text` alternative generated from it, append the unsubscribe footer as an HTML link, and make the test send use the same escaping.
  - Option (a) is the smaller change and matches what the editor produces today.

### I-2. With calling quiet hours now on by default, a call campaign worked at 21:00-09:00 permanently marks members DO_NOT_CALL
- Confidence: high. This is a cross-task bug: A4-8's new default interacts with existing campaign code.
- **What changed (A4-8):** `checkTelephonyComplianceForCall` (`src/lib/server/telephony-webhook.ts:76-90`) now blocks QUIET_HOURS whenever `callingQuietHours` is unset (`DEFAULT_CALLING_QUIET_HOURS_ENABLED = true`, 21:00-09:00 in the workspace time zone). Before, quiet hours applied only when explicitly enabled.
- **What the campaign does with it:** `getNextCampaignCallForAgent` (`src/lib/server/call-campaigns.ts:359-367`) treats every refusal the same way. Each time it is refused, it sets the member to `DO_NOT_CALL`, which is a terminal status, and moves on, up to 5 members per click.
- **Effect:** an agent who opens "Next call" at 08:45 or 21:10 burns up to 5 members per click to DO_NOT_CALL for good, with `attempts` already incremented. The voice bot handles the same reason correctly: `voice-bot-calls.ts:287-289` waits instead.
- **Fix:**
  - Only SUPPRESSED, OPTED_OUT and an unparseable number should become DO_NOT_CALL.
  - On QUIET_HOURS, put the claim back: status to its previous value, `attempts - 1`, `nextEligibleAt` = the end of quiet hours.
  - Stop the loop and return a "quiet hours" result so the UI can say "Calling resumes at 09:00".
  - Add a test.

### I-3. A provider-reported unsubscribe, STOP, complaint or hard bounce never suppresses the address (pre-existing, compliance)
- Confidence: high on the behaviour. Severity is Important because this is a launch gate for marketing SMS and WhatsApp.
- **What happens now:**
  - `recordProviderWebhookForConfig` (`src/lib/server/communications.ts:1530-1572`) stores any `eventType` (UNSUBSCRIBED, BOUNCED, COMPLAINED, an inbound STOP) as a delivery event and runs automations, but never writes `CommunicationSuppression` or an OPTED_OUT consent.
  - An SMTP 5xx "user unknown" becomes a PermanentSendError, which marks only that message FAILED (`communications.ts:1347-1349`).
  - Nothing in `src/` inserts suppressions apart from the two manual admin functions (`communications.ts:404`, `:817`).
- **Effect:** a recipient who replies STOP to an SMS or WhatsApp campaign, or whose mailbox hard-bounces, keeps receiving every later campaign and journey step. The only way it stops is an admin adding a suppression by hand.
- **Fix:** in `recordProviderWebhookForConfig`, map the normalised event types UNSUBSCRIBED, OPTED_OUT, STOP, COMPLAINED/COMPLAINT and BOUNCED (hard) to a suppression of the outbox row's recipient on that channel, with the reason set to the event type. Also record an OPTED_OUT consent for the linked record. Add a test.

### I-4. The unsubscribe link opts out only the one record, not the address, so duplicates and the lead's opportunities keep mailing
- Confidence: high on the behaviour. Ruling 548 accepted the record+channel scope while deciding the link's security; this finding is about its legal effect.
- **What the route does:** `POST /api/public/unsubscribe/[outboxId]` (`src/app/api/public/unsubscribe/[outboxId]/route.ts:43-77`) writes OPTED_OUT consent only for the outbox row's entity.
- **Why that isn't enough:** `queueCommunicationForTenant` checks consent per entity (`isOptedOut`, `communications.ts:651-661`). It checks suppression per address, but the link never adds one.
- **Effect:** the same person keeps receiving campaigns and journeys sent through:
  - a duplicate lead, which is common in education (repeat enquiries, and duplicate rules can allow them);
  - their opportunity (campaign entityType OPPORTUNITY, `marketingUnsubscribe` allows both);
  - a later re-created lead.
- **Fix:** also insert a `CommunicationSuppression` row (reason `UNSUBSCRIBE_LINK`) for the outbox recipient on each opted-out channel. Make it marketing-only if transactional mail must still reach the person; today suppression blocks every source.

### I-5. A partner can export every partner's payout finance data for a cycle (A5-1 gap)
- Confidence: high. I re-read the code path myself.
- **How a partner gets through:**
  - `EXPORT_ACCESS.PAYOUTS` sets `partnerAllowed: true` (`src/lib/server/exports.ts:148`), so `exportAccessDenial` lets partners through.
  - `assertExportAllowed` (`:172-179`) only adds `canCurrentUserAccessPayoutModule`.
- **What they get:** the `exportScope: "CYCLE_FINANCE"` branch (`exports.ts:858-861`) calls `generateCycleFinanceCsv` (`src/lib/server/partner-invoices.ts:484+`). That function has no partner or admin check and returns every payout in the cycle for the tenant: partner name, email, GSTIN, amount, invoice number and payment reference.
- **Where the cycle id comes from:** the partner's own `/api/partners/me/payouts` lists `payoutCycleId`.
- **Why it slips through:** the plain PAYOUTS branch applies own-scope, but this branch skips it.
- **Fix:**
  - In `fetchExportContent`, refuse CYCLE_FINANCE (EXPORT_NOT_ALLOWED) unless the user is a tenant or platform admin and not a partner.
  - Repeat the guard inside `generateCycleFinanceCsv`.
  - Add a test to export-access.

### I-6. Export CSV header cells are never quoted or neutralised
- Confidence: high. The fork ran this and I re-read the code.
- **Where:** `toCsv` (`src/lib/server/exports.ts:190-194`) does `headers.join(",")`.
- **Why it matters:** LEADS and OPPORTUNITIES exports add custom-field **labels** as headers, and labels are not validated.
- **Effects:**
  - A label such as `City, State` shifts every later column, so the export comes out misaligned.
  - A label with `"` or a newline breaks the file.
  - A label starting with `=` stays a live formula. Only an admin can set one, so this part is low risk.
- **Data cells:** they are quoted only when they contain `",\r\n`. A value like `a;=1+1` is written bare, and Excel in a semicolon locale splits it into a live cell. The same conditional quoting is in `marketplace-diagnostics.ts:78-81`.
- **Fix:** route headers and every cell through the existing `csvQuotedCell` (always quote plus neutralise), as the crm.ts, forms and payout writers already do.

### I-7. Exact-match phone conditions typed into automations, distribution rules or reports never match after the E.164 switch
- Confidence: high on the behaviour (from the phone fork; I checked the automation evaluator myself).
- **Where it fails:** `automationConditionMatches` (`src/lib/repositories/automations-postgres.ts:152-168`) compares plain strings. The same is true of distribution-engine `conditionMatches` and the reporting-query filters.
- **Why:** phones are now stored as `+919876543210`, while the default display format is DASHED. A user who copies `+91-9876543210` from the screen, or types `98765 43210`, into "phone equals/contains" gets a condition that never fires.
- **Where it does work:** query-time conversion (`convertPhoneFilters`) runs only in the leads list and exports. The normaliser converted saved filters once, at migration time.
- **Fix, either way:**
  - Normalise phone values on save in the automation, assignment-rule, report, campaign and dashboard save paths (`convertPhoneFilters` with the tenant country).
  - Or compare `phoneKey(expected)` with the stored E.164 when the field is `phone`/`lead.phone` in the three evaluators.

### I-8. New outgoing webhook subscriptions are saved as DASHED, against the E164 default
- Confidence: high. I verified it myself.
- **Where:**
  - `src/lib/server/crm.ts:2137` inserts `input.phoneFormat ?? "DASHED"`.
  - `:2173-2174` falls back to `existing.phoneFormat ?? "DASHED"`.
  - The UI shows `wh.phoneFormat ?? "DASHED"` (`section-webhooks.tsx:46`).
- **What it contradicts:** migration 0149 sets the column default to E164 and converts DASHED to E164 (owner A9 decision: machine-facing format = stored form). `docs/PHONE_NUMBER_STANDARD.md` says the same.
- **Effect:** the create form never sends phoneFormat, so every new webhook gets DASHED. Customers will build integrations against that, and a later switch would break them.
- **Fix:** use `"E164"` (or leave the column out on insert) in crm.ts and the UI fallback. Update `tests/webhook-subscription-crud.test.ts:40`.

## Minor

- **M-1. A run of 5 leads with unparseable stored phones stops an SMS/WhatsApp campaign for good.** `leadsToRecipients` (`marketing-communications.ts:749-758`) passes raw phones, and `queueCommunicationForTenant` throws PhoneValidationError (`communications.ts:861`). That is not a "system" error, so each lead becomes FAILED. Five in a row trigger the A4-7 streak guard, which deletes those rows and stops with CAMPAIGN_RECIPIENTS_FAILING, so every relaunch hits the same 5 leads. Such phones are rare (normaliser review rows, dedupe merge M-8). Fix: skip leads whose phone fails `phoneKey` when building recipients, or record them as SKIPPED and leave them out of the streak.
- **M-2. Stored model scores still go into the AI context while model scoring is off.** `buildRecordContextPack` (`ai-assistant.ts:~590-628`) reads RecordScore with no `isModelScoringEnabled()` check. Only `explainPredictiveScore` is gated. This is latent: RecordScore stays empty unless the switch was once on, and the demo seed doesn't write it. Fix: skip the query when off.
- **M-3. Reports still offer and group by "Score band" while model scoring is off.** `inbuilt-reports.ts` reads `RecordScore.scoreBand` in the segment comparison (`:744-755`) and cohort funnel (`:1812-1823`), and the UI pickers still list the dimension (`segment-comparison-section.tsx:31`, `inbuilt-reports-section.tsx:322`, cohort route DIMENSIONS). This contradicts a5-data-settings ("band fields gone everywhere"). Also, SCORING_DRIFT anomaly detection (`:1061-1096`) can raise a false drift alarm when off. Fix: drop the dimension and the domain when off.
- **M-4. Lead create scores the raw input phone** (`leads-postgres.ts:568-570`, `payload.phone`). Update and Recompute All use the stored E.164, so a phone rule scores differently on create. Fix: pass `phone.phone`.
- **M-5. Most self-learning GET routes return 500 instead of 403 when the module is platform-off** (scores, history, models, feature-catalog). Map MODULE_DISABLED to 403.
- **M-6. AI spend accounting gaps.**
  - Only `status = 'SUCCESS'` rows count toward the caps (`ai-assistant.ts:302-307`), so failed calls that still used provider tokens (an empty answer after reasoning, a timeout after generation) are free.
  - The daily and monthly windows are UTC, not the workspace time zone (`:671-672`).
  - The check-then-call is not atomic, so concurrent requests can overshoot a cap by up to one request per user in flight.
  - None of this lets the caps be skipped outright: per-user limits and both caps apply to every LLM path (built-in prompts, each draft variant, NL report). The only exception is the admin-only connection test.
- **M-7. Marketing exclusion windows compare against the UTC date** (`communications.ts:668`, `new Date().toISOString().slice(0,10)`). Between 00:00 and 05:30 IST they use yesterday's date. This is pre-existing.
- **M-8. Dedupe merge can store a non-E.164 phone with null parts** (`dedupe-postgres.ts:456-459`, `:514`). This was already deferred under A9-3. It is admin-only, but those leads then miss suppression and inbound matching.
- **M-9. App-action step `{{phone}}` with a format throws on a review-flagged lead** (`automations-postgres.ts:1174`, `formatPhone`). Fall back to the raw value, as `phoneTokenSet` does.
- **M-10. Inbound phone lookups can't use an index.** `inbound-caller-context.ts:43` and `plivo.ts:250/266` use `regexp_replace(...,'\\D',...)`, which doesn't match the 0117 index expression `'[^0-9]'`, so each inbound call scans the tenant's leads.
- **M-11. The inbound popup context is tenant-wide.** `getInboundCallerContextForTenant` returns up to 5 matched leads with email, phone and status, plus recent activity notes and calls, with no OWN/TEAM record scope. The receiving agent sees another rep's lead. This is pre-existing. P11's Log outcome then fails for such a lead (the parked P11 minor). Consider scoping the matches or showing only the name.
- **M-12. A disposition's leadId/opportunityId from the request overrides the call's own** (`mergeDispositionWithCall`, `telephony-call-status.ts:41-43`, `input.leadId || call.leadId`). The comment says "an outcome for a call belongs to that call's records". The override is record-scope checked, so it isn't a leak, but a call matched to lead A can have its outcome filed on lead B. Prefer the call's ids when the call has them.
- **M-13. The per-connector `CommunicationProviderConfig.webhookToken` is stored in plain text** (ledger FINDING). With a DB dump someone could forge delivery receipts, and with I-3's fix, suppressions too. Seal it, or store a hash (the token shows only in the admin URL).
- **M-14. A stray untracked file `tests/click-to-call.test.ts-E`** (a sed `-i -E` backup from Dec 6) would be swept in by `git add -A`. Delete it.
- **M-15. dead code:** `auth/me/route.ts:47` checks a `USER_PHONE_INVALID` message that nothing throws any more. `caseRequesterPhone`'s bare catch (`cases-postgres.ts:283-292`) also swallows DB errors inside a transaction (already deferred under A9-5). The client bundle guard misses `"use client"` after a leading comment and doesn't follow dynamic `import()` (deferred under A9-16).
- **M-16. Export downloads don't re-check access** (`exports.ts:1299-1344`). A user who lost export rights can still download a file that was already built, until retention expires.
- **M-17. The demo seed uses real, valid Indian mobile ranges** (`scripts/demo/data.ts:61-68`, `people.ts`). The safety audit (`build.ts:42-55`) blocks providers, queued outbox rows, running campaigns, journeys, webhooks and voice bots, so nothing sends. But if someone later connects telephony or messaging to the demo workspace, a click-to-call or test send would reach real people. Consider a reserved or fictional range.

## Checked and fine
- **Outbox lease (A4-1):** each message is claimed with a compare-and-swap, the lease comes from the clock per message, and write-back is lease-guarded. The suspended-tenant join is in the due query. The fallback re-queues through the full suppression path.
- **SMTP (A4-2/A4-3):**
  - The host and port are checked at save and at send, and the connection goes to the checked address. STARTTLS is required.
  - Recipient, from and subject are refused or flattened if they contain CR/LF. File and URL access are disabled.
  - 5xx errors are permanent, and the transport is rebuilt after an edit or after 10 minutes.
- **List-Unsubscribe (A4-4):** applies to marketing and automation email linked to a lead or opportunity. The one-click POST works with the provider's form body (it defaults to CHANNEL scope), and the GET masks the recipient.
- **Provider webhooks (A4-5/A4-6):**
  - The token is compared in constant time and the connector decides the tenant. The record comes from our outbox row via providerMessageId.
  - Duplicates are ignored, every refusal is the same 404, the body is capped at 64 KB, and the old global route returns 410.
  - Provider list and rotate are admin-only.
- **Token escaping:** generic HTTP headers are header-escaped twice, and bodies are built as objects and then passed through `JSON.stringify`. Endpoint URLs are not templated. Subjects use the header escape. Snippets expand before record values are merged.
- **Manual messages and outbox lockdown (A4-10):**
  - GET is admin-only. POST accepts only channel, record, recipient, subject and body, and only the record's own address after a record-visibility check.
  - The approval policy applies to non-admins.
  - The AI confirm (A4-9) uses the same recipient rule, and the approval request carries the already-checked payload.
  - The record events route is now record-visibility checked.
- **Quiet and working hours:**
  - Calling quiet hours (`telephony-webhook.ts:45-60`), agent working hours (`agent-availability.ts:28-40`) and marketing quiet hours (`communications.ts:1452-1470`) all use the workspace time zone through `zonedWallClockParts`.
  - The UI default matches the server default (on, 21:00-09:00).
  - Voice bot QUIET_HOURS waits. Call campaigns don't (I-2).
- **Call-status helpers:** shared between server and client. Plivo statuses are normalised into the terminal set, so the active-call tracker prompts on cancel, timeout and no-answer.
- **Tests:** 17 messaging, AI and telephony files pass (267 tests). The forks ran 19 export, scoring and phone files (556 tests) and the phone smokes (49 + 61 checks); all pass.

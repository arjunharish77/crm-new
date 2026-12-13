# Phase A: stop-ship fixes implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to carry out this plan task by task. Steps use checkbox (`- [ ]`) syntax for tracking. **Don't commit or push:** the owner commits and pushes himself.

**Goal:** make the CRM safe, correct and honest for the first 2–3 paying customers. That means:
- fix every stop-ship item from the product readiness audit (sections 3.1–3.3);
- make every control in the UI do what it says (the owner's parity audit);
- standardise phones as E.164 with mail-merge tokens;
- give lead and opportunity pages a complete activity history.

**Architecture:**
- Targeted fixes inside the existing structure: no rewrites.
- A few shared pieces that later work also needs:
  - transaction-safety helpers;
  - one meaning of "workspace admin";
  - encrypted-secret helpers;
  - one list of unavailable modules;
  - a pinned, safe outbound fetch;
  - an allow-list of fields that automations may write;
  - a shared form-rules module;
  - one phone and token module;
  - one change-source vocabulary for history.
- Each task is test-first, using a vitest unit test and, where database behaviour changes, a real-database smoke script.

**Tech stack:** Next.js 16.4 App Router, React 19, Node 24, Postgres (`pg`), BullMQ/Redis worker, vitest, `tsx` smoke scripts, nodemailer, libphonenumber-js, and undici 7 (added in A6-2a).

**Spec:**
- [`docs/PRODUCT_READINESS_AUDIT.md`](PRODUCT_READINESS_AUDIT.md), sections 3 and 10, with evidence in [`docs/product-readiness-audit/`](product-readiness-audit/).
- The owner's [`docs/UI_BACKEND_PARITY_AND_ML_AUDIT.md`](UI_BACKEND_PARITY_AND_ML_AUDIT.md), items U04, U05, U07, U12, U13 and U15.
- The owner's activity-history requirements (2026-12-03).
- The owner's phone-standardisation work, uncommitted, which ships with phase A.

**Status:** plan complete; every decision answered. **Approved by the owner on 2026-12-04, with nothing deferred. Building starts only when the owner says go.** No code has been changed by the plan.

## Global constraints

- **Out of scope:** `apps/unnatividya` (the website) and the outer `crm-saas` folder.
- **Migrations:** one sequence, in deploy order. Each number is used once.

| # | File | Section |
|---|---|---|
| 0148 | `0148_phone_standardization.sql` | the owner's phone work, already in the tree |
| 0149 | `0149_phone_e164_parts.sql` | A9 |
| 0150 | `0150_tenant_admin_from_admin_module.sql` | A1-1 |
| 0151 | `0151_mfa_totp_replay_guard.sql` | A1-4 |
| 0152 | `0152_ip_allowlist_reset.sql` | A1-16 |
| 0153 | `0153_form_redirect_https.sql` | A2-7 |
| 0154 | `0154_automation_queue_lease.sql` | A3-12 |
| 0155 | `0155_automation_webhook_outbox.sql` | A3-10b |
| 0156 | `0156_automation_event_backlog.sql` | A3-13 |
| 0157 | `0157_form_submission_activity_type.sql` | A8-4 |
| 0158 | `0158_messaging_webhook_tokens.sql` | A4-5 |
| 0159 | `0159_campaign_recipient_unique_step.sql` | A4-7 |
| 0160 | `0160_suspension_cutoffs.sql` | A4-13 |
| 0161 | `0161_module_defaults_phase_a.sql` | A5-9 |
| 0162 | `0162_activity_change_owner.sql` | A7-2 |
| 0163 | `0163_audit_history_indexes.sql` | A7-2 |

  Some section files may still mention an older number in their prose. Every section file starts with a renumbering note, and this table wins.
- **Line numbers in section files may be out of date.** The owner's phone work changed many of the files they cite (`forms-postgres.ts`, `communications.ts`, `automations-postgres.ts`, `crm.ts`, `leads-postgres.ts`, `telephony-webhook.ts`, `plivo.ts` and others), and every task before yours changes them again. Find code by function name, and read the current file before editing.
- **Tests:**
  - Unit: `npx vitest run tests/<file>.test.ts`.
  - Real database: `npx tsx scripts/<name>-smoke.ts`, against local Postgres only.
  - Full gate after every section: `npx tsc --noEmit -p .`, `npm run lint:crm`, `npm run test`, and every `scripts/*-smoke.ts`.
  - **Use Node 24** (`nvm use`; `.nvmrc` says 24). The local machine defaulted to Node 23, and A6-2a's pinning test needs Node 24's bundled undici 7.
- **Dependencies:** never run plain `npm install` in `crm/`; it updates the outer workspace's lockfile. Edit `package.json`, then run `npm run lockfile:update`. Phase A adds `undici@7.30.2` (A6-2a), pinned exactly.
- **Searching:** use `/usr/bin/grep`, because the shell's `grep` silently skips some files.
- **UI work** follows [`27_UI_DESIGN_STANDARD.md`](../27_UI_DESIGN_STANDARD.md). For accessible selects, use the `builder/select-field.tsx` pattern. Check each screen at 1440 px and 390 px, in light and dark.

---

## 1. Sections

| Section | File | Tasks | Covers | Effort (developer-days) |
|---|---|---|---|---|
| **A1** Sign-in, permissions, secrets | [phase-a/a1-auth.md](phase-a/a1-auth.md) | 16 | "All records" ≠ admin; SCIM takeover; two-factor fixes; two-factor for platform admins; hiding dead switches; **sign-in IP allowlist** (A1-16); secrets encrypted; browser caches cleared | 8–11 |
| **A2** Public forms | [phase-a/a2-forms.md](phase-a/a2-forms.md) | 11 | Form leads assigned and automations run (BE-2); no trusted record ids from the public; redirect XSS; **forms admin-only**; public form shape; per-IP limit and honeypot; CSV injection | ~4 |
| **A3** Automation engine | [phase-a/a3-automations.md](phase-a/a3-automations.md) | 17 | Transaction safety; writable-field allow-list; the 5 dead steps; **admins-only publishing** (journeys: admins or Marketing = Full); delayed-step leases; **webhook steps: "wait" or "background" with an outbox**; **overflow queue** | 8–9 |
| **A4** Messaging, calling, AI sending | [phase-a/a4-messaging.md](phase-a/a4-messaging.md) | 13 | nodemailer with TLS; unsubscribe; per-connector webhook URLs; no duplicate sends; quiet hours in workspace time; AI send checks and spend caps; **suspended workspaces stop; 7-day cut-offs on reactivation** | ~6 |
| **A5** Exports, edits, settings, modules, scores | [phase-a/a5-data-settings.md](phase-a/a5-data-settings.md) | 14 | Export permissions; **last save wins, changed fields only**; no currency relabel; dead settings removed; unbuilt and Voice bots modules off; **model scores off, rule scores only** | 4.5–5.5 |
| **A6** Settings permissions, outbound calls, last secrets | [phase-a/a6-remaining.md](phase-a/a6-remaining.md) | 6 | Workspace, catalog and scoring settings admin-only; `safeOutboundFetch` with **DNS pinning**; a no-bare-fetch test; telephony secrets encrypted; click-to-call no longer leaks the dialler key to reps | 2.75–3.25 |
| **A7** Activity history | [phase-a/a7-activity-history.md](phase-a/a7-activity-history.md) | 15 | Every change records its source; activity and note edits audited; deletions leave a tombstone; a new feed API and history API; compact rows that expand inline; Activity and History tabs redesigned | 10–11 |
| **A8** Forms and UI tell the truth | [phase-a/a8-truthful-forms-ui.md](phase-a/a8-truthful-forms-ui.md) | 12 | Server-side form rules (required, visibility, types, options, **Min/Max/Pattern**); duplicate modes as described, **using the workspace's dedupe rules**; notification emails hidden; preview Edit works; workspace statuses everywhere; NBA labels | 5.5–6 |
| **A9** Phones (E.164) and mail-merge tokens | [phase-a/a9-phone.md](phase-a/a9-phone.md) | 18 | E.164 everywhere; country-code and national-number columns (exports only); one token scheme for webhooks, connectors, push, click-to-call, messaging and voice bot; a light phone build in the browser; **Users export** | 8.5–9.5 |
| **Total** | | **122** | | **≈ 57–65** |

**Calendar:**
- One developer: about 12–13 weeks.
- Three developers on separate sections: about 5–6 weeks, following the order below.

**Where it can shrink.** These items were added by the owner's decisions, and any of them could move to after launch:

| Item | Days |
|---|---|
| A7 activity-history redesign | 10–11 |
| A1-16 IP allowlist | 2–3 |
| A3-13 overflow queue | ~1.5 |
| A3-10b webhook outbox | ~2 |
| A9-18 Users export | ~0.5 |
| A8-12 Pattern | ~0.6 |

---

## 2. Order of work

Across sections, follow this order: later steps use helpers made by earlier ones. Inside a section, follow its own order.

| Step | Tasks | Why here |
|---|---|---|
| 1 | **A3-1, A3-2:** `bestEffort` savepoints and the commit guard; remove the 8 swallowed errors | Every later write inside a transaction uses `bestEffort` |
| 2 | **A9-1 to A9-18:** phones and tokens (migration 0149) | The owner decided A9 goes first, so production converts phones to E.164 in **one pass** in deploy 1. A9's "What later sections must do because A9 ran first" table binds later tasks. |
| 3 | **A1-1, A1-2:** the meaning of "workspace admin" (0150) | A3-11, A5-1, A6-1 and A9-18 rely on it |
| 4 | **A6-1:** workspace, catalog and scoring settings need admin | Closes open holes |
| 5 | **A1-3 to A1-7, A1-16:** SCIM, two-factor, platform-admin two-factor, dead switches, IP allowlist (0151, 0152) | Independent |
| 6 | **A1-8 to A1-12, A1-14, A1-15:** encrypted secrets; browser caches | A1-10 comes before A4-3; A1-15 comes before A8-7 |
| 7 | **A2-1 to A2-11:** forms (0153) | A2-1 is the shared `distributeRecord` change |
| 8 | **A3-3 to A3-9, A3-11, A3-12, then A6-2a, A3-10a/b/c, A3-13, A3-14:** automations (0154–0156) | A6-2a's `safeOutboundFetch` is needed by A3-10a. A3-6 to A3-9 ship together, and so do A3-10a to c. |
| 9 | **A6-2b, A6-2c:** the remaining outbound calls; the no-bare-fetch test | After A3-10 |
| 10 | **A8-1 to A8-12:** truthful forms and UI (0157) | After A2, A3-4 and A1-15. A8-2 and A8-3 ship together. |
| 11 | **A4-1 to A4-13:** messaging (0158–0160) | A4-1, A4-3, A4-4 and A4-5 in order (same send path) |
| 12 | **A5-1 to A5-14:** exports, edits, settings, modules, scores (0161) | A5-8 before A5-9 to A5-11 |
| 13 | **A7-1 to A7-15:** activity history (0162, 0163) | After A2, A3 and A5-3/A5-4 |
| 14 | **A1-13, A6-3b:** re-encrypt existing secrets (script) | Only after the deploy containing A1-8 to A1-12 and A6-3a is live in both web and worker |

**Overlaps resolved when the plan was put together** (notes are also in the affected tasks):
- **`distributeRecord`:** A2-1 owns the single change (`unit?: CreateUnitOfWork`). A3-7 calls it with `{ tx: client, afterCommit }`.
- **Savepoint helper:** A3-1's `bestEffort` is the only one; A2-3 uses it.
- **Security-policy switches:** A1-7 owns them; A5-7 does only the Language picker.
- **`getProviderForMessage`:** A1-10 comes before A4-3; keep both changes.
- **Phones:** A9 ran first. Its table lists the helpers each later task must call: A2-5, A3-10, A4-1/3/5/7, A5-3, A6-2b/3a, A8-1/2, A7. A2-5 also has a coordinator note about the phone review flag.
- **No-bare-fetch allow-list (A6-2c):** drop the `automations-postgres.ts` entry after A3-10a.
- **Users export admin check:** A9-18 has its own temporary check, which A5-1 absorbs.
- **A7-6** replaces A3-3's `AUTOMATION_UPDATE` audit row; update A3-3's test then.

---

## 3. Deploying to production

There are four deploys, each one checked and able to roll back on its own. Before each one, take a database backup with `deploy/vps/scripts/backup-postgres.sh`. Phase B adds the automatic off-server backups.

**Deploy 1: steps 1–6** (migrations 0148–0152, plus the phone normalizer)

Before:
1. Restore a production backup locally and time the phone normalization there (0148 plus A9's normalizer).
2. Run A1-1's read-only query listing roles that lose admin, and tell each customer.
3. Tell platform admins to turn on two-factor.
4. Confirm that `MARKETPLACE_SECRET_ENCRYPTION_KEY` is set in web **and** worker, and backed up apart from the database.
5. Confirm Caddy overwrites `X-Forwarded-For` (needed by A1-16).

After:
1. Sign in as a rep and as an admin.
2. Check that lead phones show in the display format and the API returns E.164.
3. Check that a webhook carries the phone variants.
4. Run the Users export as an admin.
5. Check two-factor and integrations still work.

**Deploy 2: steps 7–10** (migrations 0153–0157)

Before:
1. Run A3-5's report of automations that will now fail, and tell customers.
2. Tell customers that form leads will now be assigned, that forms set to "Always create new lead" will create a second lead for returning people, and that their dedupe rules now apply to forms (run A8-4's queries).
3. List the regex patterns already saved on forms (A8-12).

After:
1. Submit a test form and check the owner, task, automation run and duplicate handling.
2. Run a "wait" webhook step and a "background" one.

**Deploy 3: step 11** (migrations 0158–0160)

Before:
1. Count duplicate campaign recipients (A4-7).
2. Check the access log for the old global webhook URL.
3. List workspaces already suspended.

After:
1. Each customer pastes the new provider webhook URL into their provider.
2. Send a test email through SMTP with TLS.

**Deploy 4: steps 12–14** (migrations 0161–0163)

Before:
1. List saved views, journeys and automations that use model scores, and tell customers.
2. Check the AuditLog row count: migration 0163 builds indexes while blocking writes, so deploy at a quiet time.

After:
1. Run `scripts/recompute-rule-scores.ts`.
2. Run the secret re-encrypt script (A1-13 with A6-3b), dry run first.
3. Check the Activity and History tabs on a lead and an opportunity.
4. Optionally stop the ml-service container.

---

## 4. What customers and platform admins will notice

- **Admins and permissions:**
  - "All records" no longer gives admin powers. Today's real admins are kept (A1-1).
  - Only admins can change the workspace name, time zone and currency, the product catalog, scoring settings, forms (create and edit) and live automations.
  - Admins and Marketing = Full can launch journeys.
  - Audit-log, partner and payout exports are admin-only, and there is a new **Users export** for admins.
- **Sign-in:**
  - Platform admins must have two-factor on.
  - Setting up two-factor needs your password.
  - An optional **Sign-in networks** setting can restrict a workspace to approved IP ranges, with a per-workspace switch for partners (API keys unaffected).
- **Forms:**
  - Leads are assigned by the assignment rules, and form automations run.
  - Required, hidden, type, option, Min/Max and Pattern rules are enforced by the server, with errors shown next to each question.
  - The duplicate options do exactly what they say and use the workspace's dedupe rules. Repeat enquiries appear on the existing lead's timeline.
  - Redirects must be `https://`.
  - The notification-emails field is hidden.
- **Automations:**
  - "Update field" writes only real, editable fields.
  - The commission, points, badges and distribute steps work.
  - Webhook steps choose "Wait for response" or "Send in background" (retried for about an hour).
  - Large imports queue their automations instead of skipping them.
  - Errors show in run history.
- **Messaging and calling:**
  - SMTP needs TLS.
  - Campaign and automation emails carry unsubscribe.
  - Each connector has its own webhook URL.
  - No duplicate sends.
  - Calling quiet hours (21:00–09:00, workspace time) are on by default.
  - "Send" goes only to the record's own address.
  - AI caps work, with per-user limits.
- **Suspension:**
  - A suspended workspace stops completely.
  - On reactivation, messages held over 7 days are cancelled.
  - After a suspension longer than 7 days, campaigns stay paused (Resume button) and overdue steps and webhooks are cancelled.
- **Phones:**
  - Every number is stored as E.164 and shown in the workspace display format.
  - Exports add Phone Country Code and Phone National Number.
  - Every phone format is available as a mail-merge token in webhooks, connectors, push, click-to-call, messaging and voice-bot templates.
  - Invalid phones are refused, including custom phone fields.
- **Activity history:**
  - Activity and History tabs show compact rows: type, outcome, first line, who or what, and time.
  - A row expands inline to show the rest, formatted, with every edit as old → new, who and when.
  - Each item shows added by and modified by, naming the source for system changes ("Automation: …", "Web form: …", "Plivo").
  - Deleted items stay as "Deleted by …".
  - The feed is read-only.
- **Settings and screens:**
  - The personal currency setting, the Language picker, the dead security switches and the unbuilt modules are gone.
  - Voice bots is hidden unless the workspace already built a bot.
  - The preview Edit button works.
  - Workspace statuses appear in every builder.
  - Recommended-action buttons say "Create a … task".
- **Scores:** leads show the rule-based score, labelled. Model scores are hidden until the ML fix after launch. Starter rules are agreed at onboarding.
- **Editing records:** saves change only the fields you edited; if two people edit the same field, the last save wins.

---

## 5. Decisions (all answered by the owner, 2026-12-03 and 2026-12-04)

| # | Question | Answer |
|---|---|---|
| 1 | Existing "All records" roles | Keep admin only where Admin & Settings was never set; every workspace keeps at least one admin |
| 2 | Who manages forms | **Admins only**, creation included |
| 3 | Who publishes automations | **Admins only**; journeys: admins **or Marketing = Full** |
| 4 | Calling quiet hours default | On, 21:00–09:00 in the workspace time zone |
| 5 | Form leads and assignment rules | Apply the rules; tell customers |
| 6 | Model-score conditions while scores are off | Match nothing; list them for customers |
| 7 | Sign-in IP allowlist | **Build in phase A** (A1-16). Partners: **per-workspace switch**. API keys and SCIM: not affected |
| 8 | SCIM deactivating admins | Allowed |
| 9 | Public "update existing lead" | Safe fields only |
| 10 | Form redirects | Any `https://` now; own domains in phase C |
| 11 | Per-visitor form limit | 10/hour per IP (configurable); 2,000/hour per form |
| 12 | Webhook and app-action steps | Who may publish: admins (decision 3) |
| 13 | Automations that will fail | Report only |
| 14 | Commission repeats | Once per opportunity and partner |
| 15 + 17 | Webhook step mode | **Per step: "wait" (stop on failure, keep earlier steps) or "background" (outbox, retries)**, both in phase A. A nested "wait" inside "Run another automation" is accepted. |
| 16 | Events over the per-minute limit | **Queue in phase A** |
| 18 | Old global provider-webhook URL | Off immediately |
| 19 | Unsubscribe | Campaigns, journeys and automation emails |
| 20 | "Send message" recipients | The record's own address only; approval extended to typed messages |
| 21 | AI pricing and limits | High fallback price; 20/minute and 200/day per user |
| 22 | Suspended workspace queue | Hold; cancel messages held over 7 days on reactivation. **Suspension over 7 days:** campaigns stay paused, and overdue steps and webhooks are cancelled |
| 23 | SMTP without TLS | No exceptions |
| 24 | Voice bots on the Modules page | Hidden unless the workspace has bots |
| 25 | Concurrent edits | **Last save wins, changed fields only** |
| 26 | Export approvals and scheduled reports | Apply to every export |
| 27 | Audit-log export | Admins only |
| 28 | No scoring rules | Starter rules agreed at onboarding |
| 29 | Catalog editing | Admins only |
| 30 | DNS-rebinding pinning | **Phase A** |
| 31 | Form notification emails (U07) | **Hide** the field |
| 32 | Duplicate modes (U05) | "Create" always creates; "Skip" skips lead changes but saves and links the submission and still creates the opportunity and task |
| 33 | Form Min/Max/Pattern | **Enforce all three** (safe patterns only) |
| 34 | Form duplicate matching | **The workspace's dedupe rules**; with none, email then phone |
| 35 | Timeline note for repeat enquiries | Both Skip and Update |
| 36 | Phone storage | **E.164 everywhere**, plus country-code and national-number columns, **exports only** |
| 37 | Phone tokens | Every variant available in webhooks, connectors, push, click-to-call, messaging and voice bot |
| 38 | Invalid phones on import or API | Reject the row (as today) |
| 39 | Phone work deployment | Ships with phase A; **A9 runs first** (one pass) |
| 40 | Machine default phone format | E.164 |
| 41 | `{{lead.phoneCountryCode}}` | Keeps `+91` |
| 42 | Invalid custom phone fields | Refused; forms show the error |
| 43 | Users export | **Add it** |
| 44 | Automation message steps | Merge `{{…}}` placeholders |
| 45 | Activity history scope | Both tabs, same design; compact rows expanding inline; no repeated fields; added by and modified by with the named source; read-only; "Deleted by" tombstones |
| 46 | Score changes in History | Not shown |
| 47 | Pinned notes | Date order, with a "Pinned" label |
| 48 | Retention clearing | A History entry without the old text |
| 49 | Merges | One "Merged with …" entry |

---

## 6. What the planners found beyond the audit

Everything assigned was confirmed still open. Reading the code in detail also turned up:

- **Settings and exports:**
  - `PATCH /api/settings/general`, the product catalog writes and the predictive-scoring settings need only sign-in (A6-1).
  - The export-type check in the database never included `AUDIT_LOGS`, so audit-log exports probably fail on a real database today (A9 migration).
- **Click-to-call:** every rep's click-to-call response includes the dialler's custom headers (often an API key), the URL and part of the reply body (A6-3a).
- **History leaks:** hidden custom fields leak through the History tab, because the filter missed `customFields.<key>` (A7-9, A7-11).
- **Missing audit rows:** many system writes leave none: automation status, owner and stage changes; Plivo and telephony updates; delivery updates; the form update branch; note edits and deletes (A7).
- **Forms:**
  - The form-submission connection bug (BE-2) also hits opportunities, activities and tasks.
  - Form leads never sent `LEAD_CREATED` webhooks.
  - The public submit copied raw `lead.x` keys.
  - A "Create new lead" form with a BLOCK dedupe rule lost the enquiry with a server error.
- **Automations:**
  - The third failure of a delayed step could never be saved.
  - GET webhooks always failed.
  - `update_field` on an activity trigger used the wrong id.
  - Run history never showed errors.
  - Form- or system-started runs break the foreign keys to `User`.
- **CSV exports:** three unprotected writers; the payouts guard mangles negatives.
- **Messaging:** `MarketingCampaignRecipient` has no `stepOrder`, and `CommunicationOutbox` has no `providerMessageId`.
- **Secrets:** the telephony webhook secret and click-to-call headers are stored in plain text.
- **Scores:** self-learning recompute wrote model probabilities into `Lead.score`, and rule scores only updated on "Recompute All".
- **Phones:** two storage formats coexisted; the public form downloaded about 157 KB of phone metadata.
- **Marketplace apps:** app writes may fail where a real user id is required (A7-8 checks).

---

## 7. Not in phase A

| Item | When |
|---|---|
| Ending the last record-creation paths that skip `createLeadForTenant` | Follow-up after A2 |
| Last-admin guard and reactivating users (ADM-3, ADM-4) | Phase C |
| Database row-level security (S5) | Phase F |
| Off-server backups, alerting, DPDP notice and consent, legal documents, website-visit tracker (S8), call disclosure, erasure fixes | **Phase B** |
| A linear-time regex engine (re2) for form patterns | Phase C option |
| Form notification emails (hidden now) | Later |
| ML scoring fix (ML-1 to ML-13 and the owner's ML01–ML21), then turning model scores back on | After launch |
| Voice bot: compliance and capacity (VB-2, VB-3); the 5-week-old container; the `/voice-bot/health` 404 | When the voice bot is enabled |
| Razorpay subscription billing | After launch |

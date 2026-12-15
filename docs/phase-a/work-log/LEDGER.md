# SDD ledger — plan: /Users/arjunh/Documents/crm/crm/docs/PHASE_A_STOP_SHIP_PLAN.md (sections in docs/phase-a/)
Spec: docs/PRODUCT_READINESS_AUDIT.md + docs/UI_BACKEND_PARITY_AND_ML_AUDIT.md + owner decisions in PHASE_A_STOP_SHIP_PLAN.md §5 (binding).
Baseline 2026-12-04 14:49 (snapshot base-phase-a): vitest 187 files / 2266 tests pass; tsc OK; lint OK. Local Postgres localhost:5432 up. Node v23.10.0 (no nvm).

## Setup rulings
Ruling: no commits, no worktree, no git writes; work in the owner's working tree; per-task diffs from rsync snapshots (snap.sh / pkg.sh) — owner rule "never stage/commit, user commits once at the end" (memory user-commits-and-pushes) — cost if wrong: no per-task git rollback; snapshots in scratchpad are the rollback.
Ruling: SDD workspace in session scratchpad, not repo .superpowers/ — owner commits with `git add -A`, a repo dir would be swept in — cost: lost if scratchpad cleared; ledger copy also noted in memory.
Ruling: Node 23 locally (24 not installed); tests needing Node 24 (A6-2a undici pinning local-socket test) get `it.skipIf(major<24)` and run in CI (Node 24) — cost: that test unverified locally.
Ruling: pre-flight conflict scan is done per block at the block's start (122 tasks; cross-section overlaps already resolved in PHASE_A_STOP_SHIP_PLAN.md §2 and coordinator notes) — cost: a late-found conflict costs a fix round.
Ruling: line numbers in briefs may be stale (owner's phone work + earlier tasks); implementers locate code by function name — per plan Global constraints.
Ruling: implementers/reviewers run on sonnet; opus for complex concurrency/data-migration tasks (A3-10a, A3-12, A9-7, A7-10) and the final review.

## Pre-flight scan — block 1 (A3-1, A3-2, A9-1..A9-18)
| Pair / task | Shared file or interface | Finding |
|---|---|---|
| A3-1 → A3-2 | `bestEffort`, `assertCommitted` in src/lib/db/transaction-safety.ts | A3-2 consumes A3-1's exact names — consistent |
| A3-2 ↔ A9-3 | src/lib/repositories/leads-postgres.ts (A3-2 site: flagAuditLogIfAnomalous; A9-3: lead phone writes) | different functions; sequential; OK |
| A3-2 ↔ A9-3/A9-7 | src/lib/repositories/forms-postgres.ts (A3-2 sites 6–7; A9-3 public form phone) | sequential; A9 must keep A3-2's bestEffort wrappers |
| A3-2 ↔ A9-12 | src/lib/server/communications.ts (A3-2 site 8 fallback re-queue; A9-12 templates/tokens) | sequential; OK |
| A9 internal | A9 "runs first" table binds later sections | A9 written against current code (amended 2026-12-04) |
| A3-1 self | test mocks @/lib/db/pool; helpers in own module | consistent |
Task A3-1: dispatched (implementer sonnet, snapshot pre-A3-1)
Task A3-1: implementer DONE (9 new tests; suite 188/2275 pass); review dispatched (package A3-1.diff)
Task A3-1: minor (deferred): transaction-safety.ts:107-116 release-savepoint failure after fn success discards result (move release outside try)
Task A3-1: minor (deferred): rollback-to-savepoint failure masks original error (unlogged)
Task A3-1: minor (deferred): 25P01/25P02 tests don't assert fn call count / no log
Task A3-1: complete (snapshot pre-A3-1..pre-A3-2, review clean)
Task A3-2: dispatched (implementer sonnet, snapshot pre-A3-2)
Task A3-2: implementer DONE (suite 188/2278; lint:crm clean; automation-drafts-smoke 21 ok); report saved by controller from message; review next
Task A3-2: minor (deferred): new savepoint test doesn't assert release-on-success / insert outside savepoint
Task A3-2: complete (snapshot pre-A3-2..pre-A9-1, review clean)
Task A9-1: dispatched (implementer sonnet, snapshot pre-A9-1)
Task A9-1: implementer DONE (suite 189/2287; lint:crm clean); concern mixed dashed/E.164 until A9-7 normaliser — Ruling: acceptable mid-section, A9 ships in one deploy with the normaliser — cost if wrong: none in prod (no deploy mid-section)
Task A9-1: minor (deferred): server/phone.ts tenantPhoneColumns repeats all-null literal (no shared constant)
Task A9-1: minor (deferred): legacy dashed rows look "changed" on no-op saves until A9-7 normaliser (me/route.ts adds harmless audit entry)
Task A9-1: complete (snapshot pre-A9-1..pre-A9-2, review clean)
Task A9-2: dispatched (implementer sonnet, snapshot pre-A9-2)
Task A9-2: implementer DONE (0149 applied locally; suite 190/2291); concern: export CHECK widening deferred to A9-18
Ruling: the ExportRequest moduleName CHECK widening (AUDIT_LOGS, USERS) moves into 0149 now, not A9-18 — the runner refuses an applied migration whose checksum changed, so a later edit would break every local DB; local ledger checksum updated with the runner's own checksum fn — cost if wrong: A9-18 must not edit 0149 again (A9-18 dispatch will say so)
Task A9-2: pre-review fix (controller ruling) dispatched to same implementer
Task A9-2: ruling fix done (0149 now also widens ExportRequest_moduleName_check; local ledger checksum reconciled; migrate skips cleanly); review next
Task A9-2: review Spec ❌ — Important: half-null phone parts pass the CHECK (NULL in CHECK = pass); comment about NOT VALID not blocking writes is false (runner wraps file in one tx)
Ruling: keep 0149's webhook phoneFormat update to E164 — prod is at 0147 and 0148 ships in the same deploy, so no explicit DASHED choices exist in prod — cost if wrong: an environment with 0148 already applied would lose explicit DASHED webhook choices
Task A9-2: fix round 1/5 dispatched (resume implementer) — snapshot for re-review: current tree vs pre-A9-2; FIX_BASE recorded as snapshot fix-base-A9-2
Task A9-2: fix round 1/5 (3 addressed, 0 open — half-null CHECK guard; truthful lock comment; webhook-default comment; snapshots fix-base-A9-2..pre-A9-3)
Task A9-2: carry to A9-17: smoke must include a real-DB half-null parts rejection check (Lead and User) — current test is textual only
Task A9-2: complete (snapshot pre-A9-2..pre-A9-3, review clean after 1 fix round)
Task A9-3: dispatched (implementer sonnet, snapshot pre-A9-3)
Task A9-3: implementer DONE (suite 191/2304; lint:crm clean; smokes phone-standardization 25, custom-fields 26, form-save 9, retention 16, duplicate-rules 16)
Task A9-3: carry to A7: audit diffs now include phoneCountryCode/phoneNational (LEAD_COLUMNS) — A7 NOT_HISTORY must filter them
Ruling: A9-3's dev-server UI check deferred to A9-15 (display sweep re-touches every phone display) — cost if wrong: a display regression found one task later
Task A9-3: review Spec ❌ — Important: POST /api/dedupe/merge response leaks phoneCountryCode/phoneNational (survivor from `returning *`)
Task A9-3: minor (deferred): dedupe-postgres.ts leadPhoneWriteFor stores a non-E.164 fieldChoices.phone raw with null parts, unvalidated (legacy-tested; admin path)
Task A9-3: carry to A9-7: normalize-phone-data.js still updates Lead.phone without parts — A9-7 must backfill parts and never write phone alone
Task A9-3: fix round 1/5 dispatched (resume implementer; fix base snapshot fix-base-A9-3)
Task A9-3: fix round 1/5 (1 addressed, 0 open — merge response strips parts; snapshots fix-base-A9-3..pre-A9-4)
Task A9-3: minor (deferred, for final review/A7): GET dedupe merge audits (listMergeAudits loserSnapshot/survivorSnapshotBefore) may return raw Lead snapshots incl. phone parts — check src/app/api/dedupe/audits/route.ts
Task A9-3: complete (snapshot pre-A9-3..pre-A9-4, review clean after 1 fix round)
Task A9-4: dispatched (implementer sonnet, snapshot pre-A9-4)
Task A9-4: implementer DONE (suite 192/2309; lint:crm clean; smokes tenant-provisioning, session-revocation, phone-standardization, team-members, partner-password pass)
Task A9-4: minor (deferred): auth/me name-only edit rewrites phone+parts from a stale read (pre-existing behaviour) — could skip phone cols when absent
Task A9-4: minor (deferred): no test for legacy-phone-with-null-parts name-only edit
Task A9-4: minor (deferred): tenantPhoneForStorage may now be dead code (only tests use it) — check after A9 completes
Task A9-4: complete (snapshot pre-A9-4..pre-A9-5, review clean)
Task A9-5: dispatched (implementer sonnet, snapshot pre-A9-5)
Task A9-5: implementer DONE_WITH_CONCERNS (suite 193/2313; custom-fields-smoke 26) — no RED observed (impl before tests); no 400-mapping test
Task A9-5: minor (deferred, final-review attention): cases-postgres.ts caseRequesterPhone bare catch also swallows a DB error from the tenant-country lookup inside a tx (BE-12 class) — narrow to PhoneValidationError
Task A9-5: minor (deferred): no test that saveCustomFieldValues reads tenant country once and passes it through
Task A9-5: minor (deferred, pre-existing): import update-existing path can partly apply a row before a custom-field error (crm.ts ~1693)
Task A9-5: complete (snapshot pre-A9-5..pre-A9-6, review clean)
Task A9-6: dispatched (implementer sonnet, snapshot pre-A9-6)
Task A9-6: implementer DONE_WITH_CONCERNS (suite 194/2316; smokes smart-view-server 8, lead-list-scope 5, phone-standardization 25)
Ruling: no dual-format (dashed+E.164) SQL match for phone equality filters — the A9-7 normaliser runs at migration time in the same deploy, before any user query; my dispatch wrongly said "as the brief specifies" — cost if wrong: filters miss legacy rows only in a mid-section local DB
Task A9-6: minor (deferred): LEADS export always does a tenant-country query (no "phone" guard)
Task A9-6: minor (deferred): custom phone-field keys not converted in filters (not required by brief)
Task A9-6: carry to A9-7: normalizePhoneFilterValues(filters, country, phoneFields) in src/lib/phone-filters.ts must become a thin wrapper over A9-7's convertPhoneFilters(value, country) — A9-6 tests (tests/lead-phone-filter.test.ts) must keep passing
Task A9-6: complete (snapshot pre-A9-6..pre-A9-7, review clean)
Task A9-7: dispatched (implementer opus, snapshot pre-A9-7)
Task A9-7: implementer DONE (suite 195/2329; v2 smoke 61 both modes; crm_dev 1209 leads converted+parts; scratch prod-like copy v1 superseded, identical end state; re-runs no-op)
Task A9-7: minor (deferred): batch mode non-Lead tables read-then-update without FOR UPDATE (lost update only if app runs during migration) — add `for update` or value guard
Task A9-7: minor (deferred): no lock_timeout on single-mode lock table / batch disable trigger (deploy hangs if web/worker left running)
Task A9-7: minor (deferred): normaliser stats lack a completeness count; no crash-mid-batch test
Task A9-7: carry to deploy notes (PHASE_A plan §3): web AND worker must be stopped during migrations in deploy 1 (normaliser assumes it)
Task A9-7: carry to A9-17: docs/PHONE_NUMBER_STANDARD.md still describes v1
Task A9-7: complete (snapshot pre-A9-7..pre-A9-8, review clean)
Task A9-8: dispatched (implementer sonnet, snapshot pre-A9-8)
Task A9-8: implementer DONE (suite 196/2334; custom-fields-smoke 26); partner export skipped (owner D4)
Task A9-8: carry to A9-18/A2-11: csvValue in exports.ts and crm.ts don't protect a leading "+" — A9-18 creates src/lib/csv-safe.ts, A2-11 wires all writers
Task A9-8: review Spec ❌ — Important: stored Lead phoneNational/phoneCountryCode selected raw in exports.ts (~413) skip phonePartExportText, so leading-zero national numbers lose the 0 in Excel (main lead export path)
Task A9-8: minor (deferred): toXlsxBuffer would show literal ' if a phone-bearing inbuilt report is ever added; csv-safe must not double-prefix parts (A9-18/A2-11); test literals oddly constructed
Task A9-8: fix round 1/5 dispatched (resume implementer; fix base fix-base-A9-8)
Task A9-8: fix round 1/5 (2 addressed, 0 open — stored lead parts through phonePartExportText; plain test literals)
Task A9-8: complete (snapshot pre-A9-8..pre-A9-9, review clean after 1 fix round)
Task A9-9: dispatched (implementer sonnet, snapshot pre-A9-9)
Task A9-9: implementer DONE (suite 197/2342; lint:crm clean); no server-only package — rely on A9-16 guard
Task A9-9: minor (deferred): header escape also strips TAB; renderTokens trims |fallback text (both harmless)
Task A9-9: carry to A9-16: server/phone-tokens.ts has no server-only guard until A9-16's client-import guard test
Task A9-9: complete (snapshot pre-A9-9..pre-A9-10, review clean)
Task A9-10: dispatched (implementer sonnet, snapshot pre-A9-10)
Task A9-10: implementer DONE (suite 199/2351; lint:crm clean; smokes app-signing-rotation 7, automation-drafts 21, phone-standardization 25)
Task A9-10: review Spec ✅ / Quality: Important — automations-postgres.ts call_app_action uses `path in phoneTokens` (prototype keys like {{constructor}} resolve to functions)
Ruling: external push bare phone token with no integration format falls back to the WORKSPACE DISPLAY FORMAT (owner decision 37/A9 scheme), not hard-coded DASHED as the brief said — display format defaults to DASHED so no live push changes today — cost if wrong: a workspace that later picks E164 display also changes its push default
Task A9-10: minor (deferred): recordPhoneTokens runs on every call_app_action even without phone tokens; variant loop inside main-format try in formatPhonePayload
Task A9-10: fix round 1/5 dispatched (resume implementer; fix base fix-base-A9-10)
Task A9-10: fix round 1/5 (2 addressed, 0 open — hasOwnProperty guards incl. valueAtPath/push/marketplace; push fallback = workspace display format)
Task A9-10: minor (deferred): {{constructor}} test only asserts not-a-function; marketplace-sync.ts:137 `!(key in result)` (out of scope)
Task A9-10: complete (snapshot pre-A9-10..pre-A9-11, review clean after 1 fix round)
Task A9-11: dispatched (implementer sonnet, snapshot pre-A9-11)
Task A9-11: implementer DONE_WITH_CONCERNS (suite 199/2355; click-to-call 14/14); scripts/plivo-smoke.ts fails at :114 ("caller matched to lead and its owner", agentId null)
Ruling: plivo-smoke :114 failure is PRE-EXISTING — reproduced on the base-phase-a snapshot (before any phase A change); likely the owner's strict phone validation vs the smoke's fake agent number — assigned to A9-17 (phone section gate) to diagnose and fix — cost if wrong: CI smoke stays red until fixed
Task A9-11: minor (deferred): click-to-call @-alias pass runs over already-substituted {{}} values (a lead name "@AgentEmail" expands in JSON/header/body) — single combined pass would fix
Task A9-11: minor (deferred): recordPhoneTokens lookup runs before the compliance check; tests miss form escaping and @phone vs @phoneE164
Task A9-11: complete (snapshot pre-A9-11..pre-A9-12, review clean)
Task A9-12: dispatched (implementer sonnet, snapshot pre-A9-12)
Task A9-12: implementer DONE (suite 200/2360; lint:crm clean; smokes system-activity 27, template-approval 15, snippet-expansion 6)
Task A9-12: carry to deploy notes (plan §3 deploy 1): run the corrected read-only query for automation steps containing "{{" ("AutomationV2".workflow and "AutomationVersion" snapshots) on prod before deploy — query text in reports/A9-12-report.md
Task A9-12: review Spec ✅ / Quality: changes — Q-1 automation EMAIL subject HTML-escaped (shows &amp; in inbox); Q-2 campaign/template EMAIL bodies merge lead values unescaped (HTML injection from public forms; template path newly exposed by this task)
Ruling: email SUBJECTS render with the "header" escape (strip CR/LF, no HTML entities), not "html" — overrides the brief's mandated html subject — a subject is plain text — cost if wrong: none (CR/LF still stripped)
Ruling: campaign and template EMAIL bodies render merged values with "html" escape (SMS/WhatsApp stay "none") in this task — the task newly routed lead values into template bodies — cost if wrong: authored literal values that relied on raw HTML in a lead field would show escaped
Task A9-12: carry to A4-7: leadTokens/recordPhoneTokens per recipient = 3+ queries each (N+1) on campaign launch — hoist tenant settings/custom-phone-key lookups out of the loop
Task A9-12: carry to deploy notes: template-backed campaigns now merge lead values (previously blank) — tell customers; confirm "AutomationV2".workflow column on prod schema
Task A9-12: fix round 1/5 dispatched (resume implementer; fix base fix-base-A9-12)
Task A9-12: fix round 1/5 (3 addressed, 0 open — header-escaped subjects; html-escaped email bodies in campaign/template paths; template-backed merge test)
Task A9-12: minor (deferred): campaign launch renders the body redundantly when a template is set (template path replaces it) — divergence risk; no direct test for continueCampaignLaunch escape
Task A9-12: complete (snapshot pre-A9-12..pre-A9-13, review clean after 1 fix round)
Task A9-13: dispatched (implementer sonnet, snapshot pre-A9-13)
Task A9-13: implementer DONE (suite 201/2367; voice-bots-smoke 31)
Task A9-13: minor (deferred): resolveCallerDetails base-field = first two segments (dotted custom keys could match); extra DB reads even when no phone detail ticked; no smoke assertion that unticked phone variants/owner.phone are excluded (privacy guarded by code only)
Task A9-13: complete (snapshot pre-A9-13..pre-A9-14, review clean)
Task A9-14: dispatched (implementer sonnet, snapshot pre-A9-14)
Task A9-14: implementer DONE_WITH_CONCERNS (suite 202/2372); no jsdom/testing-library → click/Insert untested; no dev-server visual check
Ruling: on-screen checks for A9's UI tasks (A9-14 token help, A9-15 display sweep, A9-16 PhoneInput) are batched into one dev-server visual pass at the end of section A9 (with A9-17) — cost if wrong: UI issues found a few tasks later
Task A9-14: minor (deferred): copy confirmation visual-only (no aria-live); copy hidden for @-aliases w/o onInsert; Insert only wired for messaging template (appends at end); voice-bot conversation-panel {{ fields lack help; setTimeout not cleared; visual pass items: step-settings webhook spacing, marketplace select width
Task A9-14: complete (snapshot pre-A9-14..pre-A9-15, review clean)
Task A9-15: dispatched (implementer sonnet, snapshot pre-A9-15)
Task A9-15: implementer DONE (suite 203/2385); non-E.164 value → no tel/wa.me link, bottom-bar Call hidden
Task A9-15: minor (deferred): workspace/page.tsx inline display-format cast (use PHONE_DISPLAY_FORMATS); <a href={undefined}> for non-E.164 (span cleaner); redundant type re-export in phone-client.ts; PhoneText live-format change untested
Task A9-15: carry to A9-16: pin src/lib/phone-client.ts CALLING_CODES table against libphonenumber (generated-table test); workspace/page.tsx still imports src/lib/phone.ts (phoneCountry, CountryCode)
Task A9-15: complete (snapshot pre-A9-15..pre-A9-16, review clean)
Task A9-16: dispatched (implementer sonnet, snapshot pre-A9-16)
Task A9-16: implementer DONE (suite 207/2786 — jump likely per-country generated tests; build OK; only a lazy /min chunk has calling codes; public form chunks clean)
Task A9-16: review Spec ✅ / Important: PhoneInput renders an existing value blank until the lazy /min chunk loads, and stays blank forever if the load fails (catch swallows, no retry) — user could overwrite a stored number
Task A9-16: minor (deferred): guard misses "use client" after a leading comment; dynamic import() not checked
Task A9-16: fix round 1/5 dispatched (resume implementer; fix base fix-base-A9-16) — incl. minors: emit raw text when lib not loaded; document generator command
Task A9-16: fix round 1/5 (3 addressed, 0 open — immediate fallback display + retry backoff; raw emit when parser absent; generator command documented)
Task A9-16: minor (deferred): before parser loads, shared calling codes show main country (+1 → US); splitE164 may reformat typing without parser
Task A9-16: complete (snapshot pre-A9-16..pre-A9-17, review clean after 1 fix round)
Task A9-17: dispatched (implementer sonnet, snapshot pre-A9-17) — incl. carries: half-null DB check, PHONE_NUMBER_STANDARD.md, plivo-smoke pre-existing failure, full smoke sweep
Task A9-17: implementer DONE (suite 207/2789; lint:crm clean; ALL 67 smokes pass; plivo-smoke fixed (fixture used raw phone); voice-bot-calls-smoke pre-existing failure fixed by changing expectation to country-code digits — reviewer to verify not masking a stop-list bug)
Setup: snap.sh/pkg.sh now include docs/ (from A9-18 on); A9-17 reviewer reads docs/PHONE_NUMBER_STANDARD.md directly
Task A9-17: review Spec ✅ / Important: legacy VoiceBotStopList rows the normaliser marks invalid keep raw national digits; new full-digit lookup won't match → a "don't call me" number could be called again (old design matched right(…,10)); same for VoiceBotCall queued-cancel/ALREADY_QUEUED (right(phone,10) → full digits)
Ruling: restore a right(digits,10) fallback on stop-list reads and queued-call cancel/ALREADY_QUEUED checks — over-blocking is safe, under-blocking a do-not-call number is not — cost if wrong: two numbers sharing the last 10 digits in different countries both blocked (acceptable)
Task A9-17: fix round 1/5 dispatched (resume implementer; fix base fix-base-A9-17)
Task A9-17: fix round 1/5 (1 addressed, 0 open — last-10 fallback on all stop-list reads + queued cancel/ALREADY_QUEUED)
Task A9-17: minor (deferred): CALLED_TODAY check (voice-bot-calls.ts ~308) and crm.ts ~2507 full-digit only (legacy raw rows missed — dedupe not DNC); right() clauses unindexed
Task A9-17: complete (snapshot pre-A9-17..pre-A9-18, review clean after 1 fix round; all 67 smokes pass)
Task A9-18: dispatched (implementer sonnet, snapshot pre-A9-18; told NOT to edit 0149 — widening already done in A9-2)
Task A9-18: implementer DONE (suite 209/2812; phone smoke 49 incl. USERS export); concerns: worker EXPORT_NOT_ALLOWED doesn't mark FAILED; csv-safe leaves E.164 '+' phones untouched
Task A9-18: review Spec ✅ / Important: worker EXPORT_NOT_ALLOWED (and pre-existing EXPORT_REQUEST_USER_NOT_FOUND) throws before the claim/try → ExportRequest stuck QUEUED forever, no FAILED, no notification
Ruling: CSV phone COLUMNS (lead phone, user phone, custom Phone fields) carry the `'` text marker on E.164 values — owner's own phone.ts convention ("CSV exports protect leading '+' with a text marker"; phoneInputText strips it on re-import) and Excel otherwise turns +919876543210 into a number; csv-safe's generic rule for other cells stays as A2-11 specifies — cost if wrong: phone cells show a visible ' in non-Excel tools
Task A9-18: fix round 1/5 dispatched (resume implementer; fix base fix-base-A9-18)
Task A9-18: fix round 1/5 (3 addressed, 0 open — rejectUnstartedExport marks FAILED + notifies; phoneExportText marker on CSV phone columns; queue test asserts USERS/QUEUED)
Task A9-18: complete (snapshot pre-A9-18..post-A9, review clean after 1 fix round)
## Section A9 complete (18/18 tasks) — pending: section gate + batched visual pass
Section A9 gate: vitest 2814 pass, tsc OK, lint OK (2026-12-05 11:46); visual pass dispatched (agent, dev server 3311, temp tenant)
A9 visual pass: PASS with I1 (webhook token table clipped by sm:max-w-xs in section-webhooks.tsx), M1 (390px leads list lacks "Needs review"), M2 (opportunity page no wa.me link), M3 (token tables scroll off-screen in narrow panels, no cue), M4 (webhook/marketplace field-name rows lack copy buttons); cleanup confirmed
Ruling: fix I1 + M1–M4 in one batched dispatch (A9-visual-fix) — small same-area UI fixes — cost: one review cycle
A9-visual-fix: implementer DONE (suite 209/2816; I1+M3 re-checked in browser at 1440/390 light/dark; M1/M2 type-checked only; token help now a stacked list)
A9-visual-fix: review Spec ❌ — Important: opportunity page WhatsApp link (and pre-existing tel link) not gated on lead.phoneReviewReason (lead page is)
A9-visual-fix: minor (deferred): section-webhooks.tsx new wrapper not re-indented
A9-visual-fix: fix round 1/5 dispatched (resume implementer; fix base fix-base-A9-visual)
A9-visual-fix: fix round 1/5 (1 addressed — opportunity Call/WhatsApp/voice-bot gated on phoneReviewReason; API returns it)
A9-visual-fix: minor (deferred, final-review attention): nested lead on opportunity responses ignores leads-module field permissions (pre-existing); AiAssistantPanel gets recipientPhone for flagged leads
A9-visual-fix: complete (review clean after 1 fix round)
## Section A9 CLOSED 2026-12-05 (18 tasks + visual pass). Next: section A1 (order: A1-1, A1-2, A6-1, A1-3..A1-7, A1-16, A1-8..A1-12, A1-14, A1-15; A1-13 after deploy-1 tasks)

## Pre-flight scan — block 2 (A1-1..A1-16, A6-1)
| Pair / task | Shared file or interface | Finding |
|---|---|---|
| A1-1 ↔ A1-2 | migration 0150 + isTenantAdmin = modules.admin==='full' (auth-admin-postgres.ts) | must ship together (plan); dispatch sequentially, gate after A1-2 |
| A1-2 ↔ A6-1, A9-18 | requireTenantAdmin / isTenantAdmin; A9-18 exportNeedsAdmin uses isTenantAdmin | consumers follow the new meaning automatically — OK |
| A1-3 ↔ A9-4 | auth-admin-postgres.ts user writes (A9-4 added tenantPhoneColumns) | A1-3 must keep phone-parts writes |
| A1-4, A1-5, A1-6, A1-12 | src/lib/server/mfa.ts, totp.ts (replay guard 0151, enrol re-auth, platform-admin MFA, mfaSecret encryption) | sequential; A1-12 encrypts what A1-4/A1-5 read — keep decrypt at read |
| A1-7 ↔ A1-16 | security-policy.ts / platform security-policies page | A1-7 amended (keeps IP fields for A1-16) — consistent |
| A1-10 ↔ A9-12 | communications.ts getProviderForMessage + connector token rendering (A9-12) | A1-10 must keep A9-12's recipient tokens/header escape; decrypt before render |
| A1-11/A6-3 ↔ A9-11 | click-to-call headers + inbound webhook secret | A6-3a later; A1-11 only inbound secret — OK |
| A1-14 ↔ A9-15 | general-settings provider / personalization cache now carries phoneDisplayFormat | A1-14's reset must include display settings cache |
| A1-15 ↔ A8-7 | use-lead-statuses hook | A1-15 first (plan) — OK |
| A1-13 | backfill script needs A1-8..A1-12 deployed | dispatch after A1-12; A6-3b extends it later |
Task A1-1: dispatched (implementer sonnet, snapshot pre-A1-1)
Task A1-1: implementer DONE (0150 applied locally; tenant-admin-roles-smoke 9; suite 209/2816) — local mishap: a SELECT briefly applied as 0150, ledger row deleted and real 0150 reapplied (local only)
Task A1-1: carry to deploy notes: run the read-only "roles losing admin" query (in reports/A1-1-report.md) on prod before deploy 1 and tell customers
Task A1-1: minor (deferred): roles whose modules is JSON null/non-object neither promoted nor guarded (lose admin silently after A1-2; dialog always writes an object); smoke lacks multi-role/admin:null/modules:null cases; smoke header text artifact
Task A1-1: carry to deploy notes: partner roles with "All records" lose admin when A1-2 ships (correct, tell customers)
Task A1-1: complete (snapshot pre-A1-1..pre-A1-2, review clean)
Task A1-2: dispatched (implementer sonnet, snapshot pre-A1-2)
Task A1-2: implementer DONE (suite 210/2827; ALL 68 smokes pass; api-regression-smoke.js edited, not run — needs running app)
Task A1-2: minor (deferred, final-review attention — security): voice-providers.ts tenantAdminIds and voice-bot-calls.ts admin pick don't exclude partner roles; ~13 local supervisor checks (call-center, call-scripts, call-recordings, agent-availability, call-campaigns, call-queues, application-access, 6 disposition-group routes) use isTenantAdmin||modules.admin==="full" without partner exclusion — switch to isTenantAdminPermissions/TENANT_ADMIN_ROLE_SQL
Task A1-2: minor (deferred): tenant-admin.ts partner check should fail closed on any truthy isPartnerRole (SQL <> 'true' same); inbuilt-reports.ts:68 comment untrue for partner ALL roles (campaign-roi); role-guard.tsx:26 history comment reword; test header plan tags
Task A1-2: complete (snapshot pre-A1-2..pre-A6-1, review clean)
Task A6-1: dispatched (implementer sonnet, snapshot pre-A6-1)
Task A6-1: implementer DONE (suite 211/2841; settings/general already admin-only, 403 message updated; catalog 6 + scoring 3 handlers now requireTenantAdmin)
Task A6-1: minor (deferred): stray blank lines before DELETE in two catalog routes; partners can still read catalog GETs (pre-existing, not in brief)
Task A6-1: complete (snapshot pre-A6-1..pre-A1-3, review clean)
Task A1-3: dispatched (implementer sonnet, snapshot pre-A1-3)
Task A1-3: implementer DONE (suite 212/2853; session-revocation-smoke 6)
Task A1-3: carry to deploy notes: run the "default SCIM role is an admin role" query on prod before deploy 1 — those workspaces start getting 403 on SCIM provisioning
Task A1-3: minor (deferred): SCIM email update + session/reset/device revocations not in one transaction (revocation failure leaves old sessions valid) — do revocations first or wrap; small TOCTOU on role promotion; PUT naming an admin role for an admin target now 403 (safer than brief's "ignored"); tests mock-only, no SCIM smoke
Task A1-3: complete (snapshot pre-A1-3..pre-demo, review clean)
## PAUSE phase A after A1-3 (safe point) — owner asked (2026-12-05 18:35) for a demo-tenant seed script with demo data in all modules (opportunities "University 1, 2…"), credentials, AND contextual prefill on create forms (owner chose "Prefill from the record (product fix)": audit C1, C2, C3, C5, C10). Resume phase A at A1-4 afterwards.
Demo plan written: docs/phase-a/d-demo-prefill.md — P1–P14 contextual prefill (~45h), D1–D13 demo workspace (~51h); no migrations
Found by demo planner (carry to phase A / final review — SECURITY): telephony call-logs list API returns the whole workspace's calls to any signed-in user; case create doesn't check the linked lead/opportunity is visible to the caller; admin-only case config endpoints break Cases list filters/create form for non-admins; gamification redemption status update uses a nonexistent column; case SLA pause/resume can't work
Demo owner answers: prefill first; prod requires DEMO_PASSWORD (amends D tasks); random phones, no warnings; lead owner wins for applications; CI seed after phase A
## Block 3: P1–P14 then D1–D13 (plan docs/phase-a/d-demo-prefill.md)
Task P1: dispatched (implementer sonnet, snapshot pre-P1)
Task P1: implementer DONE (suite 212/2857)
Task P1: review Spec ✅ Quality Approved. Minors parked: no test for safeDecode malformed-% path; defaults refresh on navigation only (P10 decides refetch); one extra GET per record page (by design).
Task P1: complete
Task P2: dispatched (implementer sonnet, snapshot pre-P2)
Task P2: implementer agent aadbc665f9e98b00b
Task P2: implementer DONE (suite 213/2861; no browser check)
Ruling: small diffs that transcribe the brief verbatim (<200 lines) get the task review from the controller inline instead of a reviewer subagent — the brief already contains the full code, a reviewer adds cost without adding a different read — if wrong, the final whole-branch review catches it.
Task P2: review (controller inline) Spec ✅ Quality Approved — matches brief verbatim; RecordPicker had all props; preselected id resolved via fetchOne. Minor: no browser check (batched to visual pass at end of P-block).
Task P2: complete
Task P3: dispatched (implementer sonnet, snapshot pre-P3)
Task P3: implementer agent a02b8428e089aaa46
Task P3: implementer DONE (suite 214/2863)
Task P3: review (controller inline) Spec ✅ Quality Approved — verbatim; deviation accepted: rule-builder clears selectedRecordId + result on entity change. Minor: no browser check (batched).
Task P3: complete
Task P4: dispatched (implementer sonnet, snapshot pre-P4)
Task P4: implementer agent ab0c9ec68db05647f
Task P4: implementer DONE_WITH_CONCERNS (suite 215/2866; keepSelection prop added)
Task P4: review (controller inline) Spec ✅ Quality Approved — deviation accepted: RecordPicker keepSelection prop (default true) so the multi-picker's inner add-control resets. Minor: no browser check (batched).
Task P4: complete
Ruling: P5 keeps "ids kept as given when the caller can't see the record" (brief text); the separate security finding "case create doesn't check linked lead visibility" stays on the later security list — automation/inbound callers use system users and changing refusal semantics there needs its own task — cost if wrong: one more task later.
Task P5: dispatched (implementer sonnet, snapshot pre-P5)
Task P5: implementer agent a436d534016997794
Task P5: implementer hit usage limit; resumed 2026-12-06
Task P5: implementer DONE (suite 217/2876)
Ruling: P5 case-type check drops "isActive = true" — cross-tenant id is the security issue; refusing an inactive type would drop inbound emails whose address defaults to a deactivated type — cost if wrong: a non-admin API caller can file a case under an inactive type of their own workspace (harmless).
Task P5: review (controller inline) Spec ✅ Quality Approved after controller fix (isActive removed; 4 case test files + tsc + eslint pass). Static imports OK (no cycle). event-bus test mock updated.
Task P5: complete
Task P6: dispatched (implementer sonnet, snapshot pre-P6)
Task P6: implementer agent ac8a0e1761dda9199
Task P6: implementer DONE (suite 217/2877)
Task P6: review (controller inline) Spec ✅ Quality Approved — verbatim + subject focus ref; both callers controlled. Minor: no browser check (batched).
Task P6: complete
Task P7: dispatched (implementer sonnet, snapshot pre-P7)
Task P7: implementer agent a8808cec752e9e204
Task P7: implementer DONE (suite 218/2882; smokes pass)
Task P7: review (controller inline) Spec ✅ Quality Approved — verbatim; smokes exercise the owner query (creator owns lead) so the SQL types hold. Minor parked: opportunityTitle is shown to application readers who may not see that opportunity (title only). DB path of new owner rule → P14.
Task P7: complete
Task P8: dispatched (implementer sonnet, snapshot pre-P8)
Task P8: implementer agent acecf16e571980464
Task P8: implementer DONE_WITH_CONCERNS (suite 218/2892; touched-list + stale guards + impliedForForm added)
Task P8: reviewer dispatched (sonnet) aa393721c8a0a8595
Task P8: review Spec ✅ Quality Changes requested (Important: implied opp kept when implied program null/inactive → 400). Fix round 1 dispatched to implementer (snapshot P8-fix1-base)
Ruling: P8 brief test 4 fixture gains opportunities:[{id:"o1"}] — the brief's expectation would prefill an opportunity of program p2 while p3 is chosen, which the server rejects (400) — cost if wrong: none (behaviour is strictly safer).
Task P8: fix round 1 DONE (17/17, tsc, eslint) — re-review (controller inline): Important resolved; allowed→"create". Minor parked: if setField marks a cleared opportunity as touched, the correct one isn't re-prefilled after a program change (user picks it).
Task P8: complete
Task P9: dispatched (implementer sonnet, snapshot pre-P9)
Task P9: implementer agent a8dd6496b81a4b5dc
Task P9: implementer DONE (suite 219/2897)
Task P9: review (controller inline) Spec ✅ Quality Approved — abortable lead fetch, phone-client helpers only.
Task P9: complete
Task P10: dispatched (implementer sonnet, snapshot pre-P10)
Task P10: implementer agent ad445cbb4448d8f1f
Task P10: implementer DONE_WITH_CONCERNS (suite 220/2900)
Task P10: review (controller inline) Spec ✅ Quality Approved. Minor parked: Create › Activity opened before the record context finishes loading lacks the opportunity's lead (forms read defaults on mount; remount would wipe typing).
Task P10: complete
Task P11: dispatched (implementer sonnet, snapshot pre-P11)
Task P11: implementer agent ae208ded09102ece3
Task P11: implementer DONE (suite 222/2913; plivo + call-queue smokes pass)
Task P11: review (controller inline) Spec ✅ Quality Approved — access rule matches brief (admin/agent/record/popup); link guarded by "leadId is null" + rowcount; disposition merge happens before the record-scoped lead/opp checks. Minor parked: an agent allowed via agent/popup but who can't open the call's lead will get the existing record-access refusal on Log outcome (pre-existing rule).
Task P11: complete
Task P12: dispatched (implementer sonnet, snapshot pre-P12)
Task P12: implementer agent a0e325e16c9b9d81b
Task P12: implementer DONE_WITH_CONCERNS (suite 223/2916) — campaign page double dialog.
Ruling: useClickToCall gains track?: boolean (default true); campaign page and any screen with its own outcome flow pass track:false — keeps campaignMemberId/restrictToGroupId flow authoritative — cost if wrong: those screens lose the auto chip (they have their own).
Task P12: fix round 1 dispatched to implementer (snapshot P12-fix1-base)
Task P12: fix round 1 DONE (targeted 16 tests, tsc, eslint) — re-review (controller inline): campaign page track:false; leads/opps/applications track. Spec ✅ Quality Approved.
Task P12: complete
Task P13: dispatched (implementer sonnet, snapshot pre-P13)
Task P13: implementer agent a3ba30c012807e854
Task P13: implementer DONE_WITH_CONCERNS (suite 224/2917). Review (controller inline) Spec ✅ Quality Approved — copy changes, no button-in-link, callLogId captured before await. Minor: 403 on Log outcome shows as toast.
Task P13: complete
Task P14: dispatched (implementer sonnet, snapshot pre-P14)
Task P14: implementer agent abe55a50edf0064d2
Task P14: DONE_WITH_CONCERNS — contextual-prefill-smoke 13/13 (x2, cleanup OK); vitest 224/2917; tsc + lint:crm clean; smokes 69/69 (audience-batches flaked once under contention, passed alone; untouched by P-block). Fixture fix: opportunity owner set to Priya (OWN access). No bugs in P5/P7/P11. No stray processes.
Task P14: complete
Ruling: the batched browser/visual check of P2–P13 moves into the D-block, run against the seeded demo workspace (>100 leads, real roles) — that data is what the manual checks need — cost if wrong: UI issues found a little later.
## P-block complete (P1–P14)
## D-block
Ruling: owner answer 2 (non-local needs explicit DEMO_PASSWORD) is implemented in D1 as assertDemoPassword(urls, {isDefault}) throwing DemoSafetyError, called by D12 before any write — keeps the rule pure and tested — cost if wrong: none.
Ruling: A5-8 module-availability.ts not landed → D1 keeps its own DEMO_MODULES_OFF list.
Task D1: dispatched (implementer haiku, snapshot pre-D1)
Task D1: implementer agent ab3201a9098954923
Task D1: DONE (suite 225/2925). Review (controller inline) Spec ✅ Quality Approved — verbatim + assertDemoPassword.
Task D1: complete
Task D2: dispatched (implementer sonnet, snapshot pre-D2)
Task D2: implementer agent acbf843d6bf43bcc3
Task D2: DONE (suite 226/2929). Review (controller inline + sample run) Spec ✅ Quality Approved — 300 unique emails/phones, varied cities/sources, "University N – Program 2026" titles.
Task D2: complete
Task D3: dispatched (implementer sonnet, snapshot pre-D3)
Task D3: implementer agent a4caa221ff945d229
Task D3: DONE (suite 227/2932; real-DB wipe/other-tenant/wrong-name checks pass). Review (controller inline, full file read) Spec ✅ Quality Approved — every write tenant-scoped; ownership check first; one-transaction verify+rollback; triggers re-enabled; file removal guarded. Controller fix: rollback message no longer claims "nothing was deleted" (ledger rows go in their own short transactions by design).
Task D3: complete
Task D4: dispatched (implementer sonnet, snapshot pre-D4)
Task D4: implementer agent aedf8cf12d350fd93
Task D4: DONE_WITH_CONCERNS (suite 228/2937; smokes pass; real-DB create+wipe of smoke workspace OK). Review (controller inline) Spec ✅ Quality Approved — API adaptations accepted (phoneCountryCode '91', registeredAddress JSON, partner phone raw update with both parts). DB verified clean, no active backends.
Carry to D12/D13: an ad hoc script hung after the wipe once — the runner/smoke must close the app pool (and never hold an open transaction) around wipeDemoWorkspace, and exit explicitly.
Task D4: complete
Task D5: dispatched (implementer sonnet, snapshot pre-D5)
Task D5: implementer agent a69003447fe5de0a9
Task D5: DONE (suite 229/2940; real-DB setup + wipe 553 rows, pool closed). Review (controller inline) Spec ✅ Quality Approved — status keys passed explicitly to match D2.
Task D5: complete
Task D6+D7: dispatched together (batched same-shape; implementer sonnet, snapshot pre-D6)
Task D6+D7: implementer agent ad1fe1264810329a2
Task D6+D7: DONE (suite 231/2945; 300 leads 2.7 s, 120 opps 1.0 s; no outbound: WebhookOutbox 0, TenantAppDelivery 0). Review (controller inline) Spec ✅ Quality Approved — added tenantId to closedAt update. Ordering note: records seeded before D11's automations/webhooks (runner must keep this order).
Task D6: complete
Task D7: complete
Task D8: dispatched (implementer sonnet, snapshot pre-D8)
Task D8: implementer agent aa963d33158ea002e
Task D8: DONE_WITH_CONCERNS (suite 232/2949; full size 600 touches/301 dispositions/136 tasks in 6.2 s; 37 overdue; 0 reminders; 0 outbound). Review (controller inline) Spec ✅ Quality Approved — deviations accepted (times clamped, old callbacks completed, audit rows back-dated). Minor parked: one in-app Notification row in 1 of 4 runs (internal only); 90 TaskSlaBreach rows (no escalation user, no notify).
Task D8: complete
Task D9: dispatched (implementer sonnet, snapshot pre-D9)
Task D9: implementer agent a0160a14fe93b88ba
Task D9: DONE_WITH_CONCERNS (suite 233/2952; full size 40 apps, 24 cases 6 per SLA state, 6 KB, ~21 s; outbox/notifications 0). Review (controller inline) Spec ✅ Quality Approved — timing fixes accepted; partner-lead application owned by head is P7's rule working (partner ineligible).
Carry to D11: no automation with a send step on CASE_* triggers; the one "safe live" automation must have no outbound step.
Task D9: complete
Task D10: dispatched (implementer sonnet, snapshot pre-D10)
Task D10: implementer agent a2190c8f2b723465f
Task D10: implementer DONE_WITH_CONCERNS (suite 234/2954; real-DB D1–D10 small+full; invoice PDF removed by wipe; 0 outbound).
Ruling: partner keeps points/badge/leaderboard rank — badge evaluation has an explicit partner flag (app design) — cost if wrong: one filter in seedGamification.
Ruling: tsx resolver patch for @react-pdf/hyphenate stays local to partners.ts. PENDING FINDING (verify later, outside D): does the worker generate PDFs under tsx in production and hit the same ESM/CJS failure?
Task D10: fix round 1 dispatched (back-date past-cycle payout/invoice timestamps)
FINDING (pre-existing, confirmed 2026-12-06): under tsx (local Node 23) importing @react-pdf/renderer fails: ERR_PACKAGE_PATH_NOT_EXPORTED '@react-pdf/hyphenate/en-us'. Production worker runs `tsx scripts/worker.ts` (Dockerfile) and handles export jobs → PDF exports in the worker likely fail (Node 24 in prod untested). Web (Next bundle) unaffected. To report to owner and fix in phase A ops work.
Task D10: fix round 1 DONE (past cycle approved/invoiced/paid back-dated with audit rows; no triggers on those tables). Re-review (controller inline) Spec ✅ Quality Approved.
Task D10: complete
Task D11: dispatched (implementer sonnet, snapshot pre-D11)
Task D11: implementer agent a9e85d624672f8e3b
Task D11: DONE_WITH_CONCERNS (suite 235/2957). Review (controller inline) Spec ✅ Quality Approved — 6 safety checks hold: notify_user in-app only; worker picks only QUEUED/expired SENDING (eligible 0); journey DRAFT/inactive; rules don't reassign; recompute fires nothing; forms no redirect.
Ruling: the runner (D12) snapshots Lead.updatedAt before seedGrowth and restores it after (scoring recompute stamps now() on 264 leads) — cosmetic but visible in "recently updated" sorts — cost: one tenant-scoped update.
Task D11: complete
Task D12: dispatched (implementer sonnet, snapshot pre-D12)
Task D12: implementer agent a1c3e3ccc3103e898
Task D12: DONE_WITH_CONCERNS (suite 236/2960; lint:crm clean). Review (controller inline) Spec ✅ Quality Approved — safety refusals before any write (incl. wipe); audit throws before "ready"; pool closed + explicit exit. Full demo workspace left on local DB (demo:reset, 24 s): 300 leads, 127 opps, 533 activities, 324 calls, 188 tasks, 40 applications, 24 cases…
Task D12: complete
Task D13: dispatched (implementer sonnet, snapshot pre-D13)
Task D13: implementer agent a15fb6063f4061a60
Task D13: DONE — demo-seed-smoke 55 checks x2; suite 236/2960; lint clean; demo workspace untouched (300 leads, 6 users ACTIVE). Review (controller inline) Spec ✅ Quality Approved. Note: login rate limit 5/15 min per email (smoke uses its own domain).
Task D13: complete
## D-block complete (D1–D13). Next: batched browser check of P2–P13 on the local demo workspace.
Visual check: BLOCKED — no browser tools in this environment (skills load without tools; no playwright). Ruling: hand the owner a short click-through checklist (he will open the demo anyway); keep "browser check of P2–P13" as an open item for the final whole-branch review — cost if wrong: a UI defect found by the owner instead of us.
## Resume phase A at A1-4
Task A1-4: dispatched (implementer sonnet, snapshot pre-A1-4)
Task A1-4: implementer agent a60d978f4a24bd723
Task A1-4: implementer DONE_WITH_CONCERNS (suite 238/2969; 0151 applied; concurrency proof 1/2 and 1/3)
Task A1-4: review (controller inline) Spec ✅ Quality Approved — atomic step claim; backup code "and used = false" + rowcount; replay audited as MFA_CODE_REPLAYED; disable/admin reset clear the step. Minor parked: re-enrolment with a new secret inside the same 30 s step could reject the first new code once (if enrolment start doesn't reset mfaLastTotpStep).
FINDING (pre-existing): consumeBackupCodeIfValid uses non-system query on RLS-protected MfaBackupCode — works only while crm_app bypasses RLS; check with A2/RLS work.
Task A1-4: complete
Task A1-5: dispatched (implementer sonnet, snapshot pre-A1-5) — carries A1-4 minor (reset mfaLastTotpStep at enrolment start)
Task A1-5: implementer agent a120cc0c297f623e1
Task A1-5: DONE (suite 239/2975; demo-seed + session-revocation smokes pass). Review (controller inline) Spec ✅ Quality Approved — password via bcrypt, refuse while on (guarded update), rate limit 5/15 min, other sessions revoked, email best-effort only when configured, mfaLastTotpStep reset at start. Minor parked: SSO-only users (no password) can't self-enrol TOTP; ui-personal-security-smoke.cjs (playwright, not run here) targets old enrol UI.
Task A1-5: complete
Task A1-6: dispatched (implementer sonnet, snapshot pre-A1-6). Ruling: do not edit the owner's .env files; tell the owner about ALLOW_PLATFORM_ADMIN_WITHOUT_MFA (non-production only) in the hand-over.
Task A1-6: implementer agent a5790b5d4c7dad6f0
Task A1-6: DONE_WITH_CONCERNS (suite 240/2980). Review (controller inline) Spec ✅ Quality Approved — single resolve point, impersonation via requirePlatformAdmin, waiver non-prod only. Local platform admin platform.admin@example.com has no MFA → platform screens gated locally (owner to enrol or set waiver). api-regression-smoke + ui-platform smokes need a dev server: not run (carry to final gate).
Task A1-6: complete
Task A1-7: dispatched (implementer sonnet, snapshot pre-A1-7)
Task A1-7: implementer agent a62e43ecfab4b6715
Task A1-7: DONE (suite 241/2988). Review (controller inline) Spec ✅ Quality Approved — test assertion adjusted to "enforceIpRestrictions" = (RETURNING lists the column).
Task A1-7: complete
Ruling: A1-16 implements owner decision 7 "Partners: per-workspace switch" (the brief predates it): SecurityPolicy gains "ipRestrictionsApplyToPartners" boolean not null default true in 0152; settings page shows "Also apply to partner users" (on by default); when off, partner users are exempt in resolveUserFromPayload and the sign-in routes; saved through saveWorkspaceNetworkPolicy with audit — secure default matches the recommended option, switch satisfies the decision — cost if wrong: default flip.
Task A1-16: dispatched (implementer sonnet, snapshot pre-A1-16)
Task A1-16: implementer agent a6bdaefb9be2f29eb
Task A1-16: implementer DONE_WITH_CONCERNS (suite 242/3018; 0152 applied; smokes ip-allowlist 16, session-revocation 6, demo-seed 55)
Task A1-16: reviewer dispatched (opus) afdd92725b915bd04
Task A1-16: review (opus) Spec ✅ Quality Approved (minors). Production XFF not spoofable (Caddy 2-alpine ≥2.5, only Caddy publishes ports) — pin Caddy tag; run the brief's prod curl check before any customer enables it. Cache staleness ≤60 s/process.
Task A1-16: fix round 1 dispatched (logout revokes regardless of network; per-user audit cap; network check before enterTenantContext). Parked minors: signed export/invoice links downloadable off-network (bearer design, document); /api/auth/me plain 401 message; call-recordings media 500 vs 401; platform "turn off" may overwrite concurrent list edits; sign-in routes lack route tests (smoke covers).
Task A1-16: fix round 1 DONE (suite 242/3020; ip-allowlist 16, session-revocation 6). Re-review (controller inline): getCurrentUserForSignOut used only by logout; per-user audit cap; check before tenant context.
Task A1-16: complete
Task A1-8: dispatched (implementer haiku — pure helpers, full code in brief; snapshot pre-A1-8)
Task A1-8: implementer agent a3ea1dc8f87ea5bbe
Task A1-8: DONE (suite 243/3028). Review (controller inline) Spec ✅ Quality Approved. Note: header comment lists secrets encrypted by A1-9..A1-12 (true once they land).
Task A1-8: complete
Task A1-9..A1-12: dispatched together (batched same-shape; implementer sonnet, snapshot pre-A1-9)
Task A1-9..12: implementer agent aa6007d36a4517bbc
Task A1-9..12: DONE (suite 247/3046; demo-seed 55, session-revocation 6, duplicate-rules 16). Review (controller inline + independent grep of readers) Spec ✅ Quality Approved — readers: api-keys-postgres; getProviderForMessage/loadActiveIntegration; inbound webhook settings/verify; claimTotpCode. ai-assistant secretConfig = AiProviderSettings (already encrypted, out of scope).
DEPLOY NOTE: MARKETPLACE_SECRET_ENCRYPTION_KEY must be set in production .env (code throws if missing); locally falls back to JWT_SECRET.
Task A1-9: complete
Task A1-10: complete
Task A1-11: complete
Task A1-12: complete
Task A1-14+A1-15: dispatched together (A1-15 consumes A1-14's registry; implementer sonnet, snapshot pre-A1-14)
Task A1-14+15: implementer agent ae911549efa995b4c
Task A1-14+15: DONE (suite 249/3055; client bundle guard OK; lead-statuses-smoke 21 run by controller). Review (controller inline) Spec ✅ Quality Approved — 5 module caches registered, inventory in report. Browser check not possible here (carried).
Task A1-14: complete
Task A1-15: complete
## A1 done except A1-13 (backfill, last by plan). Next: A2.
## Section A2 started. Task A2-1+A2-2: dispatched together (small prerequisites; implementer sonnet, snapshot pre-A2-1)
Task A2-1+2: implementer agent a425277ffacfc7681
Task A2-1+2: DONE (suite 249/3058; 6 smokes pass). Review (controller inline) Spec ✅ Quality Approved — default path unchanged; side effects preserved in order (no attribution step existed).
Task A2-1: complete
Task A2-2: complete
Task A2-3 (+A2-4 smoke): dispatched together — brief order is A2-4 steps 1-2 red, A2-3, A2-4 green (implementer sonnet, snapshot pre-A2-3)
Task A2-3+4: implementer agent a89ccca9ec8b1e53d
Task A2-3+4: DONE (suite 250/3061; new smoke red→green 15 checks incl. forced-rollback case; form/demo/prefill smokes pass). Review (controller inline) Spec ✅ Quality Approved — shared bestEffort reused; temp trigger tenant-scoped + dropped in finally (verified gone).
Task A2-3: complete
Task A2-4: complete
Task A2-5+A2-6: dispatched together (release together per plan; implementer sonnet, snapshot pre-A2-5)
Task A2-5+6: implementer agent a8230807d4fdaf1f9
Task A2-5+6: implementer DONE_WITH_CONCERNS (suite 252/3091; 5 smokes pass).
Ruling: signed-in form fills count an email match only if the user can open that lead; otherwise create (duplicate rules apply) — closes update/attach to invisible leads — cost: possible duplicate leads, which duplicate rules surface.
Ruling: public email upsert stays as designed (UPDATE fills empty fields only) — document as known limitation.
Task A2-5+6: fix round 1 dispatched
Task A2-5+6: fix round 1 DONE (46 form tests, tsc, eslint, 3 form smokes). Re-review (controller inline): filterVisibleLeadIds applied to signed-in matches; public path unchanged.
Task A2-5: complete
Task A2-6: complete
Task A2-7+A2-8+A2-9: dispatched together (form settings/permissions/public shape; A2-9 imports A2-7; implementer sonnet, snapshot pre-A2-7)
Task A2-7..9: implementer agent a121738778b22a4d4
Task A2-7..9: DONE_WITH_CONCERNS (suite 254/3120; 0153 applied; 7 smokes pass). Review (controller inline) Spec ✅ Quality Approved — public GET also returns config.defaultPhoneCountry (renderer needs it; accepted). Controller fix: phone-standardization-smoke's public form now has name/email/phone fields and submits mapping keys (A2-5 reads only form fields) → 49 checks pass.
Task A2-7: complete
Task A2-8: complete
Task A2-9: complete
Task A2-10+A2-11: dispatched together (implementer sonnet, snapshot pre-A2-10)
Task A2-10+11: implementer agent adc0c237775de6797
Task A2-10+11: DONE_WITH_CONCERNS (suite 254/3132; form/phone/payout smokes pass). Review (controller inline) Spec ✅ Quality Approved. Note: subagent's attempt to run demo:reset was blocked by the permission classifier — not retried.
Task A2-10: complete
Task A2-11: complete
## Section A2 complete. Running full smoke sweep.
Sweep after A2: 70/72 pass. custom-fields-smoke failed (fixture form with no fields; A2-5 reads only form fields) → controller fixed fixture with mapped fields → 26 checks pass. report-sweeps-smoke failed under the sweep, passes alone (timing flake). Net: 72/72.
## Section A3 (A3-1, A3-2 done). Next: A3-3.
Task A3-3: dispatched (implementer sonnet, snapshot pre-A3-3)
Task A3-3: implementer agent ad82ade4692e42be3
Task A3-3: implementer hit usage limit; resumed
Task A3-3: DONE_WITH_CONCERNS (suite 255/3138; automation-drafts 21, demo-seed 55, prefill 13, form-side-effects 15). Review (controller inline, writable-fields + updateTable read) Spec ✅ Quality Approved — allow-list checked before derivation, identifiers quoted, phone via tenantPhoneColumns, parts never step-settable. Minor parked: ownerId values not checked to belong to the workspace (A3-4 save-time / later).
Task A3-3: complete
Task A3-4+A3-5: dispatched together (save-time refusal + data check report; implementer sonnet, snapshot pre-A3-4)
Task A3-4+5: implementer agent a564dae9f4ae5ffc4
Task A3-4+5: DONE_WITH_CONCERNS (suite 257/3147; 4 smokes). Review (controller inline) Spec ✅ Quality Approved — literal ownerId must be active non-partner workspace user (update_*/assign_owner); task-step ownerIds not checked (parked). A3-5 report local: 3 legacy "Demo University" live workflows with UNKNOWN_STEP.
DEPLOY NOTE: run the A3-5 report script on production (report mode) before/after deploy; decide on --deactivate-invalid per tenant.
Task A3-4: complete
Task A3-5: complete
Task A3-6..A3-9: dispatched together (A3-6 fails unhandled steps; A3-7..9 implement them; implementer sonnet, snapshot pre-A3-6)
Task A3-6..9: implementer agent a92fce5b8bd53e0cf
Task A3-6..9: DONE_WITH_CONCERNS (suite 259/3166; new automation-step-handlers smoke 17 + 7 smokes). Review (controller inline) Spec ✅ Quality Approved — commission once via existence check + per-opportunity advisory lock (3 seq + 3 concurrent → 1 row); distribute uses A2-1 unit mode (no deadlock, after-commit automations); badges idempotent per window; points not (brief's optional window). Delayed-step resume errors still swallowed → A3-12.
Task A3-6: complete
Task A3-7: complete
Task A3-8: complete
Task A3-9: complete
Task A3-11+A3-12: dispatched together (implementer sonnet, snapshot pre-A3-11)
Task A3-11+12: implementer agent afb56dd0f9b11bac3
Task A3-11+12: DONE_WITH_CONCERNS (suite 260/3188; 0154 applied; 10 smokes incl. new automation-queue-lease 6). Review (controller inline) Spec ✅ Quality Approved.
Ruling: the journey gate uses the real matrix key `journeys` (full or manage) — "marketing" doesn't exist in module-access.ts; Marketing=Full non-admins launch/resume/restore journeys but don't publish plain automations in the builder — matches decision 3 — restore needing launch-level access is accepted (a restore changes what a journey does).
Task A3-11: complete
Task A3-12: complete
Task A6-2a: dispatched (implementer sonnet, snapshot pre-A6-2a)
Task A6-2a: implementer agent a5f52c7c9d10ee4f6
Task A6-2a: implementer DONE_WITH_CONCERNS (suite 262/3232; build clean; undici 7.30.2 lockfile only; guard IPv6 bracket + hex-mapped fix)
Task A6-2a: reviewer dispatched (opus) adb897b734fbd72b1. Carry: re-run npm run build after A6-2b (first importer of safe-fetch); local undici resolves to outer 7.21 until npm ci (owner's mv-aside routine).
Task A6-2a: review (opus) Spec ❌ Quality Changes requested — S1 bracket strip lets NAT64/6to4/compat/SIIT/Teredo/multicast/site-local IPv6 literals through; Q2 DNS outside the timeout.
Ruling: IPv6 = allowlist global unicast 2000::/3 minus 2002::/16, 2001::/32, 2001:db8::/32, applied to literals and DNS answers (also closes pre-existing DNS64 gap Q1); one generic resolve/deny message (Q3) — cost: some exotic legitimate IPv6 destinations refused.
Task A6-2a: fix round 1 dispatched (S1, Q2, Q3)
Task A6-2a: fix round 1 DONE (189 guard tests). Re-review (controller ran reviewer's 38-URL bypass script): all refused, incl. NAT64/6to4/compat/SIIT/Teredo/multicast/site-local; one generic message.
Task A6-2a: complete
Task A6-2b+A6-2c: dispatched together (implementer sonnet, snapshot pre-A6-2b)
Task A6-2b+c: implementer agent a1863749d737d3e5e
Task A6-2b+c: DONE (suite 264/3266; lint; npm run build exit 0 — undici bundles; 5 smokes). Review (controller inline, allowlist read) Spec ✅ Quality Approved.
CARRY (after A3-10a/b): "guarded inline" fetch sites (webhook-outbox x2, marketplace-sync/events/diagnostics, communications generic HTTP, ai-assistant) check the URL but are not DNS-pinned — move to safeOutboundFetch so decision 30's pinning covers them; automation webhook step bare fetch is moved by A3-10a (do not ship before).
Task A6-2b: complete
Task A6-2c: complete
Task A3-10a: dispatched (implementer sonnet, snapshot pre-A3-10a)
Task A3-10a: implementer agent ac224816cee84ba4b
Task A3-10a: implementer DONE_WITH_CONCERNS (suite 265/3277; 5 smokes; no-bare-fetch allowlist entry removed).
FINDING: the builder offers a webhook "body" (and headers?) but the engine ignores it — webhook payload is fixed (record + phone formats). Either implement body/header templating with A9-12 escaping or hide the field (A8 truthful-UI). Owner-visible.
Task A3-10a: reviewer dispatched (opus) ac85b05c8e49a9c19
Task A3-10a: review (opus) Spec ✅ Quality Approved, Important (brief design): orphaned RUNNING rows after crash between segments.
Ruling: fix in A3-10a — stale-RUNNING sweep (>15 min → FAILED AUTOMATION_RUN_INTERRUPTED), full BFS checkpoint while a call is pending, per-item error isolation in batch loops — cheap, prevents stuck runs and dropped branches — cost: an extremely long run (>15 min) would be marked interrupted.
Parked minors: exit conditions re-checked after each webhook segment; payload built outside txn (RLS phone default IN when RLS enforced); no queue-path unit test for wait webhook; synchronous enrolment can run long (move to background later); voice-bot-triggers-smoke calls LIVE without segment.
Task A3-10a: fix round 1 dispatched
Task A3-10a: fix round 1 DONE (suite 265/3281; step-handlers 25, queue-lease 6, drafts 21, form 15). Re-review (controller inline): sweep on system pool by startedAt (no updatedAt column; delayed waits are WAITING, not RUNNING), full checkpoint, per-item isolation.
Task A3-10a: complete
Task A3-10b: dispatched (implementer sonnet, snapshot pre-A3-10b)
Task A3-10b: also moves webhook-outbox delivery onto safeOutboundFetch (A6-2c carry)
Task A3-10b: implementer agent a9a5a421668015b87
Task A3-10b: DONE (suite 265/3292; 0155 applied; 7 smokes). Review (controller inline) Spec ✅ Quality Approved — schedule +0/+1/+5/+20/+60, same x-webhook-id (outbox row id), webhook-outbox now via safeOutboundFetch (allowlist entry removed).
Task A3-10b: complete
Task A3-10c+A3-13: dispatched together (independent; implementer sonnet, snapshot pre-A3-10c)
Ruling: the builder's webhook body/header fields that the engine ignores are hidden in A3-10c (truthful UI, owner decision on A8 direction) — implementing templating is a feature for later — cost: users lose a field that never worked.
Task A3-10c+13: implementer agent ae3acf6be115a981f
Task A3-10c+13: DONE (suite 266/3319; 0156 applied; new event-backlog smoke 13 + 6 smokes). Review (controller inline) Spec ✅ Quality Approved.
Ruling: accept per-workspace backlog cap of 50,000 waiting events (overflow dropped, logged AUTOMATION_BACKLOG_FULL, SKIPPED) — bounds runaway loops — cost: a pathological burst beyond 50k loses events (visible in logs).
Task A3-10c: complete
Task A3-13: complete
Task A3-14: dispatched (implementer sonnet, snapshot pre-A3-14)
Task A3-14: implementer agent ab49f4b6c5c50583f
Task A3-14: DONE — automation-engine-smoke 28 checks x2; suite 266/3319; all automation smokes + form/module/demo pass; no bugs found.
Task A3-14: complete
## Section A3 complete (A3-1..A3-14 incl. 10a/b/c). Next: A6-3a + carry (move remaining guarded-inline fetch sites to safeOutboundFetch).
Task A6-3a + carry-pinning: dispatched together (implementer sonnet, snapshot pre-A6-3a)
Task A6-3a+pinning: implementer agent a21a1859fefcf983d
Task A6-3a+pinning: DONE_WITH_CONCERNS (suite 267/3333; 6 smokes). Review (controller inline) Spec ✅ Quality Approved — reps keep callLogId/success/executed/blocked/blockReason; URL/request/raw body stripped for non-admins; 5 sites on safeOutboundFetch; generic HTTP provider gains 30 s timeout + 1 MiB cap. api-regression-smoke edited (needs dev server; carried to final gate).
Task A6-3a: complete
CARRY closed: all guarded-inline fetch sites now DNS-pinned (voice-bot-knowledge follows redirects with per-hop re-check by design).
## Next: section A8.
Task A8-1+A8-2+A8-3: dispatched together (shared form rules; A8-2/A8-3 release together; implementer sonnet, snapshot pre-A8-1)
Task A8-1..3: implementer agent aeaf62d577ff33a21
Task A8-1..3: DONE_WITH_CONCERNS (suite 270/3390; 7 smokes). Review (controller inline) Spec ✅ Quality Approved — injected phone check (client lenient / server strict), E.164 storage, hidden answers dropped server-side.
Carry to A8-12: form-fills precheck ("empty" + module-write permission) runs on raw answers before the rules drop hidden ones — move it after the shared-rules filter.
Task A8-1: complete
Task A8-2: complete
Task A8-3: complete
Task A8-12 (+form-fills precheck carry): dispatched (implementer sonnet, snapshot pre-A8-12)
Stray process: automation-event-backlog-smoke hung 54 min (left by an earlier agent run, likely contention); killed; no leftover tenants; re-run alone passes 13 checks in <2 min. Watch for flakiness in the final sweep.
Task A8-12: implementer agent a05a624f324025d2a
Task A8-12: implementer cut off by network error after tsc/eslint; resumed 2026-12-08
Task A8-12: DONE (suite 271/3422; 5 smokes). Review (controller inline) Spec ✅ Quality Approved — unsafe stored patterns ignored (never compiled), save/publish refuse them, (a+)+$ test fast; form-fills precheck now on surviving answers.
DEPLOY NOTE: run A8-12's pre-deploy query listing existing stored patterns on production.
Task A8-12: complete
Task A8-4+A8-5: dispatched together (implementer sonnet, snapshot pre-A8-4)
Task A8-4+5: implementer agent a8b2128f148c67aa6
Task A8-4+5: DONE (suite 273/3445; 7 smokes + new form-duplicates-smoke 17; migration 0157 applied). Review (controller inline) Spec ✅ Quality Approved. Accepted: signed-in Create under a BLOCK rule against an invisible lead returns the existing 409 without the lead id (keeps A2-6). UPDATE mode still overwrites name/company when supplied (A2-5 design).
Task A8-4: complete
Task A8-5: complete
Task A8-7..A8-10: dispatched together (statuses everywhere; share A8-7 helper; implementer sonnet, snapshot pre-A8-7)
Task A8-7..10: implementer agent ab56e85e821ae456c
Task A8-7..10: DONE (suite 276/3468; 10 smokes). Review (controller inline) Spec ✅ Quality Approved — status check only when a save changes what runs or turns it on (retired statuses don't block rename/switch-off); deliberate leftovers listed in report.
Task A8-7: complete
Task A8-8: complete
Task A8-9: complete
Task A8-10: complete
Task A8-6+A8-11: dispatched together (implementer sonnet, snapshot pre-A8-6)
Task A8-6+11: implementer agent aefdcb0b92f51dcbf
Task A8-6+11: DONE (suite 278/3477; lead-list-scope 5, demo-seed 55). Review (controller inline) Spec ✅ Quality Approved — test regex fixed ([^>]* can't pass "=>"). Note: src/app/dashboard/leads/lead-quick-view.tsx is dead code (cleanup later).
Task A8-6: complete
Task A8-11: complete
## Section A8 complete. Next: A4.
Task A4-1+A4-2: dispatched together (implementer sonnet, snapshot pre-A4-1)
Task A4-1+2: implementer agent a5469319b35033e25
Task A4-1+2: DONE_WITH_CONCERNS (suite 280/3513; 5 smokes; real-DB lease check: 2 workers → 1 provider call, expired lease → LEASE_LOST). Review (controller inline) Spec ✅ Quality Approved — HTTP timeout already from safeOutboundFetch (30 s); SMTP guard wired at save and send (ports 25/465/587/2525, public host only, connect to checked address).
DEPLOY NOTE: existing SMTP connectors on other ports or non-public hosts will fail at send — check production connectors before deploy.
Task A4-1: complete
Task A4-2: complete
Task A4-3+A4-4: dispatched together (nodemailer + unsubscribe; implementer sonnet, snapshot pre-A4-3)
Task A4-3+4: implementer agent aaa338bdba038bb09
Task A4-3+4: DONE_WITH_CONCERNS (suite 283/3532; build clean; 5 smokes incl. new unsubscribe-smoke). Review (controller inline) Spec ✅ Quality Approved.
Ruling: the unsubscribe link keeps the existing random outbox-row-UUID capability (unguessable, workspace-scoped, suppresses the record+channel) instead of a new signature — same security as the existing unsubscribe API — cost: link works for whoever holds the email.
DEPLOY NOTE: APP_URL must be the public https URL (Gmail ignores List-Unsubscribe otherwise). nodemailer ^10.6.3 → lockfile 10.6.4; local node_modules hand-updated — owner runs npm ci (mv-aside routine).
Task A4-3: complete
Task A4-4: complete
Task A4-5+A4-6: dispatched together (provider webhook token, migration 0158; implementer sonnet, snapshot pre-A4-5)
Task A4-5+6: implementer agent ab083a05ed8ade848
Task A4-5+6: DONE_WITH_CONCERNS (suite 285/3548; 5 smokes; 0158 applied). Review (controller inline) Spec ✅ Quality Approved.
DEPLOY NOTE (customers): the old global provider webhook URL (/api/communications/webhooks/<channel>?tenantId&secret) stops working immediately; each workspace pastes the connector's new URL from Settings › Integrations into its provider dashboard. Sending is unaffected; delivery receipts are lost until updated.
Task A4-5: complete
Task A4-6: complete
Task A4-7: dispatched (migration 0159, per-recipient transaction; implementer sonnet, snapshot pre-A4-7)
Task A4-7: implementer agent a0ca4a9e9f610e426
Task A4-7: implementer DONE_WITH_CONCERNS (suite 286/3550; 0159 applied; real-DB isolation + concurrency proven).
Ruling: fix the pre-existing poison-recipient block in A4-7 (per-recipient FAILED row, advance, never auto-retried; transient errors still retry) — a stuck campaign is a stop-ship reliability bug — cost: a recipient failed by a misclassified transient error needs a manual resend.
DEPLOY NOTE: run A4-7 Step 1 duplicate-row count on production before deploy (0159 deletes duplicates and suppresses their unsent messages).
Task A4-7: fix round 1 dispatched
OWNER (2026-12-08): "dont worry about current data, there is no live customer tenant currently."
Ruling: drop pre-deploy production data checks (A3-5 report run, A4-2 SMTP connector review, A4-7 duplicate count, A8-12 stored patterns, A1-1 roles-losing-admin, customer provider-URL migration notes) from the deploy checklist; remaining tasks keep migrations correct but spend no effort on legacy-data transitions, grace periods or customer comms. A1-13/A6-3b backfill stays (cheap, makes the code path complete) but needs no production rehearsal.
Task A4-7: fix round 1 DONE (classify errors; recipient errors → FAILED row, advance; never auto-retried). Ruling: round 2 adds a 5-consecutive-failure guard that stops the launch and removes the streak's FAILED rows — a campaign-wide error must not burn the audience — cost: 5 genuinely bad recipients in a row stop a launch until relaunched.
Task A4-12: dispatched IN PARALLEL with A4-7 round 2 at owner's request (no file overlap: api-keys-postgres, http.ts, scim-http.ts vs marketing-communications.ts). Review package must be filtered to A4-12's files. (implementer sonnet, snapshot pre-A4-12)
Task A4-12: implementer agent ac6eca92e5aa3a42d (parallel)
## PARALLEL batch PAR1 (owner: "start as many tasks possible without any issues"), snapshot pre-PAR1 (includes in-flight A4-7/A4-12 edits; review each by its reported file list):
- A4-8 (telephony-webhook, agent-availability, tasks-postgres, use-integrations-settings)
- A4-9+A4-10+A4-11 (ai-assistant.ts shared; outbox route, manual-messages, privileged-actions)
- A5-1+A5-2 (exports.ts, module-access.ts, activities-postgres, payouts.ts, export-rules page)
- A5-6+A5-7 (workspace settings page, personal prefs, user-preferences, general-settings-provider, admin-modules-postgres, security-policy.ts)
Held back: A4-13 (marketing-communications.ts ↔ A4-7), A5-8 (http.ts ↔ A4-12), A5-3/4/5 + A5-11 (leads-postgres; next wave), A7 (wide), A1-13/A6-3b (last).
Ruling: no migration-creating tasks in parallel (ordering + checksum safety); each agent edits only its own files, re-runs gates on transient failures from others, runs smokes one at a time.
Task A4-7: fix round 2 DONE (suite 286/3553; lint; 3 campaign smokes). Re-review (controller inline) Spec ✅ Quality Approved — 5-in-a-row guard deletes the streak's FAILED rows and stops with CAMPAIGN_RECIPIENTS_FAILING; a permanently broken campaign retries each lease without marking anyone FAILED (safe; visible via lastError).
Task A4-7: complete
PAR1 += A4-13 (marketing-communications free now; the only migration task in flight: 0160).
PAR1 agents: A4-8 a8106cba4d21e2ab7 · A4-9..11 aa5a47c462766fd70 · A5-1+2 a38c05b2aa8e95a49 · A5-6+7 a5ad892dc9359f633 · A4-13 a9be8564a32a8eebc · (A4-12 ac6eca92e5aa3a42d still running)
Task A4-12: DONE_WITH_CONCERNS (its tests + http test pass; duplicate-rules 16, demo-seed 55; 6 full-suite failures traced to A4-13 in flight: webhook-outbox due-SQL + campaign launch tests — A4-13 warned). Review (controller inline) Spec ✅ Quality Approved — 403 "This workspace is suspended" for API keys and SCIM; api-keys-encryption fixture gained tenantStatus ACTIVE.
Task A4-12: complete
PAR1 += A5-3+A5-4+A5-5 (leads-postgres, opportunities-postgres, record edit form)
PAR1 agent: A5-3..5 a14d8ace1e88e9512
Task A5-1+2: DONE_WITH_CONCERNS (83 export tests; lint:crm clean; 5 smokes; full-suite failures only A4-13 in flight). Review (controller inline) Spec ✅ Quality Approved — worker re-check keeps FAILED+notify+throw (existing USERS export behaviour); USERS export admin-only in the access table.
Task A5-1: complete
Task A5-2: complete
PAR1 += A1-13+A6-3b (secret backfill; new files + additive query.ts). Ruling: run now instead of last — all encrypt-on-write tasks are done; owner has no live data.
FINDING (coordination): demo-seed-smoke uses one fixed SMOKE_WORKSPACE id → parallel runs collide (deadlocks, duplicate tenant id). All agents told not to run it; coordinator runs it centrally after the wave. (Consider: smoke could take a per-run workspace id — later.)
Task A5-6+7: DONE_WITH_CONCERNS (31 targeted tests; only Language removal left for A5-7 — rest was done in A1-7). Review (controller inline) Spec ✅ Quality Approved; demo-seed → central run.
Task A5-6: complete
Task A5-7: complete
Task A4-8: DONE_WITH_CONCERNS (103 tests incl. TZ=UTC / America/New_York; plivo, call-queue-access, prefill, my-call-campaigns, voice-bot-calls smokes). Review (controller inline) Spec ✅ Quality Approved — quiet hours default on 21:00–09:00 workspace TZ; telephony-module-gate test list updated for two pure exports.
Task A4-8: complete
Task A4-13: DONE_WITH_CONCERNS (0160 applied; tenant-suspend-audit 23 + 6 smokes; tsc + lint clean; 3 failures from A5-3..5 lead SQL in flight). Review (controller inline) Spec ✅ Quality Approved; fixed its own webhook-outbox + campaign test assertions.
Task A4-13: complete
## Section A4 complete (A4-1..A4-13 except A4-9..11 running).
Task A4-9..11: DONE_WITH_CONCERNS (ai-assistant 68, record-contacts 5, manual-messages 5, admin-only-routes; lint clean; system-activity 27, module-health 18). Review (controller inline) Spec ✅ Quality Approved; lead-test failures belong to A5-3..5 in flight.
Task A4-9: complete
Task A4-10: complete
Task A4-11: complete
## Section A4 COMPLETE.
PAR2: A5-8+A5-9+A5-10 dispatched (modules; migration 0161 is the only one in flight; running alongside A5-3..5 and A1-13)
PAR2 agent: A5-8..10 a23537f5fea3a7907
Task A5-3..5: DONE_WITH_CONCERNS (tsc + lint clean; 8 smokes; 7 self-learning-scoring failures traced to A5-8..10 in flight — that agent warned). Review (controller inline) Spec ✅ Quality Approved — three lead tests aligned with the lock-read query order.
Task A5-3: complete
Task A5-4: complete
Task A5-5: complete
Waiting: A5-11..14 (platform-modules.ts ↔ A5-8) and A7 (wide) until A5-8..10 and A1-13 finish.
Task A1-13+A6-3b: DONE (secrets-at-rest smoke 18 checks x2; suite 293/3628; lint clean; duplicate-rules, plivo, session-revocation). Review (controller inline) Spec ✅ Quality Approved — idempotent, dry-run, no double-encryption, real verifiers accept old secrets after backfill.
FINDING (minor, final review): CommunicationProviderConfig.webhookToken (A4-5 per-connector token) stored plain; a DB dump lets someone forge delivery receipts. Option: seal it (retrievable for the settings URL) and look up by connector id + constant-time compare.
DEPLOY NOTE: after deploy run `npx tsx scripts/encrypt-secrets-at-rest.ts` (dry run first). Local dev DB not backfilled yet (2 legacy inbound-webhook rows).
Task A1-13: complete
Task A6-3b: complete
## Section A1 COMPLETE. Section A6 COMPLETE.
Task A5-8..10: DONE (suite 293/3628; lint; 6 smokes; 0161 applied; db:check-migrations OK). Review (controller inline) Spec ✅ Quality Approved — PREDICTIVE_SCORING platform-off unless MODEL_SCORING_ENABLED=true; self-learning tests stub it on; ui-module-health-smoke.cjs updated (browser, not run).
Task A5-8: complete
Task A5-9: complete
Task A5-10: complete
CENTRAL demo-seed-smoke after PAR1/PAR2: 55 checks passed.
PAR3: A5-11..A5-14 (scoring; no migration) + A7-2 (migrations 0162/0163 + schema smoke only). A7-1 and later wait (leads-postgres/crm.ts overlap with scoring).
PAR3 agents: A5-11..14 a5c8d2ecdf6d73606 · A7-2 ab85b828620d7b1fc
Task A7-2: DONE_WITH_CONCERNS (0162/0163 applied; schema smoke 10 x2; second migrate skips; no schema drift; 12 test failures in scoring files = A5-11..14 in flight). Review (controller inline) Spec ✅ Quality Approved.
Task A7-2: complete
PAR3 += A7-1+A7-9+A7-12 (new files only: change-source.ts, change-history.ts, record-feed types, feed-row.tsx, change-value.ts + tests)
PAR3 agent: A7-1/9/12 a5e73bb9bc5ed39d1
Task A7-1/9/12: DONE (27 new tests; new files only; tsc/eslint clean). Review (controller inline) Spec ✅ Quality Approved — change-value has no phone type (server resolves phones). Visual checks wait for A7-13/14.
Task A7-1: complete
Task A7-9: complete
Task A7-12: complete
lead-atomic-writes failing (subscription-lookup mock consumed by a new query in createLeadForTenant) → told the scoring agent (A5-11..14), whose leads-postgres change it is.
Task A5-11..14: DONE_WITH_CONCERNS (suite 301/3674; tsc + lint clean; 9 smokes). Review (controller inline) Spec ✅ Quality Approved — reused A5-8's isModelScoringEnabled; lead-atomic-writes fixed; extra files (builder/views/condition-builder/ai assist route) outside others' lists.
DEPLOY NOTE: run `npx tsx scripts/recompute-rule-scores.ts` once after deploy; ml-service container can stay stopped while MODEL_SCORING_ENABLED is unset.
Task A5-11: complete
Task A5-12: complete
Task A5-13: complete
Task A5-14: complete
## Section A5 COMPLETE.
PAR4: A7-3+A7-4+A7-5 (one agent, sequential; crm.ts shared) ‖ FIX-CASES (logged findings: case create lead visibility, admin-only case config endpoints breaking Cases list for non-admins, case SLA pause/resume, gamification redemption nonexistent column) — files: cases-postgres.ts, case API routes, cases UI, gamification redemption only.
PAR4 agents: A7-3..5 a39fbc61d77a11da2 · FIX-cases-points a4674db1fbbadc003
OWNER REQUEST (2026-12-08): check telephony integration + UI (mixed Plivo/native); improve native connector; more mail-merge fields with all phone formats; sample webhook body formats; MCube connector if possible; ask doubts one by one.
Investigation dispatched (read-only): telephony map (Explore) a88b5737362d7b0b7 · MCube API research a93678e7727b2be20. Plan + questions after; build after A7-3..5 frees telephony files (telephony-webhook.ts, plivo.ts, crm.ts).
MCube research done → scratchpad/mcube-research.md (verdict b).
Telephony map done → scratchpad/telephony-findings.md. Next: owner questions one by one.
FIX-cases-points: DONE_WITH_CONCERNS (suite 305/3694; lint clean; case-points-fixes 15, prefill 13, system-activity 27). Review (controller inline) Spec ✅ Quality Approved — case link visibility checked in POST /api/cases (system callers unaffected); Cases UI uses /api/cases/options (statuses+queues added); SLA columns missing from CASE_COLUMNS fixed + conditional pause/resume; redemption query dropped nonexistent deletedAt + REQUESTED guard.
Logged findings closed: case lead visibility, admin-only case config, SLA pause/resume, gamification redemption.
OWNER telephony Q1: MCube → "Skip MCube for now" (custom connector must be good enough to set MCube up later).
Task A7-3..5: DONE_WITH_CONCERNS (suite 305/3694; lint; 10 smokes). Review (controller inline) Spec ✅ Quality Approved. Carry to A7-6: communications.ts createMessageActivity must pass sourceId (campaign createdSource). Carry to A7-7: logFormSubmissionOnLead must set createdSource.
Task A7-3: complete
Task A7-4: complete
Task A7-5: complete
OWNER telephony Q2: dead config → "Make all of them work" (disposition push, agent panel, team assignment, agent popup options, call status mapping).
Task A7-6..8: dispatched (implementer a3ca823c2e42eb6ff, snapshot pre-A7-6; carries communications sourceId + form createdSource)
OWNER telephony Q3: webhook auth → Secret URL + any format (per-workspace secret call-update URL; JSON/form/GET; mapped field names; HMAC JSON keeps working).
OWNER telephony Q4: unmatched inbound popup → lead owner (match by phone), else default call-queue team, else admins.
OWNER telephony Q5: layout → provider first (Plivo | Custom HTTP), then tabs: Numbers & agents · Call updates · Agent panel & popup · Teams · Compliance & queues · Test.
OWNER telephony Q6: team assignment → per-team caller ID + incoming number routing (team's calls use team caller ID; calls to a team number popup/ring that team first).
Rulings (telephony, no question needed): disposition push = POST outcome to provider URL with tokens (CRM call id, provider call id, outcome, notes, agent) after Log outcome; agent panel = https-only provider softphone URL in a dockable panel (iframe, mic/autoplay), CSP frame-src for that host; merge fields added (agent name/id/extension, caller ID/DID, lead email/status/owner name, opportunity fields, custom fields, CRM callLogId written BEFORE the request, callback URL, tenantId); provider call id read from click-to-call response (configurable JSON path) for correlation; inbound phone→lead matching; status lower-casing + mapping; sample bodies + curl for telephony call updates (both auth modes), webhook subscriptions per event, automation webhook step; Test tab: on-screen request preview of unsaved config, explicit-confirm live test call, call-update simulator; user-agent mapping becomes a table editor (phone + extension per user); docs/TELEPHONY_CUSTOM_CONNECTOR.md; remove exotel/twilio search keywords.
Next: telephony plan (T-tasks) written by a planning agent → docs/phase-a/t-telephony.md; build after A7-6..8 (crm.ts overlap).
Telephony plan dispatched (planner opus a2ae6a6283fac8adc) → docs/phase-a/t-telephony.md
A7-6..8 implementer + telephony planner hit usage limit; both resumed.
Task A7-6..8: DONE_WITH_CONCERNS (suite 307/3705; lint; smokes). Review (controller inline) Spec ✅ Quality Approved.
FINDING (final review, pre-existing): marketplace app actor id is an app id, not a User id — an app-key lead create may fail on AuditLog_userId_fkey; verify on real DB. Also: updateImportedRecord lacks its own unit test.
Task A7-6: complete
Task A7-7: complete
Task A7-8: complete
Task A7-10+11: dispatched (implementer aa536e00c985dbe52, snapshot pre-A7-10)
Task A7-10+11: DONE (suite 310/3720; lint; new record-feed-smoke 66 + 3 smokes). Review (controller inline) Spec ✅ Quality Approved — microsecond cursors; notes-only param fix; hidden fields dropped (safer than "hidden").
Task A7-10: complete
Task A7-11: complete
Task A7-13+14+15: dispatched
Task A7-13..15: implementer a4dcaae43531a9865 (snapshot pre-A7-13)
## TELEPHONY plan written: docs/phase-a/t-telephony.md (T1..T18; migrations 0164, 0165). Planner choices accepted: Plivo team number rings whole team (≤10); new call-update URL stops old one immediately.
OWNER SUMMARY carries: Caddy redeploy needed for agent panel frame; ANSWER-style statuses now map (outcome automations fire); popups no longer to oldest user.
Task T1+T2: dispatched (parallel with A7-13..15; no overlap; migration 0164 the only one in flight)
Recreated brief.sh (had gone missing); T briefs extracted. T1+T2 implementer a9865a19b2b2aa1f2 notified.
Task A7-13..15: DONE (suite 312/3726; lint; activity-history-smoke 16 x2, record-feed 66, schema 10, system-activity 27, prefill 13). Review (controller inline) Spec ✅ Quality Approved. Browser check carried.
Task A7-13: complete
Task A7-14: complete
Task A7-15: complete
## Section A7 COMPLETE. PHASE A plan tasks all complete. Remaining: telephony T1..T18, final whole-branch review, final gate, browser checks.
## FINAL REVIEW (phase A, excluding telephony rework) dispatched: 4 opus reviewers in parallel — security a9959b0dcf6600b34 · data/automations a6a61bb19cdb0e220 · messaging/phone ab27413196dfbac24 · UI/prefill/history ab27413196dfbac24→a348e8907149f2a12. Reports → final-review/*.md. Telephony T1+T2 running (a9865a19b2b2aa1f2).
constraints.md had also gone missing (with brief.sh) — recreated with current facts (migrations 0148–0164 applied, baseline ~314/3736, demo-seed central, no live data, client safety, safeOutboundFetch).
Task T1+T2: DONE_WITH_CONCERNS (suite 314/3736; lint; 0164 applied; plivo, call-queue-access, prefill, my-call-campaigns pass). Review (controller inline) Spec ✅ Quality Approved — pure move with re-exports; two test path updates.
voice-bot-calls-smoke failed at night: A4-8 quiet hours (default on 21:00–09:00) correctly hold voice-bot dispatch; controller fixed the smoke fixture (callingQuietHours disabled for its tenant) → 46 checks pass. Not a product bug.
Task T1: complete
Task T2: complete
Task T3+T4: dispatched
Task T3+T4: implementer ad8dbb2e720715640 (snapshot pre-T3)
All 5 agents hit the usage limit (4 opus reviewers in parallel). Resumed in waves: wave 1 = T3+T4, security review, data review; wave 2 (after) = messaging/phone review (ab27413196dfbac24), UI review (a348e8907149f2a12). Lesson: max ~3 concurrent heavy agents.
FINAL REVIEW data/automations: 0 C / 4 I / 7 M (final-review/data-automations.md). I1 lead lock vs side-connection steps (30 s hang, lost list adds/cases); I2 backlog not cut on long-suspension reactivation; I3 journey refresh + overdue-task sweeps ignore suspension; I4 score: saves reset to rule score (automation score step undone) + form leads score 0 → owner question. Wave 2: messaging review resumed.
Task T3+T4: DONE (suite 316/3768; lint; secrets-at-rest, plivo, call-queue-access, prefill, voice-bot-calls). Review (controller inline) Spec ✅ Quality Approved — callerId tokens use workspace display format (brief test); team numbers unique.
Task T3: complete
Task T4: complete
FINAL REVIEW security: 0 C / 2 I / 9 M (final-review/security.md): I1 partner roles pass supervisor gates (call recordings etc.) + 2 SQL lookups; I2 marketplace app auth ignores suspension.
FINAL REVIEW messaging/phone: 0 C / 8 I / 17 M (final-review/messaging-phone.md): I-1 email bodies HTML-escaped but sent text/plain; I-2 quiet hours → campaign members marked DO_NOT_CALL; I-3 provider STOP/complaint/bounce don't suppress (pre-existing, compliance); I-4 unsubscribe only per record; I-5 partner can export all partners' cycle finance; I-6 CSV headers unquoted; I-7 phone equals/contains raw vs E.164; I-8 subscription default DASHED (→ T16).
OWNER: lead score → Rules only (remove "Change lead score" step; form leads compute rule score).
Controller: removed stray untracked tests/click-to-call.test.ts-E (sed -E backup copy).
FIX PLAN: FixA (automations/suspension/scoring: data I1–I4, M3, M5, streak+phone minor) now; FixB (security I1/I2/M9, messaging I-1..I-7, WebhookSubscription.secret + per-connector token sealing) after UI review; I-8 in T16.
Running: UI review (resumed a348e8907149f2a12) · T5 a31d3cf0c9cdc8fa0 · FixA a9036250c6c012a40
FINAL REVIEW UI/prefill/history: 0 C / 2 I / 10 M (final-review/ui-prefill-history.md): I1 form pattern check lets catastrophic patterns through ((a|aa){30} 52 s) — server-wide DoS from a public submit (treat as top priority); I2 record feed API skips the Activities module permission.
FIX PLAN updated: FixB (now) = security I1/I2/M9 (+M5 utm cap, M6 provider-webhook rate limit/body cap), messaging I-1..I-6, seal WebhookSubscription.secret + per-connector webhookToken (+ backfill). FixC (after a slot frees) = UI I1 (pattern safety: strict refuse + input cap), I2 (feed module gate), M1, M2, M3, M4, M6, M7, M10 + messaging I-7 (phone equals/contains normalisation; touches automation condition eval → after FixA). I-8 → T16.
FixB dispatched a8e5b485ad4d93301. Running: T5, FixA, FixB. FixC queued.
FixB: DONE_WITH_CONCERNS (suite 322/3830; lint; 11 smokes). Review (controller inline) Spec ✅ Quality Approved — partner supervisor gates, marketplace suspension, sealSecret fix, provider webhook rate limit/cap, sealed WebhookSubscription.secret + connector token (+backfill), I-1 template body, I-2 release claim, I-3 suppress on STOP/complaint/hard bounce, I-4 address suppression, I-5 partners refused for cycle finance, I-6 CSV headers.
FixD (after FixA): security M5 utm cap (forms-postgres.ts:694,:921); messaging I-1 rest (marketing-communications.ts:576, automations-postgres.ts:929,:947 → "none"; tests/automation-phone-tokens.test.ts:83); messaging I-7 phone equals/contains normalisation (automation conditions + distribution + reports).
FixC dispatched now (UI I1 pattern safety, I2 feed gate, M1, M2, M3, M4, M6, M7, M10).
FixA: DONE_WITH_CONCERNS (suite 3826/3829, 3 load timeouts pass on re-run; lint; 9 smokes). Review (controller inline) Spec ✅ Quality Approved — FOR NO KEY UPDATE + list step on run client; create_case deferred to after commit; call_app_action stays separate by design; I2 backlog cut; I3 sweeps + central guard; I4 rules only (step removed, saved steps fail clearly, audit lists them); M3, M5 fixed; invalid-phone recipients skipped (not streak).
Ruling: accept invalid-phone recipients being skipped and not auto-retried after a phone fix — a stuck campaign was worse; manual resend is a later feature — cost: owner relaunches/resends those people by hand.
FixD += rescore on automation field updates and form UPDATE path (rules only must hold everywhere).
Running: T5 a31d3cf0c9cdc8fa0 · FixC a51f6bebe51159fc5 · FixD abe02be9fc9715970
Task T5: DONE (suite 322/3830; lint; plivo 17, call-queue-access 12, prefill 13, voice-bot-calls 46). Review (controller inline) Spec ✅ Quality Approved — custom calls need provider kind "custom" (no live data); transport seam in telephony-transport.ts; userIdForAgentKey for T6/T8.
Task T5: complete
Task T6+T7: dispatched
Task T6+T7: implementer ab2790076fdb5603b (snapshot pre-T6). Running: FixC, FixD, T6+T7.
FixD: DONE_WITH_CONCERNS (suite 3866/3867, 1 forms pattern test mid-edit by FixC, passed on re-run; lint; smokes). Review (controller inline) Spec ✅ Quality Approved — email bodies "none" escape everywhere; utm capped; phone equals/contains input normalised (automation, distribution, reports); rescore after automation updates and form UPDATE. Minor parked: no dedicated tests for campaign body escape and distribution/report phone normalisation.
Final-review fix batches A, B, D complete; C running.
Task T16: dispatched (parallel; independent of T6/T7)
Task T16: implementer a029191ff4cd80feb. Running: FixC, T6+T7, T16.
FixC: DONE (suite 325/3867; lint; record-feed 66, activity-history 16, form-save 9, form-drafts 20, prefill 13). Review (controller inline) Spec ✅ Quality Approved — strict pattern check + 256-char input cap + 200-char pattern cap; feed gated by Activities module; history keeps paging; workspace phone format in feed/history; stale requests aborted; stable keys; contextual phone field + required marker; case dialog reset + no review-phone prefill; demo audit counts outbox/backlog.
Ruling: accept the strict pattern check refusing some safe fixed-length groups like (\d{3}-){2}\d{4} — safety over convenience; users write \d{3}-\d{3}-\d{4} — cost: a clear refusal message on save.
## FINAL REVIEW FIXES COMPLETE (A, B, C, D). Parked minors listed in the four final-review reports + ledger.
Task T6+T7: DONE (suite 327/3926; lint; 5 smokes). Review (controller inline) Spec ✅ Quality Approved — signed endpoint keeps CRM-native status words as sent; others go through mapping.
Task T6: complete
Task T7: complete
T16 hit the WEEKLY limit (resets Dec 12 18:30 IST) — resume after.
demo-seed-smoke: one failing run during parallel T6 work, next run 55/55 — treat as interference flake.
DISCOVERED (2026-12-12): another workstream "Communications phase 0" (docs/communications-phase-0/, AGENTS.md section) changed the tree: migrations 0165–0167, api keys, SCIM, auth/password, module switches, worker, scripts/lib/*. OWNER: "That session is finished/stale" → treat its changes as part of the tree.
Ruling: telephony T10 migration renumbered 0165 → 0168 (plan doc + T10 brief updated).
Running: T16 (resumed a029191ff4cd80feb) · T8+T9 adde78b78bd1859b4 (snapshot pre-T8 not taken — review by reported file list)
OWNER (2026-12-12): create a handoff + prompt so another agent can pick up; keep it updated as work proceeds.
Created docs/phase-a/HANDOFF.md (state, rules, decisions, deploy checklist, open items, ready prompt) + docs/phase-a/work-log/ (LEDGER.md copy of this ledger, CONSTRAINTS.md, PARALLEL-RULES.md, final-review/*, reports/*, telephony research, brief/snap/pkg scripts with WORK env var). AGENTS.md got a short pointer section. snap.sh + pkg.sh had also vanished from the scratchpad — recreated.
From now on: after every task, append here AND sync to docs/phase-a/work-log/LEDGER.md, update HANDOFF §3.
Task T8+T9: DONE (suite 345/4128 — includes Communications P0 tests now in tree; lint; plivo 17, call-queue-access 12, prefill 13, voice-bot-calls 46). Review (controller inline) Spec ✅ Quality Approved — one-line type fix in voice-bot-calls.ts (PlivoInboundRoute literal). Browser check owed (popup 390 px light/dark).
Task T8: complete
Task T9: complete
Owner is preparing to hand both workstreams (Communications priority + this) to a new agent: no new tasks started; only T16 still running.
Task T16: DONE_WITH_CONCERNS (64 brief tests; suite 4128/4128; lint; automation-engine, step-handlers, module-switches, system-activity). Review (controller inline) Spec ✅ Quality Approved — minimal src/components/common/sample-payload.tsx created (T13 should reuse/extend it); /api/automations added to automations module prefixes; subscription update fallback also E164; four repository column constants exported for sample keys.
Task T16: complete
ALL AGENTS IDLE (2026-12-12). Safe point for the owner to hand over to a new agent (Communications priority). Next telephony task: T10 (migration 0168 — check `ls migrations | tail -3` first).
OWNER (2026-12-12): continue; keep the next-agent prompt in a file and update it; do as many tasks as possible without issues.
Created docs/phase-a/NEXT_AGENT_PROMPT.md (A: both streams, Communications priority; B: this stream only).
PAR-T: T10 (0168) ‖ T11 (agent panel) ‖ T17 (docs) — disjoint files; T12–T15 sequential afterwards.
Running: T10 a6d9451d884d003f6 · T11 ace4904dda005c005 · T17 a91d90f6647ccb131 (reports now written straight to docs/phase-a/work-log/reports/)
OWNER asked for instructions for other phases → HANDOFF §6a (phases B–G: scope, decisions made, decisions to ask, overlaps with Communications, how to run) + NEXT_AGENT_PROMPT.md prompt C (start the next phase, plan-first).
Task T17: DONE_WITH_CONCERNS (keyword test + eslint + tsc). Review (controller inline) Spec ✅ Quality Approved — docs written from real code; exotel/twilio keywords removed.
CARRY: fill TELEPHONY_CUSTOM_CONNECTOR.md §7 (after T10), §8 (after T11), §10 (after T15), reconcile screen labels after T12–T15, and check the §6 hand-written samples against T13's generated ones.
Task T17: complete
OWNER asked "what needs to be completed for immediate go live" → answered (finish/contain telephony, final gate, browser checks, deploy steps, phase B essentials, phase C minimums); added HANDOFF §6b "Go-live minimum".
Task T12: dispatched (parallel with T10, T11; disjoint)
Task T12: implementer ae74bc42380cb8b43 (snapshot pre-T12). Running: T10, T11, T12.
Task T10: DONE (migration 0168 applied; suite 348/4169; lint; 7 smokes). Review (controller inline) Spec ✅ Quality Approved. Minor: no admin notification on final push failure (subscription path has one) — parked. CARRY: fill TELEPHONY_CUSTOM_CONNECTOR.md §7.
Task T10: complete
OWNER: run extra work in parallel → "Worker PDF export fix" + "Open bugs to verify/fix" (marketplace audit FK, lock-order M2, history linked-record names M5, dead code).
Running (4): T11 ace4904dda005c005 · T12 ae74bc42380cb8b43 · FIX-worker-pdf a57ceeaab14a8ebc9 · FIX-open-bugs a9d8af09e1605fb1a
Task T11: DONE (22 tests; suite 350/4195; lint; build; prefill + plivo). Review (controller inline, frame route read) Spec ✅ Quality Approved — frame URL only from the signed-in user's saved workspace settings, never the query string; inert page with strict CSP when off/unsafe; dock height 100dvh-10rem. DEPLOY: Caddy redeploy needed before the panel loads in production; mic in nested frame untested (browser check). CARRY: fill guide §8.
Task T11: complete
Split rule: T13/T14/T15 = server part (now) + screen part (after T12). T12 asked to put each tab in its own file with placeholders + all draft fields, so T13-UI, T14, T15-UI can run in parallel afterwards.
T13+T15 server parts dispatched: abb18fe126f26fcda. Running (4): T12, FIX-worker-pdf, FIX-open-bugs, T13/T15-server.
Task T12: DONE (23 tests incl. draft → real validator round-trip; suite 353/4229; lint; plivo + prefill). Review (controller inline) Spec ✅ Quality Approved — tab files + tab-props.ts contract; CustomRequestSlot in provider-card.tsx. Re-home: signed-secret block + rotate → T13 (Call updates); "Agent popup API" URL → T14 (popup); click-to-call test accordion → T15 (Test). ui-integrations-settings-smoke.cjs selectors updated (browser, not run).
Task T12: complete
T14 dispatched now (no server dependency). T13-UI and T15-UI wait for the T13/T15 server parts.
FIX-open-bugs: DONE (suite 351/4203; lint; record-feed, activity-history, app-signing-rotation, new app-actor-audit 7, lead-list-scope, automation-engine). Review (controller inline) Spec ✅ Quality Approved.
- App actor: VERIFIED real (AUDIT_ACTOR_SCOPE_INVALID on app lead create) → app acts as install owner (else oldest user) with changeSource APP and app id in audit metadata.
- M2 fixed (distributeRecord takes record lock before rule lock). M5 fixed (hidden linked records shown as "a lead you can't open", no link). Dead code lead-quick-view.tsx deleted (plain rm); contextualRecordDefaults kept (global-search uses it).
Ruling: accept app writes attributed to the install owner/oldest user as the DB actor, because AuditLog.userId must be a user; the visible source is APP with the app id — cost: a user name appears as the technical actor on app writes.
Killed a record-feed-smoke hung for ~3 days (since the 2026-12-09 parallel runs).
Task T13+T15 server: DONE (26 tests; suite 4228/4229, 1 export-formats load flake passes alone; lint; plivo, call-queue-access, prefill). Review (controller inline) Spec ✅ Quality Approved — prepareTelephonySettings shared with save; preview hides all header values; test call rate-limited 5/min/user + audited (last 4 digits); dotted field paths skip form/GET samples.
Ruling: simulate-update is read-only (prediction only); the Test tab omits the plan's "Also record this as a call" option — safer, matches the owner instruction that simulation writes nothing — cost: admins make a real test call to see a real row.
CARRY to T17 guide: §6 hand-written samples differ from generated ones (numbers, field names, signed curl -hex/$WEBHOOK_SECRET/lower-case headers) — align the doc with the generator.
T13-UI + T15-UI dispatched (parallel with T14 and FIX-worker-pdf).
Running (4): FIX-worker-pdf a57ceeaab14a8ebc9 · T14 aa01862dfa0d671aa · T13-UI a14a8cdda66be5537 · T15-UI ae99e866ef21b6c0d
FIX-worker-pdf: DONE_WITH_CONCERNS. report-pdf.tsx + invoice-pdf.tsx load @react-pdf/renderer through a lazy native import() (tsx compiled the static import to require() → ERR_PACKAGE_PATH_NOT_EXPORTED); scripts/demo/partners.ts hyphenate shim removed. Review (controller inline) Spec ✅ Quality Approved. Coordinator verified: demo-seed-smoke 55/55 (partner invoice PDF without the shim); tests/change-history-record-scope 2/2 (earlier failure was mid-edit).
DEPLOY/GATE NOTE: `npm run build` hit OOM at the default heap while other agents loaded the machine; passed with NODE_OPTIONS=--max-old-space-size=8192. Dockerfile and deploy/vps/*.yml set no NODE_OPTIONS → re-check the build on a quiet machine in the final gate; if it still OOMs, add the heap setting to the Docker build stage.
Task FIX-worker-pdf: complete
Running (3): T14 aa01862dfa0d671aa · T13-UI a14a8cdda66be5537 · T15-UI ae99e866ef21b6c0d
FIX-open-bugs agent kept re-sending its report from an idle monitor → stopped (work already recorded above).
T17-carries (guide §6 samples aligned, §7 outcome push, §8 agent panel; docs-only, disjoint) dispatched: a697192a6bae13c8f (sonnet). §10 Test tab + screen labels wait for the screen tasks.
Running (4): T14 aa01862dfa0d671aa · T13-UI a14a8cdda66be5537 · T15-UI ae99e866ef21b6c0d · T17-carries a697192a6bae13c8f
T17-carries part 1: DONE_WITH_CONCERNS. Review (controller inline, spot-checked against telephony-disposition-push.ts: 15 s timeout, 2 KB read/500 chars kept, 5 tries 1/5/30/120 min, unsafe/missing outcome fail at once, no alert) Spec ✅ Quality Approved. §6 now copies the real generator output; §7 and §8 written from code; "Coming" wording removed from §1, Teams table and troubleshooting.
Ruling: the guide documents the code's popup order (agent id → team number → lead owner → queue team → admins) rather than the brief's shorthand "owner, else queue team" — the code is a superset that matches the owner's decision — cost: none.
CARRY to T17 part 2 (after the screens land): §5 signed curl → `-hex`/$WEBHOOK_SECRET/lower-case headers like §6; rewrite §10 Test tab (still has "Coming … (T15) TODO"); check the outcome-push switch label; reconcile all screen labels with the new tabs.
Task T17-carries part 1: complete
Running (3): T14 aa01862dfa0d671aa · T13-UI a14a8cdda66be5537 · T15-UI ae99e866ef21b6c0d
Task T15-UI: DONE (13 tests; tsc, eslint, lint:crm, plivo 17; full vitest one phone-system-ui failure from parallel T13 edits, passes on re-run). Review (controller inline: test-tab.tsx + test-tab-helpers.ts) Spec ✅ Quality Approved — test call disabled with unsaved changes, confirm dialog ("Place a real test call?"), body `confirm: true`, block reasons explained, 429/403 messages; preview sends the draft; simulator sends only the three maps and is read-only; "Add a mapping" never duplicates a word.
CARRY (cleanup after T13-UI/T14 land, since use-integrations-settings.tsx may be in their scope): remove dead testCall state + handleTestClickToCall from use-integrations-settings.tsx.
Task T15-UI: complete
Running (2): T14 aa01862dfa0d671aa · T13-UI a14a8cdda66be5537
Task T18: dispatched now (server parts all done; new script file only, disjoint from the screen tasks): a8819ba3ab5ebd2d4 (opus). Told: verify names against code; product bug → report, don't fix.
Running (3): T14 aa01862dfa0d671aa · T13-UI a14a8cdda66be5537 · T18 a8819ba3ab5ebd2d4
Task T13-UI: DONE_WITH_CONCERNS (15 new tests; tsc, eslint, lint:crm, plivo; full vitest 4279 with one phone-system-ui failure fixed by keeping a data-slot wrapper). Coordinator re-ran: the 4 phone-system/draft test files 51/51 and tsc clean. Review (controller inline) Spec ✅ Quality Approved — Call updates tab + custom request editor in CustomRequestSlot (now { draft, onChange }); headers editor masks saved values, reveals only values typed this session; mapping editors split into their own files.
Ruling: accept the admin settings GET returning header values and the current signing secret in clear (telephonyConfigForAdmin; admin-only, needed to paste into the provider/edit); the screen masks them — cost: an admin's browser holds those values; the telephony review weighs write-only headers as hardening.
CARRY (cleanup batch after T14): Recent calls table in section-phone-system.tsx → "Outcome sent / not sent" badge (metadata.dispositionPush) and "Unmapped status" text; plus remove the dead testCall/handleTestClickToCall from use-integrations-settings.tsx.
Task T13-UI: complete
Running (2): T14 aa01862dfa0d671aa · T18 a8819ba3ab5ebd2d4
Task T14: DONE_WITH_CONCERNS (18 tests; tsc, eslint, lint:crm, full vitest 356/4279, plivo 17). Review (controller inline: panel-teams-helpers.ts) Spec ✅ Quality Approved — https-only addresses, panel size check, team rows need their own numbers (no number on two teams / no clash with the workspace inbound number), "Caller lookup address" kept read-only with Copy.
Ruling: the agent panel switch stays local (off clears agentPanelUrl) rather than adding an agentPanelEnabled draft field — the server already reads "on" as "has a URL" — cost: switching off then saving forgets the URL.
CARRY (cleanup batch): extend validateTelephonyDraft with the panel/popup/team checks so Save is blocked on the client too.
Task T14: complete
Cleanup + T17 part 2 dispatched: a2432f43a97cf67d4 (opus) — dead testCall code, Recent calls outcome/unmapped badges, validateTelephonyDraft extended, guide §10 + §5 curl + labels. Disjoint from T18.
Running (2): T18 a8819ba3ab5ebd2d4 · cleanup-guide2 a2432f43a97cf67d4
Task T18: DONE (26 checks ×2; plivo 17, voice-bot-calls 46, call-queue-access 12, secrets-at-rest 20; tsc, eslint, lint:crm; vitest 356/4279). Coordinator re-ran the smoke: 26 checks passed. Review (controller inline) Spec ✅ Quality Approved. No product bugs found.
Ruling: the smoke stubs DNS (node:dns/promises.lookup) for *.smoke.example only, pointing at a public address and restored in finally — the real save-time SSRF check still runs and no internet is needed — cost: none outside the script.
Task T18: complete
Running (1): cleanup-guide2 a2432f43a97cf67d4. Next: final telephony review (independent, opus) after cleanup lands.
Task cleanup-guide2 (T17 carries part 2): DONE_WITH_CONCERNS (suite 357/4289 first run; tsc; eslint 7 files; lint:crm; plivo 17; demo-seed not run). Dead testCall code removed; RecentCallsCard with outcome/unmapped notes; validateTelephonyDraft extended; guide §5/§10/labels done. Bug fixed: DEFAULT_DISPOSITION_TEMPLATE used non-existent {{disposition}} → now equals the server body.
Task T17: carries complete
CARRY to the telephony review: test-call result shows raw header values (only apiKey masked); panel switch on + empty URL not blocked on Save; hidden team rows validated; import cycle telephony-draft ↔ panel-teams-helpers; "Recent calls" copy.
DOC AUDIT (2026-12-12, new agent): ledger/HANDOFF had not recorded cleanup-guide2 — fixed. `npm run db:check-migrations` (read-only) on local dev: 169 files all applied, incl. 0165–0167 (Communications) and 0168 — the Communications handoff said 0165–0167 were not applied to normal dev; corrected there too. Next: final telephony review (secondary to Communications).
OWNER (2026-12-12): Communications follows spec order; go-live WAITS for the new Communications module (not existing SMTP/connector messaging alone). Recorded in HANDOFF §6b.
OWNER (2026-12-12): launch line = Communications P0–P3; WhatsApp P4–P5 after launch.
COMMS (2026-12-12): Communications P0-29 / B15 done in the shared tree (API-key create/edit/revoke: api-key-input.ts, api-key-rotation-context.ts, api-keys-postgres.ts, key routes, api-keys page expiry picker, 2 new + 2 updated key tests; harness fix in scripts/lib/communication-worker-check.ts). No telephony files touched, no migration. Full suite now 359 files / 4,330 tests (Node 24).
COMMS (2026-12-12): Communications P0-30 / B16-B17 in the shared tree. Touched shared files: cases-postgres.ts (Case.createdBy/CaseComment.authorId null for system work; case audit fallback user), files-postgres.ts (FileObject.createdBy), case-inbound-postgres.ts, case-survey-postgres.ts, marketing-communications.ts (campaign save atomic/tenant-guarded), communications.ts, http.ts (4 error mappings), marketing campaigns POST route; new system-actor.ts. FOUND: inbound email-to-case was failing on Case_createdBy_fkey (production-broken) — now fixed. No telephony files, no migration. Suite 360 files / 4,344 tests. Smokes campaign-drafts, case-points-fixes, contextual-prefill, snippet-expansion, system-activity, template-approval, usage-limits pass on a disposable DB.
COMMS (2026-12-12): Communications P0-31 / B18-B19 in the shared tree: automations-postgres.ts (system-started runs act as the automation's author via resolveAutomationActor; add_opportunity now sets a stage — it failed for EVERY run before: null stageId into NOT NULL). Suite 360 files / 4,346 tests.
CARRY to phase A final gate: scripts/form-submit-side-effects-smoke.ts fails at createAutomationForTenant's audit (writeAuditRow FORBIDDEN) because its admin fixture is { isPlatformAdmin: true } with no PlatformAdmin row — fix the fixture (insert a PlatformAdmin row or drop the flag). Pre-existing, not caused by B18.
INCIDENT (2026-12-12, Comms agent): one mis-built smoke environment (zsh did not word-split an env string) made db-migrate-local.js connect to the normal local dev DB; only no-op steps ran (all 169 migrations skipped, no repair, phone normalization already done) and it failed at its first grant. Verified with read-only db:check-migrations: 169 applied, unmodified.
COMMS (2026-12-12): Communications P0-32 / B20 in the shared tree: voice-bot-knowledge.ts (passages written in the source's tenant scope with bot/source locks; overlapping runs used to double passages; restricted mode always failed). Suite 360 / 4,346.
CARRY to phase A final gate: scripts/voice-bot-knowledge-smoke.ts fails at 'an unknown site is reported as not found' — assertSafeOutboundUrl reports DNS failures as 'This destination is not allowed', so addWebsite's includes("resolved") mapping never yields VOICE_BOT_KNOWLEDGE_URL_NOT_FOUND. Pre-existing (A6 guard wording vs voice-bot mapping); decide whether to fix the mapping or the assertion. The smoke's website/document/catalog sections are unverified until then.
OWNER (2026-12-12, Comms Group 2): crm_app moves off superuser/BYPASSRLS in its own hardening release BEFORE customer go-live, after backups + tested restore (phase B). Recorded in HANDOFF §6b.
COMMS (2026-12-12): P0-34 Group 2 pieces in the shared tree: src/lib/server/comm-service-signature.ts (not mounted), tests/comm-service-signature.test.ts, scripts/lib/comm-service-role-check.ts (harness). Suite 361 files / 4,367 tests. Communications now waits on owner inputs (storage/backup provider etc.), so this stream (telephony review, final gate) may proceed.
OWNER (2026-12-12): storage/backup provider = AWS S3, Mumbai (ap-south-1), same account as SES; separate buckets/keys for backups vs app files. Recorded in HANDOFF §6a phase B and the Communications handoff.
COMMS (2026-12-12): P0-36 S3 private storage driver: new dependency @aws-sdk/client-s3 3.1179.0 (owner ran the safe npm ci), src/lib/storage/s3-storage.ts, file-storage.ts (S3 branches + shared stream spool), connector-health.ts, env examples, tests. Suite 362 files / 4,389 tests.
Task telephony-review: DONE — independent reviewer (opus) report docs/phase-a/work-log/final-review/telephony-review.md: 0 Critical, 3 Important (TR-I1 Enabled switch ignored by custom click-to-call; TR-I2 inbound popup notification copies record details to all recipients regardless of access; TR-I3 call-logs and agent-popup routes ignore record access), 16 Minor. Fix round next.
Task telephony-fix-round (coordinator, 2026-12-13): the review's Important findings fixed and verified against code first.
- TR-I1: custom click-to-call now blocked with TELEPHONY_NOT_ACTIVE when Enabled is off (same rule as Plivo; the attempt is logged "blocked"; dry-run preview still works); rep toast and Test-tab wording added.
- TR-I2: the inbound popup notification is built per recipient through scopeInboundCallerContext (inbound-caller-context.ts): leads via getLeadForTenant (record scope + field masking), opportunities via applyRecordScopeClause + field masking, activities/calls only for visible records, partner profiles admins only; recipients from another tenant skipped.
- TR-I3: GET call-logs gated by hasIntegrationsAccess (its only caller is the admin screen); agent-popup lead lookup record-scoped, recent calls limited to unlinked/visible records (response shape unchanged).
- Also TR-M8 (malformed setting id → uniform NOT_FOUND, no DB lookup) and TR-M9 (aliases swapped to placeholders before a single merge, so merged values like asha@phonepe.com are never rewritten).
- Tests: telephony-request (+3), telephony-call-updates (+1), click-to-call-custom (+2), inbound-caller-context (+2), telephony-webhook (+2), new telephony-access-routes (3). Older fixtures given isActive:true (real rows always carry it).
Ruling: a switched-off connector also refuses the Test tab's real test call (preview still works) — same as Plivo already did — cost: an admin must enable before a real test call.
Ruling: per-recipient popup scoping loads each recipient (getCurrentUserById) and reads their leads with the normal lead read — up to 25 recipients × 5 leads on an inbound call — accepted for correctness — cost: a little popup latency on very large teams.
CARRIES DONE: form-submit-side-effects-smoke admin fixture → a real tenant admin (15 checks pass); voice-bot-knowledge: UnsafeDestinationError gains reason UNRESOLVED/REFUSED (message unchanged), addWebsite maps UNRESOLVED → URL_NOT_FOUND (smoke 44 checks pass, website/document sections now run). Both smokes run on a disposable migrated DB.
Running in parallel (background agents): telephony Minors (M3, M5, M6, M10, M11, M12), S3 local→S3 copy tool (Comms group 5), phase B plan draft (docs only).
Also fixed by the coordinator: TR-M1 (every request returned by buildClickToCallPayloadForTenant now masks configured header values, matching the Test tab preview and the guide; the dialler still gets real values; header CR/LF stripping test moved to telephony-request.test.ts) and TR-M13 (Plivo calls from an opportunity are logged with its lead; test added). Parked Minors now: M2 (settings GET returns header values/secret to admins — accepted by the T13-UI ruling), M4 (UX only), M7 (correlation; guide already advises echoing {{call.id}}), M14 (signed endpoint trusts body leadId — pre-existing, tenant-signed), M15 (guide wording — after the Minors agent lands), M16 (extra smoke coverage).
Task FIX-telephony-minors: DONE (implementer agent; report reports/FIX-telephony-minors-report.md). Coordinator review inline: M3 agentPanelEnabled draft field (Save refuses switch-on-no-URL; not sent to server), M5 cycle removed, M6 copy, M10 team panel URL works alone, M11 Caddyfile excludes the frame path from @crmPages (verify with curl after Caddy reload), M12 outcome push cancelled MODULE_OFF and enqueue failure logged/shown. Spec ✅ Quality Approved. Coordinator added the one log line it flagged in dispositions.ts (TELEPHONY_DISPOSITION_PUSH_SKIPPED).
Fix-round gate corrections: call-update route tests now use a UUID setting id (M8 makes non-UUID ids NOT_FOUND); scopeInboundCallerContext asserts the TELEPHONY module (module-gate source contract); nested vi.hoisted moved to top level.
TELEPHONY REVIEW + FIX ROUND COMPLETE (2026-12-13).
Whole-tree gate after all code agents finished: full vitest 365 files / 4,455 tests; tsc; lint:crm; lockfile:check; env:check. Disposable-DB smokes: telephony-custom-connector 26, plivo 17, call-queue-access 12, voice-bot-calls 46, form-submit-side-effects 15, voice-bot-knowledge 44; Comms harness focused 0 / expanded 0 / historical B07-only 2. NOT the final full gate: the remaining smokes (one at a time, demo-seed last) and `npm run build` are still to run.
Phase B plan draft: running (docs only).
Phase B plan draft DONE (planner agent, docs only): docs/PHASE_B_PLAN.md + docs/phase-b/b1–b4, HANDOFF, LEDGER. 29 tasks, 11 decisions D1–D11. Coordinator spot-checked two claims (CRM image pg_dump v15; ml-service reads DIRECT_DATABASE_URL first): both true. Linked in HANDOFF §6a and the Communications handoff (group 6 = B1). Not approved; decisions to be asked one at a time.
Final gate run 1: 77/88 .ts smokes pass. 10 failed on missing dev-seed fixtures (admintest@test.com, an active platform admin) in the disposable DB; voice-bot-triggers failed because it ran at 01:11 IST, inside default calling quiet hours (the smoke now pins callingQuietHours off). The build failed only because the gate script's rsync `--exclude storage` also dropped src/lib/storage (script bug). Rerun with the fixtures seeded and the anchored exclude: running.
FINAL FULL GATE (2026-12-13, coordinator) — PASSED with fixture notes.
- Unit/type/lint (whole tree, all agents finished): vitest 365 files / 4,455 tests; tsc; lint:crm; lockfile:check; env:check.
- All 88 scripts/*-smoke.ts, one at a time on a disposable migrated PG16 DB (all URLs pinned and asserted, Redis cleared), demo-seed last: 77 passed first run; 11 needed fixtures a dev DB normally has, then passed — the seed admin admintest@test.com (duplicate-rules), an active PlatformAdmin (module-lifecycle 30, module-switches 24, tenant-provisioning 22), a lead in the seed tenant (six application smokes: document 53, eligibility-gate 36, eligibility 26, phase-one 15, reminder 53, workflow 37); voice-bot-triggers (31) failed only because it ran at 01:11 IST inside default calling quiet hours — the smoke now pins callingQuietHours off (scripts/voice-bot-triggers-smoke.ts).
- `npm run build` (NODE_OPTIONS=--max-old-space-size=8192, in a temp source copy so the checkout's .next was untouched): passed. First attempt failed only because the gate script's rsync `--exclude storage` also dropped src/lib/storage (script bug; anchored exclude fixed it).
- NOT run: the 51 ui-*.cjs browser smokes and api-regression-smoke.js (need a running app + browser) — covered by the owner's browser checks.
Ruling: the gate's fixture seeding (seed admin, platform admin, one lead) mirrors what a developer DB has and does not change product code — cost: smokes still assume that data; documenting it in HANDOFF §2.
Communications P1 plan draft DONE (planner agent, docs only): docs/communications-p1/ (P1_PLAN + p1-1..p1-5 + HANDOFF/LEDGER), 13 work packages, decisions Q1–Q8, inputs I1–I6. Linked in the Communications handoff. Phase B decisions D1–D11 all answered by the owner (see docs/phase-b/LEDGER.md).
Default-heap `npm run build` on a quiet machine: PASSED (no NODE_OPTIONS needed in the Dockerfile).
OWNER SUMMARY written: docs/phase-a/OWNER_SUMMARY.md. PHASE A + DEMO + TELEPHONY COMPLETE LOCALLY (uncommitted, not deployed). Next: owner's "start phase B"; Communications P0 waits on owner inputs.
OWNER (2026-12-13): committed c606f5e, pushed, and deployed to the VPS following the coordinator's steps; reports the deploy went fine. Owed: browser checks, platform-admin 2FA enrolment, the CI result for c606f5e.
CI on c606f5e (owner report 2026-12-13): two failures, both reproduced locally and fixed (not yet pushed).
- gitleaks (whole history) found 5 generic-api-key hits, all false positives in c606f5e: an example Idempotency-Key in docs/CRM_CREATE_API.md (same as the existing entry, moved to line 95), B14 contract prose, the public RFC 6238 TOTP test key in the A1 plan and in tests/mfa-replay.test.ts, and a made-up fixture secret in scripts/lib/voice-knowledge-check.ts. Added the 5 fingerprints to .gitleaksignore with a review note; a local `gitleaks git` with the repo config now exits 0. Uncommitted files: G5 contract prose marked inline `gitleaks:allow`; two fixture tokens in the in-progress scripts/lib/platform-audit-check.ts get inline markers after B21 finishes.
- Database smokes application-document, -reminder and -workflow failed. Reproduced with CI's exact setup (crm_app DATABASE_URL, Redis, ci-seed with 200 demo leads): every application smoke took the FIRST lead of the tenant, which in demo data belongs to another user, so the "own records only" restricted user correctly got 404 instead of the expected 403. Fixed all six application smokes to use a lead owned by admintest@test.com, or create a temporary owned lead and delete it in finally (a developer's own data is never changed). CI-like rerun: all pass.
Ruling: fix the smokes, not the product — a restricted user getting "not found" for a record they can't open is correct (no existence leak) — cost: none.
Docker Compose on the VPS is v5.3.1 (≥ 2.24 needed by the backup service's env_file syntax): OK.
MCube integration document (2026-12-13, owner request): written in Claude Docs ("MCube ↔ Unnatify CRM call integration API"): click-to-call, call updates with 16 scenarios and recording rules, status/field mapping, outcome push, inbound routing lookup, errors/limits, Postman curls. Every claim checked against the code (agentId phone match needs the country code; RECORDING_AVAILABLE fires only with the first final status).
B21 verification by the coordinator: tsc, full vitest 372 files / 4,524 tests; CI-like DB job on a disposable PG16 + Redis exactly as .github/workflows/ci.yml (setup, migrate, check-migrations, ci-seed, Comms isolation --check-notification-ids = 0, all 89 smokes): ALL PASS. Not run: production build, api-regression (need a running app).
Task T19 inbound routing lookup (sticky agent): DONE (coordinator).
- Owner decision 2026-12-13: when the caller is a lead, answer that lead's owner only; ignore availability and calls in progress (the dialler handles busy/no answer); no lead → a plain "not found" answer, no team/queue fallback.
- GET/POST /api/integrations/telephony/routing/u/<settingId>/<token>: same secret token, same uniform 404s, own rate-limit bucket (600/min), 16 KB body cap, CSRF-exempt like the webhook. Caller read from caller/callerNumber/phoneNumber/phone/from or the workspace's mapped From field name; JSON, form or query. Read-only (records nothing).
- Answer: {found:true, routedBy:"lead-owner", agentPhone (10-digit), agentPhoneE164, agentPhoneDigits, agentId, agentName, leadId} or {found:false, reason: LEAD_NOT_FOUND | NO_OWNER | MULTIPLE_OWNERS | OWNER_INACTIVE | OWNER_HAS_NO_PHONE}; ?format=text answers only the 10-digit number (empty when not found).
- Owner's phone = Agents-table row, else profile phone; never the workspace default agent phone. Several leads with the number route only when they share one owner.
- Secret-URL checks refactored into authorizeSecretTelephonyUrl (call-update URL unchanged). Settings API and rotate return routingLookupUrl; Call updates tab shows "Inbound routing lookup URL"; Get a new URL changes both.
- Tests: new telephony-inbound-routing (14), proxy (+2), phone-system-call-updates, telephony-draft; telephony-custom-connector-smoke +10 routing checks (35 pass on a disposable migrated DB). tsc, eslint, lint:crm, full vitest 373 files / 4,542 tests.
Ruling: the lookup does not create a call row or popup; MCube sends the inbound ringing event with the agentId it rang (popup still routes to the owner without it) — cost: a lookup alone leaves no trace in Recent Call Logs.
G5 Q4 telephony (2026-12-13, agent + coordinator; report docs/communications-phase-0/reports/G5_TELEPHONY_REVEAL_REPORT.md): header values write-only (`********` kept-value protocol); signing secret shown once at rotate and otherwise via audited Reveal (`POST /api/integrations/telephony/webhook-secret/reveal`, admin-only, 5/min, no-store); REVEAL rows in AuditLog and SecretAccess. Closes telephony review M2 and the T13-UI ruling. Owner browser checks: masked headers survive a save and a test call; renaming a header keeps its value; rotate shows the secret once; Reveal writes a REVEAL audit row without the value; non-admins get 403.
Open (optional follow-up): the call-update and routing-lookup URLs still show their token to admins on each load (outside Q4).
Note (2026-12-13, G5 review fix round): `scripts/encrypt-secrets-at-rest.ts` (the DEPLOY NOTE above) is now an alias of `scripts/secrets-rewrap.ts` and is a dry run unless `--apply` is given. The 13 Dec production deploy already ran the old version; future runs follow docs/runbooks/SECRET_KEYS.md. Also: G5 review fixes for telephony landed (destination-change rule for kept headers/API key, sealed call-update/routing token with masked URLs and audited reveal, preview masking, rotate rate limits; report docs/communications-phase-0/reports/G5_TELEPHONY_REVEAL_REPORT.md "Review fix round"). New owner browser checks are listed there.


## 2026-12-14 — tenant branding and custom CRM subdomain (approved UI priority)

Implemented in the latest working files; no Git writes. Binding owner answers: logo in workspace/login/public CRM forms, branded canonical links plus tenant-owned subdomains, no apex domains, **one hostname per tenant**. Added a tenant-scoped raster editor/resolver, domain DNS/HTTPS wizard, saved-host/member checks, private Caddy certificate permission, additive migration 0198 and setup/handoff docs. Reused existing auth, pg/RLS, AuditLog, storage, limits and UI components. Independent Unnati Vidya content/services unchanged.

Workspace profile now reflows at the tested small widths. Further tracing confirmed the backend/formatter intentionally use day/month/year; removed the redundant outgoing dateFormat field, use the returned settings and show an example date. No new configurable-date policy was inferred.

Verification: 14 focused Vitest files / **185 tests passed**; native disposable PG16 smoke **26 checks normal / 27 restricted RLS**; 16 intercepted-API browser viewport/theme scenarios and branding/domain interactions passed; touched-file lint, full lint:crm, env documentation, lockfile and Caddy v2.11.9 config validation passed. Port-3101 test server and port-55442 Postgres stopped; smoke data/files cleaned. No normal-dev migration, production/provider/DNS call, real environment edit, commit or push.

Release limits: full working-tree run **536 passed / 3 failed / 8 skipped files, 6,957 passed / 4 failed / 67 skipped tests**. Remaining failures belong to active Email setup icon / Reports gate / provider-secrets tests. Later retries: whole-repository TSC and refreshed isolated production build **passed** after the parallel owner corrected its BigInt/analytics types. The current full migration runner **passed: 199 files through 0200**, after that owner corrected 0199 rollup SQL. Targeted retry passed the settings-icon test; Reports gate and two provider-secret tests still failed. The earlier full-suite totals remain a dated snapshot, not this targeted retry. No broad readiness claim. Real DNS, ACME, HTTPS sessions, cached-certificate revocation/flag-off rollout and manual zoom/accessibility/device acceptance remain.

Ruling: custom domains default off; DNS alone never displays Connected. Canonical URLs, authentication semantics and existing external integrations remain in use. Operator instructions and exact ownership/next-agent prompt: [TENANT_BRANDING_HANDOFF.md](../../TENANT_BRANDING_HANDOFF.md), [setup guide](../../TENANT_BRANDING_AND_CUSTOM_DOMAINS.md). Continue the remaining UI backlog only within the approved scope; coordinate shared release failures rather than overriding Communications work.

## 2026-12-15 — Communications P0–P3 status pointer (records only)

Pointer, no phase A/demo/telephony work. Communications P0–P3 are implemented locally and locally tested (migrations 0171–0205), reviewed once per phase (fixes not re-reviewed), and the final CI-like gate passed locally with the CI job emulated (docs/communications-p2/reports/FINAL-GATE-FIXES-REPORT.md). Demo-relevant: final-gate fix R3 changed `scripts/demo/growth.ts` (email campaigns seeded as COMM_V1 drafts when the campaigns key is on; WhatsApp approved without review, no self-approval) and `scripts/demo/people.ts` (demo partner password no longer flagged temporary); `npm run demo:seed` and `demo-seed-smoke` pass on a disposable database. Nothing committed or deployed; the owner runs the move-aside `npm ci` before the single commit. Details: docs/communications-phase-0/PROGRESS.md P0-43.

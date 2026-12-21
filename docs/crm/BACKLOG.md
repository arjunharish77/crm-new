# Backlog

Every pending item found in the old docs, ledgers, handoffs and owner memory as of 22 Dec 2026, grouped by priority and module. Each line names its source. Details, decisions and context live in the linked module doc. Website items are in [../unnatividya/UNNATIVIDYA.md](../unnatividya/UNNATIVIDYA.md#pending) (summarised in §7). The 301 unticked items of the old September checklist are in [LEGACY_GAP_CHECKLIST_OPEN.md](LEGACY_GAP_CHECKLIST_OPEN.md) (all unverified).

When an item is done: change it here (strike it or remove it), update the module doc's Done table, and add a [LEDGER](../LEDGER.md) entry. Status words follow [WORKING_RULES.md §10](../WORKING_RULES.md#10-status-vocabulary-use-exactly).

Priority key: **P0** dated reminders and live-production follow-ups · **P1** in progress or ready to finish (owner actions, uncommitted work) · **P2** before more customers / launch line (phase B rest, phase C, Communications hardening) · **P3** after launch / later phases (D, E, F, G, P4–P6, ML, voice bot) · **P4** housekeeping and old parked minors (mostly unverified).

---

## 1. P0 — Dated reminders and live follow-ups

| When | Item | Module | Source |
|---|---|---|---|
| **before 29 Dec 2026 23:39 IST** | Unnati Vidya SES check before the legacy rollback window ends (bounces/complaints, delivery, DMARC reports); after that the route can't return to LEGACY | [communications-email](modules/communications-email.md) | P2 ledger 15 Dec |
| on/after 30 Dec 2026 | SMTP rollback path (P1 Q7: kept 14 days after the 16 Dec SES cutover). **Owner 22 Dec: decide after the Unnati Vidya SES check** (due before 29 Dec 23:39): if SES is healthy, prepare the SMTP removal for approval on/after 30 Dec; nothing changes until then | [communications-email](modules/communications-email.md) | P1 ledger Q7; owner 22 Dec |
| **on/after 15 Jan 2027** | **Retire legacyV1 (G5 step 6):** remove legacyV1 from the keyring, `CRM_SECRET_KEY_RETIRED_IDS=legacyv1` for 31 days, `secrets-keycheck.ts retire legacyv1`; then drop the separate "master key" password-manager entry | [security-secrets](modules/security-secrets.md) | P1 ledger 15 Dec; SECRET_KEYS.md |
| **early March 2027** (reminder 3 Mar) | **Rotate the Communications AWS keys:** `comm-send`, `comm-events` due 13 Mar 2027; provisioner, tenant sender due 15 Mar 2027 | [communications-email](modules/communications-email.md) | P1 ledger, G-8 |
| ~13 Mar 2027 | Check the 90-day rotation of the backup and app-files IAM keys (created 13 Dec 2026; owner 22 Dec: whether they follow the 90-day rule is decided later) | [security-secrets](modules/security-secrets.md) | aws-accounts memory; G5 Q2 |
| when AWS answers | SES quota increase (200,000/24 h, 50/s, submitted 16 Dec): read back `get-account`, set the account daily quota in Platform admin › Reputation | [communications-email](modules/communications-email.md) | P2 ledger 16 Dec |
| when UNext is ready | **UNext crm.u-next.com waiting on their DNS** (CNAME → app.unnatify.com, DNS only; TXT `_unnatify-verification.crm.u-next.com`), then Verify DNS & HTTPS and run the live acceptance list | [branding-domains](modules/branding-domains.md) | P2 ledger 16 Dec |
| when the owner is ready | **UNext email onboarding** in the browser (Email domains on → add onlinemanipal.com + smu.onlinemanipal.com → their 10 DNS records + DMARC → sender, postal address, price, credits, feature keys → canary → SES) | [communications-email](modules/communications-email.md) | P2 ledger 16 Dec |
| 13 May 2027 | DPDP core obligations apply (notice, consent, age/parental consent, request tracker, breach register) — see phase B B4 below | [security-secrets](modules/security-secrets.md) | audit §3.4 |
| next session on the voice bot | **Voice bot on hold: prod test call "Invalid URL"** (Sentry TypeError on `POST /api/voice-bots/[id]/test-call`, calls BLOCKED NOT_READY) | [voice-bot](modules/voice-bot.md) | memory voice-bot-decisions |
| when convenient | **Reseed the Demo Tenant** (0206 deleted its 800 seeded manual call/email activities, unlinked 200 tasks) | [platform-admin](modules/platform-admin.md) | P2 ledger 16 Dec |

## 2. P1 — In progress and ready to finish

### Uncommitted work (implemented locally, not committed)
- Permission-aware buttons (`useRecordAccess`, `useCanCreateAnyType`) + review fixes — [access-permissions](modules/access-permissions.md) (P2 ledger 21 Dec).
- Phone fill from linked calls (`linkCallLogToLead`), Applications page click-to-call — [telephony](modules/telephony.md) (P2 ledger 21 Dec).
- Smarter phone import (`phoneForImport` + "+" fallback guard) — [data-import-export](modules/data-import-export.md), [core-records](modules/core-records.md) (P2 ledger 21 Dec).
- MF-02 frequency-limit wording; X-06 Settings › Messaging sub-headings — [communications-email](modules/communications-email.md) (P2 ledger 21 Dec).
- Piece 3 **Batch C leftovers** + **Batch D** (incl. CA-20, DO-04), **migration 0207** template rename, IN-02 designed-template guard — [communications-email](modules/communications-email.md) (LEDGER 22 Dec). Owed before release: owner browser check of the new screens (composer dialog/checklist, overview chart, setup strip, routing test, preferences forms, SMTP fields, onboarding panel).

### Owner actions and checks
- Browser checks owed: Send email composer, import wizard, External push, template builder, click-to-call confirmation, hidden numbers, preference page, Email setup, Email health, timeline modal, platform email console, invitation and forced-change flows, WP-3O 14-step checklist, phase A screens (contextual Create forms, call chip, IP allowlist page, 2FA enrol, Activity/History tabs, phone settings, T19 block), G5 telephony checks (masked headers, Reveal audit), branding on a real device — [ui-design-system](modules/ui-design-system.md), [communications-email](modules/communications-email.md), [telephony](modules/telephony.md) (P2 ledger 16 Dec; phase-a HANDOFF; G5 telephony report).
- Platform admins' 2FA enrolment on production — [access-permissions](modules/access-permissions.md) (phase-a HANDOFF).
- Create **`support@unnatify.com`** and set the three Reply-To settings, then record the test — [communications-email](modules/communications-email.md) (P1 A5/I4).
- UNext template "Sales User - Phone Masked": owner decided 16 Dec "Normal sales rep" — tick Lead View/Create/Edit and Call View/Create/Edit in Settings › Access › Roles › Permission templates (phone masking stays). Confirm the ticks were made (owner action, browser) — [access-permissions](modules/access-permissions.md).
- Old `ExternalPushAttempt.requestPayload.url` rows with raw URLs: clean up or keep (owner's call) — [integrations-api](modules/integrations-api.md) (Piece 1 report).
- Look at the UNext "MUJ Course" dropdown root-cause data (stored values vs options) — [core-records](modules/core-records.md) (P2 ledger 16 Dec).
- Try a dialler recording against a real MCube link — [telephony](modules/telephony.md) (P2 ledger 16 Dec).
- Adjust the AWS budget ("My Zero-Spend Budget" USD 1) once the alert email/incident owner (P1 input I3) is named; P1 inputs I1, I3, I5 and P2 I6, P3-I1/I5/I6 not recorded as answered — [communications-email](modules/communications-email.md) (P1/P2/P3 handoffs).
- `COMM_CLICK_TRACKING` is on but the real mail-client/scanner check (runbook Phase P) isn't recorded — verify — [communications-email](modules/communications-email.md).
- Runbook fix (archived P2/P3 runbook): M5 must set `COMM_DISPATCH_WORKLOADS` to all four workloads (already applied live) — [communications-email](modules/communications-email.md) (P2 ledger 15 Dec).
- Optional: rotate the comm-send key after the 15 Dec laptop prompt incident (coordinator: not needed); delete unused `my-first-configuration-set` — [communications-email](modules/communications-email.md).
- Website: publish the 30 facts updates and the six fee corrections in the CMS; live tool check (ZeptoMail, Groq, CRM); start the website CRM worker — [UNNATIVIDYA](../unnatividya/UNNATIVIDYA.md).

## 3. P2 — Before more customers (launch line, phase B rest, phase C)

### Communications hardening — [communications-email](modules/communications-email.md)
- Independent review of `apps/communications/**`, WP-12A, the P1 console, the simulator script, WP-3O pages, WP-3P fixes, final-gate fixes and Retry setup (P1/P2/P3 handoffs; recommended).
- G-10 service alerts beyond log lines (`comm.service_alert` + CRM job, "before go-live"); G-4 SHA256-only SNS verifier; G-11 auth-reserve read-back; G-17 separate comm DB roles (decide); keyed HMAC recipient hashes (owner, later) (P1 runbook gaps).
- Group 4 capacity: measured limits for comm containers and `comm_service`; measure the F6 runtime-role check on the VPS (P0 handoff; P3-22).
- Reputation enforcement (`COMM_REPUTATION_ENFORCE`) stays observe until the owner switches it; risk from Q4+Q7+Q11+Q14 (P3-01).
- Manual checks: builder in a real browser; rendering in Outlook, Gmail, Apple Mail (dark mode) (WP-3C).
- Follow-ups: Views "Send message" subject field; DMARC warning in Email setup; tenant-side UNKNOWN resolution (F8/G-W17); split mixed-rule bulk sends; stalled-runs list; held-run owner reassignment; tenant reputation panel; run-history read API; CAMPAIGN sender principal; unsubscribe-token message reference; flags in form builder/marketplace + API-keys `contactFlags` switch; scheduled email reports; refuse intents with TENANT_SEND_DISABLED + readiness flag; "reputation inputs incomplete" notice; concurrent-budget race test; approval binding to snapshot membership hash + role/team/template conditions; BLOCKED break-glass reopen (G-W5); live SES quota via heartbeat (G-W8); per-scope send mode (G-W4); tenant-sender credential check (G-W9); WP-3C UTM in plain text, renderer version, custom-HTML permission; DKIM DRIFTED + FAILED; bulk DNC firing automations; invitation deliveryStatus projection; IN-04 "See all" link (product call); client-domain invitations (idea) (P2/P3 ledgers and handoffs).
- Load/perf: F8, F10, F12; T28 CRM latency under load; spec §21 targets; production simulator run; F7 real-SES assumption; concurrent isolation harness (G-W18) (WP-3P; exit evidence).
- Drop unused 0177 tag index; real SES shapes for `GetConfigurationSet` (P1 review; WP-F).

### Phase B rest (operate safely) — [security-secrets](modules/security-secrets.md), [OPERATIONS](../ops/OPERATIONS.md)
- B2-1 busy-hours baseline; B2-2 memory limits and Postgres tuning for web/worker/postgres, 4 GB swap, chrony (OPS-7) (phase B plan).
- B3 alerting and uptime: Better Stack monitor and heartbeats (D3/D4), ops metrics, ops check, Sentry scrub, access logs, auto-restart of unhealthy web/worker, B3-5 breach runbook (phase B plan; audit #29).
- B4 legal and privacy: facts sheet, legal pages (terms, privacy, DPA; D6/D7), privacy settings, form notice + consent with evidence (D8), age gate (D9 = C), call-recording notice (D10), erasure finder + engine (ADM-15/LEGAL-6/BE-25), retire the website-visit tracker (D11; `src/app/api/tracking/page-visit` still exists), unsubscribe-all incl. PHONE; MH-9 DPDP pack (phase B plan; audit §3.4, §7.1).
- Timed rebuild rehearsal (skipped by owner; RTO unmeasured) — optional (phase-b ledger).
- Uploaded files are not malware-scanned (raise at every release review); app-files lifecycle rules; `SECRET_REJECT_PLAINTEXT` (optional) (P0 group 5).
- ml-service `scoring-models/` not in backups — fix before model scoring is switched on — [ai-ml](modules/ai-ml.md) (phase-b ledger).
- Backups > 5 GiB need multipart upload; WAL archiving at about 10 customers (phase-b ledger).

### Phase C (sell to the first segment) — from the product readiness audit §8
- MH-1 WhatsApp two-way and MH-2 SMS with DLT — [marketing](modules/marketing.md) (WhatsApp = Communications P4/P5).
- MH-3 lead-source connectors (Shiksha, CollegeDunia, CollegeDekho, Careers360, Meta/Google/LinkedIn lead ads, IndiaMART, JustDial, Sulekha, email parser) on the connector framework — [integrations-api](modules/integrations-api.md).
- MH-6 form builder upgrade (file upload, OTP phone, CAPTCHA, versioned consent, dependent pickers, UTM/gclid/fbclid) — [integrations-api](modules/integrations-api.md).
- MH-8 more Indian telephony providers (Exotel; Knowlarity/Ozonetel/MCube native) — [telephony](modules/telephony.md).
- MH-10 trust hygiene (sandbox sink + banner H3/PA-7, whitepaper, ISO 27001 readiness) — [security-secrets](modules/security-secrets.md).
- Sales-led provisioning extras: welcome email, education starter template, region settings (PA-4, SAAS-6) — [platform-admin](modules/platform-admin.md).
- Admin safety ADM-3 to ADM-5 (last-admin guard, reactivate users + handover, role deletion errors, customer security policy) — [access-permissions](modules/access-permissions.md).
- Per-workspace plan limits for AI, voice and API spend (decision 3; PA-5) — [platform-admin](modules/platform-admin.md).
- Rest of full white-label (colours, platform mail from customer domains, invoice branding, favicons, own domains for form redirects) — [branding-domains](modules/branding-domains.md).
- Scale items that hurt even one larger customer: BE-6 campaign throughput on the legacy path, BE-7 "all time" reports, BE-8 O(n²) fuzzy duplicate scan, BE-14 journey enrolment — [marketing](modules/marketing.md), [reports-analytics](modules/reports-analytics.md), [core-records](modules/core-records.md).
- Connector framework + Channels phases 1–3 (round-2 wave 5) — [marketing](modules/marketing.md), [integrations-api](modules/integrations-api.md).

## 4. P3 — After launch and later phases

### Phase D — everyday usability — [ui-design-system](modules/ui-design-system.md), [core-records](modules/core-records.md)
- UI packages UI-04 … UI-24 from the 14 Dec review (list context, typed lead form + live duplicate preview, mobile action parity, search breadth, related records, feed corrections, merge field choices, keyboard/landmarks, responsive tables, dashboard edit, settings IA, cases/applications patterns, quick tasks, truthful AI, reports surfaces, public form a11y, platform-admin clarity, copy/typography, performance budgets, education config, final acceptance).
- Counsellor top 15 (audit §4.5) and the old wave-4 list; student lead model (guardian, course of interest, terminology) (UX-73/74/75).
- Frontend foundations: TanStack Query, typed APIs, lint ratchet, stale-response guards, server rendering for public forms, workspace time zone (FE-2…FE-16) (audit §4.6; round-2 wave 6).
- Hard-coded statuses in builders (UX-46); email normalisation (BE-27); bulk delete audit/undo (BE-31); last record-creation paths outside `createLeadForTenant` (phase A §7).

### Phase E — admissions suite — [applications-catalog](modules/applications-catalog.md)
- MH-4 applicant portal; MH-5 fee payments (Razorpay first; Cashfree, PayU, Stripe, Juspay per round-2 Q12b); MH-7 lifecycle wiring and admissions funnel reports; MH-14 offer letters with e-sign; MH-12 counselling workspace; G5 applicant uploads; stage prerequisites (tasks, fees, approvals, SLA); document workflow (permissions, scanning, versions, retention); advanced eligibility conditions and snapshots; application sharing.

### Phase F — scale and foundations — [security-secrets](modules/security-secrets.md), [CRM](CRM.md)
- RLS enforcement only after a full staging test (prerequisites: F2 normalised email column, `processDueAutomationJobs` tenant context, MfaBackupCode bypass) (audit; P2/P3 handoffs).
- §4.1 scale items as customers grow: BE-15 marketplace sync window, BE-16 stuck sweeps, BE-19 overlapping ticks, BE-20 indexes, BE-22 one worker container, BE-23 pool/idle timeouts, BE-28 NBA refresh stuck, BE-32 automation rate, BE-37 hot message counter, FE-5/FE-6, PA-6 platform overview counts, ML-6 recompute, VB-3/VB-5 voice-bot capacity (audit §4.1).
- Code quality: shared route wrapper, zod validation (305 of 315 JSON routes unvalidated), 531 swallowed errors (110 audit writes), unused code (22 tables, 23 exports, 19 files, 6 packages), duplicated normalisers/HTTP delivery/claim mechanisms/audit writers, cron routes duplicating worker jobs (BE-3) (audit §5).
- Off-boarding a workspace (BE-26/PA-2); WP15 measured scale (500 users / 2M leads / 250-user tenant) (Sep audit plan).

### Phase G — general SMB and delighters
- MH-13 Google/Microsoft sign-in then SAML; MH-15 calendar and email sync + `.ics` invites (G3); MH-19 targets, quotas, forecasting; MH-21 products/quotes/invoices (CPQ-lite) — [access-permissions](modules/access-permissions.md), [reports-analytics](modules/reports-analytics.md).
- P1 must-haves: MH-11 counsellor Android app with SIM call logging; MH-16 email/push/digest notifications and @mentions (G2, H2); MH-17 partner lead registration and performance (G6) — [rewards](modules/rewards.md); MH-18 dependent picklists, validation rules, education starter pack; MH-20 OpenAPI reference (G7), Zapier/Pabbly/Make apps — [integrations-api](modules/integrations-api.md).
- P2 must-haves: Hindi interface, multi-currency, custom objects, landing pages, public help centre (G11), ISO 27001, entrance test and interview scheduling.
- Delighters (audit §7.3): WhatsApp-first counsellor inbox; AI summaries of human calls; speed-to-lead autopilot + missed-call number; AI chat widget / WhatsApp bot from the knowledge base (G10); counselling booking links; power/progressive dialler; ROI to enrolment with conversions back to Google/Meta; publisher scorecard; student referral programme; per-rep email sequences.
- Not this round (round-2 §7.7): G4 Counseling workspace, G8 languages, G9 offline/installable app, H5 unused ReportDefinition table.
- Marketplace connectors beyond lead sources (round-2 wave 8 catalogue) — [integrations-api](modules/integrations-api.md).

### Communications later phases — [communications-email](modules/communications-email.md)
- P4 WhatsApp outbound (Meta Direct + Engati, generic connector, templates, routing, metering); P5 inbound/two-way inbox, multichannel campaigns and fallback; P6 hardening and full acceptance. BYO SES: deferred by owner.

### After launch (owner decisions)
- Razorpay subscription billing (decision 3) — [platform-admin](modules/platform-admin.md).
- **The ML fix (ML-1…ML-13, ML01–ML21), then switch model scoring back on** (decision 6); AI-1…AI-7 — [ai-ml](modules/ai-ml.md).
- **The voice bot** (on hold): fix "Invalid URL", rebuild/redeploy the container, fix `/voice-bot/health` 404, wave G part 2 live test list, stop-list removal screen, VB-2 compliance (UTC quiet hours, NCPR/DND scrub, AI/recording notice, minors), VB-3 call cap, VB-5 knowledge processing isolation, confirm the four choices made without asking — [voice-bot](modules/voice-bot.md).

## 5. P4 — Housekeeping and old parked minors (verify before acting)

- Phase A data/automations minors: M1 (0160 not re-run safe), M3, M4, M5, M6, M7, `escalate_case` self-wait — [automations](modules/automations.md) (FIX-A; final-review).
- Phase A messaging/phone minors M-1 … M-17 (except M-14, gone): SMS/WA campaign stopped by unparseable phones, scores in AI context and reports while scoring off, raw-phone scoring on create, 500 vs 403 on self-learning routes, AI spend gaps, UTC exclusion windows, dedupe merge non-E.164, `{{phone}}` throw on review-flagged leads, unindexed inbound phone lookups, tenant-wide popup context, disposition ids from the request, plain-text connector webhook token, dead code, export downloads without access re-check, demo seed using real mobile ranges; I-7/I-8 not done by design; security M5 utm cap — [telephony](modules/telephony.md), [marketing](modules/marketing.md), [ai-ml](modules/ai-ml.md), [security-secrets](modules/security-secrets.md) (final-review/messaging-phone.md; FIX-B).
- Phase A UI minor M8 create-opportunity-dialog re-fetch; telephony parked M4, M7, M14, M15, M16; T10 no admin notice on final push failure — [telephony](modules/telephony.md), [ui-design-system](modules/ui-design-system.md).
- Final-gate carries: `form-submit-side-effects-smoke` stale admin fixture; `voice-bot-knowledge-smoke` unknown-site assertion — [voice-bot](modules/voice-bot.md) (phase-a HANDOFF §2).
- Background jobs rebuild the user without the MFA gate (phase-a HANDOFF §6) — [access-permissions](modules/access-permissions.md).
- Privacy erase deletes files before rows; failed export leaves an unreferenced file (phase-b ledger) — [data-import-export](modules/data-import-export.md).
- Custom diallers store only `httpStatus` (owner not decided) — [telephony](modules/telephony.md).
- Piece 4 wizard limits (30 s preview, newest-50 status, no dup-rule preview, header actions crowded) — [data-import-export](modules/data-import-export.md).
- Piece 2 limits (designed TRANSACTIONAL templates, legacy plain text, unfilled custom fields in simple templates); Piece 1 masking by parameter name — [communications-email](modules/communications-email.md).
- `scripts/ui-auth-provisioning-smoke.cjs` broken at its reset-password step; 51 `ui-*.cjs` browser smokes not run in recent gates — [ui-design-system](modules/ui-design-system.md).
- Old admin pages `rate-limits`, `retention`, `usage` (UI stubs in July) — verify current state — [platform-admin](modules/platform-admin.md).
- Pin the Caddy image version (phase A deploy checklist) — [OPERATIONS](../ops/OPERATIONS.md).
- Commercial pricing sheet (outer workspace) is Supabase-era: refresh before use — [CRM](CRM.md).
- The 301 unticked items of the old LeadSquared checklist — [LEGACY_GAP_CHECKLIST_OPEN.md](LEGACY_GAP_CHECKLIST_OPEN.md).

## 6. Unverified claims to settle

| Claim | What would settle it |
|---|---|
| `0373aa6` was deployed on 13 Dec as its own release | `deploy/vps/.deploy-history` on the VPS |
| Sept 2026 VPS upgrade (`9c3b95f` → `80bb5bd`…) date | `.deploy-history` / owner |
| Click tracking manual scanner check done | owner |
| Better Stack monitor and heartbeats configured | `.env.backup` keys set (owner) |
| AI-1/AI-2 closed by phase A caps and decision 20 | code read of `ai-assistant.ts` send path |
| ~~UI-06 U10 lead bottom-bar `tel:` anchor~~ settled 22 Dec: the bar calls `handleClickToCall` (no `tel:`); `tests/hidden-phone-calling.test.ts` forbids `tel:` on the lead pages | — |
| Hidden-number popup → new lead gets the call's number (21 Dec linked-call fill, implemented locally) | live test with a hidden-phone user after deploy |

## 7. Website (summary; details in [UNNATIVIDYA.md](../unnatividya/UNNATIVIDYA.md#pending))

- P1: publish facts and six fee corrections; live tool check; start the CRM sync worker; review weekly source evidence; Search Console/Bing; real email and CRM delivery checks.
- P2: Amity awarding-entity and January 2027 questions; deferred claims verification; full field-level verification incl. NRI fees.
- P3: persistent snapshot/caching/shared rate limits; content and UI expansion; remaining Aug master-plan SEO items (verify first); Lighthouse and mobile screenshot checks; marketing channels.

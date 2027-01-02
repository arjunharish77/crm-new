# Backlog

Every pending item found in the old docs, ledgers, handoffs and owner memory as of 22 Dec 2026, grouped by priority and module. Each line names its source. Details, decisions and context live in the linked module doc. Website items are in [../unnatividya/UNNATIVIDYA.md](../unnatividya/UNNATIVIDYA.md#pending) (summarised in §7). The 301 unticked items of the old September checklist are in [LEGACY_GAP_CHECKLIST_OPEN.md](LEGACY_GAP_CHECKLIST_OPEN.md) (all unverified).

When an item is done: change it here (strike it or remove it), update the module doc's Done table, and add a [LEDGER](../LEDGER.md) entry. Status words follow [WORKING_RULES.md §10](../WORKING_RULES.md#10-status-vocabulary-use-exactly).

Priority key (rewritten 1 Jan 2027; an outside client has been live since 15–16 Dec 2026): **P0** dated reminders and live-production follow-ups · **P1** owed because a client is live, and work in progress or ready to finish · **P2** before more customers (phase B rest, phase C, Communications hardening) · **P3** later phases (D, E, F, G, P4–P6, ML, voice bot) · **P4** housekeeping and old parked minors (mostly unverified). Older notes that say "before launch" or "launch line" mean P1 or P2 now.

Who does it: lines under "Owner actions" and lines that start with "Owner" are the owner's; everything else is engineering, after the owner's yes. Size: S under half a day, M up to three days, L more; given where it is known.

"Local" or "locally tested" beside a date means, today: up to 24 Dec 2026 deployed 25 Dec (`b0b244f`); 25 or 26 Dec deployed 27 Dec (`sha-9b80988`); 27 Dec deployed 28 Dec (`sha-2a316c8`), a few of them already 27 Dec (`sha-fa03a99`); 28 Dec deployed 28 Dec or 30 Dec; 29 to 31 Dec deployed 30 Dec (`sha-3a1b4fa`) or 31 Dec (`sha-6778466e`). 1 Jan 2027: releases A (`sha-a0400668`) and B with the documents pass (`sha-488722ca`) are deployed, release C is not.

---

## 1. P0 — Dated reminders and live follow-ups

| When | Item | Module | Source |
|---|---|---|---|
| ~~before 29 Dec 2026 23:39 IST~~ | ~~Unnati Vidya SES check~~ **done 26 Dec 2026, healthy; the owner keeps SES**, and the way back to the old route closes on 29 Dec by itself. Later: raise volume step by step, and tighten DMARC (`p=none`) after some weeks of clean reports, once every sender of the domain passes | [communications-email](modules/communications-email.md) | LEDGER 26 Dec |
| ~~release~~ | ~~Releases with migrations 0211 to 0214~~ deployed 27 Dec 2026, 00:10 IST (`sha-9b80988`) and 04:07 IST (`sha-fa03a99`); production accepted by the owner 30 Dec 2026 | [CRM](CRM.md) | LEDGER 27 Dec |
| on/after 30 Dec 2026 | SMTP rollback path (P1 Q7: kept 14 days after the 16 Dec SES cutover). The SES check is healthy (26 Dec 2026), and the removal is prepared (deployed 30 Dec 2026, `sha-3a1b4fa`). **Waits for the owner's yes, from 30 Dec:** the server steps in [OPERATIONS.md](../ops/OPERATIONS.md) section 5. Later and separate: taking the SMTP branch out of the code (needs a migration) | [communications-email](modules/communications-email.md) | P1 ledger Q7; owner 22 Dec |
| **on/after 15 Jan 2027** | **Retire legacyV1 (G5 step 6):** remove legacyV1 from the keyring, `CRM_SECRET_KEY_RETIRED_IDS=legacyv1` for 31 days, `secrets-keycheck.ts retire legacyv1`; then drop the separate "master key" password-manager entry | [security-secrets](modules/security-secrets.md) | P1 ledger 15 Dec; SECRET_KEYS.md |
| **early March 2027** (reminder 3 Mar) | **Rotate the Communications AWS keys:** `comm-send`, `comm-events` due 13 Mar 2027; provisioner, tenant sender due 15 Mar 2027 | [communications-email](modules/communications-email.md) | P1 ledger, G-8 |
| ~13 Mar 2027 | Check the 90-day rotation of the backup and app-files IAM keys (created 13 Dec 2026; owner 22 Dec: whether they follow the 90-day rule is decided later) | [security-secrets](modules/security-secrets.md) | aws-accounts memory; G5 Q2 |
| when AWS answers | SES quota increase (200,000/24 h, 50/s, submitted 16 Dec): read back 22 Dec = **100,000/24 h, 14/s** (was 50,000/24 h, 14/s): daily quota doubled, rate unchanged. CRM setting updated to 100,000 (22 Dec). Owed: check the AWS support case for whether the rest is refused or pending | [communications-email](modules/communications-email.md) | P2 ledger 16 Dec |
| when UNext is ready | **UNext crm.u-next.com waiting on their DNS** (CNAME → app.unnatify.com, DNS only; TXT `_unnatify-verification.crm.u-next.com`), then Verify DNS & HTTPS and run the live acceptance list | [branding-domains](modules/branding-domains.md) | P2 ledger 16 Dec |
| when the owner is ready | **UNext email onboarding** in the browser (Email domains on → add onlinemanipal.com + smu.onlinemanipal.com → their 10 DNS records + DMARC → sender, postal address, price, credits, feature keys → canary → SES) | [communications-email](modules/communications-email.md) | P2 ledger 16 Dec |
| 13 May 2027 | DPDP core obligations apply (notice, consent, age/parental consent, request tracker, breach register) — see phase B B4 below | [security-secrets](modules/security-secrets.md) | audit §3.4 |
| now | **Voice bot fixes deployed 22 Dec (`f99273c`, decision 36):** add the Sarvam key, set the bot to Sarvam, phone + browser test calls. "Invalid URL" closed (27 Oct, before `7e80237`) | [voice-bot](modules/voice-bot.md) | LEDGER 22 Dec |
| when convenient | **Reseed the Demo Tenant** (0206 deleted its 800 seeded manual call/email activities, unlinked 200 tasks) | [platform-admin](modules/platform-admin.md) | P2 ledger 16 Dec |

## 2. P1 — Owed because a client is live, and work in progress

### Owed because a client is live (moved up from P2 on 1 Jan 2027)

| What | Who | Size | Where |
|---|---|---|---|
| Legal papers: facts sheet, terms, privacy, data-processing agreement (B4-1, B4-2; D6/D7) | owner and the lawyer; engineering drafts the facts | M | release H; [security-secrets](modules/security-secrets.md) |
| Notice and consent on forms, age gate, call-recording notice, deletion that reaches everything, unsubscribe-all with phone (rest of B4; MH-9) — before **13 May 2027** | engineering | L | release H |
| Breach runbook: who is told what, by when (B3-5) | engineering writes, owner decides | S | release L; [MONITORING](../runbooks/MONITORING.md) |
| Timed rebuild on a rented server (the restore time of 4 h was never measured) | owner rents, engineering prepares | S | agreed 1 Jan 2027, after release A is live |
| Second person who can act in an emergency (OPS-02) | owner | S | open question |
| Virus scanner for uploaded files: none are scanned today; portals take no files until it is there | owner runs the AWS steps | S | [OPERATIONS §4](../ops/OPERATIONS.md#4-aws) |
| Backups above 5 GiB need an upload in parts, or the nightly backup fails | engineering | S | release L |
| A save waits for its automations, and a trigger can be lost (was BE-17; now BE-101, High) | engineering | M | release E |
| ~~Each save rewrites all stored report copies of the workspace (was BE-41; now BE-113)~~ | engineering | S | done in release D, 2 Jan 2027 |
| ~~Workspace settings are read from the database at every use (was BE-44; now BE-104)~~ | engineering | S | done in release D, 2 Jan 2027 |

### Full audit, January 2027 (owner, 1 Jan 2027): release A built, the rest planned
322 findings, none Critical, 21 High. Summary, method and the full fix order: [AUDIT_2027-01.md](AUDIT_2027-01.md). Every non-security finding with its fix: [AUDIT_2027-01_FINDINGS.md](AUDIT_2027-01_FINDINGS.md). Security, privacy-law and public-claims details are kept off this repository (owner's decision, 1 Jan 2027). Status: release A **deployed** 1 Jan 2027 (`sha-a0400668`); the documents pass and release B **deployed** the same day (`sha-488722ca`); release C **committed** (`81c866a4`, CI green 2 Jan 2027); release D **built and reviewed** on 2 Jan 2027, goes live together with C; every other line below **planned** (waits for the owner's word).

- **Group A is planned as one release (owner, 1 Jan 2027: "yes, plan group A", then seven answers). Approved, built and deployed on 1 Jan 2027 (`sha-a0400668`).** Decisions: (1) the website's code may be changed for WEB-01 and WEB-02 only; (2) the old website-visit tracker is removed (decision D11 carried out); (3) a workspace's audit log is kept 400 days by default and never under 365 once a retention rule exists (one migration, 0236); (4) voice bots dial only the workspace's own country by default, an admin can add countries per bot, premium-rate numbers are always refused, and a daily limit of bot minutes per workspace is added; (5) through an AI app, a change of a lead's phone or email needs a person's confirm, and a new workspace setting, off by default, decides whether AI-made changes may set off messages and calls; (6) the emergency runbooks are corrected now and rehearsed on a rented server after the release is live; (7) one release. The build plan with its details is in the private audit folder.
- **Every one of the 322 findings is assigned to a release (owner, 1 Jan 2027: "extend the plan to cover everything").** The table, the ids per release and what each release needs are in [AUDIT_2027-01.md §5](AUDIT_2027-01.md#5-roadmap-every-finding-assigned-to-a-release). Recommended order; after A all **planned**, none approved to build:
  - **A** First fixes (25 findings, 11 High): **deployed 1 Jan 2027 (`sha-a0400668`).** Still to come: the four read-only checks for calls without a lead and swapped dates, making the repository private, and the rebuild rehearsal on a rented server (owner, 1 Jan 2027).
  - **Docs** Documents pass (14): **deployed 1 Jan 2027** (`sha-488722ca`).
  - **B** Abuse and limits, with one route frame (22, 1 High): **deployed 1 Jan 2027** (`sha-488722ca`, migrations 0237 and 0238). What it is: [automations](modules/automations.md#done), [integrations-api](modules/integrations-api.md#done), [security-secrets](modules/security-secrets.md#done); what to know for a rollback: [PAST_RELEASES](../ops/PAST_RELEASES.md).
  - **C** Correct results: merge, payouts, points, repeat presses (22, 1 High), and sources and dropdowns that fill themselves (owner, 1 Jan 2027): approved for building; **built and reviewed on 1 Jan 2027, committed (`81c866a4`), CI green on 2 Jan 2027**; migrations 0239 to 0243 need their own approval for production; goes live together with D (owner, 1 Jan 2027).
  - **D** Fewer calls per page (25, 1 High): **built and reviewed on 2 Jan 2027**, no migration, one new package; goes live together with C. Left out on purpose, for later: the first rows of the four busiest pages drawn on the server (decide after the new measurement), and the other screens (about 300 files) on the shared browser cache when they are next touched.
  - **E** Automations and reliability (19, 1 High).
  - **F** Screens (31, 2 High).
  - **G** Access and hidden fields (25).
  - **H** Privacy and law (17, 2 High): lawyer first; can start in parallel with A; before 13 May 2027.
  - **I** Database speed (20).
  - **J** Sign-in hardening (13).
  - **K** AI, voice bot and other services (14).
  - **L** Server, deploys and supply chain (25): mostly steps the owner runs.
  - **M** Code health: duplication, dead code, types (12); the shared route frame and error class come earlier, in B, and the single "live lead" rule in A.
  - **N** Website (27): needs the owner's yes for website code.
  - **O** Enterprise features and row-level security, phase F (9): each a project of its own.
  - **Owner** two decisions, no build (2 High).
- **Found while building release C (1 Jan 2027); each waits for its release:**
  - C, left out on purpose: after a merge, other linked rows stay with the merged-away record; the kept lead's own old number isn't recognised; an old default assignment rule without conditions still sits above a newly chosen default (the list warns); "expired document" of applications uses the database's day (`applications-postgres.ts`); an MSG91 SMS without an answer can only be settled by a person.
  - ~~D: for people without AI rights (partners, for example) the menu asks for the number of AI requests on every page and is always refused~~ (2 Jan 2027: it comes with the one answer of the start; later only every three minutes, in a tab somebody looks at).
  - G: two small rules of payouts (details in the private audit folder).
  - H: the record of a merge keeps both people's details after a privacy erasure.
  - F: payouts: nobody can close a cycle; an adjustment pressed twice is saved twice; the automatic approval writes no line in the audit log; the patterns `{yyyy}` and `{partner}` in invoice numbers do nothing; the financial year changes at midnight UTC.
  - Sources and dropdowns: options an import found in its last 25 rows aren't added when the worker dies just then (the next record with the value adds them); two API calls at the same moment make one option but may keep two spellings; the voice bot's own field editor replaces the whole list of options; no screen shows a field's history (`FieldDefinitionVersion`) yet.
  - M: `voice-bot-limits-smoke` failed once in 14 runs (blocked instead of dialling), not explained; `comm-wpm-reports-native-check` expects an older list of set-up steps.
- **Left for later by release D (2 Jan 2027, in the plan the owner approved):**
  - The other screens (about 300 files that read data) move to the shared cache (`useKeptAnswer`, `useKeptList`) when they are next touched; until then they ask each time, as before. Most worth it: Views, the automations editor, reports.
  - The first rows of a list drawn by the server, without waiting for scripts.
  - Heavier than they need to be: zod on the leads list, the lead page, reports and Super Admin's workspace pages; framer-motion in the dashboard's layout (five places use it). `src/components/dashboard/analytics-dashboard.tsx` isn't used by anything.
  - F: the opportunity list's Value column shows 0 where the amount is hidden from the person; the board says "Hidden".
  - F: Settings home moves a little while it loads (0.11) in a workspace with many modules; as before D.
  - J: the root layout has two small inline scripts (theme, start of the page); a content policy with nonces has to cover both.
- **Found while building release B (1 Jan 2027); each waits for its release:**
  - B or later: public downloads, previews and logos have only the general ceiling for people without a sign-in; a portal's enquiry form takes 10 entries per 10 minutes from one connection, which is tight for a college; the new sentences about codes on portals aren't translated; the list of a form's entries doesn't show whether the address was proven; a page of another website that sends straight to a form's address can't ask for a code.
  - E: counters share the Redis of the job queues.
  - F: in the form builder a setting shown in red doesn't stop **Publish**, only the server refuses; going back from a public form's code step and sending again within 30 seconds says to wait; the sentence about too many wrong passwords names "Forgot password?" also where that link is hidden; after an error the focus doesn't go to the field at sign-in and in the lead form; a left-out email shows on the timeline only after the line is opened, and a shortened name says "Saved" there.
  - O: `owner-answers-smoke` stops at its campaign check with row security on, in the released version too (not in production yet).
  - M: CI runs some 220 database checks one after another; two or three jobs side by side would halve it.
- **Found while building release A (1 Jan 2027), not in the audit; each waits for its release:**
  - G: the report "Why opportunities are won or lost" shows a typed reason without hiding a phone or email in it; the reassign path accepts a deactivated person as the new owner.
  - ~~C: call campaign members in a merge, a number only the merged-away lead had, date columns typed through the API, the bulk update's message for an unreadable date, the older import window without "How dates will be read"~~ done in release C (1 Jan 2027, locally tested).
  - E: the Communications containers start through `tsx`, which kills a busy process 30 ms after the stop signal (start them with node, as the worker since release A).
  - K: decide several AI requests at once.
  - O (phase F): with row security on, every waiting automation step is cancelled, because `processDueAutomationJobsInternal` in `automations-postgres.ts` reads the automation and the module switch outside the workspace's context.
  - K: a bot whose saved settings have no calling hours stops the dispatcher for that workspace (older; bots made in the CRM always have hours).
  - M: nearly every route pulls in about 560 files, because the sign-in check reaches the whole of `crm.ts` (`auth.ts` → `tenant-domain-host.ts` → `auth-admin-postgres.ts` → `password-policy.ts` → `crm.ts`). Breaking that chain is the lasting cure for the build's memory (5.0 of 6 GB on 1 Jan 2027) and makes cold starts lighter.
  - J: take the two-factor code for leaving a support visit on a page of its own.
  - Before Meta lead ads are connected: look at a real date-of-birth answer; Meta probably sends month first.
  - I: an index for the day's bot minutes (`"VoiceBotCall" ("tenantId", "dialedAt")`); finding the owner of an incoming call reads every lead of the workspace (`callerLeadOwner` in `telephony-agents.ts`).
- **Documents pass (DOC-04 to DOC-11, DOC-14 to DOC-17, DOC-21, ENT-20): deployed with release B, 1 Jan 2027 (`sha-488722ca`).** Release table, status cells, this backlog, emergency steps out of the archive into the runbooks, old release steps into [PAST_RELEASES](../ops/PAST_RELEASES.md), API reference, three help pages. Entry in the [LEDGER](../LEDGER.md).
- **Owner decisions open (to be asked one at a time):** listed in AUDIT_2027-01.md §8.

### Help centre (owner, 27 Dec 2026)
- ~~Second design, help panel, What's new, Super Admin switch (migration 0215)~~ deployed 28 Dec 2026 (`sha-2a316c8`) — [help-centre](modules/help-centre.md).
- **Later (owner agreed to put these off):** "Was this helpful?" under each page, a list of searches that found nothing, Hindi and other languages, short videos.

### Current work: UI, usability and reports (owner, 23 Dec 2026)
- **Review done, fixes deployed 25 Dec 2026 (`b0b244f`); production accepted 26 Dec 2026 (the owner checked reports, a lead page, Views, Settings and Failed jobs on the live CRM, nothing wrong):** [UI_REVIEW_2026-12-23.md](UI_REVIEW_2026-12-23.md). Order: (1) right numbers and access, (2) readable reports, (3) everyday work, (4) navigation and names, (5) email, marketing, settings and Super Admin, (6) phone, dark mode, accessibility and speed. Owner decisions Q1–Q4 are answered.
- **Second review (layout, density, windows, speed), 23 Dec 2026: built and deployed 25 Dec 2026 (`b0b244f`)**, with the settings rework and [DESIGN_SYSTEM.md](DESIGN_SYSTEM.md) — [UI_REVIEW_2_2026-12-23.md](UI_REVIEW_2_2026-12-23.md). The lead page stays as it is (owner).
- **New reports for calls, dispositions and counsellor performance (owner, 23 Dec 2026; deployed 25 Dec 2026 in `b0b244f`):** 12 reports with drill-down (CP1–CP12) — [reports-analytics](modules/reports-analytics.md).
- **Built 23 Dec 2026, deployed 25 Dec 2026 (`b0b244f`):** report numbers, access and screens; cases; lead and opportunity pages; navigation, campaigns, tasks and call center; settings, email setup, Super Admin, forms, audit log. Also built: list filters, exports, widget data; CP1–CP12. Also built: report builder and dashboards; seven more reports. Details and release notes: [LEDGER](../LEDGER.md), 23 Dec.
- **Hidden fields, drill-down window, exports everywhere (owner, 23 Dec 2026; deployed 25 Dec 2026 in `b0b244f`):** hidden values never leave the server, drill-downs open in a window, and lists, reports and drill-downs can be exported — [access-permissions](modules/access-permissions.md), [data-import-export](modules/data-import-export.md). Left: check the AI assistant with hidden fields once a workspace with AI is available.
- **Decided 23 Dec 2026:** first-response limit per workspace, from 2 working hours (deployed 25 Dec); scheduled reports of people who left are paused and handed over by an admin (deployed 25 Dec); a scheduled file of any report goes only to the person who set it up (deployed 25 Dec) — [reports-analytics](modules/reports-analytics.md).
- **UI and report items: all built that need no owner decision, new table or new content (23 Dec 2026; deployed 25 Dec 2026 in `b0b244f`).** What is left:
  - **UI and usability:** ~~a check with Safari, Firefox, tablet width and 200% zoom~~ (27 Dec 2026, on the laptop with the engines of Safari and Firefox: 110 screens each); a screen reader (rest of UI-24), fewer requests on record pages — [ui-design-system](modules/ui-design-system.md#pending).
  - **Reports:** ~~the student's name, phone and email as columns of an opportunity in the report builder~~ (deployed 28 Dec 2026, `sha-2a316c8` — [reports-analytics](modules/reports-analytics.md)); ~~targets of any kind~~ (built 27 Dec 2026, locally tested; migration 0216 approved for production by the owner, 27 Dec 2026); quotas and forecasting (rest of MH-19); the unused `ReportDefinition` table (H5) — [reports-analytics](modules/reports-analytics.md#pending).
  - ~~**One to-do list**~~: deployed 27 Dec 2026 (`sha-9b80988`) — [core-records](modules/core-records.md#done).
  - ~~**Recycle bin**~~: deployed 27 Dec 2026 (`sha-9b80988`, migration 0211) — [core-records](modules/core-records.md#done).
  - ~~**Saved filters on every device**~~: deployed 27 Dec 2026 (`sha-9b80988`) — [core-records](modules/core-records.md#done).
  - **Housekeeping:** unused `src/components/common/notes-panel.tsx`; ~~four outdated browser check scripts~~ (all brought up to date, 25 Dec 2026).
- **Owner questions open (asked one at a time):** what to do with `ReportDefinition` (H5); a minors indicator and an own word for "Company" (rest of UI-23; guardian and course fields were declined on 25 Dec 2026).

### Found while writing the help centre (27 Dec 2026)

Every screen was read and compared with the code to write its [help page](modules/help-centre.md). **The owner asked for all of it to be fixed ("also fix all the issues found"), in the same release: fixed on 27 Dec 2026, deployed 28 Dec 2026 (`sha-2a316c8`).** What changed, per part: [LEDGER](../LEDGER.md), entry "help centre, second design, and the fixes".

What is left:
- **A privacy deletion doesn't reach everything (owner to decide):** older export files, copies kept in the merge log, applications, cases, call logs and saved incoming webhooks stay. The help page names applications, cases and call records. (Its "don't contact" part is done: owner 27 Dec 2026, "A", it is kept.) Since 30 Dec 2026 also known: the lists of past campaigns keep the address.
- ~~"Don't contact" by number~~ (27 Dec 2026, locally tested: Blocked numbers, for calls, SMS and WhatsApp) — [telephony](modules/telephony.md#done).
- ~~**Teams:** a voice bot's hand-over, placing a form's lead by team, shared views and the team check of a call campaign read one of the two team lists; adding or removing a team member wasn't in the audit log~~ (27 Dec 2026, locally tested).
- ~~**Call script:** a lead page opened from a campaign showed the best matching script, not the campaign's~~ (27 Dec 2026, locally tested).
- **Points:** ~~badges weren't worked out again when a manager approves waiting points~~ (27 Dec 2026, locally tested); the ranking still takes off points that were spent (the page says so).
- **Cases:** ~~a further message from the requester counted as the first reply~~ (27 Dec 2026, locally tested). ~~Emailing an answer from a case isn't possible yet~~ (27 Dec 2026, locally tested: "Email this answer") — [service-desk](modules/service-desk.md).
- ~~**AI apps:** `readCase` called the comments of a case "reply"~~ (27 Dec 2026, locally tested).
- ~~`/api/settings/integrations/health` answered any signed-in user~~ (27 Dec 2026, locally tested): admins only.
- Before phase F: `voice-bot-calls-smoke` with row security on placed one call instead of two, once in about a hundred runs (1 Jan 2027), cause unknown; its message now shows the state of each call.
- ~~Three test scripts (`voice-bot-calls`, `case-points-fixes`, `automation-step-handlers`) couldn't set up their workspace with row security switched on~~ (corrected 27 Dec 2026).

### Found while closing the backlog faults (27 Dec 2026), not changed

- **For the owner:** ~~may somebody copy a report-builder report that filters on a field hidden from them?~~ (refused; owner "A", 27 Dec 2026, locally tested). ~~Such a shared report opens with wrong rows for them~~ (a message instead; owner "A", 27 Dec 2026, locally tested). ~~A call campaign without a team lets anyone with Telephony call its leads: still wanted?~~ (yes, kept; owner "A", 27 Dec 2026).
- ~~Background jobs keep their place by the millisecond (`automation-engagement.ts`, `comm-reputation.ts`, `comm-analytics-rollups.ts`)~~ (27 Dec 2026, locally tested: they keep the exact time). When one database statement changed more messages than fit in a batch (2,000), the email statistics of every workspace stood still; the check in `comm-analytics-smoke` failed before and passes now.
- ~~Should a report that is all about one hidden field be closed?~~ (yes for the stage and the lead's status; reports by person, such as Rep performance, stay open; owner "A", 27 Dec 2026, locally tested). Dashboard widgets that aren't built on a report still follow the owner filter for them.
- ~~A customer who writes on WhatsApp without a name becomes a lead named after their number, so the lead's name shows the number to somebody from whom numbers are hidden (lists and lead page; the chats no longer do)~~ (27 Dec 2026, locally tested: they see “[number hidden]” as the name, and saving the lead keeps the number).
- ~~`addCalls` and `addDispositions` could be slow right after a very large import~~ (looked at 27 Dec 2026: each call or disposition finds its opportunity by the primary key, so nothing to change).
- ~~Deleting 25,000 opportunities or leads in one go reaches the 30-second limit~~ (27 Dec 2026, locally tested: eight small indexes in migration 0216; 300 leads beside 180,000 activities went from 5.9 s to 0.03 s) — [core-records](modules/core-records.md).

### Faster first contact (owner, 31 Dec 2026)

- **Built and deployed 31 Dec 2026 (`sha-6778466e`):** first call rules, tries and messages, a dialler that goes on by itself, booking pages, phone and browser alerts, results to Meta and Google — [first-contact](modules/first-contact.md), [plan](FIRST_CONTACT_PLAN.md). Not chosen: email alerts, a daily summary, WhatsApp to staff, visits.
- Owed: a real call with each phone system, a test alert, a test result.
- Later: the portals' own sign-in still answers differently for a blocked address ([portals](modules/portals.md)); the list of free staff times sends every person's id, large for big teams.

### Internal Tickets and the support inbox for cases (owner, 29 Dec 2026)

- **Internal Tickets, Release 1 (deployed 30 Dec 2026, `sha-3a1b4fa`, migration 0219):** tickets between staff, all inside the CRM. "Pass on" became "Assign", and the ticket and case pages got a new look the same day. Production accepted 30 Dec 2026. Left for the owner: switch it on for Unnati Vidya — [INTERNAL_TICKETS_PLAN](INTERNAL_TICKETS_PLAN.md).
- **Bulk actions for cases and internal tickets (owner, 29 Dec 2026):** deployed 30 Dec 2026, `sha-3a1b4fa` — [internal-tickets](modules/internal-tickets.md), [service-desk](modules/service-desk.md).
- **Planned, plan approved, not started:** "I approve this, but wait. dont build now". Release 1: receiving, acknowledgement, threading, sharing out, lead tagging, formatted replies. Release 2: virus scanner, sending files, merging. Wait for the owner's word — [SUPPORT_INBOX_PLAN](SUPPORT_INBOX_PLAN.md), [service-desk](modules/service-desk.md).

### Ideas to ask the owner about later (27 Dec 2026; planned, none started)

- An API key with the right to send email — [integrations-api](modules/integrations-api.md).
- ~~Super Admin: send an invitation again, and reset somebody's two-factor sign-in~~ (deployed 28 Dec 2026, `sha-2a316c8` — [platform-admin](modules/platform-admin.md)).
- Sandbox workspaces that don't send real messages (PA-7, H3, MH-10) — [platform-admin](modules/platform-admin.md).
- Rules for lead statuses like those for opportunity stages (#226) — [core-records](modules/core-records.md).
- Which view opens first: today a person's own default, then a shared one — [core-records](modules/core-records.md).
- ~~Making, changing and deleting a permission template isn't in the audit log the way roles are~~ (deployed 28 Dec 2026, `sha-2a316c8` — [access-permissions](modules/access-permissions.md)).

### WhatsApp settings, template types, reports, and the owner's answers (built 25–26 Dec 2026; deployed 27 Dec 2026)
What was built: [LEDGER](../LEDGER.md), entry of 26 Dec 2026. One migration, **0212**, applied on production 27 Dec 2026. What it leaves:
- ~~**Release steps:** look at the size of the audit log before the deploy, run the waiting repair once after it~~ done 27 Dec 2026 — [PAST_RELEASES](../ops/PAST_RELEASES.md).
- **To prove on Meta's test number before customers get it:** every template type, a template with a sample file, a bulk campaign with a Pause and a Resume — [setup guide, section 7](WHATSAPP_SETUP.md#7-to-prove-on-metas-test-number-before-customers-get-it).
- ~~A tick in a form's settings, "Also create the opportunity"~~ (built 26 Dec 2026, locally tested) — [core-records](modules/core-records.md).
- **Put off by the owner (25 and 26 Dec 2026):**
  - Engati connector: the owner has an account; later — [whatsapp](modules/whatsapp.md#pending).
  - A WhatsApp form's answers into lead fields, once a form is really used — [whatsapp](modules/whatsapp.md#pending).
  - One public-holiday list that First response and the WhatsApp reply times both skip — [reports-analytics](modules/reports-analytics.md#pending).
  - Field rules on activities' custom fields, with making the creation of an activity one transaction — [core-records](modules/core-records.md).
- **Small faults found and left:** ~~the Access check's Special rights tab still says Yes for report rights while Reports is off; a payout's invoice history doesn't check whether Payouts is on, and a partner invoice's link finds nothing once isolation is enforced; a campaign call's outcome that names another lead still closes the call; a call campaign's "next call" answers 400 instead of 404 for a campaign that isn't there~~ (27 Dec 2026, locally tested); the Create lead window may show a second "Create lead" button when the incoming-call window opens it (look in a browser).
- **Known limits, to revisit when they matter:** Settings reads up to 5,000 templates for each page; WhatsApp reports stop at 1,000,000 messages in a period; the opt-outs report reads the flag history without an index on the date; a campaign's results are counted again each time its page opens ([whatsapp](modules/whatsapp.md#known-issues--risks)); the import run's duplicate answers are per batch of 100 rows, and the preview doesn't know the phone or the workspace's duplicate rules (owner: leave, [data-import-export](modules/data-import-export.md)); some database checks stop in their own set-up with isolation enforced (`module-health`, `custom-fields`, `form-submit-side-effects`, `form-duplicates`, `form-drafts`, `phone-standardization`).

### Parked by the owner while the UI is fixed (23 Dec 2026, "park and note other things")
- **WhatsApp pilot** on Meta's test number (the Meta part and migrations 0209 and 0210 were deployed 25 Dec 2026 in `b0b244f`; off in every workspace); pilot completed by the owner 25 Dec 2026. ~~Team inbox and bulk campaigns through the Meta account~~ and everything of W12 to W17: built 25–26 Dec 2026, see the section above — [whatsapp](modules/whatsapp.md).
- ~~**Communications failure alerts** (G-10)~~ (deployed 28 Dec 2026, `sha-2a316c8`: notices to Super Admins and the server check — [communications-email](modules/communications-email.md)).
- **Data erasure and consent** (B4, erasure first; DPDP date 13 May 2027) — [security-secrets](modules/security-secrets.md).
- **Voice bot:** phone test and recognition comparison — [voice-bot](modules/voice-bot.md).

### Released 22–23 Dec 2026: what is left to check
- ~~CI red on `0804b8c` and on `089d65a`~~: fixed; CI green on `dfa57c8` and `b0b244f` (owner). **Left (moderate, below CI's limit):** `cron-parser` and `semver` inside BullMQ 5.81.4; the fix is BullMQ 6 (breaking), plan it separately — [security-secrets](modules/security-secrets.md).
- **Lead Details / Opportunity Details + Disposition form context (deployed `sha-e557fa0`, production accepted 22 Dec 2026)** — owner set UNext fields (MUJ Course first in Lead Details; Email + MUJ Course above Outcome). A masked-phone sales user sees the number hidden: confirmed by the owner 26 Dec 2026 — [core-records](modules/core-records.md), [telephony](modules/telephony.md).
- Permission-aware buttons (`useRecordAccess`, `useCanCreateAnyType`) + review fixes — [access-permissions](modules/access-permissions.md) (P2 ledger 21 Dec).
- Phone fill from linked calls (`linkCallLogToLead`), Applications page click-to-call — [telephony](modules/telephony.md) (P2 ledger 21 Dec).
- Smarter phone import (`phoneForImport` + "+" fallback guard) — [data-import-export](modules/data-import-export.md), [core-records](modules/core-records.md) (P2 ledger 21 Dec).
- MF-02 frequency-limit wording; X-06 Settings › Messaging sub-headings — [communications-email](modules/communications-email.md) (P2 ledger 21 Dec).
- Piece 3 **Batch C leftovers** + **Batch D** (incl. CA-20, DO-04), **migration 0207** template rename, IN-02 designed-template guard — [communications-email](modules/communications-email.md) (LEDGER 22 Dec). Owner browser checks passed 22 Dec (production accepted).

- **Voice bot: silence, slow start and two goodbyes (deployed in `dfa57c8`, container rebuilt and healthy 23 Dec 2026)** — owner will test later: one phone test and the recognition comparison — [voice-bot](modules/voice-bot.md).
- **WhatsApp through Meta:** deployed and piloted on Meta's test number 25 Dec 2026 — [whatsapp](modules/whatsapp.md), [setup guide](WHATSAPP_SETUP.md).

### Owner actions and checks
- **Email health false "Slow" for domain setup jobs (deployed in `dfa57c8`, reported 23 Dec 2026):** only due jobs count now, aged from when they became due — [communications-email](modules/communications-email.md).
- ~~**Call attribution fix (deployed `f771274`, 22 Dec)**~~ production accepted 26 Dec 2026: C3 done 22 Dec; C2, a UNext incoming call shows the right agent (owner) — [telephony](modules/telephony.md).
- **Opens and clicks on every workspace email to leads (deployed `f771274`, migration 0208 applied, 22 Dec; open + click verified in production)** — fast-open fix deployed `sha-a169e20` and production accepted 22 Dec (owner test 17:53 IST: scanner open "Opened automatically (not counted)", own open and click 17:54) — [communications-email](modules/communications-email.md).
- **Email message history shows only what matters + Latest activity fix (deployed `sha-0804b8c`, production accepted 22 Dec 2026)** — owner's 19:33 test email: Latest activity "Clicked"; history Queued, Delivered, Opened ×2, Link clicked, no brackets — [communications-email](modules/communications-email.md).
- **Rate-limit alerts for UNext sales users (deployed `sha-a169e20`, 22 Dec)** — per-person limit 300 → 1,200 requests/min, a refused live-notifications tab reconnects by itself, the alert names the person. **Owner check, 26 Dec: not clear yet.** After the fix there were still 3 alerts on 23 Dec and 2 on 24 Dec (two people), none on 25 and 26 Dec (holiday, Saturday; `sha-b0b244f` live since 25 Dec). No repeating screen found in the code; the cause can't be traced afterwards. Owner chose (A): the owner asks the two people whether they keep or reopen many lead tabs, and the next alert lists the busiest screens and requests (deployed 27 Dec 2026, `sha-9b80988`) — [security-secrets](modules/security-secrets.md) (LEDGER 22 Dec).
- Browser checks owed: Send email composer, import wizard, External push, template builder, click-to-call confirmation, hidden numbers, preference page, Email setup, Email health, timeline modal, platform email console, invitation and forced-change flows, WP-3O 14-step checklist, phase A screens (contextual Create forms, call chip, IP allowlist page, 2FA enrol, Activity/History tabs, phone settings, T19 block), G5 telephony checks (masked headers, Reveal audit), branding on a real device — [ui-design-system](modules/ui-design-system.md), [communications-email](modules/communications-email.md), [telephony](modules/telephony.md) (P2 ledger 16 Dec; phase-a HANDOFF; G5 telephony report).
- ~~Platform admins' 2FA enrolment on production~~ done (owner, 26 Dec 2026): on, backup codes saved, the owner is the only platform admin — [access-permissions](modules/access-permissions.md).
- Create **`support@unnatify.com`** and set the three Reply-To settings, then record the test — [communications-email](modules/communications-email.md) (P1 A5/I4). **Skipped for now (owner, 26 Dec 2026);** the Reply-To settings stay empty.
- ~~UNext template "Sales User - Phone Masked": confirm the Lead and Call ticks~~ all there, phone stays hidden (owner, 26 Dec 2026) — [access-permissions](modules/access-permissions.md).
- Old `ExternalPushAttempt.requestPayload.url` rows with raw URLs: clean up or keep (owner's call) — [integrations-api](modules/integrations-api.md) (Piece 1 report).
- Look at the UNext "MUJ Course" dropdown root-cause data (stored values vs options) — [core-records](modules/core-records.md) (P2 ledger 16 Dec).
- Try a dialler recording against a real MCube link — [telephony](modules/telephony.md) (P2 ledger 16 Dec).
- Adjust the AWS budget ("My Zero-Spend Budget" USD 1) once the alert email/incident owner (P1 input I3) is named; P1 inputs I1, I3, I5 and P2 I6, P3-I1/I5/I6 not recorded as answered — [communications-email](modules/communications-email.md) (P1/P2/P3 handoffs).
- `COMM_CLICK_TRACKING` is on but the real mail-client/scanner check (runbook Phase P) isn't recorded — verify — [communications-email](modules/communications-email.md).
- Runbook fix (archived P2/P3 runbook): M5 must set `COMM_DISPATCH_WORKLOADS` to all four workloads (already applied live) — [communications-email](modules/communications-email.md) (P2 ledger 15 Dec).
- Optional: rotate the comm-send key after the 15 Dec laptop prompt incident (coordinator: not needed); delete unused `my-first-configuration-set` — [communications-email](modules/communications-email.md).
- Website: publish the 30 facts updates and the six fee corrections in the CMS (**owner, 26 Dec 2026: later;** the six old, too low fees were still on the live site that day); live tool check (ZeptoMail, Groq, CRM); start the website CRM worker — [UNNATIVIDYA](../unnatividya/UNNATIVIDYA.md).

## 3. P2 — Before more customers (phase B rest, phase C)

### Communications hardening — [communications-email](modules/communications-email.md)
- **Independent review done 22 Dec** (see LEDGER): 3 important findings — SES events lost to the DLQ after a ~10-min Postgres/SNS outage (+ no redrive runbook); one workspace's SES configuration error pauses all workspaces (and platform mail) until restart; transient CRM/S3 failures burn the attempt budget → FAILED without a send — and 3 minor (stuck SENDING workspace rows keep credits reserved; bulk endpoint doesn't de-duplicate; no final payload size check). **All six fixed and deployed 22 Dec (`f99273c`)** — [communications-email](modules/communications-email.md).
- ~~G-10 service alerts beyond log lines~~ (deployed 28 Dec 2026, `sha-2a316c8`; done from the numbers the CRM already reads, without a `comm.service_alert` table); G-4 SHA256-only SNS verifier; G-11 auth-reserve read-back; G-17 separate comm DB roles (decide); keyed HMAC recipient hashes (owner, later) (P1 runbook gaps).
- Group 4 capacity: measured limits for comm containers and `comm_service`; measure the F6 runtime-role check on the VPS (P0 handoff; P3-22).
- Reputation enforcement (`COMM_REPUTATION_ENFORCE`) stays observe until the owner switches it; risk from Q4+Q7+Q11+Q14 (P3-01).
- Manual checks: builder in a real browser; rendering in Outlook, Gmail, Apple Mail (dark mode) (WP-3C).
- Follow-ups: ~~Views "Send message" subject field; DMARC warning in Email setup~~ (25 Dec 2026, locally tested); tenant-side UNKNOWN resolution (F8/G-W17); split mixed-rule bulk sends; stalled-runs list; held-run owner reassignment; tenant reputation panel; run-history read API; CAMPAIGN sender principal; unsubscribe-token message reference; flags in form builder/marketplace + API-keys `contactFlags` switch; scheduled email reports; refuse intents with TENANT_SEND_DISABLED + readiness flag; "reputation inputs incomplete" notice; concurrent-budget race test; approval binding to snapshot membership hash + role/team/template conditions; BLOCKED break-glass reopen (G-W5); live SES quota via heartbeat (G-W8); per-scope send mode (G-W4); tenant-sender credential check (G-W9); WP-3C UTM in plain text, renderer version, custom-HTML permission; DKIM DRIFTED + FAILED; bulk DNC firing automations; invitation deliveryStatus projection; IN-04 "See all" link (product call); client-domain invitations (idea) (P2/P3 ledgers and handoffs).
- Load/perf: F8, F10, F12; T28 CRM latency under load; spec §21 targets; production simulator run; F7 real-SES assumption; concurrent isolation harness (G-W18) (WP-3P; exit evidence).
- Drop unused 0177 tag index; real SES shapes for `GetConfigurationSet` (P1 review; WP-F).

### Phase B rest (operate safely) — [security-secrets](modules/security-secrets.md), [OPERATIONS](../ops/OPERATIONS.md)
- **B2-2 deployed and applied 22 Dec (`f99273c`; swap 4 GB on):** log rotation + memory limits on every service, PostgreSQL tuning (no swap, OOM-protected), Redis 512 MB noeviction, Node heap for web/worker. B2-1 baseline taken 22 Dec (16 GB, 4 CPU, no swap, disk 41%; website 660 MB → limit 1536m; voice bot 887 MB → 2g); images pinned (PostgreSQL 16.14, Redis 7.4.9, Caddy 2.11.4). Nothing owed (phase B plan).
- **B3-0/1/2 deployed and live 22 Dec (`f99273c`; Better Stack monitors + 3 heartbeats, `.env.ops`, 5-minute cron and log rotation installed; missed-heartbeat and test alerts proven by email and push):** `ops-check.sh` 5-minute host check + Better Stack heartbeat (D3/D4), `ops-metrics.ts --check`, restart of web/worker after 3 unhealthy checks. B3-3 Sentry masking is deployed 30 Dec 2026, `sha-3a1b4fa`; **the owner still sets the two alert rules in Sentry** ([MONITORING.md](../runbooks/MONITORING.md) section 5). **Still to build:** B3-4 access logs + 180-day shipping, B3-5 breach runbook (phase B plan; audit #29).
- App-files lifecycle rules; `SECRET_REJECT_PLAINTEXT` (optional) (P0 group 5).
- ml-service `scoring-models/` not in backups — fix before model scoring is switched on — [ai-ml](modules/ai-ml.md) (phase-b ledger).
- WAL archiving (restore to a point in time) at about 10 customers (phase-b ledger; release L of the audit).

### Phase C (sell to the first segment) — from the product readiness audit §8
- ~~MH-1 WhatsApp two-way~~ (deployed 25 Dec 2026, completed 26 Dec; journeys send it through their automation's WhatsApp steps) and ~~MH-2 SMS with DLT~~ (30 Dec 2026, local, see Portals) — [communications-email](modules/communications-email.md) (WhatsApp = Communications P4/P5).
- ~~Meta, Google and agency leads, with one set of capture rules for every push~~ (deployed 31 Dec 2026, `sha-6778466e`) — [LEAD_SOURCES_PLAN](LEAD_SOURCES_PLAN.md). Open:
  - Owner: a Meta app with a page and a lead form to try it for real; a Google Ads manager account with an approved developer token (only for reading costs); an example of what each agency's system sends.
  - Not tried against the real services: how long Meta keeps leads, tokens of a system user, an app in live mode.
  - Later: the button "Connect with Facebook", once Meta has approved the CRM's own app.
- MH-3 lead-source connectors, the rest (Shiksha, CollegeDunia, CollegeDekho, Careers360, LinkedIn lead ads, IndiaMART, JustDial, Sulekha, email parser) on the connector framework — [integrations-api](modules/integrations-api.md).
- MH-6 form builder upgrade (file upload, OTP phone, CAPTCHA, versioned consent, ~~dependent dropdowns~~ (26 Dec 2026, local; pickers driven by the catalogue still open), ~~UTM/gclid/fbclid~~ (27 Dec 2026, local)) — [integrations-api](modules/integrations-api.md).
- MH-8 more Indian telephony providers (Exotel; Knowlarity/Ozonetel/MCube native) — [telephony](modules/telephony.md).
- MH-10 trust hygiene (sandbox sink + banner H3/PA-7, whitepaper, ISO 27001 readiness) — [security-secrets](modules/security-secrets.md).
- Sales-led provisioning extras: welcome email, education starter template, region settings (PA-4, SAAS-6) — [platform-admin](modules/platform-admin.md).
- Admin safety: ADM-3 and ADM-4 built 25 Dec 2026 (locally tested), with handing over a person's records; left: the customer's own security policy (ADM-5) — [access-permissions](modules/access-permissions.md).
- Per-workspace plan limits for AI, voice and API spend (decision 3; PA-5) — [platform-admin](modules/platform-admin.md).
- Rest of full white-label (colours, platform mail from customer domains, invoice branding, favicons, own domains for form redirects) — [branding-domains](modules/branding-domains.md).
- Scale items that hurt even one larger customer: ~~BE-6 campaign throughput on the legacy path~~ (27 Dec 2026, local), ~~BE-7 "all time" reports~~ (locally tested, 23 Dec 2026), ~~BE-8 O(n²) fuzzy duplicate scan~~, ~~BE-14 journey enrolment~~ (27 Dec 2026, local) — [marketing](modules/marketing.md), [reports-analytics](modules/reports-analytics.md), [core-records](modules/core-records.md).
- Connector framework + Channels phases 1–3 (round-2 wave 5) — [marketing](modules/marketing.md), [integrations-api](modules/integrations-api.md).

## 4. P3 — Later phases

### Phase D — everyday usability — [ui-design-system](modules/ui-design-system.md), [core-records](modules/core-records.md)
- UI packages UI-04 to UI-24: built except UI-17 (with the ML fix), UI-23 (owner decision), the last checks of UI-24 and single open points. Exact state per package: [ui-design-system](modules/ui-design-system.md#pending).
- Counsellor top 15 (audit §4.5) and the old wave-4 list; student lead model: guardian and course of interest dropped by the owner on 25 Dec 2026 (custom fields instead); terminology still open (UX-73/74/75).
- Frontend foundations: ~~TanStack Query~~ (2 Jan 2027, release D, for five lists and their records), typed APIs, lint ratchet, ~~stale-response guards~~ (25 Dec 2026, local), server rendering for public forms, ~~workspace time zone~~ (FE-16; 27 Dec 2026, locally tested) (FE-2…FE-16) (audit §4.6; round-2 wave 6).
- ~~Lead page: 24–25 requests~~ (2 Jan 2027, release D: one answer for the page; [core-records](modules/core-records.md#done)).
- ~~Email normalisation (BE-27)~~ (25 Dec 2026, local; erasure left to B4); ~~undo for bulk delete~~ (BE-31; the recycle bin, 25 Dec 2026, local); last record-creation paths outside `createLeadForTenant` (phase A §7).

### Phase E — admissions suite — [applications-catalog](modules/applications-catalog.md)
- **Portals: deployed 31 Dec 2026 (`sha-6778466e`)** (covers MH-4, MH-5 and G5 below) — [portals](modules/portals.md). Plan: [PORTALS_PLAN](PORTALS_PLAN.md). Owner: the virus scanner in AWS ([OPERATIONS §4](../ops/OPERATIONS.md)), a trial with a real client domain, a Razorpay test account (the first gateway to try), one SMS account with DLT, a trial build with Claude from a design. Offer letters (MH-14) stay parked.
- ~~Portals: news and reminders by SMS or WhatsApp for people who signed in by phone only~~ (30 Dec 2026, local, in the second build).
- ~~**Portals, second build**~~: deployed 31 Dec 2026, in one release with the first — [PORTALS_2_PLAN](PORTALS_2_PLAN.md): journeys in parallel, application fields, automations, drop-off report, staff tools, news by SMS and WhatsApp, online interviews, applications in the report builder.
- Portals, small leftovers of the reviews of 30 Dec 2026: the API and AI apps can create an application straight in a stage that asks for fields (only the window asks); a privacy export has no own fields of applications; drawing a PDF could move to a worker thread; deleting a lead looks through the whole Application table, because its index starts with the workspace and the foreign key doesn't use it (about 2 ms per lead with 20,000 applications; matters only when thousands of leads are removed for good at once).
- **Portals, suggested to the owner on 30 Dec 2026** (what isn't in the second build above stays open: access for a parent, campus visits and exam slots, offer letters, more packs):
  - *For students:* campus visits and exam slots; access for a parent; offer letters (parked).
  - *Built in the second build:* automations from portal events, the results screen, the staff tools, fields of the CRM, online interviews.
  - *Business:* more packs (real estate, B2B), "Connect with Razorpay", taking back a refund request.
- ~~MH-4 applicant portal; MH-5 fee payments; G5 applicant uploads~~ (30 Dec 2026, local, see above); MH-7 lifecycle wiring (the admissions funnel report is built, 23 Dec 2026); MH-14 offer letters with e-sign; MH-12 counselling workspace; stage prerequisites (tasks, fees, approvals, SLA); document workflow (permissions, scanning, versions, retention); advanced eligibility conditions and snapshots; application sharing.

### Phase F — scale and foundations — [security-secrets](modules/security-secrets.md), [CRM](CRM.md)
- RLS enforcement only after a full staging test (prerequisites: F2 normalised email column, `processDueAutomationJobs` tenant context, ~~scheduled reports~~ (25 Dec 2026, local; also task, case, recommendation, stored report copy, webhook, app and journey jobs), MfaBackupCode bypass) (audit; P2/P3 handoffs).
- §4.1 scale items as customers grow: ~~BE-15 marketplace sync window~~ (25 Dec 2026, local), ~~BE-16 stuck sweeps~~ (25 Dec 2026, local; the few left need hundreds of workspaces: see [automations](modules/automations.md#pending)), ~~BE-19 overlapping ticks~~ (27 Dec 2026, local), BE-20 indexes, BE-22 one worker container, BE-23 pool/idle timeouts, ~~BE-28 NBA refresh stuck~~ (25 Dec 2026, local), BE-32 automation rate, BE-37 hot message counter, FE-5/FE-6, ~~PA-6 platform overview counts~~ (counted in the database; business figures such as renewals still open), ML-6 recompute, VB-3/VB-5 voice-bot capacity (audit §4.1).
- Code quality: ~~shared route wrapper~~ (deployed 1 Jan 2027, release B: `route()`; 9 older wrappers stay for a reason, old routes move over when they are touched), zod validation (83 of 467 handlers that read a body check it against a schema, 1 Jan 2027), 737 swallowed errors (1 Jan 2027; releases B, E and M of the audit) (27 Dec 2026, locally tested: a failed audit entry, automation, webhook, app event, notification or search for an owner now writes a `background_step_failed` log line and one grouped warning, `src/lib/server/background-step.ts`; the rest are clean-ups and optional reads), unused code (22 tables, 23 exports, 19 files, 6 packages), duplicated normalisers/HTTP delivery/claim mechanisms/audit writers, cron routes duplicating worker jobs (BE-3) (audit §5).
- Off-boarding a workspace (BE-26/PA-2); WP15 measured scale (500 users / 2M leads / 250-user tenant) (Sep audit plan).

### Phase G — general SMB and delighters
- MH-13 Google/Microsoft sign-in then SAML; MH-15 calendar and email sync + `.ics` invites (G3); MH-19 ~~targets~~ (27 Dec 2026, local), quotas, forecasting; MH-21 products/quotes/invoices (CPQ-lite) — [access-permissions](modules/access-permissions.md), [reports-analytics](modules/reports-analytics.md).
- P1 must-haves: MH-11 counsellor Android app with SIM call logging; MH-16 email/push/digest notifications (G2, H2; @mentions in notes with an in-app notification are built, 23 Dec 2026); MH-17 partner lead registration and performance (G6) — [rewards](modules/rewards.md); MH-18 ~~dependent picklists, validation rules~~ (built 25 Dec 2026, local), education starter pack; MH-20 ~~OpenAPI reference (G7)~~ (built 27 Dec 2026, local), Zapier/Pabbly/Make apps — [integrations-api](modules/integrations-api.md).
- P2 must-haves: Hindi interface, multi-currency, custom objects, landing pages, ISO 27001, entrance test and interview scheduling.
- Delighters (audit §7.3): WhatsApp-first counsellor inbox; AI summaries of human calls (planned, models tested 30 Dec 2026, building not approved: [CALL_TRANSCRIPTION_PLAN](CALL_TRANSCRIPTION_PLAN.md)); ~~speed-to-lead autopilot~~ (31 Dec 2026, local) + missed-call number; AI chat widget / WhatsApp bot from the knowledge base (G10); ~~counselling booking links; power/progressive dialler; conversions back to Google/Meta~~ (31 Dec 2026, local, [first-contact](modules/first-contact.md)); publisher scorecard; student referral programme; per-rep email sequences.
- Not this round (round-2 §7.7): G4 Counseling workspace, G8 languages, G9 offline/installable app, H5 unused ReportDefinition table.
- Marketplace connectors beyond lead sources (round-2 wave 8 catalogue) — [integrations-api](modules/integrations-api.md).

### Communications later phases — [communications-email](modules/communications-email.md)
- P4 WhatsApp outbound: ~~Meta Direct, templates~~ (25–26 Dec 2026); left: Engati, routing, metering. P5: ~~inbound, two-way inbox, WhatsApp campaigns~~ (25–26 Dec 2026, local); left: multichannel campaigns and fallback; P6 hardening and full acceptance. BYO SES: deferred by owner.

### After launch (owner decisions)
- Razorpay subscription billing (decision 3) — [platform-admin](modules/platform-admin.md).
- **The ML fix (ML-1…ML-13, ML01–ML21), then switch model scoring back on** (decision 6); ~~also the job `scoring.recomputeSelfLearning`~~ (checked 27 Dec 2026: works); AI-1…AI-7 — [ai-ml](modules/ai-ml.md).
- **The voice bot** (resumed 22 Dec; silences/slowness fixed locally, Sarvam added): wave G part 2 live test list, stop-list removal screen, VB-2 compliance (~~UTC quiet hours~~: checked 27 Dec 2026, they follow the workspace's time zone; NCPR/DND scrub, AI/recording notice, minors), VB-3 call cap, VB-5 knowledge processing isolation — [voice-bot](modules/voice-bot.md). (The four wave-F choices were reviewed 22 Dec: decisions 37–40.)

### LeadSquared checklist gaps (verified 22 Dec 2026)

The 301 unticked items of the old checklist were checked against the code on 22 Dec 2026: 29 done, 156 partly done, 100 missing, 2 obsolete, 1 declined, 13 rubric. The verdict for each item, with evidence, is in [LEGACY_GAP_CHECKLIST_OPEN.md](LEGACY_GAP_CHECKLIST_OPEN.md). `#n` = item number there. Gaps already listed elsewhere in this backlog (MH-x, UI-xx, B4, phase F) are named here, not repeated.

**Whole modules not built — each needs an owner go-ahead and a plan before any work**
- Counselling operations (#80–#99; partial bases: task playbooks, call-script objections, reassignment history, document checklist) = G4/MH-12, phase E — [applications-catalog](modules/applications-catalog.md).
- Quality management and supervisor coaching (#129–#147) — [service-desk](modules/service-desk.md).
- MCP server for AI apps and agents (#180–#198) — version 1 deployed 27 Dec 2026 (`sha-9b80988`); [version 2](modules/mcp.md#version-2-27-dec-2026) (saved AI reports and eleven more additions) deployed 27 Dec 2026 (`sha-fa03a99`), migration 0214; [version 3](modules/mcp.md#version-3-28-dec-2026) (targets, marketing results, course advice, set-up check, automation and journey drafts, morning brief, import help) deployed 28 Dec 2026 (`sha-2a316c8`); ideas not built yet: [mcp, Pending](modules/mcp.md#pending).
- ~~Ring time of a call in a column of its own, and the correction of UNext's old calls~~ (deployed 28 Dec 2026, `sha-2a316c8`; 2,818 calls corrected that evening). Optional: MCUBE doesn't send `ringTime` yet; only the ring time of new calls stays empty — [telephony](modules/telephony.md#pending).
- ~~Recordings: a speaker button and a player window, answered calls only, the same everywhere~~ (deployed 28 Dec 2026, `sha-5f881b7`; a real MCUBE recording plays) — [telephony](modules/telephony.md#pending).
- ~~Too many requests: old unread calls popping up in every tab, lists asked for again by each tab~~ (deployed 28 Dec 2026, `sha-5f881b7`) — [security-secrets](modules/security-secrets.md), [telephony](modules/telephony.md).
- ~~WhatsApp's blue ticks are hard to tell from the grey ones~~ (deployed 30 Dec 2026, `sha-3a1b4fa`) — [whatsapp](modules/whatsapp.md).
- ~~The email speed test in CI fails by chance~~ (its arrivals are the same in every run now; in `5f881b7`).
- ~~Imports that failed, were rejected or were cancelled before the next release may still hold their rows (names, phones, emails)~~: cleared 14 days after they ended (owner: yes; deployed 28 Dec 2026, `sha-2a316c8`) — [data-import-export](modules/data-import-export.md).
- ~~Call outcomes list and linked records of tasks don't check what the person may see~~ (fixed locally 26 Dec 2026, P2 in [mcp](modules/mcp.md)).
- **Found while building it, in today's CRM** (the MCP tools have their own checks for these). Struck through: closed on 27 Dec 2026, deployed 28 Dec 2026 (`sha-2a316c8`):
  - *Access:* ~~creating an activity skips the workspace check of the linked record for people with "All records" (`assertActivityLinksAllowed`); a role with leads or tasks set to "none" still sees lead names and phones in the call log report, and tasks in Task productivity; `/api/telephony/call-recordings` and `getCallLogForUser` don't check the role's level for leads and opportunities; some report routes don't check the catalogue's module (cases, campaign ROI, journeys, attribution, suggested actions)~~ — [access-permissions](modules/access-permissions.md), [reports-analytics](modules/reports-analytics.md).
  - *Hidden fields:* ~~the email history shows a hidden field's value that was merged into an email~~ (27 Dec 2026, locally tested; a hidden lead **name** in the text of an email is still open); hidden columns can still be filtered in the CRM's own lists (meant for shared views); ~~chat search with 1 to 3 digits, or part of an email address, matches hidden names~~ (27 Dec 2026, locally tested); ~~call transcripts are sent to the browser though not shown~~ — [access-permissions](modules/access-permissions.md).
  - *Names of linked leads:* ~~the activity list, the task list and the global search's tasks name a linked lead or opportunity also when the person can't open it~~; `stageHistory` and the reports by stage or lead status don't follow those fields' hiding. ~~A task names the tasks it waits for and its parent task also when they can't be opened; the Applications page names an applicant whose lead can't be opened~~ (27 Dec 2026, locally tested).
  - *Small faults:* ~~"Learn from results" in scoring fails (`recomputeSelfLearning`, uuid = text)~~ (checked 27 Dec 2026: works, `self-learning-scoring-smoke`); ~~a call that isn't yours answers differently from one that doesn't exist~~ (looked at 27 Dec 2026, left: the ids can't be guessed, and "you don't have access" tells a colleague more); ~~`getChat` paging mixes milliseconds and microseconds~~ (checked 27 Dec 2026: it keeps microseconds); ~~call reports show a staff email where the name is empty; type lists also return types closed for viewing; the "Overdue" view tab counts cancelled tasks~~ (27 Dec 2026, locally tested); headline figures are always INR and India time; an email that needed an approval loses "made by AI" in its history.
- **Found while building version 2 (27 Dec 2026), in today's CRM, not changed:**
  - ~~Leads can't be filtered by their last activity~~ (27 Dec 2026, local).
  - ~~Saving a campaign doesn't check that its author can open the chosen view or list~~ (27 Dec 2026, local); where approval isn't required, a template that is still a draft can be sent — [marketing](modules/marketing.md).
  - ~~An admin can change another person's private view by its id (`updateSavedViewForTenant`)~~ (27 Dec 2026, locally tested).
  - ~~Opening a closed case again doesn't clear when it was solved; a case's message history doesn't check that the reader may open the linked lead~~ (27 Dec 2026, locally tested) — [service-desk](modules/service-desk.md).
  - ~~A role without Leads can't call or message from an opportunity~~ (27 Dec 2026, owner: an opportunity has its own name, phone and email; locally tested — [access-permissions](modules/access-permissions.md)); a call campaign on opportunities uses up an attempt for such an agent — [telephony](modules/telephony.md).
  - ~~The approval of a scheduled report doesn't cover later changes to the view it draws from (`scheduleApprovalKey`)~~ (27 Dec 2026, locally tested). ~~In the same way, people editing a view change the audience of the campaigns and journeys that still read it; an AI app can't.~~ (27 Dec 2026, locally tested: the window says what reads the view, before a change and before a delete)
  - ~~Reports of the older report builder still send their filter definition to people who only view them; the inbuilt reports accept an owner filter from someone who has Owner hidden~~ (27 Dec 2026, locally tested) — [reports-analytics](modules/reports-analytics.md).
  - A task title written by an automation can hold a lead's name, and old emails without a field list are held back whole.
  - ~~A continuous journey enrols people but sends nothing~~ (27 Dec 2026, local) — [marketing](modules/marketing.md).
- Partner Portal 2.0 rest (#60, #63, #65–#68, #72, #76–#78: onboarding/KYC, deal registration = MH-17, tiers, content hub, co-marketing, preferences, partner triggers, partner API; channel reports partly built 23 Dec 2026) — [rewards](modules/rewards.md).

**Rewards and payouts** — [rewards](modules/rewards.md)
- Payout risk controls (owner, 26 Dec 2026: no partners yet, so not urgent; build them before the first partner is paid): duplicate-payout detection, cycle lock, recalculation preview, approver ≠ creator (#23, #256); reconciliation workflow (#24); clawbacks and rule simulation (#254, #257).
- Gamification economy and governance (#25, #252), seasons/missions (#249), team/partner-org competitions (#253).
- Partner: branch/finance contacts (#61), finance/referral-only role templates (#62), field-level sharing (#64), partner Views/scorecards (#73), document expiry/verification (#74), lead-ownership disputes (#71).

**Applications** (most = phase E MH-4/5/7/14) — [applications-catalog](modules/applications-catalog.md)
- Offers (#50), fee milestones (#51), ~~application triggers and actions (#54, #55)~~ (27 Dec 2026, locally tested), ~~import/export (#58)~~ (27 Dec 2026, locally tested), granular permissions (#57), detail-page payments (#52; ~~communications~~ 27 Dec 2026, local), ~~conversion flow (#53)~~ (checked 27 Dec 2026: an application started from an opportunity takes over its owner, source and opportunity), eligibility and stage gates (#48, #49).

**Forms** — [integrations-api](modules/integrations-api.md)
- Submission review queue / approval before record creation (#30); submission→version link and per-version embed (#26); the exact question where people leave a form (#241). Dynamic fields, signed context, file limits, consent = MH-6 and B4-4 above (#27, #29, #240, #242).

**Platform, entitlements and admin** — [platform-admin](modules/platform-admin.md)
- Module-aware workers, seeders, imports and Views (report datasets are done), demo data, retention, packaging and contract tests (#170, #173–#176, #178, #179); module usage telemetry (#171); per-module set-up checklist (#177); tenant wizard limits/connectors (#168).
- Settings change management (#262) and dependency map (#263; 27 Dec 2026, locally tested: what uses a thing is shown before it is deleted, there is no map page); scored tenant readiness (#264); ~~one readiness/health dashboard (#19, #260)~~ (27 Dec 2026, locally tested: Super Admin › Overview, “What needs attention”); sandbox/live separation (#40, #281 = PA-7/H3).

**Security and compliance** — [security-secrets](modules/security-secrets.md), [access-permissions](modules/access-permissions.md)
- ~~Permission review centre / effective permissions (#120)~~ (Access check page, 25 Dec 2026, locally tested); ~~automated RBAC matrix test (#20, #213) and isolation tests per route (#214)~~ (`scripts/access-matrix-smoke.ts`, 25 Dec 2026, locally tested; has its own CI step); ~~login-failure and export-activity dashboards (#38, #121)~~ (25 Dec 2026, local); retention purge approval and exceptions (#122); field classification (#125); field-level encryption (#124, decide if needed). SSO (#39, #119) = MH-13; erasure engine (#123) = B4.

**Core records and data** — [core-records](modules/core-records.md), [data-import-export](modules/data-import-export.md)
- ~~Opportunity stage governance: required-before-stage rules, lost reasons, stage SLA (#232)~~ built 27 Dec 2026, locally tested ([core-records](modules/core-records.md)); lead status transition rules / required fields by status (#226); ~~custom-field lifecycle (#212)~~ (27 Dec 2026, locally tested: where a field is used is shown before it is deleted; no "retired" state, a delete stays final); ~~activities calendar mode and edit history (#234, #235)~~ (declined by the owner, 25 Dec 2026); approval-task type (#238).
- ~~Import rollback (#33, #273)~~ (27 Dec 2026, locally tested: "Undo" for leads and opportunities, [data-import-export](modules/data-import-export.md)); ~~bulk field update with preview and undo (#275)~~ (25 Dec 2026, locally tested); data-quality rule engine (#35, #227); lineage view (#276); unified request history (#270).

**Automations, reports, connectors** — [automations](modules/automations.md), [reports-analytics](modules/reports-analytics.md), [integrations-api](modules/integrations-api.md)
- ~~Sub-automations (#284)~~ (checked 27 Dec 2026: they exist, the step “Run another automation” with a guard against going round in circles, and “Max runs per record”); destructive-action approval (#287).
- Marketplace: tenant quotas (#114), permission diff on upgrade (#115), ~~uninstall dependency scan (#116)~~ (27 Dec 2026, locally tested); connector OAuth/sync engine (#32, connector framework above); ~~telephony credential-expiry alerts (#280)~~ (27 Dec 2026, locally tested: judged by real calls that could not be started); general event replay (#282); ~~API reference (#269 = G7/MH-20)~~ (built 27 Dec 2026, local).

**Telephony** — [telephony](modules/telephony.md)
- ~~Click-to-call from Views row actions and global search~~ (#102; 25 Dec 2026, local); ~~callbacks in the Tasks calendar (#107)~~ (settled 25 Dec 2026: a callback time on an outcome makes a task on that day, which the calendar shows); telephony automation actions (assign to queue, escalate) (#109); recording notice (#110 = B4-7).

**DevOps** — [OPERATIONS](../ops/OPERATIONS.md)
- ~~Migration lint (#149)~~, ~~release notes/env diff automation (#152, #167)~~, ~~queue pause/resume (#160)~~ (25 Dec 2026, local); staging environment (#151); latency/slow-query monitoring (#157); user-flow synthetic checks (#158); maintained browser suite (#165); central log search (#159); demo scenario map and demo health check (#219, #223).

**Foundations (phase F code quality)** — [CRM](CRM.md)
- Shared lookup resolver (#14, #204), condition metadata service (#16), sensitive-action registry (#17), job registry with module keys (#18), consolidated manifests (#199), bounded-service folders (#200), CRUD event contract (#201), list/detail API contracts (#202, #203), policy and mutation helpers (#205, #206), state-machine constraints (#208), resilience tests (#272), performance budgets (#271, UI-22).

## 5. P4 — Housekeeping and old parked minors (verify before acting)

- ~~AI Assistant sends a temperature that Claude models refuse~~ (left out for Claude model names, `chatSamplingParams`; checked 27 Dec 2026) — [ai-ml](modules/ai-ml.md).
- Phase A data/automations minors: M1 (0160 not re-run safe), M3, M4, M5, M6, M7, `escalate_case` self-wait — [automations](modules/automations.md) (FIX-A; final-review).
- Phase A messaging/phone minors M-1 … M-17 (M-14 gone; **M-1, M-4, M-8, M-9, M-12, M-16 checked 27 Dec 2026: fixed or left on purpose**, see the module docs): SMS/WA campaign stopped by unparseable phones, scores in AI context and reports while scoring off, raw-phone scoring on create, 500 vs 403 on self-learning routes, ~~AI spend gaps~~ (26 Dec 2026, local), UTC exclusion windows, dedupe merge non-E.164, `{{phone}}` throw on review-flagged leads, unindexed inbound phone lookups, tenant-wide popup context, disposition ids from the request, plain-text connector webhook token, dead code, export downloads without access re-check, demo seed using real mobile ranges; I-7/I-8 not done by design; security M5 utm cap — [telephony](modules/telephony.md), [marketing](modules/marketing.md), [ai-ml](modules/ai-ml.md), [security-secrets](modules/security-secrets.md) (final-review/messaging-phone.md; FIX-B).
- Phase A UI minor M8 create-opportunity-dialog re-fetch; telephony parked M4, M7, M14, M15, M16 — [telephony](modules/telephony.md), [ui-design-system](modules/ui-design-system.md).
- Final-gate carry: `form-submit-side-effects-smoke` stale admin fixture (phase-a HANDOFF §2). (`voice-bot-knowledge-smoke` passed on 22 Dec.)
- ~~Background jobs rebuild the user without the MFA gate (phase-a HANDOFF §6)~~ (they apply it, `acting-user.ts`; read 1 Jan 2027) — [access-permissions](modules/access-permissions.md).
- ~~Privacy erase deletes files before rows; failed export leaves an unreferenced file~~ (checked 27 Dec 2026: rows go first, and a failed export removes its file) — [data-import-export](modules/data-import-export.md).
- Custom diallers store only `httpStatus` (owner not decided) — [telephony](modules/telephony.md).
- Piece 4 wizard limits (~~30 s preview~~ (20,000 rows take a second since 26 Dec 2026, local), newest-50 status, header actions crowded; no dup-rule preview: owner, 26 Dec 2026, leave) — [data-import-export](modules/data-import-export.md).
- Piece 2 limits (designed TRANSACTIONAL templates, legacy plain text, unfilled custom fields in simple templates); Piece 1 masking by parameter name — [communications-email](modules/communications-email.md).
- ~~In a window with a title or text of several lines, the close x sits halfway down the right side~~ (27 Dec 2026, locally tested: beside the first line, `src/components/common/standard-dialog.tsx`).
- Small screen faults seen 26 Dec 2026, also in production: ~~at about 1024 px wide a record's name is cut to a letter or two when the Forms button shows~~ (fixed 26 Dec 2026, locally tested); ~~a case with a very long subject hides its number in the page header; with text at 200% the Call button on the lead's contact card sticks out over the next card~~ (27 Dec 2026, locally tested) — [ui-design-system](modules/ui-design-system.md).
- ~~AI assistant › Usage and cost lists the features by their code names~~ (27 Dec 2026, locally tested) — [ai-ml](modules/ai-ml.md).
- Browser checks (`scripts/ui-*.cjs`, 56): run with `scripts/ui-smokes.sh`; ~~320 px with text at 200%~~ (dropped by the owner, 25 Dec 2026), ~~Playwright as a dev dependency~~ (owner: stays outside), ~~four AI checks that need a provider~~ (owner: only for a release that changes the AI assistant); ~~application numbering with 200% text on a desktop~~ (fixed 26 Dec 2026); ~~"Create template" closing on Escape~~ (checked 27 Dec 2026: it asks first) — [ui-design-system](modules/ui-design-system.md).
- ~~Old admin pages `rate-limits`, `retention`, `usage` (UI stubs in July)~~ settled 22 Dec: they read real API routes; browser look owed — [platform-admin](modules/platform-admin.md).
- ~~Pin the Caddy image version~~ done in B2-2 (`caddy:2.11.4-alpine`, deployed 22 Dec) — [OPERATIONS](../ops/OPERATIONS.md).
- Commercial pricing sheet (outer workspace) is Supabase-era: refresh before use — [CRM](CRM.md).
- Old LeadSquared checklist: verified 22 Dec 2026; gaps moved to P3 "LeadSquared checklist gaps" above. Small follow-ups from it: a real-file browser check of a partner invoice PDF on S3 (#21); ~~click-to-call from Views rows and global search (#102)~~ (built 25 Dec 2026, local).

## 6. Unverified claims to settle

| Claim | What would settle it |
|---|---|
| `0373aa6` was deployed on 13 Dec as its own release | `deploy/vps/.deploy-history` on the VPS |
| Sept 2026 VPS upgrade (`9c3b95f` → `80bb5bd`…) date | `.deploy-history` / owner |
| Click tracking manual scanner check done | owner |
| ~~Better Stack monitor and heartbeats configured~~ settled 22 Dec: App up + API up (with certificate expiry), Ops check / Nightly backup / Weekly restore test heartbeats; alerts proven | — |
| AI-1/AI-2 closed by phase A caps and decision 20 (AI-1: limits counted strictly since 26 Dec 2026, local) | code read of `ai-assistant.ts` send path |
| ~~UI-06 U10 lead bottom-bar `tel:` anchor~~ settled 22 Dec: the bar calls `handleClickToCall` (no `tel:`); `tests/hidden-phone-calling.test.ts` forbids `tel:` on the lead pages | — |
| Hidden-number popup → new lead gets the call's number (21 Dec linked-call fill, deployed in `05c5c97`) | live test with a hidden-phone user after deploy |

## 7. Website (summary; details in [UNNATIVIDYA.md](../unnatividya/UNNATIVIDYA.md#pending))

- P1: publish facts and six fee corrections; live tool check; start the CRM sync worker; review weekly source evidence; Search Console/Bing; real email and CRM delivery checks.
- P2: Amity awarding-entity and January 2027 questions; deferred claims verification; full field-level verification incl. NRI fees.
- P3: persistent snapshot/caching/shared rate limits; content and UI expansion; remaining Aug master-plan SEO items (verify first); Lighthouse and mobile screenshot checks; marketing channels.

# Product readiness audit: CRM, ML service and voice bot

**Date:** 2026-12-03  
**Scope:** everything under `crm/` — the Next.js app, API, worker, database migrations, `ml-service/`, `voice-bot/`, deployment and CI. Not reviewed: `apps/unnatividya` (the website) and the outer `crm-saas` folder.  
**Status:** findings only. **Nothing has been changed in the code.** Nothing gets built until you decide; questions come one at a time (section 10).

**Decisions that shaped this audit**

| # | Question | Your answer |
|---|---|---|
| 1 | Who is it sold to? | **Both, education first.** Lead with Indian education buyers (universities, colleges, ed-tech, online-degree aggregators, study-abroad and admission consultants). Keep the core usable as a general small-business sales CRM. |
| 2 | Scale in the first 6–12 months | **Medium:** 10–50 customer workspaces, up to 500 users, a few million leads, campaigns of 50,000+ recipients. **At launch: 2–3 customers** on the current VPS (4 vCPU, 16 GB, 200 GB NVMe), upgraded as you grow (question 6). Off-server backups and monitoring are launch requirements. Most throughput work (section 4.1) can follow growth. |

**How it was done**
- Eight read-only reviews ran in parallel: security; backend reliability and performance; frontend code quality; everyday UX; settings, platform admin and SaaS readiness; ML, AI and voice bot; operations, testing and compliance; market feature gaps.
- Each review re-checked the earlier whole-codebase review (`docs/UI_UX_ROUND_2_PLAN.md`, Part B) and marked every old finding fixed, partly fixed or still open.
- I re-read the code for every Critical item and for most of the High items before putting them here (section 9 lists what was verified).
- The eight full reports, about 470 KB with file:line evidence for every finding, are in [`docs/product-readiness-audit/`](product-readiness-audit/). This document is the summary and the plan; the reports hold the detail.

**Severity**

| Level | Meaning |
|---|---|
| **Stop-ship** | Must be fixed before the first paying customer. It is exploitable, loses or corrupts customer data, breaks the law, or breaks a headline feature. |
| **High** | Fix within the first month of selling, or before the scale target is reached. |
| **Medium / Low** | Planned improvement. |

**Effort**
- For code fixes: **S** is under half a day, **M** is about a day, **L** is several days.
- For product features (section 7): weeks, for one experienced developer.

---

## 1. The verdict

**The product is broad and much of it is well built. It isn't ready to sell yet**, for three reasons:

1. **There is a set of serious but mostly small bugs.** None of them shows up in a demo. Each would hurt a real customer:
   - A role with "All records" quietly becomes a workspace admin.
   - Any user who can edit automations can write any database column (and inject SQL) through the "update field" step.
   - The public form endpoint lets anyone overwrite a lead if they know its id.
   - Leads that arrive through public forms are not assigned by the distribution rules.
   - The commission, points, badges and distribute automation steps never run.
   - Calling quiet hours are checked in UTC, so calls are blocked all morning and allowed late at night in India.
   - Messages can be sent twice.
   - The predictive scores are trained on the outcome itself.
   
   Most of these take hours to a day each. Together they are about **3–4 weeks** of focused work (section 3).
2. **The business around the software is missing.** There are no off-server backups, no alerting beyond Sentry, no billing, no Terms, Privacy Policy or DPA, no proper invitation emails, no way to off-board a customer, and no DPDP consent capture on forms. A live voice-bot bug is still open in production.
3. **The features Indian education buyers decide on are thin**, though the foundations exist:
   - WhatsApp is send-only and nothing is logged on the lead.
   - Email uses a hand-written SMTP client.
   - SMS has no DLT fields.
   - There are no lead-source connectors for Shiksha, CollegeDunia, CollegeDekho or Meta/Google lead ads.
   - Plivo is the only telephony provider.
   - There is no applicant portal, no fee payments, and applications aren't linked to leads.

**What's genuinely strong, and worth selling on:**
- call centre depth;
- the Hindi/English/Hinglish voice bot (later: it isn't offered at launch, see question 8);
- lead distribution with simulation and a fairness report;
- partner commissions, payouts and invoices (no education CRM benchmarked has this);
- gamification;
- about 50 inbuilt reports with scheduled PDFs;
- an included service desk;
- governance: field permissions, approvals, audit, SCIM and MFA;
- module entitlements per workspace;
- India hosting.

**Code health:**
- 2,244 unit tests pass (186 files, 18 s); TypeScript reports 0 errors; lint reports 0 problems; npm audit of the `crm` lockfile finds 0 vulnerabilities.
- But the lint result is flattering: 13 bug-catching rules are switched off, and turning them on gives 3,970 warnings. 134 of the 186 unit-test files (about 72%) mock the database.

**Fastest credible path to revenue:** sell first to online-degree aggregators, ed-tech sales teams and study-abroad consultancies. They live on calling, partners and pre-application work, which the product already does well. Before that, finish:
- the stop-ship fixes,
- the operations and legal basics,
- WhatsApp, email/SMS with DLT and lead-source connectors.

The market report estimates about **8–10 weeks with 2–3 developers**, or **10–12 weeks** with the full white-label decided in question 7. Mid-size colleges additionally need the admissions suite (portal, payments, applications linked to leads), roughly another 8–12 weeks.

---

## 2. Findings at a glance

| Area | Report | Stop-ship / Critical / Blocker | High | Medium | Low / Polish |
|---|---|---|---|---|---|
| Security | [01](product-readiness-audit/01-security.md) | 0 Critical (7 High treated as stop-ship below) | 7 | 10 | 4 |
| Backend reliability, data, performance | [02](product-readiness-audit/02-backend.md) | 3 Critical | 14 | 21 | 6 |
| Frontend code quality | [03](product-readiness-audit/03-frontend.md) | 0 | 6 | 11 | 8 |
| Everyday UX (reps and counsellors) | [04](product-readiness-audit/04-ux-core.md) | 0 | 14 | 34 | 29 |
| Settings, platform admin, SaaS readiness | [05](product-readiness-audit/05-admin-saas.md) | 4 Blocker | 16 | 21 | 11 |
| ML, AI assistant, voice bot | [06](product-readiness-audit/06-ml-ai-voice.md) | 1 Critical | 9 | 10 | 9 |
| Operations, testing, compliance | [07](product-readiness-audit/07-ops-compliance.md) | 4 Blocker | 9 (OPS-4 withdrawn) | 13 | 9 |
| Market feature gaps | [08](product-readiness-audit/08-market-gaps.md) | 10 P0 must-haves | 11 P1 | 7 P2 | 20 delighters |

Several reviews found the same problem from different angles. Each one appears **once** in sections 3–4, with all its IDs.

---

## 3. Stop-ship list: fix before the first paying customer

### 3.1 Security and permissions

| # | Problem | IDs | Effort |
|---|---|---|---|
| 1 | **"All records" access makes a role a full workspace admin.** `isTenantAdmin` is true when `recordAccess === "ALL"` (`auth-admin-postgres.ts:345`). An admissions head or analyst role can then create admins, issue API keys, read integrations, run privacy erasures, and bypass every module restriction. | SEC-1, ADM-1 | M |
| 2 | **Automation "update field" writes any column, and the column name is pasted into SQL** (`automations-postgres.ts:283-303`). Anyone allowed to edit automations can set `tenantId`, `ownerId` or `deletedAt` on every new lead, or inject SQL through a field name containing `"`. | BE-1 | S |
| 3 | **The unauthenticated public-form submit trusts record ids sent by the caller** (`_context.leadId/opportunityId/activityId/ownerId`). Anyone who has a record id can overwrite that lead's phone and email, an opportunity's amount and stage, or an activity, without signing in. | SEC-4 | M |
| 4 | **Stored XSS through a form's redirect URL** (`javascript:` is accepted). Also, any signed-in user, partners included, can edit any form, including the live admissions form. | SEC-2 | S (validation) / M (separate origin) |
| 5 | **Exports skip role, module and admin checks.** Any user can export the full audit log and the partner list. TEAM users get every payout and activity. Sending `columns: []` skips the sensitive-field approval. | SEC-5 | M |
| 6 | **The automation webhook step can send every new lead to any URL.** It has no outbound-safety guard, no timeout, follows redirects, and runs inside a database transaction (one slow endpoint can tie up the connection pool). | SEC-6, BE-5, SEC-11 | S (guard + timeout) / M (move out of the transaction) |
| 7 | **The communications provider webhook uses one global secret.** The secret is also accepted in the URL and compared non-constant-time, and the workspace comes from the query string. Anyone holding it can inject events into any workspace and fire its automations. | SEC-7 | M |
| 8 | **The hand-written SMTP client:** no STARTTLS (passwords go in clear text on port 587), no CR/LF stripping (lead names from public forms can inject SMTP commands), no dot-stuffing, and error replies aren't recognised. Replace it with nodemailer, which the system emails already use. | SEC-3, BE-13, LEGAL-4 | S–M |
| 9 | **AI "confirm and send"** doesn't check that the user can see the record or that the recipient belongs to it. The "approval required" setting can also be bypassed through `POST /api/communications/outbox`. | AI-2 | S |
| 10 | **Browser caches survive sign-out, sign-in and impersonation.** The next person in the same tab can see the previous workspace's users, statuses, fields and forms. | FE-1, FE-22 | S |
| 11 | **Secrets stored as plain text:** API keys, SMTP and HTTP provider passwords, inbound-webhook secrets, external-integration secrets, TOTP seeds. Plivo, AI, voice and marketplace keys are already encrypted. | SEC-10, SEC-18 | M |
| 12 | **MFA can be moved to a new authenticator without the current code or password.** MFA is optional even for platform admins. | SEC-8, SEC-12 | S |
| 13 | **A SCIM key with `users:write` can change an admin's email** and then take the account over through "forgot password". | SEC-9 | S–M |
| 13a | **Any signed-in user can change the workspace's general settings** (name, time zone, currency). `PATCH /api/settings/general` checks only sign-in, and the "Admin & Settings" permission covers no API paths. The time zone drives calling quiet hours and reports. *Found while planning phase A (2026-12-03), verified in code.* Other settings routes should be checked for the same gap. | A5 planner note | S |

### 3.2 Data correctness (bugs customers will hit)

| # | Problem | IDs | Effort |
|---|---|---|---|
| 14 | **Leads from public forms are not assigned by distribution rules, and their automations do nothing or hang for 30 s.** Assignment and automations run on a second database connection that can't see the uncommitted lead (verified: `forms-postgres.ts:636-638` doesn't pass the transaction). The round-robin cursor still advances, so reports show assignments that never happened. This affects **the main admissions lead source.** | BE-2 | S (run after commit) |
| 15 | **Five automation steps never run:** `distribute_lead`, `distribute_opportunity`, `calculate_commission`, `award_points`, `evaluate_badges`. They save, publish and show "Completed", but nothing happens. No commission is ever recorded by automation. | BE-4 | S |
| 16 | **Delayed automation steps can run twice, and a failing step retries forever.** | BE-3 | S |
| 17 | **Errors swallowed inside a transaction silently roll back the whole save while the API reports success.** This affects publishing an automation and a lead edit whose anomaly flag fails. | BE-12 | S |
| 18 | **Calling quiet hours and agent working hours use UTC** (`telephony-webhook.ts:41-50`, `agent-availability.ts:32-42`). The default 21:00–09:00 window blocks calls from 02:30 to 14:30 IST and allows them from 21:00 to 02:30 IST. This applies to click-to-call and every voice-bot dial. | BE-11, LEGAL-3, VB-2 | S |
| 19 | **Duplicate sends:** outbox leases use a stale clock, the provider call has no timeout, campaigns write three separate commits per recipient, and the recipient table has no unique key. SMS and WhatsApp would be paid twice. | BE-9, BE-10 | S–M |
| 20 | **Two people editing the same lead overwrite each other** (the whole row is rewritten from a stale read, with no version check). | BE-17 | M |
| 21 | **A suspended workspace keeps working:** API keys, SCIM and all background sending continue. | BE-18 | S |
| 22 | **Personal "Currency" setting** shows ₹5,00,000 as "$500,000" (the symbol changes, the amount doesn't). | UX-63 | S |

### 3.3 Headline features that are broken or misleading

| # | Problem | IDs | Effort |
|---|---|---|---|
| 23 | ~~Voice bot "Invalid URL" on production.~~ **Not a launch item:** the voice bot isn't offered at launch (question 8). The production configuration checked out on 2026-12-03. Phase A only switches the Voice bots module **off by default**. | VB-1 | S |
| 24 | **Predictive scores are trained on the outcome itself.** An opportunity's current stage is a feature while the label is "won". A lead's current status is a feature while the label is "has an opportunity". Model metrics look excellent, but predictions for open records are weak. The "confidence", "reasons", "duplicate risk" and "suggested close date" shown to reps aren't what the model computed. Either fix this or hide model scores until it is fixed. | ML-1, ML-2, ML-3, ML-4, ML-5 | M–L |
| 25 | **AI spend caps never trigger.** Costs are priced only for three 2023 OpenAI models, so Claude, Groq and Gemini count as $0. There is no per-user quota. | AI-1 | S |
| 26 | **Settings that look on but do nothing:** "Enforce IP restrictions", "Enforce audit logging", the form "spam protection" switch, Workspace › Language (Hindi), some scoring settings, and three catalogue modules (Counseling, Quality Management, DevOps) that can be requested and are switched on by default. | ADM-6, ADM-7, ADM-8, SEC-13, ML-8, PA-4 | S each (hide or build) |

### 3.4 Operations and legal

| # | Problem | IDs | Effort |
|---|---|---|---|
| 27 | **Backups never leave the server.** Nothing in the repo schedules them, encryption is optional, uploaded files (recordings, invoices, application documents) aren't backed up, and restores aren't tested. At your scale this is no longer an acceptable risk. | OPS-1, PA-12, prior O3 | M |
| 28 | **One VPS with no rehearsed rebuild-on-a-new-host runbook.** | OPS-2 | M |
| 29 | **No alerting beyond Sentry**, and the Sentry DSN is optional. Nothing alerts on queue backlog, a stalled worker, disk, the database, certificates, backup age or uptime. Unhealthy containers aren't restarted. | OPS-3 | M |
| 30 | **Deploys run migrations on the live database** with no backup first, no lock timeout and non-concurrent index builds. With millions of leads, an index build blocks lead writes for minutes. | OPS-5, BE-21 | S–M |
| 31 | **No Terms of Service, Privacy Policy or DPA,** and no record of anyone accepting them. | SAAS-2, SAAS-7 | M (mostly legal text) |
| 32 | **No privacy notice or consent record on public forms** (DPDP s.5–6), **and no age or parental-consent handling** (DPDP s.9; school leavers are often under 18). The DPDP core obligations apply from 13 May 2027, and university RFPs already ask. | LEGAL-1, LEGAL-2, MH-9 | M |
| 33 | **Calls are recorded, and the bot speaks, without any disclosure.** Recordings and transcripts are kept forever by default. | LEGAL-7, VB-7 | S |
| 34 | **Privacy erasure:** runs immediately with no confirmation, only touches the oldest lead with that email, isn't done in one transaction, misses calls, recordings, voice-bot transcripts, applications, cases and audit snapshots, and deletes the person's own opt-out proof. | ADM-15, LEGAL-6, BE-25 | M |
| 35 | **The public website-visit endpoint** reveals whether an email is a lead and lets anyone write activities. | SEC-14, LEGAL-8, prior S8 | S |

**Rough total for sections 3.1–3.4:** about 15–20 developer-days of code work, plus legal text and an off-server backup target. Item 24 and the full ML fix could be deferred by hiding model scores.

---

## 4. High priority: first month of selling

Grouped by theme. The IDs point to the detailed reports.

### 4.1 Throughput and scale (10–50 workspaces, millions of leads)

> **Timing (question 6):** with 2–3 customers at launch, these items follow growth; they don't gate launch. Four of them can hurt even one larger customer, so they belong in phase C:
> - **BE-8:** the duplicate scan can freeze the app.
> - **BE-7:** an "all time" report can exhaust memory.
> - **BE-6:** a big campaign delays everyone's messages.
> - **BE-14:** large journeys never finish enrolling.
>
> Start the rest as you approach about 10 customers.
- **Messaging and webhooks:**
  - **Rate:** the whole platform sends about 50 messages and 25 webhooks a minute, one at a time, first-come-first-served across workspaces. A 50,000-recipient campaign takes about 17 hours and delays every other workspace's reminders and notices. Fix: drain in parallel within a time budget, round-robin per workspace, a circuit breaker per webhook, and a separate lane for transactional messages. (BE-6, prior B2)
  - **Rate limit:** automations above 1,000 events a minute per workspace are silently dropped, so most of a 10,000-row import gets no automations. (BE-32)
  - **Hot counter:** the monthly message counter is a single row updated inside callers' transactions. (BE-37)
- **Reports and records:**
  - Reports read every matching record into memory with offset paging; one "all time" report on a 500K-lead workspace can take the web server down. (BE-7)
  - The "fuzzy name" duplicate scan compares every pair (O(n²)) on the web server's event loop; education data with a blank or "Student" company freezes the app. (BE-8)
  - Smart Views download up to 5,000 records per tab into the browser. (FE-5)
  - Count and bulk requests fan out per record. (FE-6)
  - The Platform Admin overview loads every user and lead row to count them. (PA-6)
- **Background jobs:**
  - Journey enrolment restarts from the first record on every run, so large audiences never finish. (BE-14)
  - Marketplace sync only looks at the 200 newest records. (BE-15)
  - Several sweeps can get stuck on skipped rows. (BE-16)
  - The NBA refresh gets stuck on the same 50 records. (BE-28)
  - Overlapping ticks run at the same time, and timeouts don't stop the work. (BE-19)
- **Database and infrastructure:**
  - Indexes don't fit the queue and search queries. (BE-20)
  - Connection pool of 10 against 15 concurrent jobs; no idle-in-transaction timeout. (BE-23)
  - One worker container. (BE-22)
  - No resource limits, and Postgres isn't tuned. (OPS-7)
- **Scoring recompute** writes each lead one at a time, about 5 queries each, and history is never pruned. (ML-6)
- **Voice bot:** there is no cap across the whole service, so 50 workspaces × 2 calls can overload one container. Knowledge processing also runs in the same process as live calls. (VB-3, VB-5)

### 4.2 Data quality and integrity
- **Email and phone matching:**
  - Email and phone are stored as typed and matched four different ways, so `Priya@Gmail.com` creates a duplicate of `priya@gmail.com`. (BE-27)
  - Suppression and opt-out matching is exact-string, so `+91…` and `0…` forms of the same number don't match. (LEGAL-10)
- **Duplicate check while typing:** missing (UX-28, prior C7).
- **Exports** stop at 25,000 rows without saying so. (BE-30)
- **Bulk delete** is a hard delete: no audit, no events, no undo, all-or-nothing. (BE-31)
- **Stuck imports:** an import whose queue push fails stays "Queued" forever; imports have no size cap. (BE-29)
- **Off-boarding:** there's no way to off-board a workspace, and 146 workspace foreign keys don't cascade; 19 workspace tables have no foreign key at all. (BE-26, PA-2)
- **Hard-coded statuses:** NEW, QUALIFIED and the like are hard-coded in smart lists, automations, form placement and the report builder, so a workspace's own statuses silently return nothing there. (UX-46)
- **Swallowed errors:** 531 swallowed errors in the backend, including 110 audit-log writes. (prior B7, still open)

### 4.3 Workspace administration
- **Invitations:**
  - "Invite user" makes the admin type a password; no email is sent and nothing forces a change at first sign-in. (ADM-2)
  - No transactional system emails apart from password reset. (SAAS-6)
- **Leavers:** a deactivated user can't be reactivated, and their records aren't handed over. (ADM-3)
- **Admin safety:**
  - The admin role can be deleted.
  - Nothing stops removing the last admin or deactivating yourself.
  - Deleting a role that's in use gives a server error. (ADM-4)
- **Security policy:** customers can't set their own MFA, password or session rules; only the vendor can. (ADM-5)
- **Channel setup:**
  - Email, SMS and WhatsApp setup needs raw JSON.
  - There's no sender-domain (SPF/DKIM) check and no DLT fields. (ADM-16)
- **Help:** no help, docs, what's-new or support contact anywhere. (ADM-18, prior N11)
- **One email, one workspace:** an email can belong to only one workspace (adding someone who exists elsewhere fails with a server error), and there's no Google or Microsoft sign-in. (SAAS-3, MH-13)

### 4.4 Platform administration (running ~50 customers)
- **Billing:** no plans, subscriptions, GST invoices or payments; "Plan" is a label. (PA-1, Blocker in report 05; see question 1)
- **Trials and signup:** no workspace-level trial or expiry, and no self-serve signup. (PA-3, SAAS-1)
- **Provisioning:** the vendor types the admin's password, and every module, including unbuilt ones, is on by default. There are no region settings, no education starter template and no welcome email. (PA-4)
- **Usage and limits:**
  - Usage limits cover only users, partner logins, storage and messages, and default to unlimited.
  - There's no per-workspace usage table and no AI, voice or API limits. (PA-5, SAAS-5)
- **Sandbox:** sandbox workspaces still send real messages. (PA-7, prior H3)
- **Support tools:** none, such as finding a user across workspaces or resending an invite. Impersonation has no customer-side notice. (PA-9, PA-8)

### 4.5 Everyday use (reps and counsellors)

The top 15 from report 04, in the order a counsellor would feel them:

| # | Problem | IDs |
|---|---|---|
| 1 | Email and WhatsApp on a record are `mailto:` and `wa.me` links: nothing is sent through the CRM or logged. | UX-4 |
| 2 | A student lead has one phone and one email: there's no parent or guardian contact, no course of interest, and "Company" is the wrong word. | UX-73, UX-74, UX-75 |
| 3 | No Applications or Cases on the lead, and an application can't be started from the lead. The application record is a read-only stub. | UX-6, UX-56 |
| 4 | The lead form takes anything: status is a text box saying "NEW", there are no phone or email inputs, and there's no owner field. | UX-27 |
| 5 | A call outcome isn't linked to the call, nothing prompts for it at hang-up, and missed calls have no "Call back". | UX-11 |
| 6 | The timeline leaves out tasks and messages, and notes and activities can't be edited or deleted (the API supports both). | UX-5, UX-44 |
| 7 | Lists forget their filters and page number when you come back from a record. | UX-1 |
| 8 | Opportunity create offers only the newest 100 leads, with no search. | UX-37 |
| 9 | Search misses application and case numbers, and opportunities by the student's name. | UX-13 |
| 10 | Phone list cards are view-only, and the phone Call button skips click-to-call logging. | UX-66, UX-12 |
| 11 | Follow-up tasks can only be due Today, Tomorrow or In a week at 5 pm, owned by you. | UX-16 |
| 12 | Two to-do systems (activity follow-ups and tasks) both appear on My day. | UX-18 |
| 13 | No Import on the Leads page; the import dialog exists but is unused. | UX-21 |
| 14 | Three saved-filter systems, and no Views switcher on lists. | UX-48 |
| 15 | The Edit button in the lead preview does nothing. | UX-34 |

Of the 56 earlier UX findings, **30 are still open**: wave 4 (everyday usability) was never started.

### 4.6 Frontend foundations
- **Data fetching:**
  - TanStack Query, chosen in October as the shared data cache, was never added. 203 files fetch data their own way, and `/users` is fetched in 28 places.
  - The user picker downloads the whole user list on every keystroke. (FE-2)
- **Untyped API data:** two thirds of API calls return `any`, and `User` is defined 3 times, `Team` 4 and `UserOption` 5. (FE-3)
- **Lint rules off:** the rules that catch real bugs are switched off. Turning them on gives 3,970 warnings, including 21 missing effect dependencies (one on the public form) and functions used before they're declared. (FE-4)
- **Stale responses:** these can still overwrite newer ones on several pages. (FE-7)
- **Shared list links:** every bookmarked or shared list link fires its requests twice. (FE-8)
- **Client-side rendering:** 110 of 113 pages render only in the browser, and public forms carry the whole signed-in app. (FE-9, prior P5)
- **Time zones:** several places use the browser's time zone instead of the workspace's. (FE-16)

---

## 5. Code quality and duplication (summary)

**Measured on 2026-12-03:**

| Metric | Value |
|---|---|
| Source size | 1,315 TypeScript files, ~166,500 lines; 663 API routes; 113 pages; 268 tables |
| API routes with their own error handling | 609 of 663; no shared route wrapper; 1,475 `error.message === "…"` comparisons |
| JSON-body routes with no input validation | 305 of 315; zod is used in 0 routes |
| "Module off" responses | 72 return 400, 65 return 403 |
| Swallowed promise errors (`.catch(() => undefined)` etc.) | 531, of which 110 are audit-log writes |
| Unused code | 22 tables never referenced; 23 server exports never referenced; 19 unused frontend files (~2,200 lines); 6 unused packages |
| `any` in the frontend | ~1,290 |
| Files over 1,000 lines | 14 server, 10+ frontend (largest: `inbuilt-reports.ts` 4,469; `crm.ts` 2,785, 122 exports, ~70 pass-throughs) |
| Dependency direction | 26 of 38 repositories import from the service layer; 82 dynamic imports to break import cycles |
| Comment noise | 10% of server lines are comments, with ~680 references to plans, waves and decisions |

**Main duplications** (full inventories in reports 02 and 03):

| Duplication | Where | Consequence |
|---|---|---|
| Record-creation paths | Lead ×2, opportunity ×3; forms and automations bypass the repository | BE-2: forms skip what the normal path does |
| Email and phone normalisation | 3 phone and 2 email normalisers, 6 matching rules | Duplicate leads and wrong matches (BE-27) |
| Outbound HTTP delivery | 6 copies; 3 without a timeout or the safety guard | SEC-6, BE-9 |
| Background "claim the work" mechanisms | 7 different ones; 3 sweeps have none | Double runs |
| Audit-log writers | 6 | Anomaly flagging applied in only some |
| SMTP senders | 2 (nodemailer and the hand-written one) | SEC-3 |
| Duplicate detection | 5 implementations | Different answers to "is this a duplicate?" |
| Frontend list-page logic | Copied across leads, opportunities, activities and tasks | 26 local status-colour maps (was 14) |
| Saved-filter systems | 3 | Confusing for users (UX-48) |
| Cron HTTP routes | 8 that duplicate worker jobs | Extra concurrent runners (BE-3) |

**Verdict:** the code works and is tested at the unit level. It is expensive to change safely because the guard-rails (validation, typed APIs, a shared route wrapper, lint rules, one creation path per record) aren't there. Most of the stop-ship bugs live exactly in those gaps. **Recommendation:** fix the guard-rails as each area is touched, not as a big rewrite. That was the earlier "wave 6" approach, which was right but never started.

---

## 6. ML service, AI assistant and voice bot (summary)

| Component | Status | Detail |
|---|---|---|
| ml-service | **Engineering is reasonable; the modelling is not trustworthy yet.** | Engineering: internal authentication, no open ports, fallback to the JavaScript models. Modelling: target leakage (ML-1), open records counted as failures with a random rather than time-based split (ML-2), and a model can be promoted without passing a quality gate (ML-3). Live scores mix algorithms and carry the wrong version (ML-4). The service connects as the schema owner and loads stored models without checking they belong to the workspace (ML-9). It runs as root, leaks temp files and has no tests (ML-10, TEST-3). |
| Next-best action | **Its "ML" adds little.** | Retrained per request and mostly echoes its own formula (ML-11). The scheduled refresh gets stuck (BE-28). |
| AI assistant | **Useful, but with gaps.** | Spend caps don't work (AI-1). The send path skips permission checks (AI-2). Prompt injection from lead notes and emails (AI-3). Personal data goes to US providers with no workspace control, which matters with minors (AI-4, LEGAL-12). |
| Voice bot | **The strongest differentiator, currently undemoable.** | Production bug (VB-1). Compliance gaps: UTC quiet hours, no NCPR/DND scrub, no required AI or recording notice, no minors gate (VB-2). No service-wide call cap (VB-3). Its well-built parts: Plivo signature and nonce checks, HMAC between the CRM and the service, single-use stream tokens, pinned dependencies and reviewed model licences. |

**What customers will expect from AI that is missing:**
- AI summaries of *human* calls: the transcription pipeline exists, and the `TelephonyCallLog.transcript` column is waiting.
- A WhatsApp or website chatbot that reuses the voice bot's knowledge base.
- AI-suggested replies.
- A daily counsellor briefing.

Details are in report 06 §"what's missing".

---

## 7. Market comparison: education first, general SMB second

**Benchmarks:**
- **Education:** LeadSquared Education, Meritto (formerly NoPaperForms), ExtraaEdge, Salesforce Education Cloud.
- **General small-business CRMs:** Zoho CRM, Freshsales, HubSpot, Pipedrive, LeadSquared.

Prices, sources and the full feature matrix are in report 08. Competitor features are mostly the vendors' own claims, not tested.

**Effort:** S is up to 1 week, M 2–4 weeks, L 1–2 months, XL more than 2 months, for one developer.

### 7.1 Must-haves: P0, education buyers reject or stall without these

| # | Must-have | Today | Effort |
|---|---|---|---|
| MH-1 | **WhatsApp Business API, two-way:** Meta Cloud API or a BSP (Gupshup, Interakt, WATI); template sync; send from the lead, automations, journeys and campaigns; replies on the timeline; the 24-hour window; STOP opt-outs; delivery and read receipts | Partial (send-only, generic HTTP) | L |
| MH-2 | **Production email and SMS:** email via ZeptoMail, SES or SendGrid, or SMTP with STARTTLS; HTML templates; open and click tracking; signed delivery webhooks; bounce suppression. SMS via MSG91, Gupshup or Kaleyra with **DLT template, entity and header IDs** | Partial | M–L |
| MH-3 | **Lead-source connectors:** Shiksha, CollegeDunia, CollegeDekho, Careers360, Meta and Google lead ads, an email-parser inbox; source, sub-source and publisher stamping; a per-source health tile | Missing | M + S per source |
| MH-4 | **Applicant portal:** OTP sign-in, programme, campus and intake choice, a save-and-resume application, document upload, status, fees and offer letters, parent co-access | Missing | L (MVP) |
| MH-5 | **Fee payments and milestones:** Razorpay first; payment links; signed webhooks; receipts; fee triggers; a collection report | Missing (empty table only) | L |
| MH-6 | **Form builder upgrade:** file upload, OTP-verified phone, CAPTCHA, consent with a versioned notice, catalogue-driven dependent pickers, UTM, gclid and fbclid capture, duplicate rules on submit | Partial (10 basic field types) | M |
| MH-7 | **Admissions lifecycle wiring:** convert a lead to an application, application triggers and actions in automations, admissions funnel reports (by intake, programme, source and counsellor; document pendency; fee collection; yield) | Partial (applications are isolated) | M–L |
| MH-8 | **Indian telephony:** Exotel plus one of Knowlarity, Ozonetel or MCube, with everything Plivo gets today | Partial (Plivo only) | M per provider |
| MH-9 | **DPDP pack:** versioned notice, consent per purpose, age and parental consent, a request tracker with the 90-day limit, a breach register, a DPO contact, a DPA template | Partial (consent flags, export and delete requests exist) | M |
| MH-10 | **Trust hygiene:** encrypt all secrets, provider signature checks, a sandbox sink and banner, a security whitepaper; start ISO 27001 readiness | Partial | M |

### 7.2 Must-haves: P1, within the first quarter

| # | Must-have | Today | Effort |
|---|---|---|---|
| MH-11 | Counsellor Android app with SIM call logging | Missing | L (MVP) |
| MH-12 | Counselling workspace basics: education field pack, sessions, readiness | Placeholder | L |
| MH-13 | Google and Microsoft sign-in (OIDC), then SAML | Missing | M |
| MH-14 | Offer letters with e-sign and accept/decline | Tables only | L |
| MH-15 | Google and Outlook calendar and email sync, plus `.ics` invites | Missing; the biggest gap for general SMB use | L |
| MH-16 | Email, push and digest notifications; @mentions | Partial | S–M |
| MH-17 | Partner lead registration and partner performance | Partial | M |
| MH-18 | Dependent picklists, validation rules, a one-click "Education starter pack" | Missing | M |
| MH-19 | Targets, quotas and forecasting | Missing | M |
| MH-20 | OpenAPI reference; Zapier, Pabbly and Make apps | Partial | S–M |
| MH-21 | Products, quotes and invoices (CPQ-lite, for general SMB) | Missing | M |

**P2:** Hindi interface, multi-currency, custom objects, landing pages, a public help centre, ISO 27001, entrance test and interview scheduling.

### 7.3 Good-to-haves users will love (ranked by delight against effort)

1. **WhatsApp-first counsellor inbox:** shared queue, auto-assignment, SLA badges, quick replies, AI-suggested replies.
2. **AI summaries of human calls**, reusing the voice bot's pipeline.
3. **Speed-to-lead autopilot**, plus a **missed-call number**. The voice bot's "call new enquiries instantly" trigger already exists.
4. **AI chat widget and WhatsApp bot** answering fee and eligibility questions from the knowledge base.
5. **Counselling booking links.**
6. **Power or progressive dialler** for call campaigns.
7. **Return on spend measured to enrolment**, with "applied" and "enrolled" sent back to Google and Meta.
8. **Publisher quality scorecard and dispute pack** for cost-per-lead credits.
9. **Student referral programme**, built on the existing points and payouts.
10. **Per-rep email sequences** with open and click tracking.

### 7.4 Differentiators to lead with in sales material
- Partner commissions, payouts and invoices with disputes.
- Gamification.
- Lead distribution with simulation and a fairness report.
- Call-centre depth.
- The Hindi/English/Hinglish voice bot: on par with LeadSquared's and Meritto's, but included and cheap to run. *Not part of the launch pitch; it comes later (question 8).*
- About 50 inbuilt reports.
- An included service desk.
- Governance.
- India hosting: HubSpot has none.

**Fit by buyer type:**
- **Best first segment:** online-degree aggregators, ed-tech sales teams and study-abroad consultancies (the voice-bot knowledge files for Online Manipal, MUJ and SMU point the same way).
- **Mid-size colleges:** need MH-4 to MH-7 first.
- **General SMB teams:** need MH-15, MH-19 and MH-21.

---

## 8. Proposed order of work (for discussion, not approved)

| Phase | Contents | Why this order | Rough size |
|---|---|---|---|
| **A · Stop-ship fixes** | Section 3.1–3.3: security items 1–13, correctness items 14–22, AI caps 25, hide dead settings 26, and the Voice bots module off by default (23). Model scores switched off, with rule-based scores only, until the ML fix (24; question 4) | Each is small; several are exploitable or lose data today | 2–3 weeks, 1 developer. **Revised after detailed planning: about 26–30 developer-days** ([PHASE_A_STOP_SHIP_PLAN.md](PHASE_A_STOP_SHIP_PLAN.md)) |
| **B · Operate safely** | Section 3.4: encrypted nightly backups of the database and files to an S3-compatible bucket in an Indian region, with 30-day retention and a weekly restore test (question 3); a rebuild runbook; alerting and uptime; Postgres tuning and resource limits for the 16 GB VPS (question 6); a safe migration deploy; legal documents; DPDP notice and consent on forms; call-recording disclosure; erasure fixes; tracker fix | Needed before anyone's data is entrusted to you | 2 weeks + legal text |
| **C · Sell to the first segment** (aggregators, ed-tech, study-abroad; question 2) | MH-1, MH-2, MH-3 (built on the shared connector and channels framework already designed in round-2 plan §4 and §9), MH-6, MH-8, MH-10. Sales-led provisioning with invitation and welcome emails (question 5; ADM-2, PA-4, SAAS-6). Admin safety (ADM-3 to ADM-5). Per-workspace plan limits set by the platform admin; manual invoicing (question 1). **Full white-label** (question 7). Scale items BE-6, BE-7, BE-8, BE-14 | Aggregators and ed-tech teams can buy after this | 10–12 weeks, 2–3 developers (white-label adds 2–3 weeks) |
| **D · Everyday usability** | Section 4.5, including the counsellor top 15, plus the old wave-4 list; the student lead model (guardian, course of interest) | Retention: reps live in these screens | 3–4 weeks, in parallel with C |
| **E · Admissions suite** | MH-4, MH-5, MH-7, MH-14, MH-12 | Opens mid-size colleges | 8–12 weeks |
| **F · Scale and foundations, alongside** | Section 4.1 scale items as the customer count grows; shared data cache, types, lint ratchet, route wrapper and validation as areas are touched; database row-level security (prior S5) after a full staging test | Avoids a big-bang rewrite | Ongoing |
| **G · General SMB and delighters** | MH-13, MH-15, MH-19, MH-21, then section 7.3 | After the education launch | Per item |
| **After launch** | Razorpay subscription billing (question 1); the ML fix and turning model scores back on (question 4); the voice bot, then VB-2 and VB-3 (question 8); remaining scale work from section 4.1 as you approach about 10 customers (question 6) | Decided to follow launch | Per item |

---

## 9. How the findings were checked

**Verified by re-reading the code:**
- Security: SEC-1/ADM-1 (`auth-admin-postgres.ts:345`), BE-1 (`automations-postgres.ts:283-303`), BE-2 (`forms-postgres.ts:636-638` and `distribution-engine.ts:781`), AI-2 (`ai-assistant.ts:769-811`, route `api/ai/draft-communication/confirm`), FE-1 (`hooks/use-lead-statuses.ts:27`, `lib/views-metadata-cache.ts:8`).
- Data and behaviour: AI-1 (`ai-assistant.ts:267-276`), ML-1 (`ml-service/app/features.py:319-323, 480-481`), LEGAL-3/BE-11 (`telephony-webhook.ts:41-50`), SEC-3/BE-13 (`communications.ts:1071-1125`).
- UX: UX-4 (`leads/[id]/page.tsx:264-273`), UX-63 (`general-settings-provider.tsx`, `lib/display/format.ts`), the absence of TanStack Query (`package.json`).

**Withdrawn:** OPS-4 ("CI is red: critical Next.js advisory"). Inside `crm/`, `npm audit` reads the outer workspace lockfile, which has the old `next@16.1.6`. Audited on its own, `crm/package-lock.json` (`next@16.4.6`) has **0 vulnerabilities**. A note was added to report 07.

**Settled:** the market report said "provider, integration and API-key secrets are plain text", while earlier work encrypted secrets. Both are partly right. Plivo, AI, voice and marketplace secrets are encrypted. API keys, SMTP and HTTP provider configs, inbound-webhook secrets, external-integration secrets and TOTP seeds are not (SEC-10).

**Not done:** a live click-through of the running app (all reviews read code), load testing, a git-history secret scan, checks on the production server (Caddy version, `AUTH_DEBUG`, `REDIS_URL`, the real `APP_DOMAIN`), and a sweep of all 663 routes for tenant filters. The security review sampled about 25 route families and found tenant filters consistently present.

**Earlier review (Part B, 2026-10-04):**
- Security: wave 0 fixed S1–S3, S6, S7, S9–S14, S17–S19. Still open: S4 (partly), S5, S8, S15, S16 (partly).
- Backend: B5, B11 and B13 fixed. B1, B3, B4, B10, B16 and B19 partly fixed. B2, B7, B8, B9, B12, B15, B17, B18 and B20 still open.
- UX: 6 fixed, 10 partly fixed, 30 still open.
- Frontend: P1, P7, P9 and F8 fixed (P9 regressed in the voice-bot screens). Most F items still open.
- Operations: O2, O6, O7 and T1 fixed. O1, O4, O5 and T2 partly fixed. O3, T3, T4 and Q2–Q7 open.

**Also noticed:**
- `crm/README.md` still describes a Supabase/Vercel app with "no worker, no Redis" (DOC-1).
- The documented restore commands fail (DOC-2).
- There is a 6.7 MB plaintext copy of old production data in `db-dumps/` on this machine (git-ignored; OPS-13).
- The local `crm/.env` holds real-looking keys (git-ignored; SEC-20): rotate them if this folder was ever shared or zipped into the audit bundles.

---

## 10. Decisions needed from you (asked one at a time)

1. **Billing at launch.** **Answered 2026-12-03: "Invoice manually first".**
   - The first 10–20 customers are invoiced outside the CRM.
   - Before launch, build only per-workspace plan limits, set by the platform admin: users, messages, AI and voice spend (in phase C).
   - Razorpay subscription billing comes a few months after launch.
2. **First segment.** **Answered 2026-12-03: "Aggregators & ed-tech first".**
   - First buyers: online-degree aggregators, ed-tech sales teams and study-abroad consultancies.
   - Launch after phases A–C.
   - Phase E (applicant portal, fees, application lifecycle, offer letters) follows after launch, to open colleges.
3. **Off-server backups.** **Answered 2026-12-03: "S3-compatible bucket, India".**
   - Encrypted nightly backups of the database and the uploaded files go to an S3-compatible bucket in an Indian region.
   - 30-day retention, and a weekly automatic restore test.
   - This replaces the October "no off-server backups for now" decision (phase B).
4. **Predictive scores until the ML fix.** **Answered 2026-12-03: "Rule-based now, fix ML later".**
   - Phase A turns model scoring off for every workspace and shows only the rule-based score, labelled honestly.
   - ML-1 to ML-5 are fixed properly after launch (about 1–2 weeks), before model scoring is switched back on.
5. **Onboarding model.** **Settled by Q1 (2026-12-03): sales-led.**
   - Manual invoicing means the platform admin creates each customer workspace.
   - Phase C fixes provisioning (PA-4, ADM-2, SAAS-6): an invitation email instead of an admin-typed password, a welcome email, an education starter template, region settings, and unbuilt modules off by default.
   - Self-serve signup is deferred.
6. **Hosting.** **Answered 2026-12-03: launch on the current VPS.**
   - The VPS has 4 vCPU, 16 GB RAM and a 200 GB NVMe disk, and will be upgraded as the customer base grows.
   - **Only 2–3 customers at launch;** 10–50 is the 6–12 month horizon.
   - Phase B still adds off-server backups, alerting, resource limits, Postgres tuning for 16 GB and a rebuild runbook.
   - Upgrade triggers to watch: sustained CPU above 70%, RAM above 80%, disk above 70%, or about 10 customers or 2M leads. At that point split the database out or upgrade the VPS.
7. **Branding.** **Answered 2026-12-03: "Full white-label".**
   - Each customer workspace gets:
     - its own subdomain or custom domain, with automatic TLS;
     - a branded login page;
     - its own logo and colours in the app, public forms, unsubscribe and survey pages;
     - branded system emails (invite, reset, MFA, notifications) from its own verified sender domain (SPF/DKIM);
     - no Unnatify mention, including no "Powered by".
   - Also fix the developer wording in the title and manifest, and the leftover placeholders (SAAS-4, SAAS-8).
   - About 2–3 weeks, added to phase C. It depends on the new invitation and system emails (SAAS-6) and on the email provider work (MH-2).
   - Details still to decide when the work starts:
     - the platform base domain for subdomains;
     - whether custom domains use Caddy on-demand TLS;
     - how sessions work across domains.
8. **Voice-bot production fix.** **Answered 2026-12-03: parked; the voice bot is not offered to customers at launch** (it is still being built).
   - **Production check on 2026-12-03:**
     - web, worker and voice-bot all get a valid `APP_URL=https://app.unnatify.com`;
     - web and worker run the newer code (1 Dec), which has the URL checks;
     - the service is healthy, and its secret is set;
     - there were no "Invalid URL" errors in the last 72 hours;
     - so the earlier failure is not reproducible from configuration.
   - **Open when the voice bot resumes:**
     - the voice-bot container is a 5-week-old build made on the server;
     - `https://app.unnatify.com/voice-bot/health` returns 404 through Caddy;
     - no real test call has been made since.
   - **Cleaned up:** a duplicate, invalid `APP_URL=app.unnatify.com` line was removed from the server `.env` (no service used it).
   - **For launch:** phase A switches the Voice bots module off by default for every workspace (it was on by default), together with the unbuilt modules (item 26). VB-2 (compliance) and VB-3 (capacity) wait until the voice bot is enabled. The voice bot is left out of the launch sales pitch (section 7.4).
9. **Order of work.** **Answered 2026-12-03: "Approve, start phase A".** The next step is a detailed phase A build plan (`docs/PHASE_A_STOP_SHIP_PLAN.md`) for review before any code changes.

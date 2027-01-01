# Portals

## What it is

Websites that a client builds inside the CRM: pages, sign-in with a code, a form that can be saved and continued, files, fees, status and questions. They open on the client's own web address. Two kinds ("packs"): **admissions** (programmes, applications, checklists) and **requests** (a lead and an opportunity), so other industries can follow. Plan, research and the owner's 12 decisions: [PORTALS_PLAN.md](../PORTALS_PLAN.md).

Module key `PORTALS`, **off in every workspace** until switched on in Super Admin. A role that says nothing about Portals has no access.

## How it works

**The page format.** A portal is one structured document (`src/lib/portals/document.ts`): theme, header, footer, pages, sections, blocks (`blocks.ts`), forms (`forms.ts`), texts per language. The builder, the templates (`starters.ts`) and AI apps write this same format and one renderer shows it (`src/components/portal-site/`). A new block is one entry in `blocks.ts`, its component and its settings; the check, the builder and the kit for AI apps follow from it.

**Packs** (`src/lib/portals/packs.ts`, `src/lib/server/portals/packs/`). Only a pack knows what a submission becomes in the CRM. Accounts, forms, files, questions and money don't know about education. A new industry is a new pack.

**Draft, staging, live** (`store.ts`). Publishing makes a numbered version that never changes. Live only by workspace admins, never by an AI app. A save carries the revision it started from, so two people can't overwrite each other unseen.

**Web addresses** (`hosts.ts`, `domains.ts`, `src/lib/server/portals/proxy.ts`). Several per workspace, each for one portal and for staging or live, proven with DNS records and checked again daily. On such an address only portal pages and `/api/portal/**` exist; the CRM's sign-in and its other addresses don't. Portal pages set their own security headers; the Caddyfile only fills in what the app left out.

**Visitors** (`accounts.ts`, `codes.ts`, `site.ts`). They are never CRM users: own accounts, own sessions, own tables. A code goes by email, SMS or WhatsApp, works for 10 minutes and only in the browser that asked. It always goes out, whatever the lead's do-not-contact switches or the monthly message limit say; blocked numbers and bounced addresses get none (`isSignInCode`; owner, 30 Dec 2026). Answers never say whether an address is known. Staging only lets testers in: anybody else gets the sign-in page and nothing of the design; what they do is kept apart (`isTest`), makes no lead and sends nothing to others.

**What people send** (`submissions.ts`, `sync.ts`). A submission belongs to the person (`accountId`), also when a partner filled it in (`partnerAccountId`). The lead is found or made at sign-up, the application or opportunity when they start. Answers are locked once sent; staff can open a part again. If writing to the CRM fails, the person's answers are safe and the worker tries again.

**Whose lead it is** (`people.ts`). An address that was only typed finds its lead, so that a question lands there, but changes nothing on it. Only an address proven with a code, a lead this sign-up made itself, or an account staff made for this lead (`source.forLeadId`, while it still has the lead's own email) lets a portal fill in the lead; otherwise the timeline says that nothing was changed. A rule against duplicates can tie a typed phone number to somebody else's lead, so the same question (`ownLeadId`) is asked before a sign-in link or a filling in for a lead, and before an SMS or WhatsApp message to the lead's number.

**What staff put right stays.** The answers go to the CRM again after every new paper or try, but only those the person changed since: marks in `subject` (`sentToRecord`, `sentToLead`, `sentToRequest`; hashes, never the answer). The stage for what was sent in is given once, only forward, and never out of a closed stage (`moveOnce`).

**Everything on one page** (`src/lib/portals/journey.ts`, block "Everything to do"). Cards for the form, the documents, the payment and the interview, each with its own progress, in any order. Each fee says when it is due; "Before the form opens" closes the form until it is paid (frozen on the charge as `opensForm`). A step can wait for a fee or for other steps; a closed step that is seen counts as not finished. **Send in when paid:** if only the payment is missing, the person presses once, the answers are locked (`WAITING_PAYMENT`) and it is sent in when the payment is confirmed. They can take it back; if it can't be sent in then, it comes back with a note and staff are told. Papers of the CRM's checklist never hold up sending in.

**Required papers first** (`papers.ts`, setting `pack.papersFirst`, off at first). The person's page and the check before sending in read the same list. It counts for the person, not for staff or a partner who only hand it over, and asks for nothing while no file can be uploaded.

**Paid, but closed** (`askRefundOrMove` in `submissions.ts`). A paid submission that waited and can't go in, because the programme or intake has closed, goes back to the person; the lead's owner gets one task to refund or move them (without an owner, an admin).

**Interviews** (`interviews.ts`, `interviews-staff.ts`, migration 0226). Online, one person with one interviewer. Hours are per portal, single or weekly, set by the interviewer or by whoever has full rights to Portals; overlaps are refused across all portals of the workspace, by the database. Booking opens at chosen stages; after booking the application can move on. The person may change or cancel a number of times (start: 2) until some hours before (start: 24).

**News by SMS and WhatsApp** (`news.ts`). Chosen per kind of message with a template and what fills its blanks. It goes to the phone of the lead in the CRM, and the "Do not…" switches and the monthly limit hold. All news goes through `tellPerson` (`mail.ts`); the same news goes out once per channel. Staging sends emails only.

**Link from a lead** (`invitations.ts`, migration 0227). By email, SMS or WhatsApp, 30 days. It fills in the address (shown only in part) and signs nobody in: a code is still needed.

**Staff on the portal** (`staff-access.ts`, `staff-session.ts`, migration 0228, table `PortalAccess`). Three things, none for partners, "signed in as" sessions or AI apps:
- *Sign-in link:* only workspace admins make it; works once within 24 hours, a newer one ends the older, can be cancelled. Whoever opens it is that person. The session and every consent say that a link was used and whose. It doesn't prove the email address.
- *View as this person:* 30 minutes, read only, refused when anything of that person is hidden from the staff member.
- *Fill in for somebody:* 60 minutes, one submission; needs Portals and the right to change leads. The setting decides whether the person confirms it (start) or staff send it in.

Every request of a staff session passes `assertStaffMay`, a list of what is allowed. **A new address under `/api/portal` is closed to staff until it is added there.**

**Fields of the CRM people see** (`shown-fields.ts`, setting `shownFields`). Own fields of the lead and of the record the portal makes; none unless chosen, 20 at most. Fields of the lead show only when the lead is proven to be the person's own (`ownLeadId`), because a rule against duplicates can tie a typed address to somebody else's lead. Partners and staging see none. Whoever chooses a field must be allowed to see it.

**As a PDF** (`sheet.ts`, `sheet-pdf.tsx`, `src/lib/server/pdf-fonts.ts`). For the person from their status page, for staff from the submission. Staff need the right to export; when an admin has to approve files with a name, email or phone, only Export works. Fonts for nine Indian scripts are in `src/assets/fonts`; letters none of them has become "?".

**Automations** (`automation-events.ts`). Form, fee and document events and a question start automations from the one-minute round. See [automations](automations.md).

**Results** (`results.ts`, tab Results, and Reports). Where people stop: visits (pages, from the daily counts), sign-ups, each step, sent in, paid. Names follow the Submissions tab.

**Files** (`files.ts`, `scan.ts`). Stored privately, checked by the virus scanner before anybody can open them. `FILE_SCANNER` in the environment: empty = live portals take no files; `guardduty` = AWS GuardDuty for S3 (its tag is read); `test` is for tests only and refused in production.

**Questions** (`messages.ts`). Per portal: a case, messages with the submission, or none. On a case, a public answer shows on the portal and the case page says so. Internal notes never leave the CRM.

**Money** (`payments/`). Fees with instalments, discounts, vouchers, GST; the client's own gateway account; keys are sealed. The amount always comes from the server. A payment counts after a signed message of the gateway or our own check with it, never because the browser says so. Ledger and receipts can't be changed or deleted, not even by the database user (triggers in migration 0222). Adapters: Razorpay, Cashfree, PayU, Stripe, Juspay in `payments/gateways/`; the rest of the code knows only `types.ts`. Changes are written down in `PortalPaymentChange` and handed out by the worker, so an alert can't be lost between a payment and a restart; every step after it has a key, so being told twice does nothing twice.

**A fee that holds a stage** (`payments/stage-move.ts`) holds it for everybody: a person, a bulk change, an automation, an AI app. Whoever writes a stage of an opportunity or application in new code must call `portalStageMove` in the same transaction; it also makes the fees that begin at that stage. An undo is never held. A submission that is withdrawn or closed owes nothing until it is opened again.

**The worker** (`portals.sweep`, every minute, `watch.ts`): scans, stage changes, document decisions, reminders, addresses due for a check. **The gateways have their own job** (`portalPayments.sweep`, every minute, `payments/sweep.ts`): payments that hang, refunds under way, late fees, the daily comparison, news about payments. It stops asking a gateway after three questions without an answer, so one that is down holds up nothing else.

**Privacy requests** (`erase.ts`). The file with a person's data includes all of it. A delete empties the account and the submissions, removes files, questions and sessions, cancels unpaid fees; money records stay. Messages go through `src/lib/server/forget-messages.ts`: what the Communications service sent stays as an empty row.

**SMS** (`src/lib/server/sms/`, migration 0220): MSG91, Plivo, Twilio and any HTTP provider, with DLT entity and template numbers. Used for sign-in codes and everywhere the CRM offers SMS. See [communications](communications-email.md).

**AI apps.** 18 tools and the prompt "Build a portal": see [mcp](mcp.md).

**Screens:** `/dashboard/portals` (list, all submissions, all payments), `/dashboard/portals/[id]` (Design, Submissions, Results, Payments, Interviews, Versions, Web addresses, Settings, Testers), `/dashboard/portals/[id]/design` (builder), Settings › Service › Portal payments. The lead, application, opportunity and case link to it.

**Rights:** view, build (draft, staging), full (settings, refunds, texts people agree to); live and going back only for admins. Hidden fields, teams and record access apply to submissions as they do to leads. The one place for this is `person-access.ts`; a new list or file must use it.

**Tables:** 0220 (SMS), 0221 (18 tables `Portal…`), 0222 (14 for money), 0224 (columns), 0226 (3 for interviews), 0227 (`PortalInvitation`), 0228 (`PortalAccess`), all with row security. 0229 drops an index on the texts of own fields that no query used and that refused long texts.

## Checks

`scripts/portals-smoke.ts`, `portal-payments-smoke.ts`, `portal-fees-smoke.ts` (fees and stages, merges, closing, privacy delete), `portal-journey-smoke.ts`, `portal-automations-smoke.ts`, `portal-interviews-smoke.ts`, `portal-news-smoke.ts`, `portal-staff-access-smoke.ts`, `portal-shown-fields-smoke.ts` (fields and PDF), `portal-upkeep-smoke.ts` (what staff put right stays, long texts, export rules, where a field is used), `portal-results-smoke.ts`, `sms-connectors-smoke.ts`, `mcp-portals-smoke.ts`; unit tests `tests/portal-*.test.ts`, `tests/mcp-portals.test.ts`. CI runs every smoke in `scripts/` by itself.

## Done

| Item | Status | Release |
|---|---|---|
| **Times and dates follow the workspace's time zone (INT-11):** interviews, deadlines, age and date rules, daily counts and the hours reminders go out (9 to 20). A visitor whose device is in another zone sees their own time beside it. The zone comes with the portal (`SiteContext.timeZone`, `todayOf(site)`); nothing changes for a workspace in India. Never use the server's date in portal code. `scripts/portal-interviews-smoke.ts` (68 checks, one workspace in Dubai) | reviewed, 1 Jan 2027 (release C of the audit) | not deployed |
| **Codes on a portal (ATK-03, AUTH-19, AUTH-24, ATK-06):** the enquiry form can ask for a code, as public forms do (portal settings > Enquiries). Sign-in: 15 wrong codes a day per address and portal, 50 an hour per connection. A browser that signed in before is known for a year by the cookie `__Host-portal_known` (random, no personal data) and keeps its own count, so a stranger can't keep a student out. `scripts/portal-codes-smoke.ts` (21 checks) | deployed 1 Jan 2027 (release B of the audit) | `sha-488722ca` |
| Whole module of the plan: builder, student side, staging and live, addresses, submissions, payments, SMS, AI apps, help pages | deployed 31 Dec 2026 | `sha-6778466e` |
| Second build ([PORTALS_2_PLAN](../PORTALS_2_PLAN.md), 22 answers): one page for everything, order per fee, interviews, news by SMS and WhatsApp, link from a lead, staff tools, fields of the CRM, PDF, automations, results | deployed 31 Dec 2026 | `sha-6778466e` |
| Five kept questions answered (decisions 23 to 27): closed fields at publishing, portal details in WhatsApp blanks, refund task, required papers first | deployed 31 Dec 2026 | `sha-6778466e` |

## Not tried yet

- No gateway, SMS provider or virus scanner was tried with a real account; all were tested against made-up answers.
- No real client domain was connected. The Caddyfile is checked with `caddy validate` on the server at each release (no Caddy on the laptop).
- No AI app has built a portal for real yet.

## Limits

- Receipts: Western letters only, and "INR" instead of the rupee sign. PayU only in INR.
- When the bank sends a refund back, the fee counts as paid again and the books say so, but the refund note or credit note that was issued stays; a new refund gets its own.
- "Late" is one notice per due day; there is no penalty fee. A refund request can't be taken back by the person who asked.
- Emails and codes to visitors are in English whatever the portal's language (owner, 30 Dec 2026: keep it so). People without an email address get news only by SMS or WhatsApp, if the portal has templates for it.
- The builder needs a window at least 1,000 px wide.
- The PDF is in the form's main language. An automation's WhatsApp template can take the details of a portal (30 Dec 2026), not those of an application, such as its stage.
- A PDF has room for about 40,000 Western or 10,000 Indian letters of answers; longer texts are shortened and say so, because drawing holds up the server. One is drawn at a time; a person can make 10 in ten minutes.
- To an address that isn't proven yet, only what has to be acted on is emailed (a document, a change, a fee, an interview), without saying what it is.
- An interview can be booked once the form is sent in. When the application is turned down, a booked interview stays: the person gets no reminder and the interviewer is told; staff cancel it.
- Interviews: no calendar of Google or Microsoft is read, no video link is made by itself, no campus visits or exam slots.
- The enquiry form takes 10 entries per 10 minutes from one connection, which is tight for a college where many share one. The new sentences about codes (1 Jan 2027) are in English in every language.
- Client JavaScript isn't possible; HTML is cleaned and CSS stays inside the portal.

## Pending

- Owner: the AWS steps for the scanner; a real domain, Razorpay test keys, SMS account with DLT.

## Owner decisions

The 12 of the plan and the 14 answers of 30 Dec 2026: [PORTALS_PLAN.md](../PORTALS_PLAN.md). The 22 answers for the second build: [PORTALS_2_PLAN.md](../PORTALS_2_PLAN.md).
- Not approved ideas: in the [BACKLOG](../BACKLOG.md), phase E (30 Dec 2026).

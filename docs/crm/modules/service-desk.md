# Service desk

## What it is

Cases (Module 11, `SERVICE_DESK`): cases linked to leads/opportunities, queues, assignment, SLA policies with pause/resume, macros, internal comments, inbound email case capture with auto-acknowledgement, CSAT surveys (`/case-survey`), a knowledge base, and case steps in automations (create, assign, update, close, reopen, escalate, add to queue, comment, apply macro, pause/resume SLA). Contextual "Create case" from lead and opportunity menus.

## How it works

- Repositories `cases-postgres.ts`, `case-macros-postgres.ts`, `case-survey-postgres.ts`, `case-inbound-postgres.ts`, `knowledge-base-postgres.ts`; UI `/dashboard/cases`.
- System-originated messages (survey, inbound case + auto-ack, worker fallbacks) act as the system actor and never write the fake "system" user into User FK columns (B17; inbound case capture was broken in production before).
- Linking a new case checks that the user can open the lead or opportunity; the Cases list works for non-admins (phase A extra fixes). **Reading cases is not limited (found 23 Dec 2026):** every staff member can read every case and its requester's contact details; see Pending.
- **Many cases at once** (`src/lib/server/cases-bulk.ts`, `/api/cases/bulk`): the ticked rows of the list, up to 1,000, each with the checks, history, automations and surveys of one alone. A case the person can't open is refused without its number. The new owner and each earlier owner get one alert for the whole run. Before cases are closed, the window says how many requesters at most may be asked for a rating (`/api/cases/bulk/ratings`).

- **Questions from a portal** ([portals](portals.md), 30 Dec 2026, local): each question becomes a case or joins the open one. An answer shows on the portal; the box says so and the button is "Answer on the portal". The line above the answer reads "On the portal". Internal notes stay inside.

## Owner decisions

- **29 Dec 2026, bulk actions:** assign, take, status, priority, queue, type, internal note, pause or resume the deadline, export. Not: delete, emailing many.
- **29 Dec 2026, names:** "Cases" stays for students; tickets between staff become a separate module, "Internal Tickets", built before the support inbox ([INTERNAL_TICKETS_PLAN.md](../INTERNAL_TICKETS_PLAN.md), planned, not started).
- **29 Dec 2026, support inbox (planned, not started):** cases get a real email inbox, with an acknowledgement and replies from the support address in the same conversation. The plan is approved, "but wait. dont build now". All decisions: [SUPPORT_INBOX_PLAN.md](../SUPPORT_INBOX_PLAN.md).
- **27 Dec 2026, case comments:** "Say clearly 'Saved, not sent'. It still counts as the first reply, since staff may have answered by phone. Emailing replies would be a separate feature."
- **23 Dec 2026 (review Q1): a case is visible to its owner, its queue's members, people who can open the linked lead, and admins**; nobody else. Extended the same day: also the managers above the owner (the hierarchy applies in every module, see [access-permissions](access-permissions.md#how-it-works)). Built locally, locally tested.

No service-desk-specific owner rulings recorded beyond the general ones: Communications P3-Q4 approvals, phase A decision 22 (suspension holds messages), and the case requester phone following the E.164 standard (A9).

## Done

| Item | Status | Release |
|---|---|---|
| **Only one default (INT-13):** a workspace has at most one default SLA policy, calendar and the like; choosing a new one takes the mark off the old one in the same step. See [platform-admin](platform-admin.md#done) | reviewed, 1 Jan 2027 (release C of the audit) | not deployed |
| **A case or a comment saved twice by a second press is saved once (BE-116),** see [core-records](core-records.md#done) | reviewed, 1 Jan 2027 (release C of the audit) | not deployed |
| **The survey after a case (ATK-14):** its link works for 30 days after the survey was sent and takes one answer; a comment has at most 2,000 characters. `src/lib/case-survey.ts`, `scripts/case-survey-smoke.ts` (13 checks) | deployed 1 Jan 2027 (release B of the audit) | `sha-488722ca` |
| **Bulk actions on the list; an alert about a case opens the case (29 Dec 2026)** | deployed 30 Dec 2026, `sha-3a1b4fa` | `sha-3a1b4fa` |
| **Case page with the look of a ticket (owner, 29 Dec 2026):** one panel as tall as the screen; description, comments and assignments in order of time in the middle, 20 at first; the writing box always in sight with "Internal note" (as before, the start) or "Answer"; "Email this answer" is the main button there and "Save without sending" the second; at the right the tabs Details, Articles, Files and History (`?tab=`). Type, queue and creation date are new on the page. "Reassign" is called "Assign". `src/components/conversation/`, `case-conversation.tsx`, `case-details.tsx` | deployed 30 Dec 2026, `sha-3a1b4fa` | `sha-3a1b4fa` |
| **Answer a case by email (27 Dec 2026):** "Email this answer" beside the comment box opens the lead page's own email window with the typed text and "Re: <the case's subject>", so the student's reply joins the case again. Same checks as an email from the lead page (rights, Do not Email, sender, approval). What was sent is kept as a comment, "Email sent to the lead"; one that waits for approval is kept as an internal note; a blocked one is not kept. Not possible when the question came from another address than the lead's, or when the case has no lead the person can open. No migration. `src/lib/case-email-answer.ts`, `src/components/cases/case-email-answer.tsx`, `tests/case-email-answer.test.ts`. Built by choice while the owner was away; confirmed by the owner, 27 Dec 2026 ("A") | deployed 28 Dec 2026 | `sha-2a316c8` |
| **A case comment says what happened to it (27 Dec 2026):** "Saved, not sent", or "Sent", "Waiting to be sent", "Couldn't be sent" when a macro or an automation sent a message with it. The box says that the comment isn't sent; the buttons are "Save note" and "Save without sending". `src/lib/case-comment-delivery.ts`, `scripts/case-comment-delivery-smoke.ts`. The button and window on the Cases page are now "Create case", as everywhere else | deployed 28 Dec 2026 (`sha-2a316c8`) | — |
| **A queue's turn follows Agent capacity (27 Dec 2026):** a new case in a queue goes to the next member who is free (`src/lib/server/agent-limits.ts`: working hours, most calls a day, most open tasks at once); nobody free, or Telephony off, the next member as before. Members now have one fixed order, so the turn is reliable. An owner chosen by hand is not touched. `scripts/case-queue-capacity-smoke.ts` (10 checks) | deployed 28 Dec 2026 (`sha-2a316c8`) | — |
| Service desk cases (0038), macros, surveys, inbound capture, knowledge base | deployed | Sep 2026 |
| Case lead visibility, Cases list for non-admins, SLA pause/resume fix | deployed | `c606f5e` |
| B17 inbound case capture, survey marker atomic, worker fallback via system actor | deployed | `c606f5e` |
| **Service desk settings rebuilt (24 Dec 2026):** eight tabs, each a table with Add at the top right and windows for add and edit (`settings/service/desk/`). New: items can be edited (the PATCH routes existed), Delete asks first, queue members save once on Save, the inbound email instructions are a "How to connect" window. Case page: status, priority, owner and deadlines in one strip, comments ten at a time (2.6 → 1.4 screens) | deployed 25 Dec 2026 (`b0b244f`) | [UI_REVIEW_2](../UI_REVIEW_2_2026-12-23.md#build-status), [DESIGN_SYSTEM](../DESIGN_SYSTEM.md) |
| **Cases through AI apps, and three faults found on the way (27 Dec 2026):** [mcp.md, version 2](mcp.md#version-2-27-dec-2026). A case refuses a type, priority, status, queue or owner of another workspace; a change of owner is in the history; the history names the AI app. `scripts/mcp-applications-cases-smoke.ts` (109 checks) | deployed 27 Dec 2026 | `sha-fa03a99` |

## Pending

- **Support inbox:** planned, waiting for the owner's word to start ([plan](../SUPPORT_INBOX_PLAN.md)). It also covers the faults found 28 Dec 2026: replies to our own case emails open a new case, no alert for a new case or a reply, address settings missing on screen, and contradicting priority numbers.
- Fixed 27 Dec 2026 (locally tested): only a colleague's comment is the first reply, not the requester's next message; opening a closed case again clears when it was solved; the message history leaves out messages of a lead the reader can't open. First-reply times from before stay as they are (owner, 27 Dec 2026: "A"); reports about earlier months can look better than they were.
- Answering a case whose requester isn't a lead by email: not possible (the CRM's one-to-one email goes to a lead).
- **Who can read a case (review B1, Q1):** deployed 25 Dec 2026 (`b0b244f`); list, page, actions, search, reports and exports follow the rule in Owner decisions.

- UI-15: the case list now sorts, filters, keeps its state in the address, shows cards on phones and exports (locally tested, browser checked, 23 Dec 2026). The case page has the change history (UX-54, R2-U15; same day, same status).
- B10 and B11, locally tested and browser checked, 23 Dec 2026: the case page and the Cases report show each customer rating with its comment; article authors see how many people found an article helpful.
- H4 change history on cases, applications and tasks: locally tested, browser checked, 23 Dec 2026.
- Case steps other than `escalate_case` run on their own connections outside the automation run's transaction; `escalate_case` followed by another case step can self-wait (FIX-A parked).
- ~~M-15~~ fixed 27 Dec 2026: only a number that can't be read is kept as typed; a database failure is no longer hidden.
- The Cases list and the top search find a case by number and by subject, for cases the person can open (UX-13, UI-07; locally tested, 23 Dec 2026).
- Help pages that a workspace's own customers can read (G11) — later. (The CRM's own [help centre](help-centre.md) is something else.)
- Old checklist Module 19 Quality Management and Supervisor Coaching (19 items; verified 22 Dec 2026: module not built, needs an owner go-ahead) — see [../LEGACY_GAP_CHECKLIST_OPEN.md](../LEGACY_GAP_CHECKLIST_OPEN.md).

## Known issues / risks

None recorded beyond the pending items.
- Fixed locally, 25 Dec 2026: a case without an owner told every member of its queue again **every minute**; now once a day per person, hourly job, not to people who muted cases. Late-case warnings and surveys are no longer held up by cases of workspaces without the service desk or without a contact to ask.

## Where the code is

`src/lib/repositories/{cases,case-macros,case-survey,case-inbound,knowledge-base,task-sla-policies}-postgres.ts`, `src/app/dashboard/cases/`, `src/app/case-survey/`, `src/components/cases/`. Migration 0038.

## Older sources

`phase-a/work-log/reports/FIX-cases-points-report.md`, `FIX-A-report.md`, `communications-phase-0/B16_B17_COMMUNICATION_PRODUCERS_CONTRACT.md`, `UI_UX_CONSOLIDATED_REVIEW_2026-12-14.md`, `LEADSQUARED_GAP_CHECKLIST.md` (Module 11).

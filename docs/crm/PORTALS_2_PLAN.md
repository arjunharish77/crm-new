# Portals, second build: journeys, application fields, automations, interviews

Status: **deployed 31 Dec 2026 (`sha-6778466e`); locally tested and reviewed 30 Dec 2026** (all six steps, two reviews, help pages, complete run at 16:33 to 16:56); the five kept questions (23 to 27 below) built that evening and locally tested, complete run at 21:50 to 22:11. One release together with the first portals build (owner).  Migrations 0223 to 0229: approved by the owner for production with the next deploy (30 Dec 2026).

Application fields in detail: [APPLICATION_FIELDS_PLAN.md](APPLICATION_FIELDS_PLAN.md).

## The owner's answers (30 Dec 2026)

| # | Subject | Decision |
|---|---|---|
| 1 | Parallel journey | One journey page with cards for Form, Documents and Payment (later Interview), each with its own progress, in any order |
| 2 | Order of payment | Chosen per fee: pay first (the form opens after payment), in parallel, or after sending in |
| 3 | Only the payment is missing | The person presses "Send in when paid" once; the answers are locked and it is sent in when the payment is confirmed |
| 4 | Several people in one form | Student only for now; no access for a parent |
| 5 | Steps that wait | Optional per step: opens after a fee is paid, or after other steps |
| 6 | Application fields: scope | For all programmes, or for one |
| 7 | Who fills them in | Whoever may edit applications by role and permission template (replaces the first answer "admins only"). Templates get an entry for applications, with actions and fields |
| 8 | "Required" | Only in the CRM's own windows; portals and imports are not refused |
| 9 | Eligibility check | Answers of the portal fill it in |
| 10 | A stage can ask for fields | Yes, for people, bulk changes, automations and AI apps |
| 11 | Applications in the report builder | In this release (the owner first said right after, then chose one release for all) |
| 12 | Automation triggers | Form, fee and document events, a question asked; also "Application changed" with a choice of the fields, stage included |
| 13 | Drop-off report | A tab on the portal, and in Reports with export |
| 14 | Staff tools | Send the portal's link from a lead; fill in for somebody; view as the student; application as a PDF |
| 15 | Sign-in link without a code | Only admins make it, for the student. Works once, within 24 hours; can be cancelled. Whoever opens it is signed in with everything allowed |
| 16 | Filling in for somebody: when is it sent in | Chosen per portal: after the person confirms (start setting), or right away by staff |
| 17 | CRM fields on the portal | Yes, chosen fields only |
| 18 | Booking | Online interviews only; the meeting link is typed in. No campus visits, exam slots or panels |
| 19 | Who sets the times | Interviewers for themselves, and managers for anybody |
| 20 | Changing or cancelling by the student | Up to 24 hours before and at most twice; both numbers can be changed |
| 21 | When booking opens | At a chosen stage; after booking the application can move on by itself |
| 22 | News by SMS and WhatsApp | Channels and template chosen per kind of message; "Do not…" switches and the monthly limit hold |

The five questions kept from the build, answered on 30 Dec 2026 in the evening (built the same evening, no migration):

| # | Subject | Decision |
|---|---|---|
| 23 | Publishing an automation that changes an application field which is hidden or read-only for the publisher | Refused, with the field's name. An admin without that limit may publish it |
| 24 | Details of the portal in the blanks of a WhatsApp template | Yes, in the automation step: fee, amount, due date, document, link and the end of the link for a button; only those its trigger has |
| 25 | Paid, but the programme (or intake) has closed | Besides the notification, a task for the lead's owner: refund or move to another programme |
| 26 | Required papers of the checklist before sending in | Chosen per portal, off at first |
| 27 | "What I have written is true" when staff send in | Staff may tick it (as built) |

Rulings:
- Papers first asks for nothing while no file can be uploaded (no virus scanner), or nobody could send anything in — cost if wrong: small.
- Whoever fills in for the person and only hands it over isn't held up by missing papers; the person is, when they send it in — cost if wrong: small.
- The refund task is made when a paid submission that waited is sent back, not when somebody paid first and presses send after the programme closed: they see it at once and can write — cost if wrong: small.
- The sign-in link of an admin gives a full session, as decided. The session, and every consent given in it, carry that it began with a link and which admin made it — otherwise the client couldn't show who agreed — cost if wrong: small, it is only a note.
- An application field that a role can't edit is never demanded of that person; a stage that needs it is refused with the name of the field — follows from 7, 8 and 10 — cost if wrong: small.
- Two people can't get the same interview time: the booking is one guarded change in the database, not a check before it — cost if wrong: none.

## Order of building

1. Application fields and their rights (0223), automation trigger "Application changed", stage rule, eligibility facts.
2. Journey page, order per fee, steps that wait, "Send in when paid".
3. Portal events for automations; news by channel.
4. Staff tools and the sign-in link; CRM fields on the portal.
5. Drop-off report; applications in the report builder.
6. Interviews.
7. AI app tools, help pages and pictures, review, complete run.

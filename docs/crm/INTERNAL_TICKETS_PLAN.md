# Internal Tickets: plan and owner decisions

Status: **Release 1 deployed 30 Dec 2026, `sha-3a1b4fa`; production accepted by the owner 30 Dec 2026; off in a workspace until Super Admin switches it on** ([module doc](modules/internal-tickets.md)). Plan approved (owner, 29 Dec 2026, night: "build this completely"). Also approved then: migration 0219 on disposable databases only, one release together with the WhatsApp blue ticks, up to 3 helpers in parallel. Migration 0219 approved for production with the next deploy (owner, 29 Dec 2026, morning). Commit and deploy stay with the owner. It comes before the [support inbox](SUPPORT_INBOX_PLAN.md).

## What the owner asked for (29 Dec 2026)

A separate module where CRM users raise tickets to other users. No email; everything stays in the CRM.

- A ticket is raised from a lead or without one, and rules like those of cases give it to someone.
- Messages and status are all in the CRM, like a chat, with formatting and attachments.
- Once a ticket is resolved or closed, the person who raised it can reopen it.
- Tickets can be reassigned.

## Owner decisions (29 Dec 2026)

| # | Question | Decision |
|---|---|---|
| 1 | Names, and one module or two | Two modules: **Cases** (students) and **Internal Tickets** (staff). Emails to students say "case number". |
| 2 | Who sees a ticket | A setting per category: people involved (start: raiser, handler, that team's queue, followers, managers above raiser and handler, admins), everyone with the module, or private (raiser, handler and named people; admins who aren't named don't see the content, and changes to the named people are recorded). |
| 3 | Can the raiser choose the person? | A setting per category. Start: the rules decide. When allowed, only that category's team is listed, and it shows who is away. |
| 4 | Handler can't open the linked lead | A small card with details an admin chooses per category. Fields hidden by a role stay hidden. Only leads the raiser can open can be linked. |
| 5 | Marked resolved | The raiser confirms or reopens; it closes by itself after 3 days (changeable). The handler writes a short note on what was done. Time to solve counts up to "resolved". |
| 6 | Reopening a closed ticket | Within 7 days (changeable), with a reason, by the raiser or their manager. Later: "Raise a follow-up", a new linked ticket. Goes back to the same handler, or is shared out again if they left or are away. New deadline, reopen count shown, handler's manager told after the second time. |
| 7 | Team notes the raiser can't see | A setting per category, on at the start. Seen by the handler's team, their managers and admins. Clearly different colour and button. |
| 7a | Reassigning | To a person or another team, with a reason; new handler and raiser notified; chat moves along; deadline doesn't restart. "Reassign internal tickets" permission in roles. |
| 8 | Deadlines | Per category, first reply and solving, in working hours, or none. Paused while waiting for the raiser. Warning before, handler's manager told once when missed. Raiser sees the expected time. Priority can shorten it; the team can correct the priority. |
| 9 | Approval | A setting per category, off at the start: the raiser's manager or named people. One step. The team sees the ticket after the yes, and the deadline starts then. Nobody approves their own ticket. Reminder and another approver if there is no answer. After a rejection it can be changed and sent again. |
| 10 | Extra questions | Per category, some compulsory: text, number, date, dropdown, yes/no, file. Answers sit above the chat and can be used in filters and reports. Known lead details are filled in as far as the raiser may see them. |
| 11 | Editing messages | Own messages for 15 minutes, marked "Edited" or "Message deleted". Admins see the original, except in private categories they aren't named for. CRM messages can't be changed; nothing changes once closed. |
| 12 | Where from | Lead, opportunity, application, case, the Internal Tickets page and the + menu. One main link; a case's or opportunity's ticket also shows on its lead, to people who may see it. Can be raised for a colleague; both can confirm and reopen. "Raise internal tickets" permission, on for everyone at the start. |
| 12a | On detail pages | An **Internal tickets** tab with a count on the lead and opportunity pages, beside Cases. **The ticket's chat opens in a window there**, so the person stays on the page (owner, 29 Dec 2026). |
| 13 | Order | Internal Tickets first, then the support inbox. |

## How it will work

1. Priya opens Rahul's lead, presses **Raise ticket**, picks "Fee correction" and answers its questions.
2. If the category needs approval, the approver says yes or no first.
3. The rules give the ticket to someone among chosen users, teams or sales groups (take turns, fewest open, bigger share for some, by skill), with "Assign only to available people" on or off.
4. They talk in a live chat: formatting, files, @mentions. Alerts are the bell, a pop-up and a number on the menu; never an email.
5. Resolved → confirmed, or closed by itself, or reopened.

**Statuses:** Waiting for approval, Open, In progress, Waiting for raiser, Resolved, Closed (also Rejected and Cancelled).

**Pages:** Internal Tickets with the tabs Raised by me, Assigned to me, My team, Following and All; the ticket page; Settings › Internal tickets (categories, questions, sharing, deadlines, approval, who sees).

**The tab on a lead or opportunity:** number, subject, category, status, handler, deadline, last update; open tickets first; "Raise ticket" in the tab and in the Add menu. A lead also shows tickets of its opportunities, applications and cases, with a label; an opportunity shows only its own. List and count hold only tickets the person can open. A line in Activity when a ticket is raised or closed, for those people only.

**The window:** the whole ticket (answers, chat, files, reply, status, reassign, confirm, reopen), live, with "Open full page". It has its own address, so refresh, Back and a shared link work. An unsent message is kept as a draft. Full screen on a phone. The same ticket component as the full page, built once. From the Internal Tickets page and from alerts, the full page opens.

## Order of work

- **Release 1:** everything above, permissions, help pages, and a report (by category, time to solve, late, reopened).
- **Later ideas, not approved:** two approval steps, rating the help received, repeated tickets, automations and AI apps for tickets, merging duplicates.

## Assumptions told to the owner with the plan

- A module of its own, off in every workspace until switched on. Demo workspace first, then Unnati Vidya.
- Files follow the CRM's existing size and type rules; they are **not** scanned for viruses until the scanner of the support inbox's release 2 exists.
- The raiser can cancel a ticket before it is resolved.
- When a raiser leaves, their manager takes over confirming. When a handler leaves, their open tickets are shared out again.
- When a lead is merged, its tickets move to the lead that is kept.
- @mentioning someone who can't see the ticket asks first whether to add them as a follower; not possible in private categories.

## Problems to solve

- **Access** has to hold everywhere: list, search, exports, reports, notifications, files and live updates, above all for private tickets and team notes.
- The card must not become a way around field and record rules.
- Two people working on one ticket: show who is writing.

## To share with the support inbox (build once)

Sharing out to users, teams and sales groups (`distribution-engine.ts`, `agent-limits.ts`; teams are new), deadlines in working hours, and the reassign permission. Also to reuse: the WhatsApp chat's look (`src/components/whatsapp/`), Tiptap, mentions (`src/lib/mentions.ts`) and live notifications (`realtime-notifications.ts`).

## Needed from the owner, each asked for separately

Approval of this plan, the word to start, the migration (next number 0219) and the deploy. No AWS or DNS change.

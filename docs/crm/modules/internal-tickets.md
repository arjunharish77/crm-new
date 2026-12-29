# Internal Tickets

## What it is

Tickets staff raise to other staff ("the receipt is wrong, please correct it"). Everything stays in the CRM: a chat per ticket, team notes, files, alerts. **No email is ever sent.** Questions from students are [Cases](service-desk.md). Plan and the owner's 13 decisions: [INTERNAL_TICKETS_PLAN.md](../INTERNAL_TICKETS_PLAN.md).

Module key `INTERNAL_TICKETS`, **off in every workspace** until switched on in Super Admin.

## How it works

- **Tables:** migration 0219, ten tables (`InternalTicket…`), all with row security. Numbers count up per workspace from 1001 and show as IT-1001.
- **Who may open a ticket is decided in one place:** `src/lib/server/internal-tickets/access.ts`. The list, the counts, the chat, files, search, export, the report, the lines in Activity, live updates and alerts all use it. A new place that shows tickets must use it too; `scripts/internal-tickets-smoke.ts` asks every place and compares the answers.
- **Two sides.** The raiser's side sees messages; the handling side (handler, team, their managers, admins) also sees team notes and the events marked "team only". Someone who raised a ticket never sees its team notes unless they handle it, and they never become its handler later on: sharing out, "Take" and "Assign" all leave them out. Only when they are the whole team as it is raised does the ticket stay with them.
- **Visibility is copied to the ticket when it is raised.** A category made stricter takes its tickets along; one made more open doesn't.
- **Categories** (`category.ts`): who works on them (people, teams, sales groups), sharing out, questions, deadlines, approval, team notes, lead card, closing and reopening. The settings page and the server use the same schema.
- **Deadlines** count working hours of the workspace (Monday to Saturday 09:30 to 18:30 at the start, with holidays), or day and night. Both (first reply and solved) pause while the ticket waits for the raiser. Raising the priority leaves at least 15 minutes; lowering it again gives no time away.
- **The worker** (`internalTickets.sweep`, every minute): warnings, missed deadlines, approval reminders, closing resolved tickets, sharing out tickets whose handler left, removing files never sent.
- **Alerts** go only to people who can open the ticket at that moment, asked with their own role and templates; whoever a ticket was taken from, also by "Assign", is told too. One about a private ticket gives only its number. The handler hears of a new priority; followers hear of messages and of resolved, closed, reopened and cancelled (`followerAlert` in `actions.ts`).
- **Live updates:** signals carry only an opaque reference, never text; the browser then asks the server, which checks the rights again. `user:<id>` goes to everybody whose own number can change (`peopleOf` in `store.ts`); `list` only refreshes an open list or tab. The menu number must never listen to `list`: with many people signed in, each message would make all of them count.
- **Whose words:** `writtenById` is who wrote the subject and answers as they are now. Only that person reads hidden numbers in them. Empty when two people's words are mixed (sent again by a colleague who doesn't see all of it: what is hidden from them is kept, `withHiddenKept` in `answers.ts`).
- **Lead details for the handler** (`leadShown`): only when whoever raised it could open that lead, never for the raiser.
- **Screens:** `/dashboard/internal-tickets` (list), `/dashboard/internal-tickets/[id]`, Settings › Internal tickets. One `TicketView` serves the full page and the window (`?ticket=`) on a lead, opportunity, application or case. The editor and the windows load only when opened.
- **Roles:** "Internal Tickets" with the levels No access, Answer only, Raise, Raise and assign; not set = Raise and assign. Partners never see it.
- **Words:** giving a ticket to a person or team is "Assign" everywhere (owner, 29 Dec 2026; it was "Pass on"). In the code the action is still `reassign`, and the right `canReassign`.
- **Look:** the page is built from `src/components/conversation/` (panel, heading, messages, details), shared with the case page.
- **Many at once** (`bulk.ts`, `/api/internal-tickets/bulk`): the ticked rows of the list, up to 1,000. Each ticket goes through the same action and rights as alone. A run has a key, so a request sent again does nothing twice. Alerts of a run are collected (`togetherInOneAlert` in `notify.ts`): one per person and kind, asked for each ticket whether the person may open it. A ticket the person can't open is refused without its number. What one request keeps is in `run.ts`: the alerts, and what each colleague may open (asked once). Changes from the list don't mark a chat as read. "Assign" refuses a ticket somebody else took or assigned while the window was open.
- **Report:** Reports › Service › Internal tickets, with export and schedule.

## Owner decisions

See the table in the [plan](../INTERNAL_TICKETS_PLAN.md) (29 Dec 2026). Choices made while building, for the owner to confirm, are in the [ledger](../../LEDGER.md) under 29 Dec 2026.

- 29 Dec 2026: migration 0219 approved for the production database, with the next deploy.
- 29 Dec 2026: bulk actions on the list: assign, take, status, priority, team note, followers, export. Not: delete, approving many at once.
- 29 Dec 2026: the handler gets an alert for a new priority, followers for resolved, closed, reopened and cancelled.
- 29 Dec 2026: "Pass on" is called "Assign" everywhere; the ticket and case pages get a better look.

## Done

| Item | Status | Release |
|---|---|---|
| Release 1: everything in the plan | locally tested, reviewed twice (29 Dec 2026) | with the WhatsApp blue ticks |
| Bulk actions on the list; a follower can be removed on the ticket page (29 Dec 2026) | locally tested, reviewed | same release |

## Pending

- Owner: look at it, confirm the choices, commit and deploy (migration 0219 is approved for it). Then switch it on in the demo workspace first.
- Files are checked for size and type but not scanned for viruses (same as the rest of the CRM).
- Later ideas, **not approved**: two approval steps, rating the help received, repeated tickets, automations and AI apps (MCP) for tickets, merging duplicates.

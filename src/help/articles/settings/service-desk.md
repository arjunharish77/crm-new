---
title: Set up the service desk
summary: Decide how cases are sorted, who takes them, and how fast they are answered.
for: Admins
order: 650
screens: /dashboard/settings/service/desk
keywords: ticket, support, helpdesk, case type, queue, SLA, macro, canned reply, knowledge base, support email, inbound email
related: service/cases, service/work-on-case, service/knowledge-base, settings/sending-limits
module: Service Desk
---
A case is a question or a problem of a student, such as "My fee receipt is wrong". Here you decide how cases are sorted, who gets them and how fast they need an answer.

## Set it up in this order

1. Open **Settings**, then **Service desk**.
   ![The Service desk page](settings-service-desk)
2. **Types**: press **Add type** for each kind of question, such as "Fee & refunds".
3. **Statuses**: the steps of a case. New cases start in the default one.
4. **Priorities**: level 1 is the most urgent.
5. **Queues**: a queue is a group of people. New cases in the queue go to them in turn. Somebody who is outside their working hours, or has reached a limit in [Agent capacity](settings/agent-capacity), is passed over.
6. **Case deadlines**: how soon a case needs its first reply, and how soon it must be solved.

> Important: a status with the stage Resolved or Closed closes the case.

## Example: a deadline for fee questions

1. Choose the tab **Case deadlines** and add a deadline.
2. Choose the type "Fee & refunds" and **Any priority**.
3. Type 120 minutes for the first reply and 1440 for the solution.

A deadline for a type and a priority together wins over a general one. The time runs day and night, also on Sunday.

## Save typing with macros

A macro is a ready reply or note. Your team adds it to a case with one click. Write `{{requesterName}}` or `{{caseNumber}}` in the text, and the CRM fills in the real name or number. A macro can only add an internal note, or also reply by email, WhatsApp or SMS.

## Turn messages into cases

On **Inbound email**, add your support address. A message to this address opens a new case, or joins the case it answers. The button **How to connect** shows what your IT team must do.

## Common questions

### Where do I write help articles for my team?

On the tab **Knowledge base**. Each time you save an article, the CRM keeps the old version.

### Nobody gets the new cases. Why?

The queue has no members. Edit the queue and choose people.

### Can I delete a type that is in use?

No. As long as a case uses it, it can't be deleted. You can rename it.

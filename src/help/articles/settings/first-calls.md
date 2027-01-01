---
title: Set up first calls
summary: Decide who calls a new lead, how fast, and what happens when nobody answers.
for: Admins
order: 425
screens: /dashboard/settings/calling/first-call
keywords: first call rule, speed to lead, new lead rule, auto call, round robin, retry, tries, missed call back, after hours, away, voice bot first
related: calls/new-leads, settings/booking-pages, settings/agent-capacity, calls/voice-bots
module: Telephony
---
A rule says: when a lead like this comes in, get it called at once. For example, every enquiry from the website goes to the admissions team within seconds.

## Add a rule

1. Open **Settings**, then **Calling**, then **First calls**. Press **Add rule**.
2. In **When**, type a name and tick what starts it: a new one comes in, somebody comes in again, a call was missed, or staff type one in. Add conditions, for example the source.
3. In **Who calls**, choose how it goes and who is asked.
   ![The Who calls part of a rule](settings-first-call-who)
4. In **Tries and hours**, add a line for each new call when nobody answers. Set the days and hours for calls.
5. In **Messages**, choose what the student gets after the first call nobody answered, and when they come in after hours.
6. Turn on **Switched on** in **When**, and save.
7. Press **Try with a lead**. You see which rule fits and who would be asked. Nobody is called.

![The list of rules](settings-first-calls)

The first rule that fits counts. Use the arrows to change the order.

## Three ways to call

| How | What happens |
|---|---|
| **Someone accepts, then the call starts** | People get a window with a countdown. The call starts when one of them accepts |
| **The phone rings by itself** | The phone of the next free person rings. When they pick up, the student is called |
| **The voice bot calls first** | The bot talks first. An interested student is connected to a person, or called afterwards |

The last two need a phone system that starts calls.

## Settings for all rules

Press **Settings for all rules**. **Somebody counts as away after** leaves out people who are Online but don't use the CRM. **Show the student's name on a locked phone** is off at the start.

## Common questions

### Do booked calls need a rule?

No. A phone call that a student booked is offered to that person at its time by itself.

### Do leads from a file import get called?

No. An import never starts a call.

### Nobody is free. What happens?

The lead waits, and whoever becomes free first is asked. After the minutes in **Tell the manager after**, the manager gets a notification.

### A student is called already. Does my change to the rule count?

No. A student who waits keeps the rule as it was when they came in.

### A new enquiry wasn't called. Why?

Maybe your workspace reached its limit of calls after form entries without a code. Above it, calls wait for an admin in [Held messages and calls](settings/held-contact).

### Where do I see if it works?

In the report **First calls**. See [Call and activity reports](reports/report-calls).

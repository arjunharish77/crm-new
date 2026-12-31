---
title: See and set who can take calls
summary: Change a person's status, and set the hours and limits the CRM follows when it chooses who gets work.
for: Admins
order: 450
screens: /dashboard/settings/calling/agent-capacity
keywords: agent availability, online, offline, working hours, daily calls, capacity, supervisor
related: calls/call-availability, calls/call-center, settings/assignment-rules
module: Telephony
---
This page lists everyone in the workspace with their call status, today's calls and open tasks.

![The Agent capacity page](settings-agent-capacity)

1. Open **Settings**, then **Calling**, then **Agent capacity**.
2. Change what you need in the person's row:
   - **Status**: Online, On break or Offline. Use it when somebody forgot to change it.
   - **Working hours**: switch it on and type the start and the end.
   - **Most calls a day** and **Most open tasks at once**: the most this person should get. Leave a box empty for no limit.

Every change is saved at once. There is no Save button.

## What it does

- A [voice bot](calls/voice-bots) that hands a call to a team rings only people who are **Online**.
- When someone goes over one of your numbers, the count next to it turns red. When someone is outside their working hours, the row says **Outside hours**.
- When the CRM chooses a person by itself, it passes over people who are outside their working hours or have reached one of their two limits.

The CRM chooses by itself in six places: [assignment rules](settings/assignment-rules), auto-assign in a task queue, new cases in a case queue, incoming calls, a voice bot's hand-over, and [first calls](settings/first-calls).

The working hours also decide which times a [booking page](settings/booking-pages) offers.

> Note: people can still make calls, and be given work, by hand. If nobody is free, the limits are ignored, so no lead, task, case or call is left without a person. Only first calls wait until somebody is free.

## Common questions

### Which clock do the working hours use?

Your workspace's time zone. You set it in **Workspace profile**.

### Can people change their own status?

Yes, with **Calls** at the top of the screen. See [Show if you can take calls](calls/call-availability).

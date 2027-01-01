---
title: Held messages and calls
summary: See what waits above your daily limits after form entries without a code, and release or drop it.
for: Admins
order: 245
screens: /dashboard/settings/security/held-contact
keywords: spam, bots, flood, fake enquiries, daily limit, waiting, release, drop, otp, verification code, countries, on hold
related: marketing/build-form, service/portal-settings, settings/first-calls, marketing/automations
---
Anybody can fill in a public form, also with somebody else's phone number. So the CRM sets a limit on how many messages and calls such entries may start in a day. Every lead is saved. Only the messages and calls above the limit wait for you.

Most workspaces never reach the limit. When yours does, the workspace's admins get a notification, once a day for messages and once for calls.

## Release or drop what waits

1. Open **Settings** › **Security & compliance** › **Held messages & calls**.
2. Look at the list. It shows the message or call, the lead, and the form or portal it came from.

![Messages and calls that wait for an admin](settings-held-contact)

3. To choose, use **Messages** and **Calls**, or pick one form or portal.
4. Press **Release** at the end of a line, and it goes out as usual. Press **Drop**, and it is never sent or called.
5. For many at once, tick the lines, or use **Release all** or **Drop all**.

> Important: what nobody decides on within 72 hours is dropped. The lead stays, and its **Activity** tab says that the message wasn't sent or the call wasn't made.

## Change the limits

1. Open the **Limits** tab.
2. Type how many **Messages** and **Calls** a day may start without a code. From the start it is 500 messages and 200 calls. With 0, everything waits for you.
3. Press **Save changes**.

Under **Codes by SMS and WhatsApp** you choose the countries that get codes. From the start that is only your own country, because some foreign numbers cost a lot. Codes by email go everywhere.

## What counts

| Counts | Doesn't count |
|---|---|
| Entries in public forms without a code | Entries proven with a code |
| Enquiries on a portal without a code | Leads your team adds or imports |
| Messages and calls that automations, journeys, first calls and voice bots start after such an entry | Leads from other systems, campaigns, and what your team sends by hand |

## Common questions

### How do I keep this list empty?

Let the form ask for a code: in the form's settings, set **Ask visitors for a code first** to **Always**. See [build a form](marketing/build-form). Proven entries have no limit here.

### Is a released message always sent?

No. Blocked numbers, stop requests and calling hours still count. A switched-off automation doesn't send either.

### Why can't I release one of them?

Its line says **Hidden from you**: the message shows a field that you may not see. Another admin who may see the field can release it. You can always drop it. With **Release all**, such messages stay, and the CRM tells you how many.

### Our automations send long series of messages. Is 500 enough?

Each message of a series counts on the day it goes out. A form that gets 60 entries a day, with ten messages each, needs 600. Raise the number under **Limits**, or let the form ask for a code.

### What happens to the rest of the automation?

It goes on. A step that moves an opportunity to a stage the portal tells people about counts as a message too, and waits as a whole. Only a step that needs the answer of the waiting call, or waits for somebody to open the waiting message, waits with it.

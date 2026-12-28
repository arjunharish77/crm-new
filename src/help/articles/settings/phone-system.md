---
title: Connect your phone system
summary: Let the CRM make and log calls with Plivo or with your own dialler.
for: Admins
order: 400
screens: /dashboard/settings/integrations
keywords: telephony, plivo, exotel, knowlarity, ozonetel, mcube, dialler, click to call, numbers, recording, do not call, quiet hours, agent phone, caller id
related: calls/make-a-call, settings/call-outcomes, settings/agent-capacity, start/account
module: Telephony
---
The phone system is what makes the **Call** button work. You need an account with Plivo, or a dialler that other software can control.

## Connect Plivo

1. Open **Settings**, then **Calling**, then **Phone system**.
2. Choose **Plivo**.
   ![Plivo in the Phone system page](settings-phone-system)
3. Sign in to the Plivo console. Copy the Auth ID and the Auth Token from its overview, and paste them here.
4. Open **Numbers & agents**. Type your inbound number, the caller ID that students see, and a default agent phone.
5. Go back to **Provider**, switch on **Enabled**, and press **Save phone system**.
6. Press **Test Plivo connection**. This makes no call.

To get incoming calls, make an application in the Plivo console with the two addresses shown under **Plivo application URLs**, and give it to your number.

> Important: put the token only in this form. Never send it by chat or email.

## Connect another dialler

Choose **Custom (HTTP) connector**. Your dialler's company tells you the address for click-to-call, the key and the names of its fields. The **Call updates** tab has the address you give them, so that calls show in the CRM. Do this with a technical person.

Ask them to send two figures for each call: the talk time without ringing as the duration, and the ring time in a field of its own. If they call that field `ring_time`, the CRM finds it by itself. Otherwise, type its name in **Call updates**, under **Field names**.

## Set who rings

In **Numbers & agents**, add a person and their phone under **Agents**. For people who are not there, the CRM uses the phone in their account.

An incoming call rings the owner of the lead with that number. If they don't answer, or the number is unknown, the default agent phone rings.

People who are outside their working hours or at a limit in [Agent capacity](settings/agent-capacity) are passed over while someone else can answer. If nobody is free, it rings as usual.

## Quiet hours, do-not-call and recordings

![The Compliance & queues tab](settings-phone-compliance)

In **Compliance & queues** you set the hours when nobody can call from the CRM, numbers that must never be called, how long to keep recordings, and the team that gets missed calls.

To add a number to the **Do-not-call list**, press **Add number**. To allow calls again, find the number and press **Lift…**. Type why. The reason goes into the [audit log](settings/audit-log). Only admins can do this.

## Common questions

### How do I check that it works?

Open **Test** and use **Place a test call**. It makes a real call.

### How do I record calls?

With Plivo, switch it on under **Recording** in **Provider**. Tell students that calls are recorded: put it in your [call script](settings/call-scripts).

The CRM offers the recording of answered calls only, also when your dialler sends one for a call nobody picked up. See [how to listen](calls/make-a-call).

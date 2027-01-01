---
title: Set up SMS
summary: Connect the company that sends your SMS, and write the texts you will use.
for: Admins
order: 520
screens: /dashboard/settings/messaging/sms
keywords: msg91, plivo, twilio, blocked numbers, stop, opt out, sms gateway, sms provider, dlt, sender id, api, template, text message, delivery webhook
related: messages/sms, marketing/marketing-campaigns, settings/snippets, settings/sending-limits
---
The CRM sends SMS through an SMS company that you choose: MSG91, Plivo, Twilio, or any other with a web API. You need your own account there. Only workspace admins can do this.

## Connect your provider

1. Open **Settings** › **Messaging & AI** › **SMS**.
2. On **Provider**, press **Add a provider**.
3. Type a **Name** and choose your company under **SMS provider**.
4. Fill in its fields, such as **Sender ID** and **Auth key**. You find them in your account there.
   ![Adding an SMS provider](settings-sms-provider)
5. Press **Save provider**.

> Important: type the key only into this window. Never send it by chat or email. The CRM hides it after you save.

Your company isn't in the list? Choose **Another provider (its web API)** and ask your IT person or the provider for help.

The list then shows a **Delivery webhook** address. Enter it at your provider, so that the CRM knows which SMS arrived. To try it all, make an SMS campaign and press **Send test**.

## Write a text

1. Open **Templates** and press **New template**.
2. Type a **Template name** and the **Message**.
   ![An SMS template](settings-sms-template)
3. For India, fill in **DLT template ID**.
4. Press **Save template**.

Write a field in curly brackets, such as `{{leadName}}`, where the student's name should go.

## Numbers that get no SMS

**Blocked numbers** lists the numbers the CRM sends no SMS to, with the reason. A number gets there when the student replies STOP, after a [privacy request](settings/privacy-requests), or when an admin adds it.

![Numbers that get no SMS](settings-sms-blocked)

- To block a number, press **Add number**.
- To allow SMS again, find the number, press **Lift…** and type why. Do this only when the student asked for it.

A lead with **Do not SMS** switched on stays blocked. Turn that off on [their page](messages/do-not-contact) too. Only a portal's sign-in code still reaches them.

## Common questions

### What is DLT?

In India, phone companies deliver only texts registered on a DLT portal. Write the text exactly as you registered it. Without the ID the SMS will probably not arrive.

### Can the CRM send sign-in codes by SMS?

Yes, for your [portals](service/portal-sign-in). Make a template with `{{code}}` where the code should go, and choose it in the settings of the portal.

### What is the MSG91 template ID?

MSG91 keeps its own copy of each text, with `##name##` for a field. Copy its ID here. If a field has another name there, type it under **Names in MSG91**.

### Can Plivo and Twilio send to India?

Plivo uses an international route, so students may see another number. For Twilio, register your sender there first.

### How do I see if messages go out?

On **Provider**, press **Recent deliveries**.

### What does "Waiting for the provider's answer" mean?

The provider didn't say whether it took the message. The CRM doesn't send it again by itself, so nobody gets it twice. Often the answer still comes, and the status changes. To send it once more, press **Send again** next to it. Look in the provider's own account first: the person may get the message twice.

### Must someone approve a template?

Only if **Send only approved templates** is on. You find it in [Email setup](settings/email-setup), and it also holds for SMS. A rejected template can never be sent, whatever this setting says. Correct it and save it again to use it.

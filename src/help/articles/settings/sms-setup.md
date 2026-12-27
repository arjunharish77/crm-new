---
title: Set up SMS
summary: Connect the company that sends your SMS, and write the texts you will use.
for: Admins
order: 520
screens: /dashboard/settings/messaging/sms
keywords: blocked numbers, stop, opt out, sms gateway, sms provider, dlt, sender id, api, template, text message, delivery webhook
related: messages/sms, marketing/marketing-campaigns, settings/snippets, settings/sending-limits
---
The CRM sends SMS through an SMS company that you choose. You need an account with one that has a web API. Only workspace admins can do this.

## Connect your provider

1. Open **Settings** › **Messaging & AI** › **SMS**.
2. On **Provider**, press **Add a provider**.
3. Type a **Name**, and the sender your provider gave you under **Sender or number**.
4. Fill in **Provider API address** and **Method**. Your provider's guide for developers has both.
5. Choose the **Phone output format** that your provider wants, for example with or without the +.
6. Open **Advanced (JSON)** for the key and the text of the request. Ask your IT person or the provider for help with this part.
7. Press **Save provider**.

> Important: type the key only into this window, under the secret part. Never send it by chat or email. The CRM hides it after you save.

After you save, the CRM gives you a **Delivery webhook** address. Paste it into your provider's website, so that the CRM knows which messages arrived.

## Write a text

1. Open **Templates** and press **New template**.
2. Type a **Template name** and the **Message**.
   ![An SMS template](settings-sms-template)
3. Press **Save template**.

Write a field in curly brackets, such as `{{leadName}}`, where the student's name should go.

## Numbers that get no SMS

**Blocked numbers** lists the numbers the CRM sends no SMS to, with the reason. A number gets there when the student replies STOP, after a [privacy request](settings/privacy-requests), or when an admin adds it.

![Numbers that get no SMS](settings-sms-blocked)

- To block a number, press **Add number**.
- To allow SMS again, find the number, press **Lift…** and type why. Do this only when the student asked for it.

A lead with **Do not SMS** switched on stays blocked. Turn that off on [their page](messages/do-not-contact) too.

## Common questions

### My provider asks for registered texts (DLT)

In India, SMS companies send only texts that you registered. Write the text here exactly as you registered it, and ask your provider which ids to add to the request.

### How do I see if messages go out?

On **Provider**, press **Recent deliveries**.

### Must someone approve a template?

Only if **Send only approved templates** is on. You find it in [Email setup](settings/email-setup), and it also holds for SMS. A rejected template can never be sent, whatever this setting says. Correct it and save it again to use it.

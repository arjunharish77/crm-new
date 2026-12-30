---
title: Send portal news by email, SMS and WhatsApp
summary: Choose which news people get, on which channel, and which template it uses.
for: Admins and portal managers
order: 154
screens: /dashboard/portals/[id]
keywords: portal messages, notification, sms template, whatsapp template, blanks, reminder, sender, status message, fee reminder
related: service/portal-settings, service/portal-interviews, settings/sms-setup, messages/whatsapp-templates
module: Portals
---
When something happens with an application, the person hears of it by email. You can also send an SMS or a WhatsApp message, for example when a fee is due.

## Choose the news

You need the level **Manage** for Portals.

1. Open the portal, the tab **Settings**, then **Messages**.
2. Find the row, such as **The stage changes**. The switch under **Email** turns the email on or off.
   ![The news people get, and how](portal-news)
3. For a message on the phone, press **Off** under **SMS** or **WhatsApp**.
4. Choose the template, and choose what fills each blank: the first name, the name of the portal, a link to their page and so on.
   ![The template for one kind of news](portal-news-template)
5. Press **Use this**, and then **Save**.

Rows with **Always** can't be switched off for email, because the person has to do something or needs the proof.

## What you need first

| Channel | Before you can choose it |
|---|---|
| **Email** | Nothing. The words are ready |
| **SMS** | [SMS is set up](settings/sms-setup), and there is an active template for it |
| **WhatsApp** | [A number is connected](settings/whatsapp-setup), and the template is approved |

The blank **What the message is about** says something else in each row, for example the name of the file or the amount. The window tells you what.

## When nothing is sent

- SMS and WhatsApp go to the phone number of the lead. Without a number, there is no message.
- **Do not SMS** and **Do not WhatsApp** on the lead hold them back, and your monthly limit does too.
- Staging sends emails only.

The **History** of the submission then says **SMS not sent**, with the reason.

## Common questions

### Why does an email only say "There is something new"?

Your team or a partner started the form for this person, and the person hasn't signed in with this email address yet. Until they do, the CRM doesn't write details to it. It emails only when they have to do something, for example about a document, a change, a fee or an interview.

### Can I change the words of an email?

No, they are ready-made. For your own words, make [an automation](marketing/portal-automations) that starts from the portal.

### It says "Template is gone". What now?

The template was deleted or stopped. Press it and choose another one. Until then that message isn't sent on this channel.

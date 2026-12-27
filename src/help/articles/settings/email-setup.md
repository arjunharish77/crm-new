---
title: Set up email for your workspace
summary: Add your domain, your senders and your postal address, so that the CRM can send email.
for: Admins
order: 500
screens: /dashboard/settings/messaging/email
keywords: smtp, dns, dkim, domain verification, sender, routing, reply-to, bounce, suppression, credits, unsubscribe page, mail server
related: messages/send-email, messages/senders, messages/email-templates, settings/sending-limits
---
Before the CRM can send email, it must know who you are and which address you send from. Only workspace admins can do this.

Open **Settings** › **Messaging & AI** › **Email**. Start on **Setup**: it lists what is done, what you must do, and what the support team does for you.

1. In **Domains**, add the domain you send from, such as example.com.
2. The page shows a few DNS records. Copy them to the company where you manage your domain. Ask your IT person if you don't know who that is.
3. Wait until the domain is **Verified**. This can take a few hours.
4. In **Senders**, add an address such as admissions@example.com, and choose who can use it.
5. In **Preferences**, type your **Workspace postal address** and save it.
   ![The Preferences tab](settings-email-preferences)

> Note: **Domains**, **Senders** and **Routing** may say that they aren't switched on yet. Ask support to turn them on.

## The other tabs

| Tab | What it is for |
|---|---|
| **Routing** | Rules that choose the sender when nobody picks one |
| **Approvals** | Which campaigns need a review first |
| **Suppression list** | Addresses that get no email. You can add one, or lift one |
| **Credits** | How many emails you can still send |
| **Alerts** | Tell people when an email bounces or fails, or credits are low |
| **Own mail server** | Send through your own server |

## Use your own mail server

In **Own mail server**, press **Add a provider**. Your email company or IT person can give you the server name, port, username and password.

> Important: type passwords only into this form. Never send them by chat or email. The CRM doesn't show them again.

## Common questions

### Why must I give a postal address?

It is printed at the bottom of marketing emails. Without it, emails made with the template builder aren't sent.

### Must every template be approved?

Only if you turn on **Send only approved templates** under **Approvals**. Email campaigns always need an approved version. A rejected template can never be sent, until somebody corrects it and saves it again.

### A student is on the suppression list by mistake

Open **Suppression list**, find the address and lift it. Then turn off **Do not Email** on the [lead](messages/do-not-contact).

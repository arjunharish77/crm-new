---
title: Connect your WhatsApp number
summary: Connect your WhatsApp Business account, choose your numbers, and set the rules for chats.
for: Admins
order: 510
screens: /dashboard/settings/messaging/whatsapp
keywords: blocked numbers, stop, opt out, meta, whatsapp business api, access token, app secret, webhook, callback url, verify token, phone number, connection log
related: messages/whatsapp-templates, messages/whatsapp-chat, marketing/marketing-campaigns
module: WhatsApp
---
To chat with students, the CRM needs your organisation's WhatsApp Business account from Meta. Meta bills you for the messages. Only workspace admins can do this.

## Before you start

Someone with access to Meta for Developers makes an app there and adds your number. From that app you need:

| Value | Where to find it |
|---|---|
| **Messaging account ID** | On Meta's API Setup page. It isn't the phone number ID |
| **Access token** | Made for a system user in Meta's business settings. The one on the API Setup page stops after a day |
| **App secret** | In the app's basic settings |
| **App ID** (optional) | At the top of the app's page. For templates with a picture, video or file |

> Important: put these only into the CRM's own window. Never send them by chat or email.

## Connect

1. Open **Settings** › **Messaging & AI** › **WhatsApp**.
2. Press **Connect an account**.
3. Copy the values into the window and press **Connect**.
   ![The values from Meta](settings-whatsapp-connect)
4. The CRM shows a **Callback URL** and a **Verify token**. Copy both into your Meta app, under Configuration. The token is shown only once.
5. In Meta, turn on the webhook fields that the window lists.

When it works, the account says **Connected**.

![A connected account](settings-whatsapp-accounts)

## Choose who uses which number

Next to a number, press **Teams** to choose who can start chats from it, and **Templates** to choose what it may send. **Make default** makes it the number for new chats.

## Chat rules

In **Chat rules** you choose what happens when an unknown number writes: keep the chat in **Not leads yet**, or create a lead. You can also let partners chat with their own leads.

## Numbers that get no WhatsApp

**Blocked numbers** lists the people who replied STOP and the numbers an admin added. Campaigns and templates leave them out. When a student writes START, the block goes by itself. You can also press **Lift…** and type why. Do this only when the student asked for it.

## Common questions

### We can send, but answers don't arrive

The account may say **One step left**: Meta hasn't checked the callback address yet. Or a webhook field is off. Do steps 4 and 5 again. **Connection log** shows what Meta sent.

### What is Campaign provider for?

For sending WhatsApp campaigns through another company. You don't need it if you use your own account.

### The account says Needs attention

The reason is below the account. Often the access token has ended. Make a new one in Meta, open the menu on the account and choose **Edit name or keys**.

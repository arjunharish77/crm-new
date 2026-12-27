---
title: Webhooks: tell another system when something happens
summary: Add a webhook, so another system hears at once about new leads, stage changes and cases.
for: Admins, with a developer
order: 20
screens: /dashboard/settings/integrations
keywords: webhook, event, notify, zapier, delivery, signature, retry
related: connect/integrations, connect/api-keys, connect/lead-capture
---
A webhook is a message the CRM sends to another system the moment something happens. For example: a student pays the fee, and your accounts software hears about it.

## Add a webhook

1. Open Settings › Integrations › **Integrations**, and the tab **Webhooks**.
2. Press **Add webhook**.
   ![The Add webhook window](connect-webhook-new)
3. Type a **Webhook name**.
4. In **Destination URL**, paste the address your developer gave you.
5. Type a **Secret**. With it, the other system can check that a message really comes from your CRM.
6. Tick the **Events** it should hear about, such as **Lead created** or **Stage changed**.
7. Press **Create webhook**.

**Sample payloads** shows your developer what each event looks like.

## If a message doesn't arrive

- The CRM tries 5 times. The waits between tries get longer, from a minute to a few hours.
- After that it gives up and tells you with a notification.
- The webhook's list of deliveries shows each try and the answer of the other system.

**Rate limit** is the most messages in a minute. More than that wait a few seconds. They aren't lost.

## Common questions

### Phone numbers arrive in the wrong form

Choose another **Phone format** for the webhook in the list.

### Can I stop it for a while?

Yes. Turn it off in the list, and on again later.

### Should I leave the secret empty?

Better not. Without it, the other system can't tell who sent the message.

---
title: Connect the CRM to other systems
summary: Which ways there are to send data out of the CRM and into it, and which one you need.
for: Admins
order: 10
screens: /dashboard/settings/integrations
keywords: integration, connect, external system, push, sync, zapier, erp, website, connection health
related: connect/lead-sources, connect/webhooks, connect/lead-capture, connect/api-keys, sales/import-leads
---
Your CRM can work together with other systems, such as your website or your fee software. Open Settings › Integrations › **Integrations**. Only admins can.

![The Integrations page](connect-integrations)

## Which one do I need?

| I want to | Use |
|---|---|
| Get leads from a form on my website | [Lead capture](connect/lead-capture), or a [form of the CRM](marketing/forms) |
| Tell another system when something happens | [Webhooks](connect/webhooks) |
| Send one lead to another system with a button | **External push**, see below |
| Get leads from Facebook, Instagram or Google ads, or from an agency | [Lead sources](connect/lead-sources) |
| Decide what happens when the same person comes in again | [Capture rules](connect/capture-rules) |
| Bring in a list from a file | [Import](sales/import-leads) |
| Let my developers read and add leads | [API keys](connect/api-keys) |
| Ask questions in Claude or ChatGPT | [AI apps](connect/ai-apps) |

Phone, email and WhatsApp have their own pages: [phone system](settings/phone-system), [email](settings/email-setup) and [WhatsApp](settings/whatsapp-setup).

## Send one record with a button

1. Open the tab **External push** and press **Add integration**.
2. Type a name, the address of the other system, and how the CRM signs in to it.
3. In **Payload template (JSON)**, write what to send. A blank such as `{{lead.name}}` becomes the lead's name.
4. Press **Create integration**.

People then find **Push to external system** in the menu of a lead or opportunity. Ask the other system's developer for the address and the fields.

Everybody who can open the record sees that it was sent, when, and if it worked. What was sent is only shown to people who manage integrations, and a field that is hidden from them shows as **[hidden]**.

## Is everything working?

The tab **Connection health** shows what is **Working** and what is **Not set up**. Press **Refresh** to check again. A line says **Needs attention** when it is set up but many calls, messages or webhooks of the last 24 hours failed, for example because a key is no longer valid. When calls, webhooks, campaign messages or automation messages keep failing, admins also get a notification once a day. If something is **Not working** for longer than a few minutes, tell the people who run your CRM.

## Common questions

### Do I need a developer?

For webhooks, lead capture and API keys, yes, or somebody who has set up such things before. Files and the CRM's own forms need no developer.

### Where do I see earlier imports?

In the tab **Imports**, with the number of records created, updated, skipped and failed.

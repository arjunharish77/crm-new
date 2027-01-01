---
title: Get leads from your own website form
summary: Let a form outside the CRM send its answers in, so each one becomes a lead by itself.
for: Admins, with a developer
order: 30
screens: /dashboard/settings/integrations
keywords: lead capture, website form, elementor, typeform, inbound, landing page, signing secret
related: connect/capture-rules, marketing/forms, connect/webhooks, connect/integrations, sales/duplicate-leads
---
Does your website already have an enquiry form? With lead capture, each answer becomes a lead in the CRM within seconds. The person who looks after your website sets it up.

> Tip: The CRM has forms of its own. They need no developer. See [Forms](marketing/forms).

## Set it up

1. Open Settings › Integrations › **Integrations**, and the tab **Lead capture**.
2. Press **Create secret**.
3. Copy the address under **Lead capture webhook** and the secret, and give both to your website person in a safe way. The form signs each message with it.
4. Under **Test payload console**, press **Send test payload**. This makes a real lead.
   ![Send a test](connect-lead-capture)
5. The answer shows the exact address and the signed message. Your website person can copy them.
6. Look for the test under **Recent events**, then delete the test lead.

A person who is a lead already isn't added twice. Your [capture rules](connect/capture-rules) decide what changes on the lead.

The form has to send at least a name. It can also send the email, phone, company, source and status. An email that isn't a valid address is left out: the lead comes in without it, and its timeline has what was sent.

> Important: Can anybody fill in the form on your website? Then set **Email** and **Phone** to **Do not update** in the capture rules. Nobody can then put their own number on another student's lead.

## See what came in

**Recent events** lists every message, also the refused ones, with the reason. Press **Retry** on a failed one after you repaired the cause.

## For your website person

- The same signed message twice makes one lead. The second answer is `200` with `"duplicate": true`.
- The answer `503` means the first one is still being worked on. Wait as many seconds as `Retry-After` says, and send it again.
- `warnings` in the answer names what was left out or shortened.
- One message can have up to 256 KB.

## Common questions

### Somebody may have seen the secret

Make a new one. The old one works for 24 more hours, so you have time to change it on the website.

### Why was a message refused?

Most often the signature is wrong, or the message was older than 5 minutes. Check the clock of the website's server.

### Who can look at the secret again?

Only admins can reveal it. Each time is written in the audit log.

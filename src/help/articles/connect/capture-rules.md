---
title: Decide what happens when a lead comes in again
summary: Set for each field whether a form, an ad, an app or the API may change it, and find the same opportunity.
for: Admins
order: 38
screens: /dashboard/settings/integrations/capture-rules
keywords: capture rules, overwrite, update if empty, duplicate opportunity, lead capture activity, opportunity capture, already exists, update existing lead
related: settings/duplicates, connect/lead-sources, marketing/forms, connect/api-reference
---
Demo Student 1 asked about the MBA in June, and fills in your form again in September with a new city. Capture rules decide what the CRM does with it.

They count for everything that is sent to the CRM: forms, portals, ads, agencies, WhatsApp, calls, apps and the API. They don't count for what your staff types in, or for an import.

## Choose what may change on a lead

1. Open **Settings**, then **Capture rules**.
2. On the tab **Leads**, choose a rule for each field.
   ![A rule for each field of a lead](connect-capture-rules)

| Rule | What it does |
|---|---|
| **Update if empty** | Fills the field in only when it has no value |
| **Overwrite** | The new value replaces the old one |
| **Do not update** | The field stays as it is |

3. Press **Save**.

At first every field is updated if it is empty, and the owner and status aren't updated. Which lead is the same person is decided by your [duplicate rules](settings/duplicates).

## Find the same opportunity

On the tab **Opportunities**, choose an opportunity type. Say which fields must match, for example the course, and what to do when there is one: update it, reopen it or make a new one. Each type has its own field rules too.

## Choose the answer and the alert

On **Answers and alerts** you choose what a sender is told when the lead was there already: "Lead updated" or "Lead already exists". You can also tell the owner that the person came in again.

## What you see on the lead

Every time adds an activity, **Lead capture** or **Opportunity capture**. Open it to see each field that came in, and whether it was saved, changed or not changed.

## Common questions

### Can somebody change a phone number with a public form?

No. A form anybody can open, or a form in an ad, never changes the phone or email of a lead you have. It doesn't add a missing one either, because students also use these two to sign in to your portals. What was typed is in the **Lead capture** activity, so your staff can add it after a call.

### My website sends its form through lead capture or the API. Is that safe too?

The CRM can't know who filled that form in. If anybody can, set **Email** and **Phone** to **Do not update** on the tab **Leads**.

### Does it clear Do not contact?

No. What came in can add such a wish, but never take one away.

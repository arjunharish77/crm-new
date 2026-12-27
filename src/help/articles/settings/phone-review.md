---
title: Fix phone numbers that need a review
summary: Find leads with a phone number the CRM could not read, and correct them.
for: Admins
order: 50
screens: /dashboard/settings/workspace/phone-review
keywords: wrong number, invalid phone, bad number, country code, missing digits, clean up
related: settings/workspace-profile, sales/update-lead, sales/import-leads
---
Some saved phone numbers can't be used. A digit may be missing, or the country is not clear. This page lists them, so you can correct them before somebody tries to call.

## Fix the numbers

1. Open **Settings**, then **Workspace**, then **Workspace profile**.
2. Under **Phone numbers**, press **Phone numbers needing review**.
3. Read the **Saved phone** and the **Problem** of a lead.
   ![The numbers to check](settings-phone-review)
4. Open the lead.
5. Choose the right country, correct the number, and save.

When the number is valid, the lead leaves the list.

If the page says **No phone numbers need review**, all your numbers are fine.

> Tip: if you don't know the right number, ask the student by email.

## Common questions

### Why are these numbers in my CRM at all?

They are older numbers that could not be checked, for example a number with too few digits.

### Can I correct them all at once?

No. Open each lead and check the number. The CRM doesn't guess, because a wrong guess would call a stranger.

### Will this happen with new leads?

The CRM checks new numbers when they are saved. Set the right **Default country** in the [workspace profile](settings/workspace-profile), so numbers without a country code are read correctly.

### Who can see this page?

Only admins.

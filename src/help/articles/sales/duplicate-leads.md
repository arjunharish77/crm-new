---
title: Duplicate leads
summary: How the CRM warns about the same person twice, and how to join two leads into one.
for: Everyone; merging is for admins
order: 80
screens: /dashboard/leads/[id], /dashboard/leads
keywords: merge, same person, double, dedupe, duplicate, two leads, combine
related: settings/duplicates, connect/capture-rules, sales/add-lead, sales/import-leads
---
A duplicate is one person who is in the CRM twice. Two counsellors may then call the same student. So the CRM looks for a match whenever a lead is added.

## When you add a lead

A box appears while you type if the email or phone is already used.

![The notice while you add a lead](sales-lead-duplicate)

What you can do depends on the rules of your workspace:

- You can still save it. The new lead may be marked as a possible duplicate.
- You can't save it. Open the lead that is there and work on that one.

An admin sets these rules in [duplicates](settings/duplicates).

## When the person comes in by itself

A student who is a lead already may fill in a form or answer an ad. Then no second lead is made. The lead shows a **Lead capture** line with what came in, and its owner can get an alert. An admin decides which fields may change in the [capture rules](connect/capture-rules).

## Join two leads into one

Only an admin can do this, and the workspace needs the module for it.

1. Open the lead you want to keep.
2. Press the three dots and choose **Merge with another lead**.
   ![Choose the other lead](sales-merge)
3. Choose **The other lead** and press **Compare**.
4. Check which one **Stays**. To turn it round, press **Keep the other record instead**.
5. Where the two are different, choose the value to keep.
6. Press **Merge into one lead**.

> Tip: keep the lead with the correct phone number and the right owner.

## Common questions

### I'm not an admin. What do I do with a duplicate?

Tell your admin the two names. Until then, write a note on both leads, so nobody calls twice.

### Can a merge be undone?

Yes. An admin does that from the merge history in [duplicates](settings/duplicates). Do it soon: the lead that stayed goes back to how it was before the merge, so later changes to its details are lost.

### Two people share one phone number. Is that a duplicate?

Not always. A parent and a student can use the same number. Check the name before you merge.

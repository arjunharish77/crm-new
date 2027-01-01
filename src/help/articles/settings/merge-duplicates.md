---
title: Find and merge duplicates
summary: Search for the same person twice, and make one record out of two.
for: Admins
order: 365
screens: /dashboard/settings/data/duplicates
keywords: merge, combine leads, clean up, same person, unmerge, undo merge, scan, similar names
related: settings/duplicates, sales/duplicate-leads, sales/lead-page
module: Data Platform
---
When a person is in the CRM twice, half of the history is on one lead and half on the other. A merge puts it together. The page can look for duplicates in leads, opportunities and cases.

## Find them

1. Open **Settings**, then **Data model**, then **Duplicates**.
2. Choose the tab **Review and merge**.
3. Choose **Leads**, **Opportunities** or **Cases**.
4. Turn on the match rules you want, for example **Exact phone match**.
5. Press **Run scan**.
   ![Two leads with the same phone number](settings-merge-duplicates)

**Fuzzy name match** finds names that are almost the same. The number next to it says how close they must be. With a higher number you get fewer, but better, results. Only names in the same company are compared, so "NA" or "Self" as a company finds nothing. In a company with very many leads, names that start alike are compared.

When there is a lot to look through, the scan stops after a while and tells you. Run it again and it goes on from there. If you leave the page first, it starts from the beginning.

## Merge two records

1. In a group, choose the record that stays.
2. Press **Compare and merge**.
3. For each detail that is different, choose the value to keep.
4. Press **Merge into one lead**.

Activities, tasks, places in a call campaign and other linked things move to the record that stays. When only the other record had a phone number, the record that stays gets it, unless you choose otherwise.

If the two are different people, press **Not a duplicate**.

## Undo a merge

Open **Merge history** and press **Undo** next to the merge. The record that was merged in comes back.

On the record that stayed, the details that the merge changed go back to what they were. What somebody changed after the merge stays as it is. The merge history then names those details, so you can look at them yourself.

## Common questions

### Which record should stay?

The one with the longer history. If you chose the wrong one, press **Keep the other record instead** in the window.

### Three leads are the same person. What do I do?

Merge two of them. Then run the scan again for the third.

### I don't see "Review and merge". Why?

Your workspace doesn't have this module. You can still [stop new duplicates](settings/duplicates).

### Can a counsellor merge?

No. Only admins can.
